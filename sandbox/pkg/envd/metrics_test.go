// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	e2bapi "sigs.k8s.io/agent-sandbox/pkg/e2b"
)

// writeFiles writes each path relative to root with its content.
func writeFiles(t *testing.T, root string, files map[string]string) {
	t.Helper()
	for name, content := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

// testSource returns a metricsSource over empty directories under a temp root.
func testSource(t *testing.T) (metricsSource, string) {
	t.Helper()
	root := t.TempDir()
	src := metricsSource{
		cgroupRoot: filepath.Join(root, "cgroup"),
		drmRoot:    filepath.Join(root, "drm"),
		devDRI:     filepath.Join(root, "dri"),
		meminfo:    filepath.Join(root, "meminfo"),
		workspace:  root,
	}
	writeFiles(t, root, map[string]string{"meminfo": "MemTotal:       8 kB\nMemAvailable:   3 kB\nCached:         2 kB\n"})
	return src, root
}

// sampleTwice primes the sampler at t0, sets the CPU counter file to usage and
// samples again 5 seconds later, returning the one stored sample.
func sampleTwice(t *testing.T, m *metricsSampler, cpuFile, usage string) e2bapi.SandboxMetric {
	t.Helper()
	t0 := time.Unix(1000, 0)
	m.now = func() time.Time { return t0 }
	m.sample()
	if err := os.WriteFile(cpuFile, []byte(usage), 0o644); err != nil {
		t.Fatal(err)
	}
	m.now = func() time.Time { return t0.Add(metricsInterval) }
	m.sample()
	got := m.samples(0, 0, false)
	if len(got) != 1 {
		t.Fatalf("samples = %+v, want one after priming", got)
	}
	return got[0]
}

// TestMetricsSamplerCgroupV2 checks CPU, working set memory, cache and limit
// read from a unified cgroup.
func TestMetricsSamplerCgroupV2(t *testing.T) {
	src, root := testSource(t)
	writeFiles(t, root, map[string]string{
		"cgroup/cgroup.controllers": "cpu memory",
		"cgroup/cpu.stat":           "usage_usec 1000000\nuser_usec 1\n",
		"cgroup/cpu.max":            "150000 100000",
		"cgroup/memory.current":     "1000",
		"cgroup/memory.stat":        "anon 1\nfile 300\ninactive_file 200\n",
		"cgroup/memory.max":         "4096",
	})
	p := sampleTwice(t, newMetricsSampler(src), filepath.Join(src.cgroupRoot, "cpu.stat"), "usage_usec 2000000\n")
	if p.TimestampUnix != 1005 || p.CPUCount != 2 || p.CPUUsedPct != 10 ||
		p.MemUsed != 800 || p.MemTotal != 4096 || p.MemCache != 300 || p.DiskTotal <= 0 {
		t.Fatalf("sample = %+v", p)
	}

	writeFiles(t, root, map[string]string{"cgroup/memory.max": "max", "cgroup/cpu.max": "max 100000"})
	if _, total, _ := src.memory(); total != 8*1024 {
		t.Fatalf("unlimited memory total = %d, want the node's", total)
	}
	if got := src.cpuCount(); got != runtime.NumCPU() {
		t.Fatalf("unlimited cpu count = %d, want %d", got, runtime.NumCPU())
	}
}

// TestMetricsSamplerCgroupV1 checks the cgroup v1 counters and an unlimited
// memory limit reported as the node's memory.
func TestMetricsSamplerCgroupV1(t *testing.T) {
	src, root := testSource(t)
	writeFiles(t, root, map[string]string{
		"cgroup/cpuacct/cpuacct.usage":        "1000000000",
		"cgroup/cpu/cpu.cfs_quota_us":         "400000",
		"cgroup/cpu/cpu.cfs_period_us":        "100000",
		"cgroup/memory/memory.usage_in_bytes": "5000",
		"cgroup/memory/memory.stat":           "total_cache 700\ntotal_inactive_file 1000\n",
		"cgroup/memory/memory.limit_in_bytes": "9223372036854771712",
	})
	p := sampleTwice(t, newMetricsSampler(src), filepath.Join(src.cgroupRoot, "cpuacct", "cpuacct.usage"), "11000000000")
	if p.CPUCount != 4 || p.CPUUsedPct != 50 || p.MemUsed != 4000 || p.MemTotal != 8*1024 || p.MemCache != 700 {
		t.Fatalf("sample = %+v", p)
	}
}

// TestMetricsMemoryWithoutCgroup checks the node memory fallback.
func TestMetricsMemoryWithoutCgroup(t *testing.T) {
	src, _ := testSource(t)
	used, total, cache := src.memory()
	if used != 5*1024 || total != 8*1024 || cache != 2*1024 {
		t.Fatalf("memory = %d/%d cache %d", used, total, cache)
	}
}

// TestMetricsGPUs checks that each readable render node is one GPU.
func TestMetricsGPUs(t *testing.T) {
	src, root := testSource(t)
	writeFiles(t, root, map[string]string{
		"dri/card0":                                 "",
		"dri/renderD128":                            "",
		"dri/renderD129":                            "",
		"drm/renderD128/device/gpu_busy_percent":    "40",
		"drm/renderD128/device/mem_info_vram_used":  "10",
		"drm/renderD128/device/mem_info_vram_total": "100",
	})
	got := src.gpus()
	if len(got) != 1 || got[0].Index != 0 || got[0].BusyPct != 40 || got[0].VRAMUsed != 10 || got[0].VRAMTotal != 100 {
		t.Fatalf("gpus = %+v", got)
	}
}

// TestMetricsSamplesWindow checks that the ring keeps the newest samples in
// order once full and that start, end and latest filter them.
func TestMetricsSamplesWindow(t *testing.T) {
	src, root := testSource(t)
	writeFiles(t, root, map[string]string{"cgroup/cgroup.controllers": "", "cgroup/cpu.stat": "usage_usec 1\n"})
	m := newMetricsSampler(src)
	at := int64(0)
	m.now = func() time.Time { return time.Unix(at, 0) }
	for i := 0; i <= metricsCapacity+3; i++ {
		at = int64(i) * 5
		m.sample()
	}
	all := m.samples(0, 0, false)
	if len(all) != metricsCapacity || all[0].TimestampUnix != 20 || all[len(all)-1].TimestampUnix != int64(metricsCapacity+3)*5 {
		t.Fatalf("ring = %d samples from %d to %d", len(all), all[0].TimestampUnix, all[len(all)-1].TimestampUnix)
	}
	for i := 1; i < len(all); i++ {
		if all[i].TimestampUnix <= all[i-1].TimestampUnix {
			t.Fatalf("samples out of order at %d", i)
		}
	}
	if got := m.samples(100, 110, false); len(got) != 3 || got[0].TimestampUnix != 100 || got[2].TimestampUnix != 110 {
		t.Fatalf("window = %+v", got)
	}
	if got := m.samples(100, 110, true); len(got) != 1 || got[0].TimestampUnix != 110 {
		t.Fatalf("latest in window = %+v", got)
	}
}

// TestHandleMetrics checks the query validation and the answer of the route.
func TestHandleMetrics(t *testing.T) {
	src, _ := testSource(t)
	s := &Server{metrics: newMetricsSampler(src)}
	s.metrics.ring[0] = e2bapi.SandboxMetric{TimestampUnix: 7, CPUCount: 1}
	s.metrics.next = 1
	for _, tc := range []struct {
		method, query string
		want          int
	}{
		{http.MethodGet, "", http.StatusOK},
		{http.MethodGet, "?start=x", http.StatusBadRequest},
		{http.MethodGet, "?end=-1", http.StatusBadRequest},
		{http.MethodPost, "", http.StatusMethodNotAllowed},
	} {
		w := httptest.NewRecorder()
		s.handleMetrics(w, httptest.NewRequest(tc.method, metricsPath+tc.query, nil))
		if w.Code != tc.want {
			t.Errorf("%s %q status=%d want %d", tc.method, tc.query, w.Code, tc.want)
		}
	}
	w := httptest.NewRecorder()
	s.handleMetrics(w, httptest.NewRequest(http.MethodGet, metricsPath+"?latest=true", nil))
	var got []e2bapi.SandboxMetric
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || len(got) != 1 || got[0].TimestampUnix != 7 {
		t.Fatalf("answer = %s", w.Body.String())
	}
	w = httptest.NewRecorder()
	(&Server{}).handleMetrics(w, httptest.NewRequest(http.MethodGet, metricsPath, nil))
	if w.Code != http.StatusOK || w.Body.String() == "" {
		t.Fatalf("nil sampler answer = %d %q", w.Code, w.Body.String())
	}
}
