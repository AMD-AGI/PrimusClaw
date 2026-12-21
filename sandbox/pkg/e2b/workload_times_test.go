// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

const timesTemplate = "ar-01ja-runner-g1"

// stamp is the form the sandbox bodies carry a time in.
func stamp(at time.Time) string { return at.UTC().Format(time.RFC3339) }

// runningSandbox creates a sandbox whose Workload started at started and
// stops at deadline.
func runningSandbox(t *testing.T, svc *Service, runner *fakeRunner, key string, started, deadline time.Time) string {
	t.Helper()
	runner.observed = WorkloadRunning
	runner.startedAt, runner.timeoutAt = started, deadline
	created, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: timesTemplate, Timeout: 60})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	return created.SandboxID
}

// TestDetailFollowsTheWorkloadTimes checks startedAt, endAt and timeoutAt of a
// running sandbox are the start and the deadline of its Workload, in the
// detail, in a list and on the sandbox record, also after set_timeout.
func TestDetailFollowsTheWorkloadTimes(t *testing.T) {
	svc, runner, keys := testPlane(t, 3600, []int32{1}, 2)
	ctx, key := context.Background(), keys["measurement"]
	started := time.Now().UTC().Truncate(time.Second).Add(-3 * time.Second)
	deadline := started.Add(63 * time.Second)
	id := runningSandbox(t, svc, runner, key, started, deadline)

	check := func(step string, deadline time.Time) {
		t.Helper()
		got, err := svc.Detail(ctx, key, id)
		if err != nil || got.State != runtimev1alpha1.SandboxRunning ||
			got.StartedAt != stamp(started) || got.EndAt != stamp(deadline) || got.TimeoutAt != stamp(deadline) {
			t.Fatalf("%s: detail startedAt=%s endAt=%s timeoutAt=%s state=%s err=%v, want %s and %s",
				step, got.StartedAt, got.EndAt, got.TimeoutAt, got.State, err, stamp(started), stamp(deadline))
		}
		listed, err := svc.List(ctx, key, "", "", "", 0)
		if err != nil || len(listed.Sandboxes) != 1 || listed.Sandboxes[0].StartedAt != stamp(started) ||
			listed.Sandboxes[0].EndAt != stamp(deadline) || listed.Sandboxes[0].TimeoutAt != stamp(deadline) {
			t.Fatalf("%s: list = %+v, %v", step, listed.Sandboxes, err)
		}
		ref, err := svc.grants.Sandbox(ctx, "gr-01jb7m9k2x", "measurement", id)
		if err != nil || !ref.RunningAt.Time.Equal(started) || !ref.TimeoutAt.Time.Equal(deadline) {
			t.Fatalf("%s: record runningAt=%s timeoutAt=%s err=%v", step, ref.RunningAt, ref.TimeoutAt, err)
		}
	}
	check("after the create", deadline)

	moved := started.Add(547 * time.Second)
	runner.onTimeout = func(time.Duration) { runner.timeoutAt = moved }
	if err := svc.Timeout(ctx, key, id, 304); err != nil {
		t.Fatalf("set timeout: %v", err)
	}
	if len(runner.timeouts) != 1 || runner.timeouts[0] != 304*time.Second {
		t.Fatalf("timeouts = %v", runner.timeouts)
	}
	check("after set_timeout", moved)
}

// TestSetTimeoutCountsFromTheTimeItIsSet checks endAt of a sandbox whose
// runner reports no Workload times: the timeout of the create counts from the
// time the sandbox ran, and a later timeout from the time it was set.
func TestSetTimeoutCountsFromTheTimeItIsSet(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	plane, _, _, _, _ := keyPlane(t, func() time.Time { return now })
	ctx := context.Background()
	created, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Timeout: 300})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	started := now
	got, err := plane.Detail(ctx, "ak-bob", created.SandboxID)
	if err != nil || got.StartedAt != stamp(started) || got.EndAt != stamp(started.Add(300*time.Second)) || got.TimeoutAt != got.EndAt {
		t.Fatalf("detail after the create = %+v, %v", got.SandboxResponse, err)
	}
	now = now.Add(239 * time.Second)
	if err := plane.Timeout(ctx, "ak-bob", created.SandboxID, 304); err != nil {
		t.Fatalf("set timeout: %v", err)
	}
	got, err = plane.Detail(ctx, "ak-bob", created.SandboxID)
	if want := stamp(started.Add(543 * time.Second)); err != nil || got.StartedAt != stamp(started) || got.EndAt != want || got.TimeoutAt != want {
		t.Fatalf("detail after set_timeout: startedAt=%s endAt=%s timeoutAt=%s err=%v, want endAt %s",
			got.StartedAt, got.EndAt, got.TimeoutAt, err, want)
	}
}

