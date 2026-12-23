// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// editGrant applies change to the grant record name and stores it.
func editGrant(t *testing.T, cl client.Client, name string, change func(*runtimev1alpha1.SandboxGrant)) {
	t.Helper()
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(context.Background(), types.NamespacedName{Name: name, Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	change(&g)
	if err := cl.Update(context.Background(), &g); err != nil {
		t.Fatal(err)
	}
}

// adminMark returns the admin mark of the grant record name and whether the record has one.
func adminMark(t *testing.T, cl client.Client, name string) (string, bool) {
	t.Helper()
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(context.Background(), types.NamespacedName{Name: name, Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	mark, ok := g.Annotations[grant.OwnerAdminAnnotation]
	return mark, ok
}

// wantLifetime checks that the grant record name stores the timeout want, in seconds, for the
// sandbox sandboxID, less at most a minute the sandbox already ran.
func wantLifetime(t *testing.T, cl client.Client, name, sandboxID string, want int64) {
	t.Helper()
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(context.Background(), types.NamespacedName{Name: name, Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	for _, ref := range g.Status.Sandboxes {
		if ref.ID != sandboxID {
			continue
		}
		if ref.TimeoutSec > want || ref.TimeoutSec < want-60 {
			t.Fatalf("timeout of %s = %d, want %d", sandboxID, ref.TimeoutSec, want)
		}
		return
	}
	t.Fatalf("record %s holds no sandbox %s", name, sandboxID)
}

// recordPlane returns a plane whose users hold a max lifetime of an hour. ak-bob is the user
// u-2, and ak-root and ak-other are the system-admins u-8 and u-9.
func recordPlane(t *testing.T) (*Service, client.Client) {
	t.Helper()
	ids := &fakeIntrospector{tokens: map[string]identity.Token{
		"ak-bob": {Subject: "u-2"}, "ak-root": {Subject: "u-8"}, "ak-other": {Subject: "u-9"},
	}}
	policy := samplePolicy()
	policy.Owners = nil
	plane, _, cl := ownerPlane(t, ids, policy)
	return plane, cl
}

// TestSystemAdminExtensionIgnoresTheStoredCapOfAnOwnerRecord checks that a system-admin extends
// the sandbox of an owner record within the quota the policy gives the account, whatever max
// lifetime the record stores.
func TestSystemAdminExtensionIgnoresTheStoredCapOfAnOwnerRecord(t *testing.T) {
	plane, cl := recordPlane(t)
	ctx := context.Background()
	held, _, err := plane.Create(ctx, "ak-bob", inWorkspace("lab", 600))
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	name := grant.OwnerGrantName("u-2")
	editGrant(t, cl, name, func(g *runtimev1alpha1.SandboxGrant) { g.Spec.MaxSandboxSeconds = 900 })
	for asked, want := range map[int64]int64{3000: 3000, 4000: 3600} {
		if err := plane.Timeout(ctx, "ak-root", held.SandboxID, asked); err != nil {
			t.Fatalf("extend to %d: %v", asked, err)
		}
		wantLifetime(t, cl, name, held.SandboxID, want)
	}
}

// TestSystemAdminExtensionReadsTheRoleOfAnOwnerRecord checks that a system-admin extends the
// sandbox of an owner record within the max lifetime of the role the record states, and within
// the longer one of the two roles when the record states none.
func TestSystemAdminExtensionReadsTheRoleOfAnOwnerRecord(t *testing.T) {
	plane, cl := recordPlane(t)
	ctx := context.Background()
	held, _, err := plane.Create(ctx, "ak-other", inWorkspace("lab", 600))
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	name := grant.OwnerGrantName("u-9")
	if mark, _ := adminMark(t, cl, name); mark != "true" {
		t.Fatalf("admin mark of a system-admin = %q, want true", mark)
	}
	editGrant(t, cl, name, func(g *runtimev1alpha1.SandboxGrant) { g.Annotations[grant.OwnerAdminAnnotation] = "false" })
	if err := plane.Timeout(ctx, "ak-root", held.SandboxID, 7000); err != nil {
		t.Fatalf("extend on the record of a user: %v", err)
	}
	wantLifetime(t, cl, name, held.SandboxID, 3600)
	editGrant(t, cl, name, func(g *runtimev1alpha1.SandboxGrant) { delete(g.Annotations, grant.OwnerAdminAnnotation) })
	if err := plane.Timeout(ctx, "ak-root", held.SandboxID, 7000); err != nil {
		t.Fatalf("extend on a record without a role: %v", err)
	}
	wantLifetime(t, cl, name, held.SandboxID, 7000)
}

// TestOwnerRecordStatesTheRoleOfItsAccount checks that the owner record of a user states that
// the account is no system-admin, and that a record without a role gets one at the next write.
func TestOwnerRecordStatesTheRoleOfItsAccount(t *testing.T) {
	plane, cl := recordPlane(t)
	ctx := context.Background()
	held, _, err := plane.Create(ctx, "ak-bob", inWorkspace("lab", 600))
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	name := grant.OwnerGrantName("u-2")
	if mark, _ := adminMark(t, cl, name); mark != "false" {
		t.Fatalf("admin mark of a user = %q, want false", mark)
	}
	editGrant(t, cl, name, func(g *runtimev1alpha1.SandboxGrant) { delete(g.Annotations, grant.OwnerAdminAnnotation) })
	if err := plane.Timeout(ctx, "ak-bob", held.SandboxID, 900); err != nil {
		t.Fatalf("extend: %v", err)
	}
	if mark, _ := adminMark(t, cl, name); mark != "false" {
		t.Fatalf("admin mark after the next write = %q, want false", mark)
	}
}

// TestExtensionOfAGrantWithoutAnActivePlatformKey checks that a sandbox of a grant that records
// no role, and whose platform key is no longer active, is extended within the max lifetime of a
// user, by a key of the grant and by a system-admin, that no role is recorded then, and that a
// create with a key of the grant is refused.
func TestExtensionOfAGrantWithoutAnActivePlatformKey(t *testing.T) {
	quota := grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 1800}
	for owner, platformKey := range map[string]string{"u-1": "ak-alice", "u-8": "ak-root"} {
		for _, review := range []bool{true, false} {
			ids := grantIdentities()
			ids.tokens["ak-other"] = identity.Token{Subject: "u-9"}
			plane, key, cl := accountGrantPlaneWith(t, ids, quota, owner, platformKey, review, nil, nil)
			ctx := context.Background()
			held, _, err := plane.Create(ctx, key, CreateBody{TemplateID: "runner", Timeout: 1000})
			if err != nil {
				t.Fatalf("%s, review %t: create: %v", owner, review, err)
			}
			editGrant(t, cl, accountGrantID, func(g *runtimev1alpha1.SandboxGrant) { delete(g.Annotations, grant.OwnerAdminAnnotation) })
			delete(ids.tokens, platformKey)
			for _, apiKey := range []string{key, "ak-other"} {
				for asked, want := range map[int64]int64{3000: 1800, 1500: 1500} {
					if err := plane.Timeout(ctx, apiKey, held.SandboxID, asked); err != nil {
						t.Fatalf("%s, review %t: extend to %d: %v", owner, review, asked, err)
					}
					wantLifetime(t, cl, accountGrantID, held.SandboxID, want)
				}
			}
			if mark, ok := adminMark(t, cl, accountGrantID); ok {
				t.Fatalf("%s, review %t: an extension recorded the role %q", owner, review, mark)
			}
			_, _, err = plane.Create(ctx, key, CreateBody{TemplateID: "runner"})
			wantOp(t, err, http.StatusForbidden, "platform_key_rejected")

			ids.err = errors.New("identity provider is down")
			wantOp(t, plane.Timeout(ctx, key, held.SandboxID, 1500), http.StatusServiceUnavailable, "identity_unavailable")
		}
	}
}
