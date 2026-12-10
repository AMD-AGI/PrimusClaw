// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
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
