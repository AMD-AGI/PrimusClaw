// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

const killGrant = "gr-01jb7m9k2x"

// startPendingAsync creates an async sandbox whose placement is held in the runner.
func startPendingAsync(t *testing.T, svc *Service, runner *fakeRunner, key string) string {
	t.Helper()
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	resp, _, err := svc.Create(context.Background(), key, CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Metadata:   map[string]string{asyncMetadata: "true"},
	})
	if err != nil {
		t.Fatal(err)
	}
	awaitStarted(t, runner.started, make(chan error))
	return resp.SandboxID
}

// TestKillRetryDeletesWorkloadOfKilledSandbox checks a DELETE retried after a
// failed Workload delete deletes the Workload again.
func TestKillRetryDeletesWorkloadOfKilledSandbox(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	id := startPendingAsync(t, svc, runner, key)
	runner.deleteFail = 1
	if err := svc.Kill(context.Background(), key, id); !grant.IsReason(err, "sandbox_delete_failed") {
		t.Fatalf("first kill err=%v", err)
	}
	if err := svc.Kill(context.Background(), key, id); err != nil {
		t.Fatalf("retried kill err=%v", err)
	}
	if n := countOf(runner.deleted, id); n != 2 {
		t.Fatalf("deletes=%d, want 2", n)
	}
}

// TestKillWaitsForPlacementBeforeDelete checks the Workload is deleted only
// after the cancelled placement has returned.
func TestKillWaitsForPlacementBeforeDelete(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	var placementDone atomic.Bool
	runner.onCancel = func() {
		time.Sleep(50 * time.Millisecond)
		placementDone.Store(true)
	}
	id := startPendingAsync(t, svc, runner, key)
	var doneAtDelete atomic.Bool
	runner.onDelete = func(string) { doneAtDelete.Store(placementDone.Load()) }
	if err := svc.Kill(context.Background(), key, id); err != nil {
		t.Fatal(err)
	}
	if !doneAtDelete.Load() {
		t.Fatal("the Workload was deleted while the placement was still running")
	}
}

// TestKillEndsTheSandboxBeforeDeletingTheWorkload checks a running sandbox is
// recorded as killed before its Workload is deleted.
func TestKillEndsTheSandboxBeforeDeletingTheWorkload(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	resp, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1"})
	if err != nil {
		t.Fatal(err)
	}
	var reasonAtDelete string
	runner.onDelete = func(id string) {
		ref, _ := svc.grants.Sandbox(context.Background(), killGrant, "measurement", id)
		reasonAtDelete = ref.EndReason
	}
	if err := svc.Kill(context.Background(), key, resp.SandboxID); err != nil {
		t.Fatal(err)
	}
	if reasonAtDelete != "killed" {
		t.Fatalf("end reason at delete=%q, want killed", reasonAtDelete)
	}
}

// TestFinishRunningSkipsWorkloadBeingDeleted checks a running sandbox whose
// Workload is only being deleted is not ended as workload_finished.
func TestFinishRunningSkipsWorkloadBeingDeleted(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	resp, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1"})
	if err != nil {
		t.Fatal(err)
	}
	runner.observed = WorkloadFinished
	runner.deleting = true
	runner.failure = "workload is being deleted"
	ref, err := svc.grants.Sandbox(context.Background(), killGrant, "measurement", resp.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.FinishRunning(context.Background(), killGrant, ref); err != nil {
		t.Fatal(err)
	}
	after, err := svc.grants.Sandbox(context.Background(), killGrant, "measurement", resp.SandboxID)
	if err != nil || after.State != runtimev1alpha1.SandboxRunning {
		t.Fatalf("state=%s reason=%q err=%v", after.State, after.EndReason, err)
	}
}

func countOf(list []string, value string) int {
	n := 0
	for _, item := range list {
		if item == value {
			n++
		}
	}
	return n
}

// TestReplayDigestIgnoresEmptyFieldsAndCoversEnv checks a replay that omits an
// empty resources object matches, and one that adds an env name does not.
func TestReplayDigestIgnoresEmptyFieldsAndCoversEnv(t *testing.T) {
	svc, _, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	md := map[string]string{"agent-sandbox.io/idempotency-key": "d1"}
	first, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: md, Resources: &CreateResources{}})
	if err != nil {
		t.Fatal(err)
	}
	again, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: md})
	if err != nil || again.SandboxID != first.SandboxID {
		t.Fatalf("replay without empty resources: id=%s err=%v", again.SandboxID, err)
	}
	_, _, err = svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: md, EnvVars: map[string]string{"FOO": "x"}})
	if !grant.IsReason(err, "idempotency_request_mismatch") {
		t.Fatalf("replay with another env: err=%v", err)
	}
}

