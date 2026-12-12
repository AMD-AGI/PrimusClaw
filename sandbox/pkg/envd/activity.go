// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"context"
	"errors"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	e2bapi "sigs.k8s.io/agent-sandbox/pkg/e2b"
)

const (
	// activityPath is the route of the activity report.
	activityPath = "/api/activity"
	// tmuxInspectTimeout bounds one tmux inspection.
	tmuxInspectTimeout = 3 * time.Second
)

// shellCommands are the pane commands of a tmux pane waiting at a prompt.
var shellCommands = map[string]bool{
	"sh": true, "bash": true, "zsh": true, "dash": true, "ash": true, "ksh": true, "fish": true,
}

// activityTracker records when API requests were last served.
type activityTracker struct {
	mu       sync.Mutex
	now      func() time.Time
	started  time.Time
	last     time.Time
	inflight int
}

// newActivityTracker returns a tracker whose process started now.
func newActivityTracker() *activityTracker {
	return &activityTracker{now: time.Now, started: time.Now()}
}

// begin records the start of a request.
func (t *activityTracker) begin() {
	t.mu.Lock()
	t.last = t.now()
	t.inflight++
	t.mu.Unlock()
}

// end records the end of a request.
func (t *activityTracker) end() {
	t.mu.Lock()
	t.last = t.now()
	t.inflight--
	t.mu.Unlock()
}

// state returns the start time, last request time and in-flight count.
func (t *activityTracker) state() (started, last time.Time, inflight int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.started, t.last, t.inflight
}

// probeRequest reports whether r only reads sandbox state for a monitor and
// so is not activity.
func probeRequest(r *http.Request) bool {
	if r.Method != http.MethodGet {
		return false
	}
	switch r.URL.Path {
	case activityPath, metricsPath, "/api/jobs", "/egress":
		return true
	}
	return false
}

// activityMiddleware records every request but monitor reads as activity.
func (s *Server) activityMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.activity == nil || probeRequest(r) {
			next.ServeHTTP(w, r)
			return
		}
		s.activity.begin()
		defer s.activity.end()
		next.ServeHTTP(w, r)
	})
}

// tmuxState is the inspection of envd's tmux server.
type tmuxState struct {
	panes, busy  int
	lastActivity int64
}

// inspectTmux lists the panes of envd's tmux server. No server is no panes.
func inspectTmux(ctx context.Context, tmux tmuxCLI) (tmuxState, error) {
	ctx, cancel := context.WithTimeout(ctx, tmuxInspectTimeout)
	defer cancel()
	cmd := tmux.command(ctx, "list-panes", "-a", "-F", "#{pane_current_command}\t#{session_activity}")
	out, err := cmd.Output()
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) || errors.Is(err, exec.ErrNotFound) || tmuxNoServer(err) {
			return tmuxState{}, nil
		}
		return tmuxState{}, err
	}
	return parseTmuxPanes(string(out)), nil
}

// tmuxNoServer reports whether err is tmux finding no server on its socket.
func tmuxNoServer(err error) bool {
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		return false
	}
	msg := string(exitErr.Stderr)
	return strings.Contains(msg, "no server running") || strings.Contains(msg, "error connecting to")
}

// parseTmuxPanes parses "command<TAB>session_activity" lines.
func parseTmuxPanes(out string) tmuxState {
	var st tmuxState
	for _, line := range strings.Split(out, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		command, activity, _ := strings.Cut(line, "\t")
		st.panes++
		if !shellCommands[strings.TrimPrefix(strings.TrimSpace(command), "-")] {
			st.busy++
		}
		if at, err := strconv.ParseInt(strings.TrimSpace(activity), 10, 64); err == nil && at > st.lastActivity {
			st.lastActivity = at
		}
	}
	return st
}

// countProcesses returns the number of processes under procRoot other than self.
func countProcesses(procRoot string, self int) int {
	entries, err := os.ReadDir(procRoot)
	if err != nil {
		return 0
	}
	n := 0
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == self {
			continue
		}
		if _, err := os.Stat(filepath.Join(procRoot, e.Name(), "stat")); err == nil {
			n++
		}
	}
	return n
}

// unixOrZero returns t as Unix seconds, zero for the zero time.
func unixOrZero(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.Unix()
}

// handleActivity handles GET /api/activity.
func (s *Server) handleActivity(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		httpError(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	snap, err := s.jobs.snapshot()
	if err != nil {
		httpError(w, "failed to inspect tracked jobs: "+err.Error(), http.StatusInternalServerError)
		return
	}
	report := e2bapi.SandboxActivity{
		Now:              time.Now().Unix(),
		UserProcessCount: snap.count,
		TrackingLost:     snap.lost,
		ProcessCount:     countProcesses("/proc", os.Getpid()),
		InstanceID:       s.instanceID,
	}
	if s.activity != nil {
		started, last, inflight := s.activity.state()
		report.StartedAt = started.Unix()
		report.LastRequest = unixOrZero(last)
		report.InflightRequests = inflight
	}
	if tmux, err := inspectTmux(r.Context(), sessionTmux); err != nil {
		report.TmuxUnknown = true
	} else {
		report.TmuxPanes, report.TmuxBusyPanes, report.LastTmuxActivity = tmux.panes, tmux.busy, tmux.lastActivity
	}
	if s.metrics != nil {
		report.LastResourceActivity = unixOrZero(s.metrics.lastActiveAt())
	}
	writeJSON(w, http.StatusOK, report)
}
