// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

const (
	envdMetricsPath = "/api/metrics"
	// metricsSampleInterval is envd's time between two samples.
	metricsSampleInterval = 5 * time.Second
	metricsQueryTimeout   = 10 * time.Second
	// usageCacheTTL is how long one collection of local sandbox usage is served.
	usageCacheTTL = 15 * time.Second
	// usageCollectTimeout bounds one collection, under the Prometheus scrape timeout.
	usageCollectTimeout = 8 * time.Second
	// usageFetchTimeout bounds the read of one envd Pod.
	usageFetchTimeout = 3 * time.Second
	// staleSampleAge is how much older than the newest Pod sample a Pod's newest
	// sample may be and still add up into the latest sandbox sample.
	staleSampleAge = 2 * metricsSampleInterval
	// usageFetchConcurrency is the number of sandboxes read at once.
	usageFetchConcurrency = 16
)

// LocalSandbox is one envd Pod of a running sandbox in this cluster.
type LocalSandbox struct {
	ID        string
	Namespace string
	Pod       string
	PodIP     string
	Port      int
	UserID    string
}

// EnvDPod is one envd Pod of a sandbox in this cluster.
type EnvDPod struct {
	Name string
	IP   string
	Port int
}

// EnvDPodsFunc lists every envd Pod of a sandbox Workload in this cluster, the master Pod first.
type EnvDPodsFunc func(ctx context.Context, namespace, sandboxID string) ([]EnvDPod, error)

// WithEnvDPods makes the metrics reads of a sandbox in this cluster cover every envd Pod pods lists.
func (s *Server) WithEnvDPods(pods EnvDPodsFunc) *Server {
	s.envdPods = pods
	return s
}

// LocalSandboxLister lists the running sandboxes whose envd Pod is in this cluster.
type LocalSandboxLister func(ctx context.Context) ([]LocalSandbox, error)

// metricsReadPolicy is the policy of every token the Router signs to read
// envd metrics: sealed with no file roots, so the token can execute nothing
// and open no file.
var metricsReadPolicy = e2b.RequestPolicy{Sealed: true}

// SandboxMetrics reads the resource samples of a sandbox within [start, end]
// in Unix seconds from its envd, in this cluster or through the data-plane hop.
// An envd without the endpoint answers an empty series.
func (s *Server) SandboxMetrics(ctx context.Context, sandboxID string, start, end int64) ([]e2b.SandboxMetric, error) {
	q := url.Values{}
	if start > 0 {
		q.Set("start", strconv.FormatInt(start, 10))
	}
	if end > 0 {
		q.Set("end", strconv.FormatInt(end, 10))
	}
	return s.readEnvdMetrics(ctx, sandboxID, q.Encode())
}

// LatestSandboxMetric reads the newest resource sample of a sandbox. ok is
// false when its envd has no sample or no metrics endpoint.
func (s *Server) LatestSandboxMetric(ctx context.Context, sandboxID string) (e2b.SandboxMetric, bool, error) {
	points, err := s.readEnvdMetrics(ctx, sandboxID, "latest=true")
	if err != nil || len(points) == 0 {
		return e2b.SandboxMetric{}, false, err
	}
	return points[len(points)-1], true, nil
}

// readEnvdMetrics reads GET /api/metrics?rawQuery for a sandbox: from every
// envd Pod in this cluster, or from the cluster Router over the data-plane hop,
// which reads its Pods the same way.
func (s *Server) readEnvdMetrics(ctx context.Context, sandboxID, rawQuery string) ([]e2b.SandboxMetric, error) {
	var cluster, namespace string
	if s.locator != nil {
		c, ns, _, err := s.locator(ctx, sandboxID)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return nil, err
		}
		cluster, namespace = c, ns
	}
	ctx, cancel := context.WithTimeout(ctx, metricsQueryTimeout)
	defer cancel()
	if _, remote := s.forwardTarget(cluster); !remote {
		return s.localMetrics(ctx, namespace, sandboxID, rawQuery)
	}
	resp, err := s.envdGet(ctx, sandboxID, cluster, namespace, metricsReadPolicy, envdMetricsPath, rawQuery)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", e2b.ErrMetricsUnavailable, err)
	}
	defer resp.Body.Close()
	return decodeEnvdMetrics(resp)
}