// TestEndedSandboxKeepsTheWorkloadTimes checks an ended sandbox reports the
// start, the end and the deadline of its Workload.
func TestEndedSandboxKeepsTheWorkloadTimes(t *testing.T) {
	svc, runner, keys := testPlane(t, 3600, []int32{1}, 2)
	ctx, key := context.Background(), keys["measurement"]
	started := time.Now().UTC().Truncate(time.Second).Add(-100 * time.Second)
	deadline := started.Add(600 * time.Second)
	id := runningSandbox(t, svc, runner, key, started, deadline)

	ended := started.Add(80 * time.Second)
	runner.observed = WorkloadFinished
	runner.failure = "workload " + id + " phase Failed: OOMKilled"
	runner.endedAt = ended
	got, err := svc.Detail(ctx, key, id)
	if err != nil || got.State != runtimev1alpha1.SandboxEnded || !strings.HasPrefix(got.EndReason, "workload_finished: ") ||
		got.StartedAt != stamp(started) || got.EndAt != stamp(ended) || got.TimeoutAt != stamp(deadline) {
		t.Fatalf("ended startedAt=%s endAt=%s timeoutAt=%s state=%s reason=%q err=%v",
			got.StartedAt, got.EndAt, got.TimeoutAt, got.State, got.EndReason, err)
	}
}

// TestSandboxEndedAtItsDeadlineIsExpired checks a sandbox ends as expired,
// with endAt at or after timeoutAt, when the platform stopped its Workload at
// the deadline or removed it after the deadline, and as workload_finished
// with endAt before timeoutAt otherwise.
func TestSandboxEndedAtItsDeadlineIsExpired(t *testing.T) {
	started := time.Now().UTC().Truncate(time.Second).Add(-100 * time.Second)
	deadline := started.Add(60 * time.Second)
	for _, c := range []struct {
		name, phase, failure string
		endedAt              time.Time
		reason               string
		endAt                time.Time
	}{
		{"stopped at its deadline", WorkloadFinished, "workload sbx-1 phase Stopped: the workload has timed out", deadline.Add(time.Second),
			grant.ExpiredReason, deadline.Add(time.Second)},
		{"failed before its deadline", WorkloadFinished, "workload sbx-1 phase Failed: OOMKilled", deadline.Add(-10 * time.Second),
			"workload_finished: workload sbx-1 phase Failed: OOMKilled", deadline.Add(-10 * time.Second)},
		{"removed after its deadline", WorkloadMissing, "", time.Time{}, grant.ExpiredReason, deadline},
	} {
		t.Run(c.name, func(t *testing.T) {
			svc, runner, keys := testPlane(t, 3600, []int32{1}, 2)
			ctx, key := context.Background(), keys["measurement"]
			id := runningSandbox(t, svc, runner, key, started, deadline)
			runner.observed, runner.failure, runner.endedAt = c.phase, c.failure, c.endedAt
			got, err := svc.Detail(ctx, key, id)
			if err != nil || got.State != runtimev1alpha1.SandboxEnded || got.EndReason != c.reason ||
				got.EndAt != stamp(c.endAt) || got.TimeoutAt != stamp(deadline) {
				t.Fatalf("state=%s reason=%q endAt=%s timeoutAt=%s err=%v, want %q at %s",
					got.State, got.EndReason, got.EndAt, got.TimeoutAt, err, c.reason, stamp(c.endAt))
			}
			if len(runner.deleted) != 1 || runner.deleted[0] != id {
				t.Fatalf("deleted = %v", runner.deleted)
			}
		})
	}
}

