// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	e2bapi "sigs.k8s.io/agent-sandbox/pkg/e2b"
)

// TestActivityMiddlewareSkipsProbes checks that monitor reads leave the last
// request time alone and that other requests set it and count while served.
func TestActivityMiddlewareSkipsProbes(t *testing.T) {
	at := time.Unix(500, 0)
	s := &Server{activity: &activityTracker{now: func() time.Time { return at }, started: time.Unix(1, 0)}}
	var inflight int
	handler := s.activityMiddleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _, inflight = s.activity.state()
		w.WriteHeader(http.StatusNoContent)
	}))
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, activityPath},
		{http.MethodGet, metricsPath},
		{http.MethodGet, "/api/jobs"},
		{http.MethodGet, "/egress"},
	} {
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(tc.method, tc.path, nil))
		if _, last, _ := s.activity.state(); !last.IsZero() || inflight != 0 {
			t.Fatalf("%s %s: last=%v inflight=%d, want no activity", tc.method, tc.path, last, inflight)
		}
	}
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/api/execute"},
		{http.MethodDelete, "/api/jobs"},
		{http.MethodGet, "/files"},
	} {
		at = at.Add(time.Second)
		handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(tc.method, tc.path, nil))
		_, last, after := s.activity.state()
		if !last.Equal(at) || inflight != 1 || after != 0 {
			t.Fatalf("%s %s: last=%v inflight=%d after=%d", tc.method, tc.path, last, inflight, after)
		}
	}
}

// TestParseTmuxPanes checks that a pane at a shell prompt is idle, any other
// command is busy, and the newest session activity is kept.
func TestParseTmuxPanes(t *testing.T) {
	got := parseTmuxPanes("bash\t100\n-zsh\t300\npython3\t200\n\n")
	if got.panes != 3 || got.busy != 1 || got.lastActivity != 300 {
		t.Fatalf("parseTmuxPanes = %+v", got)
	}
	if got := parseTmuxPanes(""); got != (tmuxState{}) {
		t.Fatalf("no panes = %+v", got)
	}
}

// fakeTmux returns a tmux CLI that runs script.
func fakeTmux(t *testing.T, script string) tmuxCLI {
	t.Helper()
	path := filepath.Join(t.TempDir(), "tmux")
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return tmuxCLI{path: func() string { return path }}
}

// TestInspectTmux checks that a missing binary or server is no panes and any
// other failure is an error.
func TestInspectTmux(t *testing.T) {
	ctx := context.Background()
	missing := tmuxCLI{path: func() string { return filepath.Join(t.TempDir(), "absent") }}
	if st, err := inspectTmux(ctx, missing); err != nil || st != (tmuxState{}) {
		t.Fatalf("missing binary: %+v %v", st, err)
	}
	noServer := fakeTmux(t, `echo "no server running on /tmp/tmux-0/envd-sessions" >&2; exit 1`)
	if st, err := inspectTmux(ctx, noServer); err != nil || st != (tmuxState{}) {
		t.Fatalf("no server: %+v %v", st, err)
	}
	broken := fakeTmux(t, `echo "protocol version mismatch" >&2; exit 1`)
	if _, err := inspectTmux(ctx, broken); err == nil {
		t.Fatal("broken server: want an error")
	}
	busy := fakeTmux(t, `printf 'bash\t10\nsleep\t20\n'`)
	if st, err := inspectTmux(ctx, busy); err != nil || st.panes != 2 || st.busy != 1 || st.lastActivity != 20 {
		t.Fatalf("panes: %+v %v", st, err)
	}
}

// TestSamplerMarksActivity checks that CPU or network use above the
// thresholds marks the sample time as active and idle use does not.
func TestSamplerMarksActivity(t *testing.T) {
	netDev := func(rx, tx int) string {
		return "Inter-|   Receive\n face |bytes\n    lo: 999999999 0 0 0 0 0 0 0 999999999 0 0 0 0 0 0 0\n" +
			"  eth0: " + strconv.Itoa(rx) + " 0 0 0 0 0 0 0 " + strconv.Itoa(tx) + " 0 0 0 0 0 0 0\n"
	}
	for _, tc := range []struct {
		name         string
		cpu, rx, tx  int
		wantActivity bool
	}{
		{"idle", 1_100_000, 1000, 1000, false},
		{"cpu", 2_000_000, 1000, 1000, true},
		{"network", 1_100_000, 1000 + 400*1024, 1000, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src, root := testSource(t)
			src.netDev = filepath.Join(root, "net_dev")
			writeFiles(t, root, map[string]string{
				"cgroup/cgroup.controllers": "cpu memory",
				"cgroup/cpu.stat":           "usage_usec 1000000\n",
				"cgroup/cpu.max":            "200000 100000",
				"net_dev":                   netDev(1000, 1000),
			})
			m := newMetricsSampler(src)
			t0 := time.Unix(1000, 0)
			m.now = func() time.Time { return t0 }
			m.sample()
			writeFiles(t, root, map[string]string{
				"cgroup/cpu.stat": "usage_usec " + strconv.Itoa(tc.cpu) + "\n",
				"net_dev":         netDev(tc.rx, tc.tx),
			})
			m.now = func() time.Time { return t0.Add(metricsInterval) }
			m.sample()
			got := m.lastActiveAt()
			if tc.wantActivity != !got.IsZero() || (tc.wantActivity && !got.Equal(t0.Add(metricsInterval))) {
				t.Fatalf("lastActiveAt = %v, want active=%v", got, tc.wantActivity)
			}
		})
	}
}

// TestHandleActivityReport checks the report fields from the tracker, jobs and sampler.
func TestHandleActivityReport(t *testing.T) {
	s := &Server{
		activity:   &activityTracker{now: time.Now, started: time.Unix(10, 0), last: time.Unix(20, 0)},
		jobs:       newJobRegistry(),
		metrics:    &metricsSampler{lastActive: time.Unix(30, 0)},
		instanceID: "inst-1",
	}
	s.jobs.markLost()
	rec := httptest.NewRecorder()
	s.handleActivity(rec, httptest.NewRequest(http.MethodGet, activityPath, nil))
	var got e2bapi.SandboxActivity
	if err := json.NewDecoder(rec.Body).Decode(&got); err != nil || rec.Code != http.StatusOK {
		t.Fatalf("status=%d err=%v", rec.Code, err)
	}
	if got.Now <= 0 || got.StartedAt != 10 || got.LastRequest != 20 || got.LastResourceActivity != 30 ||
		!got.TrackingLost || got.InstanceID != "inst-1" {
		t.Fatalf("report = %+v", got)
	}
	post := httptest.NewRecorder()
	s.handleActivity(post, httptest.NewRequest(http.MethodPost, activityPath, nil))
	if post.Code != http.StatusMethodNotAllowed {
		t.Fatalf("POST status=%d", post.Code)
	}
}
