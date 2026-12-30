// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"sync"
	"testing"

	corev1 "k8s.io/api/core/v1"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"
)

// storeQuotaPolicy holds fields the quota API must keep as stored.
const storeQuotaPolicy = `{"templates":[{"name":"runner","perGpuCount":[1],"spec":` + storeSpec + `}],` +
	`"default":{"maxSandboxes":2},"admin":{"maxGpus":4},"owners":{"other":{"maxGpus":1}},"note":"keep",` +
	`"workspaces":{"team":{"default":{"maxGpus":3},"owners":{"other":{"maxGpus":5}}}}}`

// decoded returns the stored policy as generic JSON.
func (r *storeRig) decoded(t *testing.T) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal([]byte(r.stored(t)), &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestOwnerPolicyStoreQuotaKeepsOtherFields(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	r := newStoreRig(t, storeQuotaPolicy, nil)
	if err := r.store.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	before := r.decoded(t)
	for _, ws := range []string{"", "team", "fresh"} {
		if _, err := r.store.PutOwnerQuota(ctx, "u1", ws, json.RawMessage(`{"maxGpus":16}`)); err != nil {
			t.Fatal(err)
		}
		if q := r.svc.owner.Load().quotaFor("u1", false, ws); q.MaxGPUs != 16 || q.MaxSandboxes != 2 {
			t.Fatalf("workspace %q: applied quota = %+v, want 16 gpus and 2 sandboxes", ws, q)
		}
		if _, err := r.store.DeleteOwnerQuota(ctx, "u1", ws); err != nil {
			t.Fatal(err)
		}
	}
	if after := r.decoded(t); !reflect.DeepEqual(before, after) {
		t.Fatalf("policy after put and delete = %v, want %v", after, before)
	}
}

func TestOwnerPolicyStoreDefaultQuotaReplaces(t *testing.T) {
	t.Parallel()
	r := newStoreRig(t, storeQuotaPolicy, nil)
	if err := r.store.Sync(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := r.store.PutDefaultQuota(context.Background(), "", json.RawMessage(`{"maxGpus":6}`)); err != nil {
		t.Fatal(err)
	}
	if q := r.svc.owner.Load().quotaFor("u1", false, ""); q.MaxGPUs != 6 || q.MaxSandboxes != 8 {
		t.Fatalf("applied default = %+v, want 6 gpus and the built-in 8 sandboxes", q)
	}
}

func TestOwnerPolicyStoreRejectsQuotaWithoutWriting(t *testing.T) {
	t.Parallel()
	r := newStoreRig(t, storeQuotaPolicy, nil)
	before := r.stored(t)
	for _, body := range []string{``, `null`, `[]`, `{}`, `{"maxGpus":null}`, `{"MaxGpus":1}`, `{"maxGpus":-2}`, `{"maxPriority":3}`, `{"maxCpu":"0"}`} {
		if _, err := r.store.PutOwnerQuota(context.Background(), "u1", "", json.RawMessage(body)); opStatus(err) != http.StatusBadRequest {
			t.Fatalf("put %q = %v, want 400", body, err)
		}
	}
	if r.stored(t) != before {
		t.Fatal("a rejected quota changed the stored policy")
	}
}

func TestOwnerPolicyStoreRefusesQuotaKeysInOtherCase(t *testing.T) {
	t.Parallel()
	r := newStoreRig(t, `{"templates":[{"name":"runner","perGpuCount":[1],"spec":`+storeSpec+`}],"Owners":{"u1":{"maxGpus":1}}}`, nil)
	before := r.stored(t)
	if _, err := r.store.PutOwnerQuota(context.Background(), "u1", "", json.RawMessage(`{"maxGpus":2}`)); opStatus(err) != http.StatusInternalServerError {
		t.Fatalf("put over field Owners = %v, want 500", err)
	}
	if r.stored(t) != before {
		t.Fatal("a refused document was rewritten")
	}
}

// Admissions read the applied policy without the write lock, so a quota is
// applied only once it is stored.
func TestOwnerPolicyStoreAppliesQuotaAfterSave(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	var r *storeRig
	seen := []int32{}
	fail := false
	r = newStoreRig(t, storeQuotaPolicy, func(cl ctrlclient.WithWatch, obj ctrlclient.Object) error {
		seen = append(seen, r.svc.owner.Load().quotaFor("other", false, "").MaxGPUs)
		if fail {
			return errors.New("save failed")
		}
		return cl.Update(ctx, obj)
	})
	if err := r.store.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := r.store.PutOwnerQuota(ctx, "other", "", json.RawMessage(`{"maxGpus":9}`)); err != nil {
		t.Fatal(err)
	}
	fail = true
	writes := []func() error{
		func() error {
			_, err := r.store.PutOwnerQuota(ctx, "other", "", json.RawMessage(`{"maxGpus":50}`))
			return err
		},
		func() error { _, err := r.store.DeleteOwnerQuota(ctx, "other", ""); return err },
		func() error {
			_, err := r.store.PutDefaultQuota(ctx, "", json.RawMessage(`{"maxSandboxes":50}`))
			return err
		},
	}
	for i, write := range writes {
		if err := write(); err == nil {
			t.Fatalf("write %d succeeded without saving", i)
		}
	}
	if want := []int32{1, 9, 9, 9}; !reflect.DeepEqual(seen, want) {
		t.Fatalf("applied gpus during each save = %v, want %v", seen, want)
	}
	if q := r.svc.owner.Load().quotaFor("other", false, ""); q.MaxGPUs != 9 || q.MaxSandboxes != 2 {
		t.Fatalf("applied quota after failed saves = %+v, want 9 gpus and 2 sandboxes", q)
	}
}

func TestOwnerPolicyStoreRefusesInvalidStoredQuota(t *testing.T) {
	t.Parallel()
	for _, quotas := range []string{
		`"default":{"maxGpus":-2}`, `"admin":{"maxGpus":-2}`, `"owners":{"u1":{"maxPriority":9}}`, `"workspaces":{"team":{"default":{"maxGpus":-2}}}`,
	} {
		r := newStoreRig(t, `{"templates":[{"name":"runner","perGpuCount":[1],"spec":`+storeSpec+`}],`+quotas+`}`, nil)
		if _, err := r.store.OwnerQuota(context.Background(), "u1", ""); opStatus(err) != http.StatusInternalServerError || !IsReason(err, "owner_policy_invalid") {
			t.Fatalf("read of %s = %v, want 500 owner_policy_invalid", quotas, err)
		}
	}
}

// storePendingPolicy is storeQuotaPolicy with a template this replica has not applied.
const storePendingPolicy = `{"templates":[{"name":"runner","perGpuCount":[1],"spec":` + storeSpec + `},` +
	`{"name":"pending","perGpuCount":[1],"spec":` + storeSpec + `}],` +
	`"default":{"maxSandboxes":2},"admin":{"maxGpus":4},"owners":{"other":{"maxGpus":1}}}`

// A quota write applies the quota with the templates in effect, not the stored
// templates this replica has not applied, and keeps their sync status.
func TestOwnerPolicyStoreQuotaKeepsPendingTemplatesOut(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	r := newStoreRig(t, storeQuotaPolicy, nil)
	if err := r.store.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	r.setStored(t, storePendingPolicy)
	r.store.mu.Lock()
	r.store.lastErr = "apply failed"
	r.store.mu.Unlock()
	templates := r.svc.owner.Load().templates
	if _, err := r.store.PutOwnerQuota(ctx, "other", "", json.RawMessage(`{"maxGpus":9}`)); err != nil {
		t.Fatal(err)
	}
	if q := r.svc.owner.Load().quotaFor("other", false, ""); q.MaxGPUs != 9 {
		t.Fatalf("applied gpus = %d, want 9", q.MaxGPUs)
	}
	if !reflect.DeepEqual(r.svc.owner.Load().templates, templates) {
		t.Fatal("a quota write changed the applied templates to ones not applied")
	}
	st, err := r.store.Templates(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if st.InSync || st.Error != "apply failed" {
		t.Fatalf("sync status after a quota write = %+v, want out of sync with the earlier error", st)
	}
}

// hookReader runs after its first ConfigMap read, so that another writer's
// template edit lands between two reads of one quota write.
type hookReader struct {
	ctrlclient.Reader
	once  sync.Once
	after func()
}

// Get reads through to the client, then runs the hook once.
func (h *hookReader) Get(ctx context.Context, key ctrlclient.ObjectKey, obj ctrlclient.Object, opts ...ctrlclient.GetOption) error {
	err := h.Reader.Get(ctx, key, obj, opts...)
	if _, ok := obj.(*corev1.ConfigMap); ok {
		h.once.Do(h.after)
	}
	return err
}

// A quota write reads the policy once, so a template edit that lands during it
// is not taken as applied, and the quota keeps the applied templates.
func TestOwnerPolicyStoreQuotaSeesOneSnapshot(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	r := newStoreRig(t, storeQuotaPolicy, nil)
	if err := r.store.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	templates := r.svc.owner.Load().templates
	r.store.reader = &hookReader{Reader: r.cl, after: func() { r.setStored(t, storePendingPolicy) }}
	if _, err := r.store.PutOwnerQuota(ctx, "other", "", json.RawMessage(`{"maxGpus":9}`)); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(r.svc.owner.Load().templates, templates) {
		t.Fatal("a quota write applied templates that were not applied before it")
	}
	if st, err := r.store.Templates(ctx); err != nil || st.InSync {
		t.Fatalf("sync status = %+v, %v; want out of sync with the pending template", st, err)
	}
}

// Before any policy is applied, a quota write is refused and stores nothing, so
// a write never reports success for a quota that is not in effect.
func TestOwnerPolicyStoreQuotaRefusedBeforeRegistration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	r := newStoreRig(t, storeQuotaPolicy, nil)
	before := r.decoded(t)
	_, err := r.store.PutOwnerQuota(ctx, "other", "", json.RawMessage(`{"maxGpus":9}`))
	if got := opStatus(err); got != http.StatusServiceUnavailable {
		t.Fatalf("status = %d (%v), want 503", got, err)
	}
	if r.svc.owner.Load() != nil {
		t.Fatal("a refused quota write published a policy")
	}
	if !reflect.DeepEqual(r.decoded(t), before) {
		t.Fatal("a refused quota write changed the stored policy")
	}
	if err := r.store.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := r.store.PutOwnerQuota(ctx, "other", "", json.RawMessage(`{"maxGpus":9}`)); err != nil {
		t.Fatal(err)
	}
	if q := r.svc.owner.Load().quotaFor("other", false, ""); q.MaxGPUs != 9 {
		t.Fatalf("applied gpus after sync = %d, want 9", q.MaxGPUs)
	}
}

// A quota write on an in-sync leader keeps it in sync: its templates are the
// registered ones.
func TestOwnerPolicyStoreQuotaKeepsLeaderInSync(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	r := newStoreRig(t, storeQuotaPolicy, nil)
	if err := r.store.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := r.store.PutOwnerQuota(ctx, "other", "", json.RawMessage(`{"maxGpus":9}`)); err != nil {
		t.Fatal(err)
	}
	if st, err := r.store.Templates(ctx); err != nil || !st.InSync {
		t.Fatalf("sync status = %+v, %v; want in sync", st, err)
	}
}

// A quota applied over pending templates is neither stored policy, so a
// follower applies the earlier policy again when it is restored.
func TestOwnerPolicyStoreFollowerRestoresQuotaAfterRollback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	r := newStoreRig(t, storeQuotaPolicy, nil)
	r.leader.Store(false)
	if err := r.store.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	r.setStored(t, storePendingPolicy)
	if _, err := r.store.PutOwnerQuota(ctx, "other", "", json.RawMessage(`{"maxGpus":9}`)); err != nil {
		t.Fatal(err)
	}
	r.setStored(t, storeQuotaPolicy)
	if err := r.store.Sync(ctx); err != nil {
		t.Fatal(err)
	}
	if q := r.svc.owner.Load().quotaFor("other", false, ""); q.MaxGPUs != 1 {
		t.Fatalf("applied gpus after the rollback = %d, want 1", q.MaxGPUs)
	}
}
