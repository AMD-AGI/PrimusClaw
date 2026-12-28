// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// keyService returns a Service with an owner policy that gives every account two sandboxes.
func keyService(t *testing.T, intercept ...interceptor.Funcs) *Service {
	t.Helper()
	svc, _, _, _ := testService(t, time.Now(), intercept...)
	policy := OwnerPolicy{
		Templates: []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1}, Spec: json.RawMessage(storeSpec)}},
		Default:   &OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: 3600},
	}
	if err := svc.ApplyOwnerPolicy(context.Background(), policy, false); err != nil {
		t.Fatal(err)
	}
	return svc
}

// issueTestKey issues a sandbox key of u-123 for lab and returns its id.
func issueTestKey(svc *Service) (string, error) {
	view, _, err := svc.IssueSandboxKey(context.Background(), SandboxKeyRequest{
		Token: identity.Token{Subject: "u-123", Username: "alice"}, ParentKey: "ak-test", Workspace: "lab",
	})
	return view.ID, err
}

// keyBegin is the charge of one sandbox on the sandbox key record id.
func keyBegin(id, sandboxID string, account *AccountUsage) BeginRequest {
	return BeginRequest{GrantID: id, Role: defaultOwnerRole, SandboxID: sandboxID, TemplateID: "user-tpl",
		UserTemplate: true, IdempotencyKey: "idem-" + sandboxID, Account: account}
}

// TestSandboxKeyLimitUnderConcurrentIssues checks that keys issued at the same
// moment do not take an account past the limit, and that the account then
// holds keys up to the limit and no more.
func TestSandboxKeyLimitUnderConcurrentIssues(t *testing.T) {
	const limit = 8
	svc := keyService(t)
	svc.maxKeys = limit
	ctx := context.Background()
	// The account already holds usable keys, six below the limit.
	for i := 0; i < limit-6; i++ {
		held := &runtimev1alpha1.SandboxGrant{
			ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("key-held-%03d", i), Namespace: svc.namespace},
			Spec: runtimev1alpha1.SandboxGrantSpec{
				Owner:      runtimev1alpha1.GrantOwner{UserID: "u-123", Workspaces: []string{"lab"}},
				ExpiresAt:  metav1.NewTime(time.Now().Add(time.Hour)),
				SandboxKey: &runtimev1alpha1.GrantSandboxKey{},
			},
		}
		if err := svc.client.Create(ctx, held); err != nil {
			t.Fatal(err)
		}
	}
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if _, err := issueTestKey(svc); err != nil && !IsReason(err, "key_limit_exceeded") {
				t.Errorf("concurrent issue: %v", err)
			}
		}()
	}
	close(start)
	wg.Wait()
	listed, err := svc.ListSandboxKeys(ctx, "u-123")
	if err != nil || len(listed) > limit {
		t.Fatalf("%d keys after concurrent issues (%v), limit %d", len(listed), err, limit)
	}
	for held := len(listed); held < limit; held++ {
		if _, err := issueTestKey(svc); err != nil {
			t.Fatalf("issue below the limit, %d held: %v", held, err)
		}
	}
	_, err = issueTestKey(svc)
	var op *OpError
	if !errors.As(err, &op) || op.Status != http.StatusTooManyRequests || op.Reason != "key_limit_exceeded" {
		t.Fatalf("issue at the limit = %v, want 429 key_limit_exceeded", err)
	}
	if listed, err := svc.ListSandboxKeys(ctx, "u-123"); err != nil || len(listed) != limit {
		t.Fatalf("%d keys at the limit of %d (%v)", len(listed), limit, err)
	}
}

// TestSandboxKeyIssueLeavesNoRecordAfterAFailedStatusUpdate checks that a key
// whose record could not be made active is removed, also when the request
// ended while the record was written.
func TestSandboxKeyIssueLeavesNoRecordAfterAFailedStatusUpdate(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	failing := false
	svc := keyService(t, interceptor.Funcs{
		SubResourceUpdate: func(ctx context.Context, cl client.Client, sub string, obj client.Object, opts ...client.SubResourceUpdateOption) error {
			if failing {
				cancel()
				return errors.New("status update failed")
			}
			return cl.SubResource(sub).Update(ctx, obj, opts...)
		},
		// A request that ended is refused, as the API server client refuses it.
		Delete: func(ctx context.Context, cl client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			return cl.Delete(ctx, obj, opts...)
		},
	})
	failing = true
	_, _, err := svc.IssueSandboxKey(ctx, SandboxKeyRequest{
		Token: identity.Token{Subject: "u-123", Username: "alice"}, ParentKey: "ak-test", Workspace: "lab",
	})
	var op *OpError
	if !errors.As(err, &op) || op.Status != http.StatusInternalServerError || op.Reason != "grant_status_failed" {
		t.Fatalf("issue = %v, want 500 grant_status_failed", err)
	}
	failing = false
	if listed, err := svc.ListSandboxKeys(context.Background(), "u-123"); err != nil || len(listed) != 0 {
		t.Fatalf("%d keys after the failed issue (%v), want none", len(listed), err)
	}
}

