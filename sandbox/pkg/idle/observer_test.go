// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package idle

import (
	"context"
	"errors"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
)

// quiet is the report of a Pod with no activity since t=100 on its clock of t=4000.
func quiet() e2b.SandboxActivity {
	return e2b.SandboxActivity{Now: 4000, StartedAt: 100}
}

// TestJudge checks that every activity signal of any Pod keeps a sandbox busy
// and that idle time is the shortest of all Pods and the floor.
func TestJudge(t *testing.T) {
	now := time.Unix(10_000, 0)
	floor := now.Add(-time.Hour)
	timeout := 30 * time.Minute
	with := func(f func(*e2b.SandboxActivity)) e2b.SandboxActivity {
		r := quiet()
		f(&r)
		return r
	}
	for _, tc := range []struct {
		name     string
		reports  []e2b.SandboxActivity
		floor    time.Time
		wantIdle bool
		wantBusy string
		wantFor  time.Duration
	}{
		{"idle capped by floor", []e2b.SandboxActivity{quiet()}, floor, true, "", time.Hour},
		{"idle across pods", []e2b.SandboxActivity{quiet(), with(func(r *e2b.SandboxActivity) { r.LastRequest = 1000 })}, floor, true, "", 3000 * time.Second},
		{"no report", nil, floor, false, "no_report", 0},
		{"inflight", []e2b.SandboxActivity{quiet(), with(func(r *e2b.SandboxActivity) { r.InflightRequests = 1 })}, floor, false, "inflight_requests", 0},
		{"tracking lost", []e2b.SandboxActivity{with(func(r *e2b.SandboxActivity) { r.TrackingLost = true })}, floor, false, "tracking_lost", 0},
		{"user process", []e2b.SandboxActivity{with(func(r *e2b.SandboxActivity) { r.UserProcessCount = 1 })}, floor, false, "user_processes", 0},
		{"tmux unknown", []e2b.SandboxActivity{with(func(r *e2b.SandboxActivity) { r.TmuxUnknown = true })}, floor, false, "tmux_unknown", 0},
		{"tmux busy", []e2b.SandboxActivity{with(func(r *e2b.SandboxActivity) { r.TmuxBusyPanes = 1 })}, floor, false, "tmux_busy", 0},
		{"no clock", []e2b.SandboxActivity{with(func(r *e2b.SandboxActivity) { r.StartedAt = 0 })}, floor, false, "no_clock", 0},
		{"recent request", []e2b.SandboxActivity{with(func(r *e2b.SandboxActivity) { r.LastRequest = 3500 })}, floor, false, "recent_activity", 500 * time.Second},
		{"recent tmux output", []e2b.SandboxActivity{with(func(r *e2b.SandboxActivity) { r.LastTmuxActivity = 3500 })}, floor, false, "recent_activity", 500 * time.Second},
		{"recent resource use", []e2b.SandboxActivity{quiet(), with(func(r *e2b.SandboxActivity) { r.LastResourceActivity = 3900 })}, floor, false, "recent_activity", 100 * time.Second},
		{"envd restarted", []e2b.SandboxActivity{with(func(r *e2b.SandboxActivity) { r.StartedAt = 3800 })}, floor, false, "recent_activity", 200 * time.Second},
		{"recent floor", []e2b.SandboxActivity{quiet()}, now.Add(-10 * time.Minute), false, "recent_activity", 10 * time.Minute},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := judge(tc.reports, tc.floor, now, timeout)
			if got.Idle != tc.wantIdle || got.Busy != tc.wantBusy || got.IdleFor != tc.wantFor {
				t.Fatalf("judge = %+v, want idle=%v busy=%q for=%s", got, tc.wantIdle, tc.wantBusy, tc.wantFor)
			}
		})
	}
}

// TestParseMode checks the accepted mode names.
func TestParseMode(t *testing.T) {
	for in, want := range map[string]Mode{"": ModeObserve, "observe": ModeObserve, " OFF ": ModeOff} {
		if got, err := ParseMode(in); err != nil || got != want {
			t.Errorf("ParseMode(%q) = %q, %v", in, got, err)
		}
	}
	if _, err := ParseMode("enforce"); err == nil {
		t.Error("ParseMode(enforce): want an error")
	}
}

