// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	"github.com/prometheus/client_golang/prometheus"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// TestSealedHopReachesMetrics checks a sealed hop reads envd metrics and
// nothing else outside its file roots.
func TestSealedHopReachesMetrics(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		method, path string
		want         bool
	}{
		{http.MethodGet, envdMetricsPath, true},
		{http.MethodPost, envdMetricsPath, false},
		{http.MethodGet, "/api/execute", false},
	} {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest(tc.method, tc.path, nil)
		ref := runtimev1alpha1.GrantSandboxRef{Sealed: true}
		if got := hopSealedAllows(c, tc.path, ref); got != tc.want {
			t.Errorf("%s %s allowed=%v want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

// TestDecodeEnvdMetricsEarlierEnvd checks that an envd without the metrics
// endpoint, or one that refuses a sealed token on it, is an empty series.
func TestDecodeEnvdMetricsEarlierEnvd(t *testing.T) {
	for _, status := range []int{http.StatusNotFound, http.StatusForbidden} {
		resp := &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(`{"error":"x"}`))}
		points, err := decodeEnvdMetrics(resp)
		if err != nil || points == nil || len(points) != 0 {
			t.Errorf("status %d: points=%v err=%v, want empty series", status, points, err)
		}
	}
	resp := &http.Response{StatusCode: http.StatusBadGateway, Body: io.NopCloser(strings.NewReader(""))}
	if _, err := decodeEnvdMetrics(resp); err == nil {
		t.Error("status 502: want an error")
	}
}

// TestMergeMetricsAcrossPods checks that the samples of a multi-node sandbox
// add up per sample interval, that an interval keeps the Pods with a sample in
// it, and that each merged sample counts the Pods it adds up.
func TestMergeMetricsAcrossPods(t *testing.T) {
	gpu := func(i int) []e2b.GPUMetric { return []e2b.GPUMetric{{Index: 0, BusyPct: float64(i)}} }
	master := []e2b.SandboxMetric{
		{TimestampUnix: 101, CPUCount: 4, CPUUsedPct: 50, MemUsed: 10, MemTotal: 100, GPUs: gpu(1)},
		{TimestampUnix: 106, CPUCount: 4, CPUUsedPct: 100, MemUsed: 20, MemTotal: 100, GPUs: gpu(2)},
	}
	worker := []e2b.SandboxMetric{
		{TimestampUnix: 103, CPUCount: 12, CPUUsedPct: 10, MemUsed: 5, MemTotal: 300, GPUs: gpu(3)},
		{TimestampUnix: 113, CPUCount: 12, CPUUsedPct: 20, MemUsed: 6, MemTotal: 300, GPUs: gpu(4)},
	}
	got := mergeMetrics([][]e2b.SandboxMetric{master, worker, nil}, false)
	if len(got) != 3 {
		t.Fatalf("merged = %+v, want the 100, 105 and 110 intervals", got)
	}
	p := got[0]
	if p.TimestampUnix != 103 || p.CPUCount != 16 || p.CPUUsedPct != 20 || p.MemUsed != 15 || p.MemTotal != 400 ||
		p.PodCount != 3 || p.PodsReported != 2 {
		t.Fatalf("merged sample = %+v", p)
	}
	if len(p.GPUs) != 2 || p.GPUs[0].Index != 0 || p.GPUs[1].Index != 1 || p.GPUs[1].BusyPct != 3 {
		t.Fatalf("merged GPUs = %+v", p.GPUs)
	}
	if got[1].TimestampUnix != 106 || got[1].CPUCount != 4 || got[1].PodsReported != 1 ||
		got[2].TimestampUnix != 113 || got[2].CPUCount != 12 || got[2].PodsReported != 1 || got[2].PodCount != 3 {
		t.Fatalf("partial intervals = %+v", got[1:])
	}

	newest := mergeMetrics([][]e2b.SandboxMetric{master, worker}, true)
	if len(newest) != 1 || newest[0].TimestampUnix != 113 || newest[0].CPUCount != 16 || newest[0].PodsReported != 2 {
		t.Fatalf("latest = %+v", newest)
	}
	stale := []e2b.SandboxMetric{{TimestampUnix: 90, CPUCount: 64}}
	newest = mergeMetrics([][]e2b.SandboxMetric{master, worker, stale}, true)
	if len(newest) != 1 || newest[0].CPUCount != 16 || newest[0].PodCount != 3 || newest[0].PodsReported != 2 {
		t.Fatalf("latest with a stale Pod = %+v", newest)
	}

	half := mergeMetrics([][]e2b.SandboxMetric{master, nil}, false)
	if len(half) != 2 || half[0].PodCount != 2 || half[0].PodsReported != 1 {
		t.Fatalf("one of two Pods = %+v", half)
	}
	if one := mergeMetrics([][]e2b.SandboxMetric{master}, false); len(one) != 2 || one[0].PodCount != 0 {
		t.Fatalf("one Pod = %+v, want its series unchanged", one)
	}
}

// metricsEnvd serves GET /api/metrics?latest=true to sealed tokens of jm with
// one sample of cpus CPUs, after delay, or answers status when it is not 0.
func metricsEnvd(t *testing.T, jm *JWTManager, name string, cpus, status int, delay time.Duration) EnvDPod {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(delay):
		case <-r.Context().Done():
			return
		}
		parsed, err := jwt.Parse(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), func(*jwt.Token) (any, error) {
			return jm.PublicKey(), nil
		})
		var claims jwt.MapClaims
		if err == nil {
			claims, _ = parsed.Claims.(jwt.MapClaims)
		}
		if err != nil || claims["sealed"] != true || r.URL.Path != envdMetricsPath || r.URL.Query().Get("latest") != "true" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		_ = json.NewEncoder(w).Encode([]e2b.SandboxMetric{{TimestampUnix: 100, CPUCount: cpus, GPUs: []e2b.GPUMetric{{Index: 0}}}})
	}))
	t.Cleanup(srv.Close)
	host, port, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	p, _ := strconv.Atoi(port)
	return EnvDPod{Name: name, IP: host, Port: p}
}