// TestSandboxKeyIssueNeedsItsEgressPolicyStored checks that a key with an
// egress policy is issued only when its record stores the policy: where the
// API server drops the field, as it does with a CRD that lacks it, no key is
// returned and no record is left. A key without one is issued there.
func TestSandboxKeyIssueNeedsItsEgressPolicyStored(t *testing.T) {
	dropped := false
	svc := keyService(t, interceptor.Funcs{
		Create: func(ctx context.Context, cl client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
			if g, ok := obj.(*runtimev1alpha1.SandboxGrant); ok && dropped && g.Spec.SandboxKey != nil {
				g.Spec.SandboxKey.EgressPolicy = ""
			}
			return cl.Create(ctx, obj, opts...)
		},
	})
	ctx := context.Background()
	issue := func(policy string) (SandboxKeyView, string, error) {
		return svc.IssueSandboxKey(ctx, SandboxKeyRequest{
			Token: identity.Token{Subject: "u-123", Username: "alice"}, ParentKey: "ak-test", Workspace: "lab", EgressPolicy: policy,
		})
	}
	view, key, err := issue("llm-only")
	if err != nil || key == "" || view.EgressPolicy != "llm-only" {
		t.Fatalf("issue = %+v, %v, want a key with llm-only", view, err)
	}
	if g, err := svc.get(ctx, view.ID); err != nil || g.Spec.SandboxKey.EgressPolicy != "llm-only" {
		t.Fatalf("record = %+v, %v, want llm-only stored", g.Spec.SandboxKey, err)
	}

	dropped = true
	_, key, err = issue("llm-only")
	var op *OpError
	if key != "" || !errors.As(err, &op) || op.Status != http.StatusInternalServerError || op.Reason != "grant_status_failed" {
		t.Fatalf("issue without the field stored = key %t, %v, want no key and 500 grant_status_failed", key != "", err)
	}
	var cause *OpError
	if !errors.As(errors.Unwrap(op), &cause) || cause.Reason != "egress_policy_not_stored" ||
		!strings.Contains(cause.Detail, "spec.sandboxKey.egressPolicy") || !strings.Contains(cause.Detail, "CRD") {
		t.Fatalf("cause = %v, want egress_policy_not_stored naming the field and the CRD", errors.Unwrap(op))
	}
	if listed, err := svc.ListSandboxKeys(ctx, "u-123"); err != nil || len(listed) != 1 {
		t.Fatalf("%d keys after the refused issue (%v), want 1", len(listed), err)
	}
	if _, key, err := issue(""); err != nil || key == "" {
		t.Fatalf("issue without an egress policy: %v", err)
	}
}

// TestSandboxKeyIssueNeedsItsTemplatesStored checks that a key with templates is issued only when its record stores
// them: where the API server drops the field, as it does with a CRD that lacks it, no key is returned and no record is
// left. A key without templates is issued there.
func TestSandboxKeyIssueNeedsItsTemplatesStored(t *testing.T) {
	dropped := false
	svc := keyService(t, interceptor.Funcs{
		Create: func(ctx context.Context, cl client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
			if g, ok := obj.(*runtimev1alpha1.SandboxGrant); ok && dropped && g.Spec.SandboxKey != nil {
				g.Spec.SandboxKey.Templates = nil
			}
			return cl.Create(ctx, obj, opts...)
		},
	})
	ctx := context.Background()
	issue := func(templates ...string) (SandboxKeyView, string, error) {
		return svc.IssueSandboxKey(ctx, SandboxKeyRequest{
			Token: identity.Token{Subject: "u-123", Username: "alice"}, ParentKey: "ak-test", Workspace: "lab", Templates: templates,
		})
	}
	view, key, err := issue("tpl-a", "tpl-b")
	if err != nil || key == "" || strings.Join(view.Templates, ",") != "tpl-a,tpl-b" {
		t.Fatalf("issue = %+v, %v, want a key with two templates", view, err)
	}

	dropped = true
	_, key, err = issue("tpl-a")
	var op, cause *OpError
	if key != "" || !errors.As(err, &op) || op.Status != http.StatusInternalServerError || op.Reason != "grant_status_failed" {
		t.Fatalf("issue without the field stored = key %t, %v, want no key and 500 grant_status_failed", key != "", err)
	}
	if !errors.As(errors.Unwrap(op), &cause) || cause.Reason != "templates_not_stored" ||
		!strings.Contains(cause.Detail, "spec.sandboxKey.templates") || !strings.Contains(cause.Detail, "CRD") {
		t.Fatalf("cause = %v, want templates_not_stored naming the field and the CRD", errors.Unwrap(op))
	}
	if listed, err := svc.ListSandboxKeys(ctx, "u-123"); err != nil || len(listed) != 1 {
		t.Fatalf("%d keys after the refused issue (%v), want 1", len(listed), err)
	}
	if _, key, err := issue(); err != nil || key == "" {
		t.Fatalf("issue without templates: %v", err)
	}
}

