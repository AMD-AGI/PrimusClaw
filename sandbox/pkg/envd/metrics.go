// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"bufio"
	"context"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	e2bapi "sigs.k8s.io/agent-sandbox/pkg/e2b"
)

const (
	// metricsPath is the route of the resource samples.
	metricsPath = "/api/metrics"
	// metricsInterval is the time between two resource samples.
	metricsInterval = 5 * time.Second
	// metricsCapacity is the number of samples kept: one hour at metricsInterval.
	metricsCapacity = 720
	// unlimitedMemory is the cgroup v1 limit value above which memory is unbounded.
	unlimitedMemory = int64(1) << 60
	// activeCPUCores is the CPU use, in cores, above which a sample is active.
	activeCPUCores = 0.1
	// activeGPUBusyPct is the busy percent of any GPU above which a sample is active.
	activeGPUBusyPct = 5
	// activeNetBytesPerSec is the network rate above which a sample is active.
	activeNetBytesPerSec = 50 * 1024
)

// metricsSource holds the filesystem roots the sampler reads.
type metricsSource struct {
	cgroupRoot string
	drmRoot    string
	devDRI     string
	meminfo    string
	netDev     string
	workspace  string
}

// defaultMetricsSource reads the container's own cgroup, GPUs and workspace.
func defaultMetricsSource(workspace string) metricsSource {
	return metricsSource{
		cgroupRoot: "/sys/fs/cgroup",
		drmRoot:    "/sys/class/drm",
		devDRI:     "/dev/dri",
		meminfo:    "/proc/meminfo",
		netDev:     "/proc/net/dev",
		workspace:  workspace,
	}
}

// cpuReading is a cumulative CPU usage counter and the time it was read.
type cpuReading struct {
	usage time.Duration
	at    time.Time
}

// netReading is a cumulative network byte counter and the time it was read.
type netReading struct {
	bytes int64
	at    time.Time
}

// metricsSampler samples container resource usage and keeps the recent samples.
type metricsSampler struct {
	src        metricsSource
	now        func() time.Time
	mu         sync.Mutex
	ring       []e2bapi.SandboxMetric
	next       int
	full       bool
	last       *cpuReading
	lastNet    *netReading
	lastActive time.Time
}

// newMetricsSampler returns a sampler over src with an empty history.
func newMetricsSampler(src metricsSource) *metricsSampler {
	return &metricsSampler{src: src, now: time.Now, ring: make([]e2bapi.SandboxMetric, metricsCapacity)}
}

// run samples every metricsInterval until ctx is done.
func (m *metricsSampler) run(ctx context.Context) {
	m.sample()
	t := time.NewTicker(metricsInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			m.sample()
		}
	}
}

// sample reads one sample and stores it. The first call only primes the CPU counter.
func (m *metricsSampler) sample() {
	now := m.now()
	cpuCount := m.src.cpuCount()
	usage, cpuOK := m.src.cpuUsage()
	netBytes, netOK := m.src.netBytes()
	m.mu.Lock()
	prev, prevNet := m.last, m.lastNet
	m.last, m.lastNet = nil, nil
	if cpuOK {
		m.last = &cpuReading{usage: usage, at: now}
	}
	if netOK {
		m.lastNet = &netReading{bytes: netBytes, at: now}
	}
	m.mu.Unlock()
	if netOK && prevNet != nil {
		if elapsed := now.Sub(prevNet.at).Seconds(); elapsed > 0 && float64(netBytes-prevNet.bytes)/elapsed > activeNetBytesPerSec {
			m.markActive(now)
		}
	}
	if prev == nil || !cpuOK {
		return
	}
	pct := 0.0
	if elapsed := now.Sub(prev.at); elapsed > 0 && cpuCount > 0 && usage >= prev.usage {
		cores := float64(usage-prev.usage) / float64(elapsed)
		if cores > activeCPUCores {
			m.markActive(now)
		}
		pct = cores / float64(cpuCount) * 100
		pct = math.Min(math.Round(pct*100)/100, 100)
	}
	gpus := m.src.gpus()
	for _, g := range gpus {
		if g.BusyPct > activeGPUBusyPct {
			m.markActive(now)
		}
	}
	memUsed, memTotal, memCache := m.src.memory()
	diskUsed, diskTotal := diskUsage(m.src.workspace)
	point := e2bapi.SandboxMetric{
		Timestamp:     now.UTC().Format(time.RFC3339),
		TimestampUnix: now.Unix(),
		CPUCount:      cpuCount,
		CPUUsedPct:    pct,
		MemUsed:       memUsed,
		MemTotal:      memTotal,
		MemCache:      memCache,
		DiskUsed:      diskUsed,
		DiskTotal:     diskTotal,
		GPUs:          gpus,
	}
	m.mu.Lock()
	m.ring[m.next] = point
	m.next = (m.next + 1) % len(m.ring)
	if m.next == 0 {
		m.full = true
	}
	m.mu.Unlock()
}