// metricsServer returns a Server whose sandbox sbx-1 in namespace ws has pods.
func metricsServer(t *testing.T, jm *JWTManager, pods ...EnvDPod) *Server {
	t.Helper()
	s := &Server{jwt: jm, store: store.NewMemoryStore()}
	s.WithEnvDPods(func(_ context.Context, ns, id string) ([]EnvDPod, error) {
		if ns != "ws" || id != "sbx-1" {
			t.Errorf("envdPods(%q, %q)", ns, id)
		}
		return pods, nil
	})
	return s
}

// TestLocalMetricsReadsEveryPod checks that a sandbox read in this cluster
// covers every envd Pod with a sealed token and tags GPUs with their Pod.
func TestLocalMetricsReadsEveryPod(t *testing.T) {
	jm := mustJWT(t)
	s := metricsServer(t, jm, metricsEnvd(t, jm, "pod-a", 4, 0, 0), metricsEnvd(t, jm, "pod-b", 8, 0, 0))
	got, err := s.localMetrics(context.Background(), "ws", "sbx-1", "latest=true")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].CPUCount != 12 || got[0].PodCount != 2 || got[0].PodsReported != 2 ||
		len(got[0].GPUs) != 2 || got[0].GPUs[0].Pod != "pod-a" || got[0].GPUs[1].Pod != "pod-b" {
		t.Fatalf("localMetrics = %+v", got)
	}
}

// TestLocalMetricsSkipsUnreadablePods checks that a failing, hung or earlier
// envd Pod leaves the other Pods' samples readable within the per-Pod timeout,
// and that the read fails only when no Pod can be read.
func TestLocalMetricsSkipsUnreadablePods(t *testing.T) {
	jm := mustJWT(t)
	s := metricsServer(t, jm,
		metricsEnvd(t, jm, "pod-a", 4, 0, 0),
		metricsEnvd(t, jm, "pod-b", 8, http.StatusInternalServerError, 0),
		metricsEnvd(t, jm, "pod-c", 8, 0, usageFetchTimeout+2*time.Second),
		metricsEnvd(t, jm, "pod-d", 8, http.StatusForbidden, 0),
	)
	began := time.Now()
	got, err := s.localMetrics(context.Background(), "ws", "sbx-1", "latest=true")
	if err != nil {
		t.Fatal(err)
	}
	if took := time.Since(began); took > usageFetchTimeout+time.Second {
		t.Fatalf("read took %s, want the per-Pod timeout to bound it", took)
	}
	if len(got) != 1 || got[0].CPUCount != 4 || got[0].PodCount != 4 || got[0].PodsReported != 1 {
		t.Fatalf("localMetrics = %+v", got)
	}

	down := metricsServer(t, jm, metricsEnvd(t, jm, "pod-a", 4, http.StatusInternalServerError, 0),
		metricsEnvd(t, jm, "pod-b", 4, http.StatusBadGateway, 0))
	if _, err := down.localMetrics(context.Background(), "ws", "sbx-1", "latest=true"); !errors.Is(err, e2b.ErrMetricsUnavailable) {
		t.Fatalf("every Pod failing: err=%v, want ErrMetricsUnavailable", err)
	}
}