// TestBeginSandboxChargesAgainAfterAccountRecheck checks the charge of a
// sandbox whose account passed its quota while the sandbox was charged: it is
// made again once the account has room, is refused without a further attempt
// while the other records fill the quota, and is made four times at most.
func TestBeginSandboxChargesAgainAfterAccountRecheck(t *testing.T) {
	ctx := context.Background()
	quota := OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: 3600}
	// held returns what the record id holds in flight and how many sandbox refs it keeps.
	held := func(t *testing.T, svc *Service, id string) (runtimev1alpha1.GrantRoleUsage, int) {
		t.Helper()
		g, err := svc.get(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		return g.Status.Usage[defaultOwnerRole], len(g.Status.Sandboxes)
	}
	// setup issues two keys and charges two sandboxes on the first.
	setup := func(t *testing.T, svc *Service) (first, second string) {
		t.Helper()
		var err error
		if first, err = issueTestKey(svc); err != nil {
			t.Fatal(err)
		}
		if second, err = issueTestKey(svc); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"sbx-a", "sbx-b"} {
			if _, err := svc.BeginSandbox(ctx, keyBegin(first, id, nil)); err != nil {
				t.Fatalf("charge %s: %v", id, err)
			}
		}
		return first, second
	}

	t.Run("the account has room after the wait", func(t *testing.T) {
		svc := keyService(t)
		first, second := setup(t, svc)
		// The second key holds one of the two sandboxes of the account.
		if err := svc.Release(ctx, first, "sbx-b", 0); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.BeginSandbox(ctx, keyBegin(second, "sbx-d", nil)); err != nil {
			t.Fatal(err)
		}
		var waits []int
		svc.recheckWait = func(_ context.Context, attempt int) error {
			waits = append(waits, attempt)
			return svc.Release(ctx, first, "sbx-a", 0)
		}
		// The usage of the account was read before the first key was charged.
		ref, err := svc.BeginSandbox(ctx, keyBegin(second, "sbx-c", &AccountUsage{Quota: quota}))
		if err != nil || ref.ID != "sbx-c" || ref.State != runtimev1alpha1.SandboxPending {
			t.Fatalf("charge after the wait: ref = %+v, err = %v", ref, err)
		}
		if !reflect.DeepEqual(waits, []int{1}) {
			t.Fatalf("waits = %v, want one wait after the first attempt", waits)
		}
		if usage, refs := held(t, svc, second); usage.Sandboxes != 2 || refs != 2 {
			t.Fatalf("the record holds %+v in %d refs, want two sandboxes", usage, refs)
		}
		if sandboxes, _, err := svc.accountHeld(ctx, "u-123", "", accountScope{}); err != nil || sandboxes != 2 {
			t.Fatalf("the account holds %d sandboxes (%v), want 2", sandboxes, err)
		}
	})

	t.Run("the other records fill the quota", func(t *testing.T) {
		svc := keyService(t)
		_, second := setup(t, svc)
		var waits []int
		svc.recheckWait = func(_ context.Context, attempt int) error {
			waits = append(waits, attempt)
			return nil
		}
		begin := keyBegin(second, "sbx-c", &AccountUsage{Quota: quota})
		_, err := svc.BeginSandbox(ctx, begin)
		var op *OpError
		if !errors.As(err, &op) || op.Status != http.StatusTooManyRequests || op.Reason != "grant_quota_exceeded" {
			t.Fatalf("charge past the quota = %v, want 429 grant_quota_exceeded", err)
		}
		if !reflect.DeepEqual(waits, []int{1}) {
			t.Fatalf("waits = %v, want one wait after the first attempt", waits)
		}
		if usage, refs := held(t, svc, second); usage != (runtimev1alpha1.GrantRoleUsage{}) || refs != 0 {
			t.Fatalf("the record holds %+v in %d refs, want nothing", usage, refs)
		}
	})

	t.Run("the account passes its quota on every attempt", func(t *testing.T) {
		var svc *Service
		var first, second string
		fills := 0
		// Between the charge on the second key and the reading of the account that follows it,
		// the first key is charged with one more sandbox.
		svc = keyService(t, interceptor.Funcs{
			List: func(ctx context.Context, cl client.WithWatch, list client.ObjectList, opts ...client.ListOption) error {
				if second != "" {
					g, err := svc.get(ctx, second)
					if err != nil {
						return err
					}
					if g.Status.Usage[defaultOwnerRole].Sandboxes == 1 {
						fills++
						if _, err := svc.BeginSandbox(ctx, keyBegin(first, fmt.Sprintf("sbx-fill-%d", fills), nil)); err != nil {
							return err
						}
					}
				}
				return cl.List(ctx, list, opts...)
			},
		})
		first, second = setup(t, svc)
		if err := svc.Release(ctx, first, "sbx-a", 0); err != nil {
			t.Fatal(err)
		}
		var waits []int
		svc.recheckWait = func(_ context.Context, attempt int) error {
			waits = append(waits, attempt)
			return svc.Release(ctx, first, fmt.Sprintf("sbx-fill-%d", fills), 0)
		}
		_, err := svc.BeginSandbox(ctx, keyBegin(second, "sbx-c", &AccountUsage{Sandboxes: 1, Quota: quota}))
		var op *OpError
		if !errors.As(err, &op) || op.Status != http.StatusTooManyRequests || op.Reason != "grant_quota_exceeded" {
			t.Fatalf("charge past the quota = %v, want 429 grant_quota_exceeded", err)
		}
		if !reflect.DeepEqual(waits, []int{1, 2, 3}) || fills != 4 {
			t.Fatalf("waits = %v after %d charges, want a wait after each of the first three of four", waits, fills)
		}
		if usage, refs := held(t, svc, second); usage != (runtimev1alpha1.GrantRoleUsage{}) || refs != 0 {
			t.Fatalf("the record holds %+v in %d refs, want nothing", usage, refs)
		}
	})

	t.Run("the wait ends with the request", func(t *testing.T) {
		svc := keyService(t)
		gone, cancel := context.WithCancel(ctx)
		cancel()
		if err := svc.recheckPause(gone, 20); !errors.Is(err, context.Canceled) {
			t.Fatalf("wait of an ended request = %v, want context.Canceled", err)
		}
		began := time.Now()
		if err := svc.recheckPause(ctx, 1); err != nil || time.Since(began) > 10*accountRecheckBackoff {
			t.Fatalf("first wait = %v after %s, want nil within the bound", err, time.Since(began))
		}
	})
}