// TestSweepConfirmsAndSkips checks that a sandbox becomes a candidate only
// after the confirm sweeps, that managed, not running, opted-out and
// unreadable sandboxes never do, and that a template may lengthen the timeout.
func TestSweepConfirmsAndSkips(t *testing.T) {
	ranAt := time.Unix(0, 0)
	running := func(id, template string, metadata map[string]string) Sandbox {
		return Sandbox{ID: id, Namespace: "ns", TemplateID: template, State: runtimev1alpha1.SandboxRunning, RunningAt: ranAt, Metadata: metadata}
	}
	sandboxes := []Sandbox{
		running("idle", "cpu", nil),
		running("claw", "cpu", map[string]string{"primus-claw/sandbox-handle": "h"}),
		running("opted-out", "off", nil),
		running("long", "long", nil),
		running("unreadable", "cpu", nil),
		running("broken-template", "broken", nil),
		{ID: "pending", Namespace: "ns", TemplateID: "cpu", State: "pending", RunningAt: ranAt},
		{ID: "not-started", Namespace: "ns", TemplateID: "cpu", State: runtimev1alpha1.SandboxRunning},
	}
	var (
		mu   sync.Mutex
		read []string
	)
	activity := func(_ context.Context, id string) ([]e2b.SandboxActivity, error) {
		mu.Lock()
		read = append(read, id)
		mu.Unlock()
		if id == "unreadable" {
			return nil, errors.New("envd down")
		}
		return []e2b.SandboxActivity{quiet()}, nil
	}
	timeout := func(_ context.Context, ns, template string) (*time.Duration, error) {
		if ns != "ns" {
			t.Errorf("namespace %q", ns)
		}
		d := time.Duration(0)
		switch template {
		case "off":
			return &d, nil
		case "long":
			d = 2 * time.Hour
			return &d, nil
		case "broken":
			return nil, errors.New("api down")
		}
		return nil, nil
	}
	o := New(Config{ConfirmSweeps: 2}, func(context.Context) ([]Sandbox, error) { return sandboxes, nil }, activity, timeout, nil)
	o.started = ranAt
	o.now = func() time.Time { return time.Unix(10_000, 0) }

	if got := o.Sweep(context.Background()); len(got) != 0 {
		t.Fatalf("first sweep candidates = %v, want none before confirmation", got)
	}
	if got := o.Sweep(context.Background()); !reflect.DeepEqual(got, []string{"idle"}) {
		t.Fatalf("second sweep candidates = %v, want [idle]", got)
	}
	for _, id := range read {
		if id == "claw" || id == "opted-out" || id == "pending" || id == "not-started" || id == "broken-template" {
			t.Fatalf("read activity of skipped sandbox %q", id)
		}
	}
}

// TestCandidateLifecycle checks that a candidate stays one while unreadable,
// is dropped when it turns busy again or ends, and that an ended candidate
// keeps the end reason the grant records.
func TestCandidateLifecycle(t *testing.T) {
	ranAt := time.Unix(0, 0)
	sandboxes := map[string]Sandbox{}
	for _, id := range []string{"resumes", "killed", "gone", "flaky"} {
		sandboxes[id] = Sandbox{ID: id, State: runtimev1alpha1.SandboxRunning, RunningAt: ranAt}
	}
	var mu sync.Mutex
	busy, unreadable := map[string]bool{}, map[string]bool{}
	list := func(context.Context) ([]Sandbox, error) {
		mu.Lock()
		defer mu.Unlock()
		var out []Sandbox
		for _, sb := range sandboxes {
			out = append(out, sb)
		}
		return out, nil
	}
	activity := func(_ context.Context, id string) ([]e2b.SandboxActivity, error) {
		mu.Lock()
		defer mu.Unlock()
		if unreadable[id] {
			return nil, errors.New("envd down")
		}
		r := quiet()
		if busy[id] {
			r.LastRequest = r.Now
		}
		return []e2b.SandboxActivity{r}, nil
	}
	o := New(Config{ConfirmSweeps: 1}, list, activity, func(context.Context, string, string) (*time.Duration, error) { return nil, nil }, nil)
	o.started = ranAt
	o.now = func() time.Time { return time.Unix(10_000, 0) }
	ctx := context.Background()

	if got := o.Sweep(ctx); !reflect.DeepEqual(got, []string{"flaky", "gone", "killed", "resumes"}) {
		t.Fatalf("candidates = %v", got)
	}
	mu.Lock()
	busy["resumes"] = true
	unreadable["flaky"] = true
	sandboxes["killed"] = Sandbox{ID: "killed", State: runtimev1alpha1.SandboxEnded, EndReason: "killed", EndedAt: time.Unix(9_990, 0)}
	delete(sandboxes, "gone")
	mu.Unlock()
	if got := o.Sweep(ctx); !reflect.DeepEqual(got, []string{"flaky"}) {
		t.Fatalf("candidates after changes = %v, want only the unreadable one kept", got)
	}
	if c := o.current["flaky"]; c == nil || !c.unreadable || len(o.current) != 1 {
		t.Fatalf("current = %+v", o.current)
	}
	mu.Lock()
	unreadable["flaky"] = false
	mu.Unlock()
	if got := o.Sweep(ctx); !reflect.DeepEqual(got, []string{"flaky"}) || o.current["flaky"].unreadable {
		t.Fatalf("readable again: candidates = %v", got)
	}
}