// TestDataPlaneHopMergesMetrics checks that the Router of the cluster a
// multi-node sandbox runs in answers a metrics hop with every Pod merged.
func TestDataPlaneHopMergesMetrics(t *testing.T) {
	gin.SetMode(gin.TestMode)
	globalJWT := mustJWT(t)
	remoteJWT := mustJWT(t)
	remote := metricsServer(t, remoteJWT, metricsEnvd(t, remoteJWT, "pod-a", 4, 0, 0), metricsEnvd(t, remoteJWT, "pod-b", 8, 0, 0))
	remote.engine = gin.New()
	remote.engine.Any("/internal/v1/dataplane/:sandboxID/*proxyPath", remote.handleDataPlaneHop)
	if err := remote.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, globalJWT)), nil); err != nil {
		t.Fatal(err)
	}
	token, err := globalJWT.generateHopToken("sbx-1", "cluster-b", "ws", true, nil, nil, e2b.EgressPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	front := httptest.NewServer(remote.engine)
	defer front.Close()
	req, _ := http.NewRequest(http.MethodGet, front.URL+"/internal/v1/dataplane/sbx-1"+envdMetricsPath+"?latest=true", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := front.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var got []e2b.SandboxMetric
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d err=%v", resp.StatusCode, err)
	}
	if len(got) != 1 || got[0].CPUCount != 12 || got[0].PodCount != 2 || got[0].PodsReported != 2 {
		t.Fatalf("hop metrics = %+v", got)
	}
}

// TestUsageCollectorExportsEachPod checks one series per readable sandbox Pod
// with its pod label, the failure gauges and the collection cache.
func TestUsageCollectorExportsEachPod(t *testing.T) {
	jm := mustJWT(t)
	a := metricsEnvd(t, jm, "pod-a", 4, 0, 0)
	b := metricsEnvd(t, jm, "pod-b", 8, http.StatusInternalServerError, 0)
	calls := 0
	var listErr error
	c := &usageCollector{server: &Server{jwt: jm}, list: func(context.Context) ([]LocalSandbox, error) {
		calls++
		return []LocalSandbox{
			{ID: "sbx-1", Namespace: "ws", Pod: a.Name, PodIP: a.IP, Port: a.Port, UserID: "u-1"},
			{ID: "sbx-1", Namespace: "ws", Pod: b.Name, PodIP: b.IP, Port: b.Port, UserID: "u-1"},
			{ID: "sbx-2", Namespace: "ws", Pod: "pending"},
		}, listErr
	}}
	reg := prometheus.NewRegistry()
	reg.MustRegister(c)
	type series struct {
		labels map[string]string
		value  float64
	}
	gather := func() map[string][]series {
		families, err := reg.Gather()
		if err != nil {
			t.Fatal(err)
		}
		out := map[string][]series{}
		for _, f := range families {
			for _, m := range f.GetMetric() {
				labels := map[string]string{}
				for _, l := range m.GetLabel() {
					labels[l.GetName()] = l.GetValue()
				}
				out[f.GetName()] = append(out[f.GetName()], series{labels, m.GetGauge().GetValue()})
			}
		}
		return out
	}

	got := gather()
	cpu := got["sandbox_cpu_count"]
	if len(cpu) != 1 || cpu[0].value != 4 {
		t.Fatalf("sandbox_cpu_count = %v", cpu)
	}
	if l := cpu[0].labels; l["sandbox_id"] != "sbx-1" || l["pod"] != "pod-a" || l["namespace"] != "ws" || l["user_id"] != "u-1" {
		t.Fatalf("labels = %v", l)
	}
	if gpu := got["sandbox_gpu_busy_percent"]; len(gpu) != 1 || gpu[0].labels["gpu"] != "0" {
		t.Fatalf("sandbox_gpu_busy_percent = %v", gpu)
	}
	if f := got["sandbox_usage_read_failures"]; len(f) != 1 || f[0].value != 1 {
		t.Fatalf("sandbox_usage_read_failures = %v", f)
	}
	if f := got["sandbox_usage_list_failed"]; len(f) != 1 || f[0].value != 0 {
		t.Fatalf("sandbox_usage_list_failed = %v", f)
	}

	listErr = errors.New("list failed")
	gather()
	if calls != 1 {
		t.Fatalf("list calls = %d, want the cached collection reused", calls)
	}
	c.at = time.Time{}
	got = gather()
	if f := got["sandbox_usage_list_failed"]; calls != 2 || len(f) != 1 || f[0].value != 1 || len(got["sandbox_cpu_count"]) != 0 {
		t.Fatalf("after a failed list: calls=%d gauges=%v", calls, got)
	}
}