// markActive records at as the time of the last active sample.
func (m *metricsSampler) markActive(at time.Time) {
	m.mu.Lock()
	m.lastActive = at
	m.mu.Unlock()
}

// lastActiveAt returns the time of the last active sample, zero when none.
func (m *metricsSampler) lastActiveAt() time.Time {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.lastActive
}

// samples returns the stored samples whose time is within [start, end], oldest
// first. A zero bound is open. latest keeps only the newest match.
func (m *metricsSampler) samples(start, end int64, latest bool) []e2bapi.SandboxMetric {
	m.mu.Lock()
	defer m.mu.Unlock()
	ordered := m.ring[:m.next]
	if m.full {
		ordered = append(append([]e2bapi.SandboxMetric(nil), m.ring[m.next:]...), m.ring[:m.next]...)
	}
	out := []e2bapi.SandboxMetric{}
	for _, p := range ordered {
		if (start > 0 && p.TimestampUnix < start) || (end > 0 && p.TimestampUnix > end) {
			continue
		}
		out = append(out, p)
	}
	if latest && len(out) > 1 {
		out = out[len(out)-1:]
	}
	return out
}

// handleMetrics handles GET /api/metrics?start=&end=&latest=.
// start and end are Unix seconds; latest=true returns only the newest sample.
func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		httpError(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	q := r.URL.Query()
	start, err := parseUnixParam(q.Get("start"))
	if err != nil {
		httpError(w, "start must be Unix seconds", http.StatusBadRequest)
		return
	}
	end, err := parseUnixParam(q.Get("end"))
	if err != nil {
		httpError(w, "end must be Unix seconds", http.StatusBadRequest)
		return
	}
	if s.metrics == nil {
		writeJSON(w, http.StatusOK, []e2bapi.SandboxMetric{})
		return
	}
	writeJSON(w, http.StatusOK, s.metrics.samples(start, end, q.Get("latest") == "true"))
}

// parseUnixParam parses an optional non-negative Unix seconds value.
func parseUnixParam(v string) (int64, error) {
	if v == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 0 {
		return 0, strconv.ErrSyntax
	}
	return n, nil
}

// cgroupV2 reports whether the cgroup root is a unified (v2) hierarchy.
func (src metricsSource) cgroupV2() bool {
	_, err := os.Stat(filepath.Join(src.cgroupRoot, "cgroup.controllers"))
	return err == nil
}

// cpuUsage returns the container's cumulative CPU time.
func (src metricsSource) cpuUsage() (time.Duration, bool) {
	if src.cgroupV2() {
		v, ok := readKeyed(filepath.Join(src.cgroupRoot, "cpu.stat"), "usage_usec")
		return time.Duration(v) * time.Microsecond, ok
	}
	v, ok := readInt(filepath.Join(src.cgroupRoot, "cpuacct", "cpuacct.usage"))
	return time.Duration(v), ok
}

// cpuCount returns the container's CPU limit rounded up, or the visible CPUs
// when the container has no quota.
func (src metricsSource) cpuCount() int {
	quota, period := int64(-1), int64(0)
	if src.cgroupV2() {
		if f := strings.Fields(readString(filepath.Join(src.cgroupRoot, "cpu.max"))); len(f) == 2 && f[0] != "max" {
			quota, _ = strconv.ParseInt(f[0], 10, 64)
			period, _ = strconv.ParseInt(f[1], 10, 64)
		}
	} else {
		quota, _ = readInt(filepath.Join(src.cgroupRoot, "cpu", "cpu.cfs_quota_us"))
		period, _ = readInt(filepath.Join(src.cgroupRoot, "cpu", "cpu.cfs_period_us"))
	}
	if quota > 0 && period > 0 {
		return int(math.Ceil(float64(quota) / float64(period)))
	}
	return runtime.NumCPU()
}