// localMetrics reads GET /api/metrics?rawQuery from every envd Pod of a
// sandbox in this cluster and merges the samples of the Pods it could read
// into the sandbox's. It fails only when no Pod could be read.
func (s *Server) localMetrics(ctx context.Context, namespace, sandboxID, rawQuery string) ([]e2b.SandboxMetric, error) {
	if s.jwt == nil {
		return nil, fmt.Errorf("%w: sandbox authentication unavailable", e2b.ErrMetricsUnavailable)
	}
	pods, err := s.metricsPods(ctx, namespace, sandboxID)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", e2b.ErrMetricsUnavailable, err)
	}
	token, err := s.jwt.GenerateScopedToken(sandboxID, metricsReadPolicy)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", e2b.ErrMetricsUnavailable, err)
	}
	series := make([][]e2b.SandboxMetric, len(pods))
	errs := make([]error, len(pods))
	var wg sync.WaitGroup
	slots := make(chan struct{}, usageFetchConcurrency)
	for i, pod := range pods {
		wg.Add(1)
		slots <- struct{}{}
		go func(i int, pod EnvDPod) {
			defer func() { <-slots; wg.Done() }()
			target := "http://" + net.JoinHostPort(pod.IP, strconv.Itoa(pod.Port)) + envdMetricsPath
			if rawQuery != "" {
				target += "?" + rawQuery
			}
			ctx, cancel := context.WithTimeout(ctx, usageFetchTimeout)
			defer cancel()
			resp, err := envdDo(ctx, target, token, sandboxID)
			if err != nil {
				errs[i] = fmt.Errorf("%w: %v", e2b.ErrMetricsUnavailable, err)
				return
			}
			defer resp.Body.Close()
			series[i], errs[i] = decodeEnvdMetrics(resp)
		}(i, pod)
	}
	wg.Wait()
	failed := 0
	for i, err := range errs {
		if err != nil {
			failed++
			log.Warn("sandbox metrics: envd Pod read failed", "sandbox", sandboxID, "pod", pods[i].Name, "error", err)
		}
	}
	if failed == len(pods) {
		return nil, errs[0]
	}
	if len(pods) > 1 {
		for i, pod := range pods {
			for j := range series[i] {
				gpus := append([]e2b.GPUMetric(nil), series[i][j].GPUs...)
				for k := range gpus {
					gpus[k].Pod = pod.Name
				}
				series[i][j].GPUs = gpus
			}
		}
	}
	latest := false
	if q, err := url.ParseQuery(rawQuery); err == nil {
		latest = q.Get("latest") == "true"
	}
	return mergeMetrics(series, latest), nil
}

// metricsPods returns the envd Pods of a sandbox in this cluster: every Pod
// envdPods lists, else the one Pod localSandbox resolves.
func (s *Server) metricsPods(ctx context.Context, namespace, sandboxID string) ([]EnvDPod, error) {
	if s.envdPods != nil && namespace != "" {
		pods, err := s.envdPods(ctx, namespace, sandboxID)
		if err != nil {
			return nil, err
		}
		if len(pods) > 0 {
			return pods, nil
		}
	}
	info, err := s.localSandbox(ctx, namespace, sandboxID)
	if err != nil || info == nil || info.PodIP == "" {
		return nil, fmt.Errorf("sandbox address unavailable: %v", err)
	}
	port := info.PodPort
	if port == 0 {
		port = 8080
	}
	return []EnvDPod{{Name: info.PodName, IP: info.PodIP, Port: port}}, nil
}

