// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"encoding/json"
	"net/http"
	"reflect"
	"testing"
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