// memory returns the working set (usage minus inactive file cache), the
// memory limit, or the node memory when the container has no limit, and the
// page cache. Without a cgroup usage file, the node's memory is reported.
func (src metricsSource) memory() (used, total, cache int64) {
	var ok bool
	if src.cgroupV2() {
		stat := filepath.Join(src.cgroupRoot, "memory.stat")
		used, ok = readInt(filepath.Join(src.cgroupRoot, "memory.current"))
		inactive, _ := readKeyed(stat, "inactive_file")
		used -= inactive
		cache, _ = readKeyed(stat, "file")
		total, _ = readInt(filepath.Join(src.cgroupRoot, "memory.max"))
	} else {
		dir := filepath.Join(src.cgroupRoot, "memory")
		stat := filepath.Join(dir, "memory.stat")
		used, ok = readInt(filepath.Join(dir, "memory.usage_in_bytes"))
		inactive, _ := readKeyed(stat, "total_inactive_file")
		used -= inactive
		cache, _ = readKeyed(stat, "total_cache")
		total, _ = readInt(filepath.Join(dir, "memory.limit_in_bytes"))
	}
	if used < 0 {
		used = 0
	}
	if total <= 0 || total >= unlimitedMemory {
		if kb, found := readKeyed(src.meminfo, "MemTotal:"); found {
			total = kb * 1024
		}
	}
	if !ok {
		if kb, found := readKeyed(src.meminfo, "MemAvailable:"); found {
			used = max(total-kb*1024, 0)
		}
		if kb, found := readKeyed(src.meminfo, "Cached:"); found {
			cache = kb * 1024
		}
	}
	return used, total, cache
}

// gpus returns the usage of each GPU render node visible in the container.
func (src metricsSource) gpus() []e2bapi.GPUMetric {
	entries, err := os.ReadDir(src.devDRI)
	if err != nil {
		return nil
	}
	var names []string
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "renderD") {
			names = append(names, e.Name())
		}
	}
	sort.Strings(names)
	var out []e2bapi.GPUMetric
	for i, name := range names {
		dev := filepath.Join(src.drmRoot, name, "device")
		busy, ok := readInt(filepath.Join(dev, "gpu_busy_percent"))
		if !ok {
			continue
		}
		used, _ := readInt(filepath.Join(dev, "mem_info_vram_used"))
		total, _ := readInt(filepath.Join(dev, "mem_info_vram_total"))
		out = append(out, e2bapi.GPUMetric{Index: i, BusyPct: float64(busy), VRAMUsed: used, VRAMTotal: total})
	}
	return out
}

// netBytes returns the bytes received and sent on every interface but loopback.
func (src metricsSource) netBytes() (int64, bool) {
	f, err := os.Open(src.netDev)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	var total int64
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		name, counters, found := strings.Cut(sc.Text(), ":")
		if !found || strings.TrimSpace(name) == "lo" {
			continue
		}
		fields := strings.Fields(counters)
		if len(fields) < 9 {
			continue
		}
		rx, rxErr := strconv.ParseInt(fields[0], 10, 64)
		tx, txErr := strconv.ParseInt(fields[8], 10, 64)
		if rxErr != nil || txErr != nil {
			continue
		}
		total += rx + tx
	}
	return total, true
}

// readString returns the trimmed content of path, or "" when it cannot be read.
func readString(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// readInt parses path as one integer. "max" and unreadable files are not ok.
func readInt(path string) (int64, bool) {
	n, err := strconv.ParseInt(readString(path), 10, 64)
	return n, err == nil
}

// readKeyed returns the integer after key in a "key value" per line file.
func readKeyed(path, key string) (int64, bool) {
	f, err := os.Open(path)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) >= 2 && fields[0] == key {
			n, err := strconv.ParseInt(fields[1], 10, 64)
			return n, err == nil
		}
	}
	return 0, false
}
