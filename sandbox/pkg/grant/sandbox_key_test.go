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
	"sync"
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
		if sandboxes, _, err := svc.accountHeld(ctx, "u-123", ""); err != nil || sandboxes != 2 {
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
	if sandboxes, _, err := svc.accountHeld(ctx, "u-123", ""); err != nil || sandboxes != 2 {
		t.Fatalf("the account holds %d sandboxes (%v), want 2", sandboxes, err)
	}
}