// mergeMetrics merges the samples of a sandbox's Pods, one series per Pod. One
// Pod's series is returned as it is. Otherwise samples are grouped by sample
// interval, each group of the Pods with a sample in it adding up into one
// sample; latest adds up each Pod's newest sample that is not stale.
func mergeMetrics(series [][]e2b.SandboxMetric, latest bool) []e2b.SandboxMetric {
	if len(series) == 1 && series[0] != nil {
		return series[0]
	}
	if latest {
		var newest []e2b.SandboxMetric
		var at int64
		for _, points := range series {
			if len(points) > 0 {
				p := points[len(points)-1]
				newest = append(newest, p)
				at = max(at, p.TimestampUnix)
			}
		}
		if len(newest) == 0 {
			return []e2b.SandboxMetric{}
		}
		fresh := make([]e2b.SandboxMetric, 0, len(newest))
		for _, p := range newest {
			if at-p.TimestampUnix <= int64(staleSampleAge/time.Second) {
				fresh = append(fresh, p)
			}
		}
		return []e2b.SandboxMetric{combineSamples(fresh, len(series))}
	}
	step := int64(metricsSampleInterval / time.Second)
	buckets := map[int64][]e2b.SandboxMetric{}
	for i, points := range series {
		for _, p := range points {
			key := p.TimestampUnix - p.TimestampUnix%step
			group := buckets[key]
			if group == nil {
				group = make([]e2b.SandboxMetric, len(series))
				buckets[key] = group
			}
			group[i] = p
		}
	}
	keys := make([]int64, 0, len(buckets))
	for k := range buckets {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	out := make([]e2b.SandboxMetric, 0, len(keys))
	for _, k := range keys {
		var present []e2b.SandboxMetric
		for _, p := range buckets[k] {
			if p.TimestampUnix != 0 {
				present = append(present, p)
			}
		}
		out = append(out, combineSamples(present, len(series)))
	}
	return out
}

// combineSamples adds up the samples present of a sandbox with podCount Pods
// into one: counts and bytes add up, CPU percent is weighted by CPU count,
// GPUs are renumbered in Pod order, and the time is the newest sample's.
func combineSamples(present []e2b.SandboxMetric, podCount int) e2b.SandboxMetric {
	out := e2b.SandboxMetric{PodCount: podCount, PodsReported: len(present)}
	weighted := 0.0
	for _, p := range present {
		if p.TimestampUnix > out.TimestampUnix {
			out.TimestampUnix, out.Timestamp = p.TimestampUnix, p.Timestamp
		}
		out.CPUCount += p.CPUCount
		weighted += p.CPUUsedPct * float64(p.CPUCount)
		out.MemUsed += p.MemUsed
		out.MemTotal += p.MemTotal
		out.MemCache += p.MemCache
		out.DiskUsed += p.DiskUsed
		out.DiskTotal += p.DiskTotal
		for _, g := range p.GPUs {
			g.Index = len(out.GPUs)
			out.GPUs = append(out.GPUs, g)
		}
	}
	if out.CPUCount > 0 {
		out.CPUUsedPct = math.Round(weighted/float64(out.CPUCount)*100) / 100
	}
	return out
}

// decodeEnvdMetrics decodes an envd metrics answer. 404, and the 403 an envd of
// an earlier release gives a sealed token, are an envd without the endpoint.
func decodeEnvdMetrics(resp *http.Response) ([]e2b.SandboxMetric, error) {
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusForbidden {
		return []e2b.SandboxMetric{}, nil
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: envd answered %d", e2b.ErrMetricsUnavailable, resp.StatusCode)
	}
	var points []e2b.SandboxMetric
	if err := json.NewDecoder(resp.Body).Decode(&points); err != nil {
		return nil, fmt.Errorf("%w: %v", e2b.ErrMetricsUnavailable, err)
	}
	return points, nil
}

// sandboxUsage is the newest sample of one local sandbox.
type sandboxUsage struct {
	sandbox LocalSandbox
	point   e2b.SandboxMetric
}

var (
	usageLabels       = []string{"sandbox_id", "namespace", "pod", "user_id"}
	usageGPULabels    = []string{"sandbox_id", "namespace", "pod", "user_id", "gpu"}
	descCPUUsedPct    = prometheus.NewDesc("sandbox_cpu_used_percent", "CPU used by the sandbox container, as a percent of its CPU limit rounded up to whole CPUs.", usageLabels, nil)
	descCPUCount      = prometheus.NewDesc("sandbox_cpu_count", "CPU limit of the sandbox container, rounded up.", usageLabels, nil)
	descMemUsed       = prometheus.NewDesc("sandbox_memory_used_bytes", "Working set memory of the sandbox container.", usageLabels, nil)
	descMemTotal      = prometheus.NewDesc("sandbox_memory_limit_bytes", "Memory limit of the sandbox container.", usageLabels, nil)
	descDiskUsed      = prometheus.NewDesc("sandbox_disk_used_bytes", "Used bytes of the filesystem holding the sandbox workspace.", usageLabels, nil)
	descGPUBusy       = prometheus.NewDesc("sandbox_gpu_busy_percent", "Busy percent of one sandbox GPU.", usageGPULabels, nil)
	descGPUVRAMUsed   = prometheus.NewDesc("sandbox_gpu_vram_used_bytes", "VRAM used on one sandbox GPU.", usageGPULabels, nil)
	descGPUVRAMTotal  = prometheus.NewDesc("sandbox_gpu_vram_total_bytes", "VRAM of one sandbox GPU.", usageGPULabels, nil)
	descUsageFailures = prometheus.NewDesc("sandbox_usage_read_failures", "Local sandboxes whose usage could not be read in the last collection.", nil, nil)
	descListFailed    = prometheus.NewDesc("sandbox_usage_list_failed", "1 when the last collection could not list the local sandboxes, else 0.", nil, nil)
)

// usageCollector exports the newest sample of each local sandbox Pod. Series
// of a Pod that is gone disappear with it.
type usageCollector struct {
	mu         sync.Mutex
	server     *Server
	list       LocalSandboxLister
	cached     []sandboxUsage
	failures   int
	listFailed bool
	at         time.Time
}

// localUsage is registered once; WithLocalSandboxes points it at a Router.
var localUsage = &usageCollector{}

func init() {
	prometheus.MustRegister(localUsage)
}

// WithLocalSandboxes exports the usage of the sandboxes list returns on /metrics.
func (s *Server) WithLocalSandboxes(list LocalSandboxLister) *Server {
	localUsage.mu.Lock()
	defer localUsage.mu.Unlock()
	localUsage.server, localUsage.list = s, list
	localUsage.cached, localUsage.failures, localUsage.listFailed, localUsage.at = nil, 0, false, time.Time{}
	return s
}

// Describe sends no descriptors: the collector is unchecked.
func (c *usageCollector) Describe(chan<- *prometheus.Desc) {}

// Collect sends the usage of the local sandboxes, collected at most once per usageCacheTTL.
func (c *usageCollector) Collect(ch chan<- prometheus.Metric) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.server == nil || c.list == nil {
		return
	}
	if time.Since(c.at) >= usageCacheTTL {
		c.cached, c.failures, c.listFailed = c.server.collectUsage(c.list)
		c.at = time.Now()
	}
	for _, u := range c.cached {
		l := []string{u.sandbox.ID, u.sandbox.Namespace, u.sandbox.Pod, u.sandbox.UserID}
		p := u.point
		ch <- prometheus.MustNewConstMetric(descCPUUsedPct, prometheus.GaugeValue, p.CPUUsedPct, l...)
		ch <- prometheus.MustNewConstMetric(descCPUCount, prometheus.GaugeValue, float64(p.CPUCount), l...)
		ch <- prometheus.MustNewConstMetric(descMemUsed, prometheus.GaugeValue, float64(p.MemUsed), l...)
		ch <- prometheus.MustNewConstMetric(descMemTotal, prometheus.GaugeValue, float64(p.MemTotal), l...)
		ch <- prometheus.MustNewConstMetric(descDiskUsed, prometheus.GaugeValue, float64(p.DiskUsed), l...)
		for _, g := range p.GPUs {
			gl := append(append([]string(nil), l...), strconv.Itoa(g.Index))
			ch <- prometheus.MustNewConstMetric(descGPUBusy, prometheus.GaugeValue, g.BusyPct, gl...)
			ch <- prometheus.MustNewConstMetric(descGPUVRAMUsed, prometheus.GaugeValue, float64(g.VRAMUsed), gl...)
			ch <- prometheus.MustNewConstMetric(descGPUVRAMTotal, prometheus.GaugeValue, float64(g.VRAMTotal), gl...)
		}
	}
	ch <- prometheus.MustNewConstMetric(descUsageFailures, prometheus.GaugeValue, float64(c.failures))
	listFailed := 0.0
	if c.listFailed {
		listFailed = 1
	}
	ch <- prometheus.MustNewConstMetric(descListFailed, prometheus.GaugeValue, listFailed)
}

