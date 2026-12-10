// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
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
// add up per sample interval and that an interval missing a Pod is dropped.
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
	if len(got) != 1 {
		t.Fatalf("merged = %+v, want only the 100-104 interval", got)
	}
	p := got[0]
	if p.TimestampUnix != 103 || p.CPUCount != 16 || p.CPUUsedPct != 20 || p.MemUsed != 15 || p.MemTotal != 400 {
		t.Fatalf("merged sample = %+v", p)
	}
	if len(p.GPUs) != 2 || p.GPUs[0].Index != 0 || p.GPUs[1].Index != 1 || p.GPUs[1].BusyPct != 3 {
		t.Fatalf("merged GPUs = %+v", p.GPUs)
	}
	newest := mergeMetrics([][]e2b.SandboxMetric{master, worker}, true)
	if len(newest) != 1 || newest[0].TimestampUnix != 113 || newest[0].CPUCount != 16 {
		t.Fatalf("latest = %+v", newest)
	}
	if one := mergeMetrics([][]e2b.SandboxMetric{master}, false); len(one) != 2 {
		t.Fatalf("one Pod = %+v, want its series unchanged", one)
	}
}

// TestLocalMetricsReadsEveryPod checks that a sandbox read in this cluster
// covers every envd Pod with a sealed token and tags GPUs with their Pod.
func TestLocalMetricsReadsEveryPod(t *testing.T) {
	jm := mustJWT(t)
	envd := func(cpus int) (EnvDPod, func()) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
			_ = json.NewEncoder(w).Encode([]e2b.SandboxMetric{{TimestampUnix: 100, CPUCount: cpus, GPUs: []e2b.GPUMetric{{Index: 0}}}})
		}))
		host, port, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
		p, _ := strconv.Atoi(port)
		return EnvDPod{Name: "pod-" + strconv.Itoa(cpus), IP: host, Port: p}, srv.Close
	}
	a, closeA := envd(4)
	defer closeA()
	b, closeB := envd(8)
	defer closeB()
	s := &Server{jwt: jm}
	s.WithEnvDPods(func(_ context.Context, ns, id string) ([]EnvDPod, error) {
		if ns != "ws" || id != "sbx-1" {
			t.Errorf("envdPods(%q, %q)", ns, id)
		}
		return []EnvDPod{a, b}, nil
	})

	got, err := s.localMetrics(context.Background(), "ws", "sbx-1", "latest=true")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].CPUCount != 12 || len(got[0].GPUs) != 2 || got[0].GPUs[0].Pod != "pod-4" || got[0].GPUs[1].Pod != "pod-8" {
		t.Fatalf("localMetrics = %+v", got)
	}
}