// TestBeginSandboxKeepsTheAccessTokensOfItsFirstCharge checks that a sandbox that is charged
// again after the account recheck keeps the access token of its create and the one it was
// given between its first charge and the removal of that charge.
func TestBeginSandboxKeepsTheAccessTokensOfItsFirstCharge(t *testing.T) {
	ctx := context.Background()
	var svc *Service
	var second string
	rotated := false
	// A second access token is added between the charge and the reading of the account.
	svc = keyService(t, interceptor.Funcs{
		List: func(ctx context.Context, cl client.WithWatch, list client.ObjectList, opts ...client.ListOption) error {
			if second != "" && !rotated {
				g, err := svc.get(ctx, second)
				if err != nil {
					return err
				}
				if _, idx := findSandbox(g, "sbx-c"); idx >= 0 {
					rotated = true
					if err := svc.RotateToken(ctx, second, "sbx-c", "hash-replay"); err != nil {
						return err
					}
				}
			}
			return cl.List(ctx, list, opts...)
		},
	})
	first, err := issueTestKey(svc)
	if err != nil {
		t.Fatal(err)
	}
	if second, err = issueTestKey(svc); err != nil {
		t.Fatal(err)
	}
	for _, charge := range [][2]string{{first, "sbx-a"}, {second, "sbx-d"}} {
		if _, err := svc.BeginSandbox(ctx, keyBegin(charge[0], charge[1], nil)); err != nil {
			t.Fatalf("charge %s: %v", charge[1], err)
		}
	}
	waits := 0
	svc.recheckWait = func(context.Context, int) error {
		waits++
		return svc.Release(ctx, first, "sbx-a", 0)
	}
	begin := keyBegin(second, "sbx-c", &AccountUsage{Quota: OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: 3600}})
	begin.AccessTokenHash = "hash-create"
	charged, err := svc.BeginSandbox(ctx, begin)
	if err != nil || !rotated || waits != 1 {
		t.Fatalf("charge = %v, token added = %t, waits = %d, want a sandbox charged again after one wait", err, rotated, waits)
	}
	g, err := svc.get(ctx, second)
	if err != nil {
		t.Fatal(err)
	}
	stored, _ := findSandbox(g, "sbx-c")
	for _, hash := range []string{"hash-create", "hash-replay"} {
		if !tokenHashMatches(charged, hash) || !tokenHashMatches(stored, hash) {
			t.Errorf("the sandbox charged again does not hold %s: returned %v, stored %v", hash, tokenHashes(charged), tokenHashes(stored))
		}
	}
}