// collectUsage reads the newest sample of every local sandbox, counts the
// sandboxes that could not be read and reports whether listing failed.
func (s *Server) collectUsage(list LocalSandboxLister) ([]sandboxUsage, int, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), usageCollectTimeout)
	defer cancel()
	sandboxes, err := list(ctx)
	if err != nil {
		log.Warn("sandbox usage: listing local sandboxes failed", "error", err)
		return nil, 0, true
	}
	var (
		mu       sync.Mutex
		out      []sandboxUsage
		failures int
		wg       sync.WaitGroup
		slots    = make(chan struct{}, usageFetchConcurrency)
	)
	for _, sb := range sandboxes {
		if sb.ID == "" || sb.PodIP == "" {
			continue
		}
		wg.Add(1)
		slots <- struct{}{}
		go func(sb LocalSandbox) {
			defer func() { <-slots; wg.Done() }()
			point, ok, err := s.latestUsage(ctx, sb)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err != nil:
				failures++
			case ok:
				out = append(out, sandboxUsage{sandbox: sb, point: point})
			}
		}(sb)
	}
	wg.Wait()
	return out, failures, false
}

// latestUsage reads the newest sample of sb from its envd Pod. ok is false
// when envd has no sample yet or no metrics endpoint.
func (s *Server) latestUsage(ctx context.Context, sb LocalSandbox) (e2b.SandboxMetric, bool, error) {
	if s.jwt == nil {
		return e2b.SandboxMetric{}, false, errors.New("sandbox authentication unavailable")
	}
	token, err := s.jwt.GenerateScopedToken(sb.ID, metricsReadPolicy)
	if err != nil {
		return e2b.SandboxMetric{}, false, err
	}
	port := sb.Port
	if port == 0 {
		port = 8080
	}
	ctx, cancel := context.WithTimeout(ctx, usageFetchTimeout)
	defer cancel()
	target := "http://" + net.JoinHostPort(sb.PodIP, strconv.Itoa(port)) + envdMetricsPath + "?latest=true"
	resp, err := envdDo(ctx, target, token, sb.ID)
	if err != nil {
		return e2b.SandboxMetric{}, false, err
	}
	defer resp.Body.Close()
	points, err := decodeEnvdMetrics(resp)
	if err != nil || len(points) == 0 {
		return e2b.SandboxMetric{}, false, err
	}
	return points[len(points)-1], true, nil
}
