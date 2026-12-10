// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

// fakeMetrics answers one sample for every sandbox.
type fakeMetrics struct{}

func (fakeMetrics) SandboxMetrics(_ context.Context, _ string, _, _ int64) ([]SandboxMetric, error) {
	return []SandboxMetric{{TimestampUnix: 1, CPUCount: 2}}, nil
}

func (fakeMetrics) LatestSandboxMetric(_ context.Context, _ string) (SandboxMetric, bool, error) {
	return SandboxMetric{TimestampUnix: 2, CPUCount: 2, MemCache: 7}, true, nil
}

// hungMetrics answers no sample until the read is cancelled or 5 seconds pass.
type hungMetrics struct{ fakeMetrics }

func (hungMetrics) LatestSandboxMetric(ctx context.Context, _ string) (SandboxMetric, bool, error) {
	select {
	case <-ctx.Done():
		return SandboxMetric{}, false, ctx.Err()
	case <-time.After(5 * time.Second):
		return SandboxMetric{CPUCount: 2}, true, nil
	}
}

// TestBatchMetricsDeadline checks that a batch call answers within its
// deadline and leaves out the sandboxes it could not read in time.
func TestBatchMetricsDeadline(t *testing.T) {
	gin.SetMode(gin.TestMode)
	svc, _, keys := testPlane(t, 600, []int32{1}, 2)
	svc.metrics = hungMetrics{}
	defer func(d time.Duration) { batchMetricsTimeout = d }(batchMetricsTimeout)
	batchMetricsTimeout = 200 * time.Millisecond
	r := gin.New()
	NewHandler(svc).Mount(r)
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v2/sandboxes", strings.NewReader(`{"templateID":"ar-01ja-runner-g1","timeout":30}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-API-KEY", keys["measurement"])
	r.ServeHTTP(w, req)
	var created struct {
		SandboxID string `json:"sandboxID"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil || created.SandboxID == "" {
		t.Fatalf("create=%d %s", w.Code, w.Body.String())
	}
	began := time.Now()
	got, err := svc.BatchMetrics(context.Background(), keys["measurement"], []string{created.SandboxID})
	if took := time.Since(began); err != nil || len(got) != 0 || took > 2*time.Second {
		t.Fatalf("batch=%v err=%v took=%s, want an empty answer within the deadline", got, err, took)
	}
}

// TestBatchMetrics checks the sandbox_ids validation and that only running
// sandboxes the key may read are answered.
func TestBatchMetrics(t *testing.T) {
	gin.SetMode(gin.TestMode)
	svc, _, keys := testPlane(t, 600, []int32{1}, 2)
	svc.metrics = fakeMetrics{}
	r := gin.New()
	NewHandler(svc).Mount(r)
	send := func(method, path, key, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-API-KEY", key)
		r.ServeHTTP(w, req)
		return w
	}
	w := send(http.MethodPost, "/v2/sandboxes", keys["measurement"], `{"templateID":"ar-01ja-runner-g1","timeout":30}`)
	var created struct {
		SandboxID string `json:"sandboxID"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil || created.SandboxID == "" {
		t.Fatalf("create=%d %s", w.Code, w.Body.String())
	}
	id := created.SandboxID

	batch := func(key, query string) (int, map[string]SandboxMetric) {
		w := send(http.MethodGet, "/sandboxes/metrics"+query, key, "")
		var body struct {
			Sandboxes map[string]SandboxMetric `json:"sandboxes"`
		}
		_ = json.Unmarshal(w.Body.Bytes(), &body)
		return w.Code, body.Sandboxes
	}

	if code, got := batch(keys["measurement"], "?sandbox_ids="+id+",missing"); code != http.StatusOK || len(got) != 1 || got[id].MemCache != 7 {
		t.Fatalf("owner batch=%d %v", code, got)
	}
	if code, got := batch(keys["dev"], "?sandbox_ids="+id); code != http.StatusOK || len(got) != 0 {
		t.Fatalf("other role batch=%d %v", code, got)
	}
	tooMany := strings.TrimSuffix(strings.Repeat("x,", maxMetricsSandboxes+1), ",")
	for _, q := range []string{"", "?sandbox_ids=", "?sandbox_ids=" + id + "," + id, "?sandbox_ids=" + id + ",", "?sandbox_ids=" + tooMany} {
		if code, _ := batch(keys["measurement"], q); code != http.StatusBadRequest {
			t.Errorf("query %q status=%d want 400", q, code)
		}
	}
	if code, _ := batch("e2b_not-a-key", "?sandbox_ids="+id); code != http.StatusUnauthorized && code != http.StatusForbidden {
		t.Errorf("bad key status=%d want 401 or 403", code)
	}
	if w := send(http.MethodGet, "/sandboxes/"+id+"/metrics", keys["measurement"], ""); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"cpuCount":2`) {
		t.Fatalf("single=%d %s", w.Code, w.Body.String())
	}
}