// TestBeginSandboxLeavesASandboxEndedBeforeItsChargeIsRemoved checks the charge of a sandbox
// that took its account past the quota and was ended before the charge was removed: the
// ended sandbox stays on its record, the record counts what it still holds in flight, and
// the sandbox is not charged again.
func TestBeginSandboxLeavesASandboxEndedBeforeItsChargeIsRemoved(t *testing.T) {
	ctx := context.Background()
	var svc *Service
	var second string
	const (
		idle = iota
		charging
		counted
		ended
	)
	step := idle
	// The sandbox is ended between the reading of the records of the account and the removal
	// of its charge.
	svc = keyService(t, interceptor.Funcs{
		List: func(ctx context.Context, cl client.WithWatch, list client.ObjectList, opts ...client.ListOption) error {
			err := cl.List(ctx, list, opts...)
			if step == charging {
				step = counted
			}
			return err
		},
		Get: func(ctx context.Context, cl client.WithWatch, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
			if step == counted && key.Name != second {
				step = ended
				if err := svc.EndSandbox(ctx, second, "sbx-c", "killed"); err != nil {
					return err
				}
			}
			return cl.Get(ctx, key, obj, opts...)
		},
	})
	first, err := issueTestKey(svc)
	if err != nil {
		t.Fatal(err)
	}
	if second, err = issueTestKey(svc); err != nil {
		t.Fatal(err)
	}
	for _, charge := range [][2]string{{first, "sbx-a"}, {second, "sbx-d"}} {
		if _, err := svc.BeginSandbox(ctx, keyBegin(charge[0], charge[1], nil)); err != nil {
			t.Fatalf("charge %s: %v", charge[1], err)
		}
	}
	waits := 0
	svc.recheckWait = func(context.Context, int) error {
		waits++
		return nil
	}
	step = charging
	quota := OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: 3600}
	_, err = svc.BeginSandbox(ctx, keyBegin(second, "sbx-c", &AccountUsage{Quota: quota}))
	var op *OpError
	if !errors.As(err, &op) || op.Status != http.StatusTooManyRequests || op.Reason != "grant_quota_exceeded" {
		t.Fatalf("charge past the quota = %v, want 429 grant_quota_exceeded", err)
	}
	if step != ended || waits != 0 {
		t.Fatalf("step = %d after %d waits, want the sandbox ended and no further attempt", step, waits)
	}
	g, err := svc.get(ctx, second)
	if err != nil {
		t.Fatal(err)
	}
	states := map[string]string{}
	for _, ref := range g.Status.Sandboxes {
		states[ref.ID] = ref.State
	}
	want := map[string]string{"sbx-d": runtimev1alpha1.SandboxPending, "sbx-c": runtimev1alpha1.SandboxEnded}
	if usage := g.Status.Usage[defaultOwnerRole]; usage.Sandboxes != 1 || !reflect.DeepEqual(states, want) {
		t.Fatalf("the record holds %+v with sandboxes %v, want one in flight and %v", usage, states, want)
	}
	if sandboxes, _, err := svc.accountHeld(ctx, "u-123", "", accountScope{}); err != nil || sandboxes != 2 {
		t.Fatalf("the account holds %d sandboxes (%v), want 2", sandboxes, err)
	}
}

// wantRefusal fails the test unless err is the OpError status reason.
func wantRefusal(t *testing.T, err error, status int, reason string) {
	t.Helper()
	var op *OpError
	if !errors.As(err, &op) || op.Status != status || op.Reason != reason {
		t.Fatalf("err = %v, want %d %s", err, status, reason)
	}
}

// heldKeyService returns a Service with a clock the test moves, a sandbox key of it and the
// sandboxes sbx-a and sbx-b charged to the key.
func heldKeyService(t *testing.T) (*Service, *atomic.Int64, string) {
	t.Helper()
	svc := keyService(t)
	base, offset := svc.now(), &atomic.Int64{}
	svc.now = func() time.Time { return base.Add(time.Duration(offset.Load())) }
	id, err := issueTestKey(svc)
	if err != nil {
		t.Fatal(err)
	}
	for _, sandboxID := range []string{"sbx-a", "sbx-b"} {
		if _, err := svc.BeginSandbox(context.Background(), keyBegin(id, sandboxID, nil)); err != nil {
			t.Fatalf("charge %s: %v", sandboxID, err)
		}
	}
	return svc, offset, id
}