// TestEndedMetricIsBounded checks that an ended candidate is counted under the
// bounded end reason label, not under the full end reason text.
func TestEndedMetricIsBounded(t *testing.T) {
	ranAt := time.Unix(0, 0)
	sandboxes := map[string]Sandbox{"done": {ID: "done", State: runtimev1alpha1.SandboxRunning, RunningAt: ranAt}}
	list := func(context.Context) ([]Sandbox, error) {
		var out []Sandbox
		for _, sb := range sandboxes {
			out = append(out, sb)
		}
		return out, nil
	}
	activity := func(context.Context, string) ([]e2b.SandboxActivity, error) {
		return []e2b.SandboxActivity{quiet()}, nil
	}
	o := New(Config{ConfirmSweeps: 1}, list, activity, func(context.Context, string, string) (*time.Duration, error) { return nil, nil }, nil)
	o.started = ranAt
	o.now = func() time.Time { return time.Unix(10_000, 0) }
	ctx := context.Background()

	o.Sweep(ctx)
	before := testutil.ToFloat64(endedTotal.WithLabelValues("workload_finished"))
	sandboxes["done"] = Sandbox{ID: "done", State: runtimev1alpha1.SandboxEnded,
		EndReason: "workload_finished: workload sbx-done is being deleted: phase Stopped", EndedAt: time.Unix(9_990, 0)}
	o.Sweep(ctx)
	if got := testutil.ToFloat64(endedTotal.WithLabelValues("workload_finished")) - before; got != 1 {
		t.Fatalf("workload_finished ended count increased by %v, want 1", got)
	}
}

// TestEndReasonLabel checks that end reasons are reduced to a bounded set of labels.
func TestEndReasonLabel(t *testing.T) {
	for in, want := range map[string]string{
		"killed":        "killed",
		"missing":       "missing",
		"reclaimed":     "reclaimed",
		"create_failed": "create_failed",
		"workload_finished: workload sbx-1 is being deleted: phase Stopped": "workload_finished",
		"pending_timeout: not running after 300s":                           "pending_timeout",
		"sandbox_create_failed: image pull failed":                          "sandbox_create_failed",
		"sandbox_refused: admission denied":                                 "sandbox_refused",
		"expired":                                                           "expired",
		"gone":                                                              "gone",
		"not_judged":                                                        "not_judged",
		"CapacityGone: node lost":                                           "other",
		"":                                                                  "other",
	} {
		if got := endReasonLabel(in); got != want {
			t.Errorf("endReasonLabel(%q) = %q, want %q", in, got, want)
		}
	}
}

// TestPodSignals checks the per-Pod signal line of a candidate log.
func TestPodSignals(t *testing.T) {
	r := quiet()
	r.Pod, r.LastRequest, r.ProcessCount = "pod-a", 3940, 2
	want := "pod=pod-a envdUp=1h5m0s lastRequest=1m0s lastTmux=never lastResource=never inflight=0 userProcesses=0 tmuxPanes=0 tmuxBusy=0 processes=2; " +
		"pod=- envdUp=1h5m0s lastRequest=never lastTmux=never lastResource=never inflight=0 userProcesses=0 tmuxPanes=0 tmuxBusy=0 processes=0"
	if got := podSignals([]e2b.SandboxActivity{r, quiet()}); got != want {
		t.Fatalf("podSignals =\n%s\nwant\n%s", got, want)
	}
	if got := countsString(map[string]int{"user_processes": 1, "recent_activity": 3}); got != "recent_activity=3,user_processes=1" {
		t.Fatalf("countsString = %q", got)
	}
}

// TestSweepResetsOnBusyAndLeadership checks that one busy sweep restarts the
// confirmation and that a replica without the lease reports nothing.
func TestSweepResetsOnBusyAndLeadership(t *testing.T) {
	sb := Sandbox{ID: "sbx", State: runtimev1alpha1.SandboxRunning, RunningAt: time.Unix(0, 0)}
	busy := false
	activity := func(context.Context, string) ([]e2b.SandboxActivity, error) {
		r := quiet()
		if busy {
			r.UserProcessCount = 1
		}
		return []e2b.SandboxActivity{r}, nil
	}
	leader := true
	o := New(Config{ConfirmSweeps: 2}, func(context.Context) ([]Sandbox, error) { return []Sandbox{sb}, nil }, activity,
		func(context.Context, string, string) (*time.Duration, error) { return nil, nil }, func() bool { return leader })
	o.started = time.Unix(0, 0)
	o.now = func() time.Time { return time.Unix(10_000, 0) }
	ctx := context.Background()

	o.Sweep(ctx)
	busy = true
	o.Sweep(ctx)
	busy = false
	if got := o.Sweep(ctx); len(got) != 0 {
		t.Fatalf("after a busy sweep candidates = %v, want the confirmation restarted", got)
	}
	if got := o.Sweep(ctx); len(got) != 1 {
		t.Fatalf("confirmed candidates = %v", got)
	}
	leader = false
	if got := o.Sweep(ctx); got != nil {
		t.Fatalf("non-leader candidates = %v", got)
	}
	leader = true
	if got := o.Sweep(ctx); len(got) != 0 {
		t.Fatalf("new leader candidates = %v, want the confirmation restarted", got)
	}
}
