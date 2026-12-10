// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

const (
	envdMetricsPath     = "/api/metrics"
	metricsQueryTimeout = 10 * time.Second
	// usageCacheTTL is how long one collection of local sandbox usage is served.
	usageCacheTTL = 15 * time.Second
	// usageCollectTimeout bounds one collection, under the Prometheus scrape timeout.
	usageCollectTimeout = 8 * time.Second
	// usageFetchTimeout bounds the read of one sandbox.
	usageFetchTimeout = 3 * time.Second
	// usageFetchConcurrency is the number of sandboxes read at once.
	usageFetchConcurrency = 16
)

// LocalSandbox is a running sandbox whose envd Pod is in this cluster.
type LocalSandbox struct {
	ID        string
	Namespace string
	PodIP     string
	Port      int
	UserID    string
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

// readEnvdMetrics sends GET /api/metrics?rawQuery to the sandbox's envd.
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
	resp, err := s.envdGet(ctx, sandboxID, cluster, namespace, metricsReadPolicy, envdMetricsPath, rawQuery)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", e2b.ErrMetricsUnavailable, err)
	}
	defer resp.Body.Close()
	return decodeEnvdMetrics(resp)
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
	usageLabels       = []string{"sandbox_id", "namespace", "user_id"}
	usageGPULabels    = []string{"sandbox_id", "namespace", "user_id", "gpu"}
	descCPUUsedPct    = prometheus.NewDesc("sandbox_cpu_used_percent", "CPU used by the sandbox container, as a percent of its CPU limit.", usageLabels, nil)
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

// usageCollector exports the newest sample of each local sandbox. Series of a
// sandbox that is gone disappear with it.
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
		l := []string{u.sandbox.ID, u.sandbox.Namespace, u.sandbox.UserID}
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
