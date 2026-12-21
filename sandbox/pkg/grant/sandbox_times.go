// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
)

// ExpiredReason is the end reason of a running sandbox that ran until its
// deadline.
const ExpiredReason = "expired"

// SandboxEnd is the end of a sandbox whose Workload finished.
type SandboxEnd struct {
	// Reason is the end reason of a sandbox that did not run until its deadline.
	Reason string
	// Pod is the pod the sandbox ended with. Nil records none.
	Pod *runtimev1alpha1.EndedPod
	// EndedAt is the end time of the Workload (see endTime). Zero is now.
	EndedAt time.Time
	// RunningAt and TimeoutAt are the start time and the deadline of the
	// Workload. A zero time keeps the stored value.
	RunningAt, TimeoutAt time.Time
}

// FinishSandbox ends a sandbox as FailSandbox does, at the end time of its
// Workload, and records the pod it ended with. A running sandbox first takes
// the start time and the deadline of the Workload, and ends as expired when
// the Workload ended at or after that deadline. A sandbox that keeps an
// earlier end keeps its pod.
func (s *Service) FinishSandbox(ctx context.Context, grantID, sandboxID string, end SandboxEnd) error {
	return s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		before, idx := findSandbox(g, sandboxID)
		reason := end.Reason
		if idx >= 0 && before.State == runtimev1alpha1.SandboxRunning {
			ref := WithWorkloadTimes(before, end.RunningAt, end.TimeoutAt)
			g.Status.Sandboxes[idx] = ref
			if endedAtDeadline(ref, end.EndedAt, s.now()) {
				reason = ExpiredReason
			}
		}
		if err := s.failRef(g, sandboxID, reason, end.EndedAt); err != nil {
			return err
		}
		ref, idx := findSandbox(g, sandboxID)
		takesEnd := before.State != runtimev1alpha1.SandboxEnded || ref.EndReason != before.EndReason
		if idx >= 0 && end.Pod != nil && ref.State == runtimev1alpha1.SandboxEnded && takesEnd {
			g.Status.Sandboxes[idx].EndPod = end.Pod.DeepCopy()
		}
		return nil
	})
}

// SetSandboxTimes stores the start time and the deadline of the Workload of a
// running sandbox. A zero time keeps the stored value, and a sandbox that is
// not running is left unchanged.
func (s *Service) SetSandboxTimes(ctx context.Context, grantID, sandboxID string, runningAt, timeoutAt time.Time) error {
	return s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		ref, idx := findSandbox(g, sandboxID)
		if idx >= 0 && ref.State == runtimev1alpha1.SandboxRunning {
			g.Status.Sandboxes[idx] = WithWorkloadTimes(ref, runningAt, timeoutAt)
		}
		return nil
	})
}

// EndMissing ends a sandbox whose Workload is gone. A running sandbox whose
// deadline has passed ends as expired at that deadline, any other as missing
// now.
func (s *Service) EndMissing(ctx context.Context, grantID, sandboxID string) error {
	return s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		now := s.now()
		reason, at := "missing", now
		if ref, _ := findSandbox(g, sandboxID); pastDeadline(ref, now) {
			reason, at = ExpiredReason, endTime(ref, ref.TimeoutAt.Time, now)
		}
		if err := endOne(g, sandboxID, reason, at); err != nil {
			return err
		}
		compactEndedRefs(g, now)
		return nil
	})
}

// pastDeadline reports whether a running sandbox has a deadline that has passed.
func pastDeadline(ref runtimev1alpha1.GrantSandboxRef, now time.Time) bool {
	return ref.State == runtimev1alpha1.SandboxRunning && !ref.TimeoutAt.IsZero() && !now.Before(ref.TimeoutAt.Time)
}

// endedAtDeadline reports whether the Workload of a running sandbox ended at
// or after the deadline of the sandbox: endedAt is an end time the Workload
// reports, not after now.
func endedAtDeadline(ref runtimev1alpha1.GrantSandboxRef, endedAt, now time.Time) bool {
	return pastDeadline(ref, now) && !endedAt.IsZero() && !endedAt.After(now) && !endedAt.Before(ref.TimeoutAt.Time)
}

// WithWorkloadTimes is ref with the start time and the deadline of its
// Workload. A zero time keeps the value of ref.
func WithWorkloadTimes(ref runtimev1alpha1.GrantSandboxRef, runningAt, timeoutAt time.Time) runtimev1alpha1.GrantSandboxRef {
	if !runningAt.IsZero() {
		ref.RunningAt = metav1.NewTime(runningAt)
	}
	if !timeoutAt.IsZero() {
		ref.TimeoutAt = metav1.NewTime(timeoutAt)
	}
	return ref
}

// endTime is the time a sandbox ending at now is recorded as ended: endedAt
// when it lies between the time the sandbox started and now, else now.
func endTime(ref runtimev1alpha1.GrantSandboxRef, endedAt, now time.Time) time.Time {
	if endedAt.IsZero() || endedAt.After(now) || endedAt.Before(lifetimeStart(ref)) {
		return now
	}
	return endedAt
}