// TestRemovedWorkloadBeforeTheDeadlineStaysRunning checks a detail does not
// end a sandbox whose Workload is not found before its deadline.
func TestRemovedWorkloadBeforeTheDeadlineStaysRunning(t *testing.T) {
	svc, runner, keys := testPlane(t, 3600, []int32{1}, 2)
	ctx, key := context.Background(), keys["measurement"]
	started := time.Now().UTC().Truncate(time.Second).Add(-10 * time.Second)
	id := runningSandbox(t, svc, runner, key, started, started.Add(600*time.Second))
	runner.observed = WorkloadMissing
	got, err := svc.Detail(ctx, key, id)
	if err != nil || got.State != runtimev1alpha1.SandboxRunning || len(runner.deleted) != 0 {
		t.Fatalf("state=%s deleted=%v err=%v", got.State, runner.deleted, err)
	}
}

// TestListChecksTheWorkloads checks a list leaves out a running sandbox whose
// Workload finished and ends it.
func TestListChecksTheWorkloads(t *testing.T) {
	svc, runner, keys := testPlane(t, 3600, []int32{1}, 4)
	ctx, key := context.Background(), keys["measurement"]
	started := time.Now().UTC().Truncate(time.Second).Add(-30 * time.Second)
	deadline := started.Add(600 * time.Second)
	gone := runningSandbox(t, svc, runner, key, started, deadline)
	kept := runningSandbox(t, svc, runner, key, started, deadline)

	runner.phases = map[string]string{gone: WorkloadFinished}
	runner.failure = "workload " + gone + " phase Failed"
	for _, list := range []func() (ListResponse, error){
		func() (ListResponse, error) { return svc.List(ctx, key, "", "", "", 0) },
		func() (ListResponse, error) { return svc.ListExtended(ctx, key, "", "running,pending", "", 0) },
	} {
		listed, err := list()
		if err != nil || len(listed.Sandboxes) != 1 || listed.Sandboxes[0].SandboxID != kept ||
			listed.Sandboxes[0].State != runtimev1alpha1.SandboxRunning || listed.Sandboxes[0].EndAt != stamp(deadline) {
			t.Fatalf("list = %+v, %v", listed.Sandboxes, err)
		}
	}
	ended, err := svc.Detail(ctx, key, gone)
	if err != nil || ended.State != runtimev1alpha1.SandboxEnded || !strings.HasPrefix(ended.EndReason, "workload_finished") {
		t.Fatalf("ended = %+v, %v", ended.SandboxResponse, err)
	}
	if len(runner.deleted) != 1 || runner.deleted[0] != gone {
		t.Fatalf("deleted = %v", runner.deleted)
	}
}