// TestHoldPlacement checks that a placement holds a sandbox of a sandbox key only while the key
// is usable and the sandbox is not ended, that a repeat renews the hold, and that
// ReleasePlacement and MarkRunning remove it.
func TestHoldPlacement(t *testing.T) {
	ctx := context.Background()
	svc, offset, id := heldKeyService(t)
	const lease = 30 * time.Second
	// until returns the hold of sbx-a, zero when it has none.
	until := func() time.Time {
		t.Helper()
		g, err := svc.get(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		ref, _ := findSandbox(g, "sbx-a")
		return ref.PlacingUntil.Time
	}
	for _, elapsed := range []time.Duration{0, 10 * time.Second} {
		offset.Store(int64(elapsed))
		if err := svc.HoldPlacement(ctx, id, "sbx-a", lease); err != nil {
			t.Fatalf("hold after %s: %v", elapsed, err)
		}
		if got, want := until().Unix(), svc.now().Add(lease).Unix(); got != want {
			t.Fatalf("hold after %s lasts until %d, want %d", elapsed, got, want)
		}
	}
	for i := 0; i < 2; i++ {
		if err := svc.ReleasePlacement(ctx, id, "sbx-a"); err != nil || !until().IsZero() {
			t.Fatalf("release %d: %v, hold until %v", i, err, until())
		}
	}
	if err := svc.ReleasePlacement(ctx, "key-unknown", "sbx-a"); err != nil {
		t.Fatalf("release on a record that does not exist: %v", err)
	}
	if err := svc.HoldPlacement(ctx, id, "sbx-a", lease); err != nil {
		t.Fatal(err)
	}
	if err := svc.MarkRunning(ctx, id, "sbx-a", RunningUpdate{}); err != nil || !until().IsZero() {
		t.Fatalf("mark running: %v, hold until %v", err, until())
	}

	wantRefusal(t, svc.HoldPlacement(ctx, id, "sbx-unknown", lease), http.StatusNotFound, "sandbox_not_found")
	wantRefusal(t, svc.HoldPlacement(ctx, "key-unknown", "sbx-a", lease), http.StatusNotFound, "sandbox_not_found")
	if err := svc.EndSandbox(ctx, id, "sbx-b", "killed"); err != nil {
		t.Fatal(err)
	}
	wantRefusal(t, svc.HoldPlacement(ctx, id, "sbx-b", lease), http.StatusNotFound, "sandbox_not_found")
	if err := svc.setStatus(ctx, id, func(g *runtimev1alpha1.SandboxGrant) error {
		g.Status.State = runtimev1alpha1.GrantStateRevoked
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	wantRefusal(t, svc.HoldPlacement(ctx, id, "sbx-a", lease), http.StatusUnauthorized, "grant_revoked")
	wantRefusal(t, svc.MarkRunning(ctx, id, "sbx-a", RunningUpdate{}), http.StatusUnauthorized, "grant_revoked")
	if !until().IsZero() {
		t.Fatalf("the refused hold is recorded until %v", until())
	}
}

// TestAwaitPlacements checks that AwaitPlacements returns at once for a record no placement
// holds, returns the number of held sandboxes when its context ends first, and returns once
// the holds are released or have lapsed.
func TestAwaitPlacements(t *testing.T) {
	ctx := context.Background()
	svc, offset, id := heldKeyService(t)
	const lease = 30 * time.Second
	// await runs AwaitPlacements for at most wait.
	await := func(wait time.Duration) int {
		t.Helper()
		bounded, cancel := context.WithTimeout(ctx, wait)
		defer cancel()
		held, err := svc.AwaitPlacements(bounded, id)
		if err != nil {
			t.Fatal(err)
		}
		return held
	}
	if held := await(time.Minute); held != 0 {
		t.Fatalf("a record without a hold has %d held sandboxes", held)
	}
	for _, sandboxID := range []string{"sbx-a", "sbx-b"} {
		if err := svc.HoldPlacement(ctx, id, sandboxID, lease); err != nil {
			t.Fatal(err)
		}
	}
	if err := svc.EndSandbox(ctx, id, "sbx-b", "reclaimed"); err != nil {
		t.Fatal(err)
	}
	if held := await(2 * placementPoll); held != 2 {
		t.Fatalf("held = %d, want the sandbox in flight and the ended one", held)
	}
	released := make(chan int, 1)
	go func() {
		held, _ := svc.AwaitPlacements(ctx, id)
		released <- held
	}()
	for _, sandboxID := range []string{"sbx-a", "sbx-b"} {
		select {
		case held := <-released:
			t.Fatalf("the wait returned %d before %s was released", held, sandboxID)
		case <-time.After(2 * placementPoll):
		}
		if err := svc.ReleasePlacement(ctx, id, sandboxID); err != nil {
			t.Fatal(err)
		}
	}
	if held := <-released; held != 0 {
		t.Fatalf("held = %d after the holds were released", held)
	}
	if err := svc.HoldPlacement(ctx, id, "sbx-a", lease); err != nil {
		t.Fatal(err)
	}
	offset.Store(int64(lease - time.Second))
	if held := await(2 * placementPoll); held != 1 {
		t.Fatalf("held = %d one second before the hold lapses", held)
	}
	offset.Store(int64(lease + time.Second))
	if held := await(time.Minute); held != 0 {
		t.Fatalf("held = %d after the hold lapsed", held)
	}
	if held, err := svc.AwaitPlacements(ctx, "key-unknown"); held != 0 || err != nil {
		t.Fatalf("a record that does not exist = %d, %v", held, err)
	}
}

// liveSandboxes is a SandboxLive and a Reclaimer over the sandboxes that still run. A reclaim
// stops a sandbox unless it is stuck or its reclaim fails.
type liveSandboxes struct {
	live, stuck, failLookup, failReclaim map[string]bool
	lookups                              int
	reclaimed                            []string
}

func (l *liveSandboxes) Exists(context.Context, SandboxRef) (bool, error) { return true, nil }

func (l *liveSandboxes) Live(_ context.Context, ref SandboxRef) (bool, error) {
	l.lookups++
	if l.failLookup[ref.ID] {
		return false, errors.New("lookup failed")
	}
	return l.live[ref.ID], nil
}

func (l *liveSandboxes) Reclaim(_ context.Context, ref SandboxRef) error {
	l.reclaimed = append(l.reclaimed, ref.ID)
	if l.failReclaim[ref.ID] {
		return errors.New("delete failed")
	}
	if !l.stuck[ref.ID] {
		delete(l.live, ref.ID)
	}
	return nil
}

// TestConfirmDeleted checks that ConfirmDeleted reclaims again each sandbox of a record that
// ended within endedSweepWindow and still runs, counts the ones that still run afterwards,
// whose reclaim failed or that cannot be looked up, and reads no sandbox that is not ended,
// that ended earlier, or of a record that does not exist.
func TestConfirmDeleted(t *testing.T) {
	ctx := context.Background()
	svc, offset, id := heldKeyService(t)
	if left, err := svc.ConfirmDeleted(ctx, id); left != 0 || err != nil {
		t.Fatalf("without a SandboxLive = %d, %v", left, err)
	}
	for _, tc := range []struct {
		name      string
		end       bool
		age       time.Duration
		sandboxes liveSandboxes
		left      int
		lookups   int
		reclaimed []string
	}{
		{name: "not ended", sandboxes: liveSandboxes{live: map[string]bool{"sbx-a": true, "sbx-b": true}}},
		{name: "deleted", end: true, sandboxes: liveSandboxes{live: map[string]bool{}}, lookups: 2},
		{name: "deleted again", end: true, sandboxes: liveSandboxes{live: map[string]bool{"sbx-a": true, "sbx-b": true}},
			lookups: 4, reclaimed: []string{"sbx-a", "sbx-b"}},
		{name: "still runs", end: true, sandboxes: liveSandboxes{live: map[string]bool{"sbx-a": true, "sbx-b": true}, stuck: map[string]bool{"sbx-b": true}},
			left: 1, lookups: 4, reclaimed: []string{"sbx-a", "sbx-b"}},
		{name: "reclaim failed", end: true, sandboxes: liveSandboxes{live: map[string]bool{"sbx-a": true}, failReclaim: map[string]bool{"sbx-a": true}},
			left: 1, lookups: 2, reclaimed: []string{"sbx-a"}},
		{name: "lookup failed", end: true, sandboxes: liveSandboxes{live: map[string]bool{"sbx-a": true}, failLookup: map[string]bool{"sbx-b": true}},
			left: 1, lookups: 3, reclaimed: []string{"sbx-a"}},
		{name: "ended earlier", end: true, age: endedSweepWindow + time.Minute, sandboxes: liveSandboxes{live: map[string]bool{"sbx-a": true, "sbx-b": true}}},
	} {
		if tc.end {
			for _, sandboxID := range []string{"sbx-a", "sbx-b"} {
				if err := svc.EndSandbox(ctx, id, sandboxID, "killed"); err != nil && !IsReason(err, "sandbox_not_found") {
					t.Fatalf("%s: end %s: %v", tc.name, sandboxID, err)
				}
			}
		}
		offset.Store(int64(tc.age))
		sandboxes := tc.sandboxes
		svc.exists, svc.reclaimer = &sandboxes, &sandboxes
		left, err := svc.ConfirmDeleted(ctx, id)
		if err != nil || left != tc.left || sandboxes.lookups != tc.lookups || !reflect.DeepEqual(sandboxes.reclaimed, tc.reclaimed) {
			t.Fatalf("%s: left = %d (%v) after %d lookups and the reclaims %v, want %d after %d and %v",
				tc.name, left, err, sandboxes.lookups, sandboxes.reclaimed, tc.left, tc.lookups, tc.reclaimed)
		}
	}
	if left, err := svc.ConfirmDeleted(ctx, "key-unknown"); left != 0 || err != nil {
		t.Fatalf("a record that does not exist = %d, %v", left, err)
	}
}

// writingExists is a SandboxExists whose first lookup runs write and waits a
// second for it. stuck reports a write that did not return in that time.
type writingExists struct {
	write func() error
	once  sync.Once
	stuck bool
	err   error
}

func (w *writingExists) Exists(context.Context, SandboxRef) (bool, error) {
	w.once.Do(func() {
		done := make(chan error, 1)
		go func() { done <- w.write() }()
		select {
		case w.err = <-done:
		case <-time.After(time.Second):
			w.stuck = true
		}
	})
	return false, nil
}

// TestRemoveEndedKeyLooksUpItsSandboxesWithoutHoldingTheRecord checks that a
// write of the record of a revoked sandbox key goes through while
// removeEndedKey looks up its ended sandboxes, and that the record is read
// again after that write: it is deleted when it still has nothing left, and
// kept when a placement holds one of its sandboxes by then.
func TestRemoveEndedKeyLooksUpItsSandboxesWithoutHoldingTheRecord(t *testing.T) {
	for name, held := range map[string]bool{"a write that changes nothing": false, "a write that holds a sandbox": true} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			svc, _, id := heldKeyService(t)
			for _, sandboxID := range []string{"sbx-a", "sbx-b"} {
				if err := svc.EndSandbox(ctx, id, sandboxID, "killed"); err != nil {
					t.Fatalf("end %s: %v", sandboxID, err)
				}
			}
			if _, err := svc.Revoke(ctx, id); err != nil {
				t.Fatalf("revoke: %v", err)
			}
			lookups := &writingExists{write: func() error {
				return svc.setStatus(ctx, id, func(g *runtimev1alpha1.SandboxGrant) error {
					if held {
						g.Status.Sandboxes[0].PlacingUntil = metav1.NewTime(svc.now().Add(time.Minute))
					}
					return nil
				})
			}}
			svc.exists = lookups
			gone, err := svc.removeEndedKey(ctx, id)
			if lookups.stuck || lookups.err != nil {
				t.Fatalf("the write during the lookups: stuck = %v, err = %v", lookups.stuck, lookups.err)
			}
			if err != nil || gone == held {
				t.Fatalf("gone = %v (%v), want %v", gone, err, !held)
			}
			if _, err := svc.get(ctx, id); IsReason(err, "grant_not_found") != gone {
				t.Fatalf("record read = %v, gone = %v", err, gone)
			}
		})
	}
}