// TestFinishRunningEndsTheSandboxBeforeDeletingTheWorkload checks a finished
// Workload is deleted only after the sandbox end is recorded.
func TestFinishRunningEndsTheSandboxBeforeDeletingTheWorkload(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	resp, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "ar-01ja-runner-g1"})
	if err != nil {
		t.Fatal(err)
	}
	runner.observed = WorkloadFinished
	var reasonAtDelete string
	runner.onDelete = func(id string) {
		ref, _ := svc.grants.Sandbox(context.Background(), killGrant, "measurement", id)
		reasonAtDelete = ref.EndReason
	}
	ref, err := svc.grants.Sandbox(context.Background(), killGrant, "measurement", resp.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.FinishRunning(context.Background(), killGrant, ref); err != nil {
		t.Fatal(err)
	}
	if reasonAtDelete != workloadFinishedReason {
		t.Fatalf("end reason at delete=%q", reasonAtDelete)
	}
}

// TestKillDeletesWorkloadOfFailedCreate checks DELETE of a sandbox whose
// create failed still deletes its Workload.
func TestKillDeletesWorkloadOfFailedCreate(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	runner.fail = errors.New("admission timed out")
	resp, _, err := svc.Create(context.Background(), key, CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Metadata:   map[string]string{asyncMetadata: "true"},
	})
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		ref, _ := svc.grants.Sandbox(context.Background(), killGrant, "measurement", resp.SandboxID)
		if ref.State == runtimev1alpha1.SandboxEnded {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("create did not end")
		}
		time.Sleep(10 * time.Millisecond)
	}
	runner.deleted = nil
	if err := svc.Kill(context.Background(), key, resp.SandboxID); err != nil {
		t.Fatal(err)
	}
	if countOf(runner.deleted, resp.SandboxID) != 1 {
		t.Fatalf("deleted=%v", runner.deleted)
	}
}

// TestGetReportsPendingAndEndedSyncSandbox checks GET reports the state of a
// sandbox created without async while it is pending and after it ended.
func TestGetReportsPendingAndEndedSyncSandbox(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1"})
		done <- err
	}()
	awaitStarted(t, runner.started, done)
	listed, err := svc.List(context.Background(), key, "", "pending", "", 0)
	if err != nil || len(listed.Sandboxes) != 1 {
		t.Fatalf("listed=%+v err=%v", listed, err)
	}
	id := listed.Sandboxes[0].SandboxID
	got, err := svc.Get(context.Background(), key, id)
	if err != nil || got.State != runtimev1alpha1.SandboxPending {
		t.Fatalf("pending get=%+v err=%v", got, err)
	}
	if err := svc.Kill(context.Background(), key, id); err != nil {
		t.Fatal(err)
	}
	close(runner.hold)
	<-done
	got, err = svc.Get(context.Background(), key, id)
	if err != nil || got.State != runtimev1alpha1.SandboxEnded || got.EndReason != "killed" {
		t.Fatalf("ended get=%+v err=%v", got, err)
	}
}

// TestKillOfEndedSandboxIgnoresDeleteFailure checks DELETE of a sandbox that
// had already ended succeeds when its Workload delete fails.
func TestKillOfEndedSandboxIgnoresDeleteFailure(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	resp, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1"})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Kill(context.Background(), key, resp.SandboxID); err != nil {
		t.Fatal(err)
	}
	runner.deleteFail = 1
	if err := svc.Kill(context.Background(), key, resp.SandboxID); err != nil {
		t.Fatalf("repeated kill err=%v", err)
	}
	if countOf(runner.deleted, resp.SandboxID) != 2 {
		t.Fatalf("deleted=%v", runner.deleted)
	}
}
