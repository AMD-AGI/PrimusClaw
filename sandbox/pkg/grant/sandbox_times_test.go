// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"testing"
	"time"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
)

// timesService issues the sample grant on a service whose clock the test
// moves, and begins the four-GPU sandbox sbx-1 with a timeout of 60 seconds.
func timesService(t *testing.T, clock *time.Time) (*Service, string) {
	t.Helper()
	svc, priv, _, reclaimer := testService(t, *clock)
	svc.now = func() time.Time { return *clock }
	svc.reclaimer = reclaimer
	req := sampleRequest(clock.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 4, TimeoutSec: 60,
	}); err != nil {
		t.Fatal(err)
	}
	return svc, req.GrantID
}

// sandboxOne reads the record of sbx-1.
func sandboxOne(t *testing.T, svc *Service, grantID string) runtimev1alpha1.GrantSandboxRef {
	t.Helper()
	ref, err := svc.Sandbox(context.Background(), grantID, "measurement", "sbx-1")
	if err != nil {
		t.Fatal(err)
	}
	return ref
}

// TestMarkRunningStoresTheStartAndTheDeadline checks a running sandbox takes
// the start time and the deadline of its Workload, and without them the time
// of the update and that time plus its timeout.
func TestMarkRunningStoresTheStartAndTheDeadline(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	for _, c := range []struct {
		name               string
		up                 RunningUpdate
		running, timeoutAt time.Time
	}{
		{"the Workload times", RunningUpdate{RunningAt: now.Add(-3 * time.Second), TimeoutAt: now.Add(58 * time.Second)},
			now.Add(-3 * time.Second), now.Add(58 * time.Second)},
		{"only the Workload start", RunningUpdate{RunningAt: now.Add(-3 * time.Second)}, now.Add(-3 * time.Second), now.Add(57 * time.Second)},
		{"no Workload times", RunningUpdate{}, now, now.Add(60 * time.Second)},
	} {
		t.Run(c.name, func(t *testing.T) {
			clock := now
			svc, grantID := timesService(t, &clock)
			if err := svc.MarkRunning(context.Background(), grantID, "sbx-1", c.up); err != nil {
				t.Fatal(err)
			}
			if ref := sandboxOne(t, svc, grantID); !ref.RunningAt.Time.Equal(c.running) || !ref.TimeoutAt.Time.Equal(c.timeoutAt) {
				t.Fatalf("runningAt=%s timeoutAt=%s, want %s and %s", ref.RunningAt, ref.TimeoutAt, c.running, c.timeoutAt)
			}
		})
	}
}