// TestSandboxKeyReadsItsSandboxStates checks a sandbox key reads the detail of
// a sandbox it created while it is pending, running and ended, reads and sets
// its network policy, and that another sandbox key does neither.
func TestSandboxKeyReadsItsSandboxStates(t *testing.T) {
	gin.SetMode(gin.TestMode)
	plane, runner, _, _, _ := keyPlane(t, nil)
	sw := &fakeSwitcher{}
	plane.egress = sw
	key := issueKey(t, plane, KeyBody{Name: "ticket-1"})
	other := issueKey(t, plane, KeyBody{Name: "ticket-2"})
	r := gin.New()
	NewHandler(plane).Mount(r)
	do := func(method, path, apiKey, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-API-KEY", apiKey)
		r.ServeHTTP(w, req)
		return w
	}
	runner.started, runner.hold = make(chan struct{}), make(chan struct{})
	created, status, err := plane.Create(context.Background(), key.Key, CreateBody{
		TemplateID: "off-tpl", Metadata: map[string]string{asyncMetadata: "true"},
	})
	if err != nil || status != http.StatusAccepted {
		t.Fatalf("create status=%d err=%v", status, err)
	}
	awaitStarted(t, runner.started, make(chan error))
	path := "/ext/v1/sandboxes/" + created.SandboxID
	detail := func(step string) SandboxDetail {
		t.Helper()
		w := do(http.MethodGet, path, key.Key, "")
		var got SandboxDetail
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != http.StatusOK {
			t.Fatalf("%s: detail = %d %s (%v)", step, w.Code, w.Body.String(), err)
		}
		for _, p := range []string{path, path + "/network"} {
			if w := do(http.MethodGet, p, other.Key, ""); w.Code != http.StatusNotFound {
				t.Fatalf("%s: %s with another key = %d %s", step, p, w.Code, w.Body.String())
			}
		}
		return got
	}

	if got := detail("pending"); got.State != runtimev1alpha1.SandboxPending || got.EndAt != "" || got.TimeoutAt != "" {
		t.Fatalf("pending = %+v", got.SandboxResponse)
	}

	started := time.Now().UTC().Truncate(time.Second)
	deadline := started.Add(300 * time.Second)
	runner.observed = WorkloadRunning
	runner.startedAt, runner.timeoutAt = started, deadline
	runner.pods = []WorkloadPod{{Name: "p-0", Phase: "Running", Node: "n1"}}
	close(runner.hold)
	wait := time.Now().Add(10 * time.Second)
	for detail("starting").State != runtimev1alpha1.SandboxRunning {
		if time.Now().After(wait) {
			t.Fatal("sandbox did not run")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := detail("running"); got.StartedAt != stamp(started) || got.EndAt != stamp(deadline) || got.TimeoutAt != stamp(deadline) ||
		len(got.Pods) != 1 || got.Pods[0].Node != "n1" {
		t.Fatalf("running = %+v", got.SandboxResponse)
	}
	if w := do(http.MethodGet, path+"/network", key.Key, ""); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"policy":"default"`) {
		t.Fatalf("network get = %d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPut, path+"/network", key.Key, `{"policy":"llm-only"}`); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"policy":"llm-only"`) {
		t.Fatalf("network put = %d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPut, path+"/network", other.Key, `{"policy":"default"}`); w.Code != http.StatusNotFound {
		t.Fatalf("network put with another key = %d %s", w.Code, w.Body.String())
	}
	if len(sw.sets) != 1 || sw.sets[0] != created.SandboxID+"=llm-only" {
		t.Fatalf("sets = %v", sw.sets)
	}

	runner.observed, runner.failure = WorkloadFinished, "workload "+created.SandboxID+" phase Failed: OOMKilled"
	if got := detail("ended"); got.State != runtimev1alpha1.SandboxEnded || !strings.HasPrefix(got.EndReason, "workload_finished: ") ||
		got.StartedAt != stamp(started) || got.TimeoutAt != stamp(deadline) {
		t.Fatalf("ended = %+v", got.SandboxResponse)
	}
}

// TestListContinuesAfterASandboxEndedOnThePage checks a list continued with
// nextToken returns every running sandbox after a page ended one.
func TestListContinuesAfterASandboxEndedOnThePage(t *testing.T) {
	svc, runner, keys := testPlane(t, 3600, []int32{1}, 4)
	ctx, key := context.Background(), keys["measurement"]
	started := time.Now().UTC().Truncate(time.Second).Add(-30 * time.Second)
	deadline := started.Add(600 * time.Second)
	var ids []string
	for range 3 {
		ids = append(ids, runningSandbox(t, svc, runner, key, started, deadline))
	}
	sort.Strings(ids)
	runner.phases = map[string]string{ids[0]: WorkloadFinished}
	runner.failure = "workload " + ids[0] + " phase Failed"

	var got []string
	token := ""
	for range len(ids) + 1 {
		listed, err := svc.List(ctx, key, "", "", token, 1)
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		for _, sb := range listed.Sandboxes {
			got = append(got, sb.SandboxID)
		}
		if token = listed.NextToken; token == "" {
			break
		}
	}
	if strings.Join(got, ",") != strings.Join(ids[1:], ",") {
		t.Fatalf("listed %v, want %v", got, ids[1:])
	}
}

// TestCreateDoesNotWaitOnAStalledWorkloadRead checks a create returns the
// running sandbox, with the times the control plane recorded, when the read
// of the Workload times does not return.
func TestCreateDoesNotWaitOnAStalledWorkloadRead(t *testing.T) {
	svc, runner, keys := testPlane(t, 3600, []int32{1}, 2)
	ctx, key := context.Background(), keys["measurement"]
	wait := workloadTimesWait
	workloadTimesWait = 50 * time.Millisecond
	t.Cleanup(func() { workloadTimesWait = wait })
	runner.observed, runner.stallObserve = WorkloadRunning, true

	type created struct {
		id  string
		err error
	}
	done := make(chan created, 1)
	go func() {
		resp, _, err := svc.Create(ctx, key, CreateBody{TemplateID: timesTemplate, Timeout: 60})
		done <- created{resp.SandboxID, err}
	}()
	var got created
	select {
	case got = <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the create waits on the read of the Workload times")
	}
	if got.err != nil {
		t.Fatalf("create: %v", got.err)
	}
	ref, err := svc.grants.Sandbox(ctx, "gr-01jb7m9k2x", "measurement", got.id)
	if err != nil || ref.State != runtimev1alpha1.SandboxRunning || !ref.TimeoutAt.Time.Equal(ref.RunningAt.Add(60*time.Second)) {
		t.Fatalf("record state=%s runningAt=%s timeoutAt=%s err=%v", ref.State, ref.RunningAt, ref.TimeoutAt, err)
	}
}

// TestFailedSetTimeoutKeepsTheWorkloadDeadline checks the sandbox record
// keeps the deadline of its Workload when the runner does not set a timeout.
func TestFailedSetTimeoutKeepsTheWorkloadDeadline(t *testing.T) {
	svc, runner, keys := testPlane(t, 3600, []int32{1}, 2)
	ctx, key := context.Background(), keys["measurement"]
	started := time.Now().UTC().Truncate(time.Second).Add(-3 * time.Second)
	deadline := started.Add(63 * time.Second)
	id := runningSandbox(t, svc, runner, key, started, deadline)

	runner.timeoutFail = errors.New("patch refused")
	if err := svc.Timeout(ctx, key, id, 304); !grant.IsReason(err, "sandbox_timeout_failed") {
		t.Fatalf("set timeout = %v, want sandbox_timeout_failed", err)
	}
	ref, err := svc.grants.Sandbox(ctx, "gr-01jb7m9k2x", "measurement", id)
	if err != nil || !ref.TimeoutAt.Time.Equal(deadline) {
		t.Fatalf("record timeoutAt=%s err=%v, want %s", ref.TimeoutAt, err, deadline)
	}
}

// TestAdoptedSandboxTakesTheDeadlineAfterTheAdoption checks a pending sandbox
// whose Workload is adopted records the deadline the Workload reports once
// the adoption has set its timeout.
func TestAdoptedSandboxTakesTheDeadlineAfterTheAdoption(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
	ctx := context.Background()
	entered := make(chan struct{})
	runner.started = entered
	runner.hold = make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Create(ctx, keys["measurement"], CreateBody{TemplateID: "runner", Timeout: 300})
		done <- err
	}()
	awaitStarted(t, entered, done)
	refs, err := svc.grants.ListRoleSandboxes(ctx, "gr-01jb7m9k2x", "measurement")
	if err != nil || len(refs) != 1 || refs[0].State != runtimev1alpha1.SandboxPending {
		t.Fatalf("refs=%+v err=%v", refs, err)
	}

	started := time.Now().UTC().Truncate(time.Second).Add(-40 * time.Second)
	aligned := started.Add(340 * time.Second)
	runner.observed = WorkloadRunning
	runner.startedAt, runner.timeoutAt = started, started.Add(300*time.Second)
	runner.onAdopt = func(time.Duration) { runner.timeoutAt = aligned }
	if err := svc.PromotePending(ctx, "gr-01jb7m9k2x", refs[0]); err != nil {
		t.Fatal(err)
	}
	ref, err := svc.grants.Sandbox(ctx, "gr-01jb7m9k2x", "measurement", refs[0].ID)
	if err != nil || ref.State != runtimev1alpha1.SandboxRunning || !ref.RunningAt.Time.Equal(started) || !ref.TimeoutAt.Time.Equal(aligned) {
		t.Fatalf("record state=%s runningAt=%s timeoutAt=%s err=%v, want the deadline %s", ref.State, ref.RunningAt, ref.TimeoutAt, err, aligned)
	}
	close(runner.hold)
	<-done
}