// TestSandboxKeyIssueDoesNotActivateARevokedRecord checks that an issue whose
// record was revoked before it was made active fails and leaves no record.
func TestSandboxKeyIssueDoesNotActivateARevokedRecord(t *testing.T) {
	revoked := false
	svc := keyService(t, interceptor.Funcs{
		SubResourceUpdate: func(ctx context.Context, cl client.Client, sub string, obj client.Object, opts ...client.SubResourceUpdateOption) error {
			if g, ok := obj.(*runtimev1alpha1.SandboxGrant); ok && g.Spec.SandboxKey != nil && !revoked {
				revoked = true
				current := &runtimev1alpha1.SandboxGrant{}
				if err := cl.Get(ctx, client.ObjectKeyFromObject(g), current); err != nil {
					return err
				}
				current.Status.State = runtimev1alpha1.GrantStateRevoked
				if err := cl.SubResource(sub).Update(ctx, current); err != nil {
					return err
				}
			}
			return cl.SubResource(sub).Update(ctx, obj, opts...)
		},
	})
	_, err := issueTestKey(svc)
	var op *OpError
	if !revoked || !errors.As(err, &op) || op.Status != http.StatusInternalServerError || op.Reason != "grant_status_failed" {
		t.Fatalf("issue = %v (revoked = %v), want 500 grant_status_failed", err, revoked)
	}
	if listed, err := svc.ListSandboxKeys(context.Background(), "u-123"); err != nil || len(listed) != 0 {
		t.Fatalf("%d keys after the refused issue (%v), want none", len(listed), err)
	}
}