// TestSandboxDeadlineFollowsTheTimeout checks a new timeout moves the deadline
// to the time it is set plus the timeout, and that the times of the Workload
// replace the stored ones only while the sandbox runs.
func TestSandboxDeadlineFollowsTheTimeout(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	clock := now
	svc, grantID := timesService(t, &clock)
	ctx := context.Background()
	if err := svc.SetSandboxTimes(ctx, grantID, "sbx-1", now, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if ref := sandboxOne(t, svc, grantID); !ref.RunningAt.IsZero() || !ref.TimeoutAt.IsZero() {
		t.Fatalf("pending sandbox took the times: %+v", ref)
	}
	if err := svc.MarkRunning(ctx, grantID, "sbx-1", RunningUpdate{}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(239 * time.Second)
	if set, err := svc.SetSandboxTimeout(ctx, grantID, "measurement", "sbx-1", 304); err != nil || set != 304 {
		t.Fatalf("set timeout = %d, %v", set, err)
	}
	if ref := sandboxOne(t, svc, grantID); ref.TimeoutSec != 304 || !ref.TimeoutAt.Time.Equal(now.Add(543*time.Second)) {
		t.Fatalf("timeoutSec=%d timeoutAt=%s", ref.TimeoutSec, ref.TimeoutAt)
	}
	if err := svc.SetSandboxTimes(ctx, grantID, "sbx-1", now.Add(-2*time.Second), time.Time{}); err != nil {
		t.Fatal(err)
	}
	if ref := sandboxOne(t, svc, grantID); !ref.RunningAt.Time.Equal(now.Add(-2*time.Second)) || !ref.TimeoutAt.Time.Equal(now.Add(543*time.Second)) {
		t.Fatalf("runningAt=%s timeoutAt=%s", ref.RunningAt, ref.TimeoutAt)
	}
}

// TestFinishSandboxEndsAtTheWorkloadEnd checks a sandbox ends at the end time
// of its Workload and is charged GPU time from the Workload start to that
// end, and that an end time outside the life of the sandbox is now.
func TestFinishSandboxEndsAtTheWorkloadEnd(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	started := now.Add(-2 * time.Second)
	for _, c := range []struct {
		name    string
		endedAt time.Duration
		zero    bool
		want    time.Duration
		seconds int64
	}{
		{"the Workload end", 100 * time.Second, false, 100 * time.Second, 4 * 102},
		{"no Workload end", 0, true, 130 * time.Second, 4 * 132},
		{"an end after now", 200 * time.Second, false, 130 * time.Second, 4 * 132},
		{"an end before the start", -10 * time.Second, false, 130 * time.Second, 4 * 132},
	} {
		t.Run(c.name, func(t *testing.T) {
			clock := now
			svc, grantID := timesService(t, &clock)
			ctx := context.Background()
			if err := svc.MarkRunning(ctx, grantID, "sbx-1", RunningUpdate{}); err != nil {
				t.Fatal(err)
			}
			clock = now.Add(130 * time.Second)
			end := SandboxEnd{
				Reason: "workload_finished", Pod: &runtimev1alpha1.EndedPod{Name: "p-0"},
				RunningAt: started, TimeoutAt: started.Add(600 * time.Second),
			}
			if !c.zero {
				end.EndedAt = now.Add(c.endedAt)
			}
			if err := svc.FinishSandbox(ctx, grantID, "sbx-1", end); err != nil {
				t.Fatal(err)
			}
			ref := sandboxOne(t, svc, grantID)
			if ref.State != runtimev1alpha1.SandboxEnded || ref.EndReason != "workload_finished" || ref.EndPod == nil || ref.EndPod.Name != "p-0" ||
				!ref.EndedAt.Time.Equal(now.Add(c.want)) || !ref.RunningAt.Time.Equal(started) || !ref.TimeoutAt.Time.Equal(started.Add(600*time.Second)) {
				t.Fatalf("ref=%+v, want the end at %s", ref, now.Add(c.want))
			}
			if got := grantGPUSeconds(t, svc, grantID); got != c.seconds {
				t.Fatalf("gpu seconds = %d, want %d", got, c.seconds)
			}
			if err := svc.FinishSandbox(ctx, grantID, "sbx-1", SandboxEnd{Reason: "later", EndedAt: now}); err != nil {
				t.Fatal(err)
			}
			if again := sandboxOne(t, svc, grantID); again.EndReason != "workload_finished" || !again.EndedAt.Equal(&ref.EndedAt) {
				t.Fatalf("second end changed the record: %+v", again)
			}
		})
	}
}

// TestSandboxEndedAtItsDeadlineIsExpired checks a running sandbox whose
// Workload reports an end time at or after the deadline ends as expired, and
// any other finished sandbox with the reason it is given.
func TestSandboxEndedAtItsDeadlineIsExpired(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	deadline := now.Add(60 * time.Second)
	for _, c := range []struct {
		name    string
		running bool
		endedAt time.Time
		reason  string
		want    string
	}{
		{"an end at the deadline", true, deadline, "workload_finished: workload sbx-1 phase Stopped", ExpiredReason},
		{"an end after the deadline", true, deadline.Add(2 * time.Second), "workload_finished: workload sbx-1 phase Failed", ExpiredReason},
		{"an end before the deadline", true, deadline.Add(-time.Second), "workload_finished: workload sbx-1 phase Failed", "workload_finished: workload sbx-1 phase Failed"},
		{"no Workload end", true, time.Time{}, "workload_finished: workload sbx-1 phase Stopped", "workload_finished: workload sbx-1 phase Stopped"},
		{"an end after now", true, deadline.Add(time.Hour), "workload_finished", "workload_finished"},
		{"a sandbox that never ran", false, deadline.Add(2 * time.Second), "sandbox_create_failed: workload sbx-1 is Failed", "sandbox_create_failed: workload sbx-1 is Failed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			clock := now
			svc, grantID := timesService(t, &clock)
			ctx := context.Background()
			if c.running {
				if err := svc.MarkRunning(ctx, grantID, "sbx-1", RunningUpdate{}); err != nil {
					t.Fatal(err)
				}
			}
			clock = now.Add(90 * time.Second)
			end := SandboxEnd{Reason: c.reason, Pod: &runtimev1alpha1.EndedPod{Name: "p-0"}, EndedAt: c.endedAt}
			if err := svc.FinishSandbox(ctx, grantID, "sbx-1", end); err != nil {
				t.Fatal(err)
			}
			ref := sandboxOne(t, svc, grantID)
			if ref.State != runtimev1alpha1.SandboxEnded || ref.EndReason != c.want || ref.EndPod == nil || ref.EndPod.Name != "p-0" {
				t.Fatalf("state=%s reason=%q pod=%+v, want %q", ref.State, ref.EndReason, ref.EndPod, c.want)
			}
		})
	}
}

// TestReconcileEndsMissingSandboxPastItsDeadlineAsExpired checks the reaper
// ends a running sandbox whose Workload is gone: as expired at its deadline
// once the deadline has passed, and as missing at the time of the pass before it.
func TestReconcileEndsMissingSandboxPastItsDeadlineAsExpired(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	for _, c := range []struct {
		name    string
		after   time.Duration
		endedAt time.Duration
		seconds int64
		reason  string
	}{
		{"after the deadline", 75 * time.Second, 60 * time.Second, 4 * 60, ExpiredReason},
		{"before the deadline", 20 * time.Second, 20 * time.Second, 4 * 20, "missing"},
	} {
		t.Run(c.name, func(t *testing.T) {
			clock := now
			svc, grantID := timesService(t, &clock)
			svc.exists = memExists{gone: map[string]bool{"sbx-1": true}}
			ctx := context.Background()
			if err := svc.MarkRunning(ctx, grantID, "sbx-1", RunningUpdate{}); err != nil {
				t.Fatal(err)
			}
			clock = now.Add(c.after)
			svc.ReapOnce(ctx)
			ref := sandboxOne(t, svc, grantID)
			if ref.State != runtimev1alpha1.SandboxEnded || ref.EndReason != c.reason || !ref.EndedAt.Time.Equal(now.Add(c.endedAt)) ||
				!ref.TimeoutAt.Time.Equal(now.Add(60*time.Second)) {
				t.Fatalf("ref=%+v, want the end at %s", ref, now.Add(c.endedAt))
			}
			if got := grantGPUSeconds(t, svc, grantID); got != c.seconds {
				t.Fatalf("gpu seconds = %d, want %d", got, c.seconds)
			}
		})
	}
}
