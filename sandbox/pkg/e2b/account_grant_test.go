// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// accountGrantID names the grant accountGrantPlane issues.
const accountGrantID = "gr-01jb7m9k2x"

// accountGrantPlane builds an identity-key plane whose users hold the quota q and issues a grant
// of owner, with the SaFE API key platformKey, for lab: the role measurement with eight
// sandboxes of one GPU each. review is whether a create with a grant key reviews the workspace
// of the owner. It returns the plane, the key of the role and the cluster client; every list
// of grant records is counted in all, or in selected when it has a label selector.
func accountGrantPlane(t *testing.T, q grant.OwnerQuota, owner, platformKey string, review bool, all, selected *atomic.Int32) (*Service, string, client.Client) {
	t.Helper()
	ids := staticTokens{"ak-alice": {Subject: "u-1"}, "ak-root": {Subject: "u-8"}}
	return accountGrantPlaneWith(t, ids, q, owner, platformKey, review, all, selected)
}

// accountGrantPlaneWith is accountGrantPlane with ids as the identity provider.
func accountGrantPlaneWith(t *testing.T, ids Introspector, q grant.OwnerQuota, owner, platformKey string, review bool, all, selected *atomic.Int32) (*Service, string, client.Client) {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Second)
	scheme := runtime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).
		WithInterceptorFuncs(interceptor.Funcs{List: func(ctx context.Context, c client.WithWatch, list client.ObjectList, opts ...client.ListOption) error {
			if _, ok := list.(*runtimev1alpha1.SandboxGrantList); ok && all != nil {
				var lo client.ListOptions
				lo.ApplyOptions(opts)
				if lo.LabelSelector == nil || lo.LabelSelector.Empty() {
					all.Add(1)
				} else {
					selected.Add(1)
				}
			}
			return c.List(ctx, list, opts...)
		}}).Build()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	checker, err := grant.NewJWKSChecker(jwksFor(t, &priv.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	gs := grant.New(grant.Options{
		Client: cl, Namespace: "agent-sandbox-system", DataKey: bytes32(),
		Authn: allowAuth{}, Attest: checker, Identity: ids, Authz: defaultAuthz(), ReviewOwner: review,
		Now: func() time.Time { return now },
	})
	policy := samplePolicy()
	policy.Default, policy.Owners = &q, nil
	if err := gs.SetOwnerPolicy(context.Background(), policy); err != nil {
		t.Fatal(err)
	}
	req := grant.IssueRequest{
		GrantID:     accountGrantID,
		Owner:       grant.OwnerRequest{UserID: owner, Workspaces: []string{"lab"}},
		PlatformKey: platformKey,
		Issuer:      grant.IssuerRequest{SessionID: "s-8f2a", AppRunID: "ar-01ja"},
		Roles:       map[string]grant.RoleRequest{"measurement": {Templates: []string{"runner"}, MaxSandboxes: 8, MaxGPUs: 8}},
		Templates: []grant.TemplateRequest{{
			Name: "runner", PerGPUCount: []int32{1},
			Spec: json.RawMessage(`{"acceptedEnvs":["FOO"],"inputs":["/in"],"outputs":["/out"]}`),
		}},
		MaxSandboxSeconds: 3600,
		ExpiresAt:         now.Add(time.Hour),
	}
	req.Attestation = sign(t, priv, req)
	issued, _, err := gs.Issue(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	plane := New(Options{Grants: gs, Runner: &lockedRunner{}, Namespace: "agent-sandbox-system", Identity: ids})
	return plane, issued.Keys["measurement"], cl
}

// TestGrantSandboxesCountAgainstTheAccount checks that the sandboxes and GPUs of a grant and
// those its owner creates with a SaFE API key together stay within the quota of the account,
// whether or not a create with a grant key reviews the workspace of the owner, and that a
// sandbox the grant ends leaves its room to the account.
func TestGrantSandboxesCountAgainstTheAccount(t *testing.T) {
	cases := []struct {
		name   string
		quota  grant.OwnerQuota
		detail string
	}{
		{name: "sandboxes", quota: grant.OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: 3600}, detail: "account sandboxes"},
		{name: "gpus", quota: grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 2, MaxSandboxSeconds: 3600}, detail: "account gpus"},
	}
	for _, tc := range cases {
		for _, review := range []bool{true, false} {
			name := tc.name + " without a workspace review"
			if review {
				name = tc.name + " with a workspace review"
			}
			t.Run(name, func(t *testing.T) {
				plane, key, _ := accountGrantPlane(t, tc.quota, "u-1", "ak-alice", review, nil, nil)
				ctx := context.Background()
				body := CreateBody{TemplateID: "runner"}
				if _, _, err := plane.Create(ctx, "ak-alice", body); err != nil {
					t.Fatalf("create with the SaFE API key: %v", err)
				}
				held, _, err := plane.Create(ctx, key, body)
				if err != nil {
					t.Fatalf("create with the grant key: %v", err)
				}
				for _, apiKey := range []string{key, "ak-alice"} {
					_, _, err := plane.Create(ctx, apiKey, body)
					wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
					if !strings.Contains(err.Error(), tc.detail) {
						t.Fatalf("quota detail = %v, want %s", err, tc.detail)
					}
				}
				if err := plane.Kill(ctx, key, held.SandboxID); err != nil {
					t.Fatalf("kill: %v", err)
				}
				if _, _, err := plane.Create(ctx, "ak-alice", body); err != nil {
					t.Fatalf("the account after the grant released a sandbox: %v", err)
				}
			})
		}
	}
}

// TestGrantOfASystemAdminIsHeldToItsOwnCaps checks that the grant of a system-admin, whose
// account has no quota of sandboxes or GPUs, creates past the quota of a user.
func TestGrantOfASystemAdminIsHeldToItsOwnCaps(t *testing.T) {
	for _, review := range []bool{true, false} {
		plane, key, _ := accountGrantPlane(t, grant.OwnerQuota{MaxSandboxes: 1, MaxGPUs: 1, MaxSandboxSeconds: 3600}, "u-8", "ak-root", review, nil, nil)
		for i := 0; i < 3; i++ {
			if _, _, err := plane.Create(context.Background(), key, CreateBody{TemplateID: "runner"}); err != nil {
				t.Fatalf("create %d with a workspace review %v: %v", i, review, err)
			}
		}
	}
}

// TestGrantOfAnAccountIsReadByLabel checks that a grant record carries the label of its
// account, that a grant record stored without the label still counts against the account and
// is labelled by the reap, and that the records of an account are then listed with the label.
func TestGrantOfAnAccountIsReadByLabel(t *testing.T) {
	var all, selected atomic.Int32
	quota := grant.OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: 3600}
	plane, key, cl := accountGrantPlane(t, quota, "u-1", "ak-alice", true, &all, &selected)
	ctx := context.Background()
	var g runtimev1alpha1.SandboxGrant
	name := types.NamespacedName{Name: accountGrantID, Namespace: "agent-sandbox-system"}
	if err := cl.Get(ctx, name, &g); err != nil {
		t.Fatal(err)
	}
	label := g.Labels[grant.SandboxKeyAccountLabel]
	if label == "" || label == "u-1" {
		t.Fatalf("labels of a grant record = %v", g.Labels)
	}

	// A record stored without the label, as one issued before the label was.
	g.Labels = nil
	if err := cl.Update(ctx, &g); err != nil {
		t.Fatal(err)
	}
	body := CreateBody{TemplateID: "runner"}
	for i := 0; i < 2; i++ {
		if _, _, err := plane.Create(ctx, key, body); err != nil {
			t.Fatalf("create %d with the grant key: %v", i, err)
		}
	}
	_, _, err := plane.Create(ctx, "ak-alice", body)
	wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
	plane.grants.ReapOnce(ctx)
	if err := cl.Get(ctx, name, &g); err != nil || g.Labels[grant.SandboxKeyAccountLabel] != label {
		t.Fatalf("labels after the reap = %v, %v", g.Labels, err)
	}

	all.Store(0)
	selected.Store(0)
	_, _, err = plane.Create(ctx, "ak-alice", body)
	wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
	if all.Load() != 0 || selected.Load() == 0 {
		t.Fatalf("a create read every record %d times and the records of the account %d times", all.Load(), selected.Load())
	}
}

// TestGrantWithoutAnOwnerPolicyIsHeldToItsOwnCaps checks that a create with a grant key reads
// no account where no owner policy is applied.
func TestGrantWithoutAnOwnerPolicyIsHeldToItsOwnCaps(t *testing.T) {
	plane, _, keys := testPlaneInWorkspaces(t, 3600, []int32{1}, 3, `{"acceptedEnvs":["FOO"],"inputs":["/in"],"outputs":["/out"]}`, []string{"lab"})
	for i := 0; i < 3; i++ {
		if _, _, err := plane.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "runner"}); err != nil {
			t.Fatalf("create %d: %v", i, err)
		}
	}
}

// grantIdentities are the identities of the keys accountGrantPlaneWith issues grants for.
func grantIdentities() *fakeIntrospector {
	return &fakeIntrospector{tokens: map[string]identity.Token{"ak-alice": {Subject: "u-1"}, "ak-root": {Subject: "u-8"}}}
}

// TestGrantKeyExtensionReadsTheRecordedAccount checks that a grant records whether its account
// is a system-admin, and that an extension with a key of the grant is held to the max lifetime
// of that account without a call to the identity provider.
func TestGrantKeyExtensionReadsTheRecordedAccount(t *testing.T) {
	quota := grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 1800}
	cases := []struct {
		name, owner, platformKey, mark string
		refused                        bool
	}{
		{"a user", "u-1", "ak-alice", "false", true},
		{"a system-admin", "u-8", "ak-root", "true", false},
	}
	for _, tc := range cases {
		for _, review := range []bool{true, false} {
			ids := grantIdentities()
			plane, key, cl := accountGrantPlaneWith(t, ids, quota, tc.owner, tc.platformKey, review, nil, nil)
			ctx := context.Background()
			held, _, err := plane.Create(ctx, key, CreateBody{TemplateID: "runner", Timeout: 1000})
			if err != nil {
				t.Fatalf("%s, review %t: create: %v", tc.name, review, err)
			}
			var g runtimev1alpha1.SandboxGrant
			if err := cl.Get(ctx, types.NamespacedName{Name: accountGrantID, Namespace: "agent-sandbox-system"}, &g); err != nil {
				t.Fatal(err)
			}
			if got := g.Annotations[grant.OwnerAdminAnnotation]; got != tc.mark {
				t.Fatalf("%s, review %t: admin mark = %q, want %q", tc.name, review, got, tc.mark)
			}
			ids.tokens, ids.calls = map[string]identity.Token{}, 0
			err = plane.Timeout(ctx, key, held.SandboxID, 3000)
			if tc.refused {
				wantOp(t, err, http.StatusForbidden, "timeout_not_allowed")
				err = plane.Timeout(ctx, key, held.SandboxID, 1500)
			}
			if err != nil {
				t.Fatalf("%s, review %t: extend: %v", tc.name, review, err)
			}
			if ids.calls != 0 {
				t.Fatalf("%s, review %t: an extension called the identity provider %d times", tc.name, review, ids.calls)
			}
		}
	}
}

// TestGrantKeyCreateReadsTheOwnerOnce checks that a create with a key of a grant calls the
// identity provider once where it reviews the owner of the grant, and not at all elsewhere.
func TestGrantKeyCreateReadsTheOwnerOnce(t *testing.T) {
	quota := grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 3600}
	for review, want := range map[bool]int{true: 1, false: 0} {
		ids := grantIdentities()
		plane, key, _ := accountGrantPlaneWith(t, ids, quota, "u-1", "ak-alice", review, nil, nil)
		ids.calls = 0
		if _, _, err := plane.Create(context.Background(), key, CreateBody{TemplateID: "runner"}); err != nil {
			t.Fatalf("review %t: create: %v", review, err)
		}
		if ids.calls != want {
			t.Fatalf("review %t: a create called the identity provider %d times, want %d", review, ids.calls, want)
		}
	}
}

// TestGrantRecordsAnAccountThatBecameASystemAdmin checks that a create that reviews the owner
// of a grant records the account as it is then, and that a grant without the record takes it
// from the platform key of the grant.
func TestGrantRecordsAnAccountThatBecameASystemAdmin(t *testing.T) {
	quota := grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 1800}
	ids := grantIdentities()
	plane, key, cl := accountGrantPlaneWith(t, ids, quota, "u-8", "ak-root", true, nil, nil)
	ctx := context.Background()
	name := types.NamespacedName{Name: accountGrantID, Namespace: "agent-sandbox-system"}
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, name, &g); err != nil {
		t.Fatal(err)
	}
	for _, mark := range []string{"false", ""} {
		if mark == "" {
			delete(g.Annotations, grant.OwnerAdminAnnotation)
		} else {
			g.Annotations[grant.OwnerAdminAnnotation] = mark
		}
		if err := cl.Update(ctx, &g); err != nil {
			t.Fatal(err)
		}
		if _, _, err := plane.Create(ctx, key, CreateBody{TemplateID: "runner", Timeout: 3000}); err != nil {
			t.Fatalf("create with the mark %q: %v", mark, err)
		}
		if err := cl.Get(ctx, name, &g); err != nil {
			t.Fatal(err)
		}
		if got := g.Annotations[grant.OwnerAdminAnnotation]; got != "true" {
			t.Fatalf("admin mark after a create with the mark %q = %q", mark, got)
		}
	}
}

// TestSystemAdminExtensionOfAGrantSandbox checks that a system-admin extends a sandbox of a
// grant within the max lifetime of the account that owns the grant.
func TestSystemAdminExtensionOfAGrantSandbox(t *testing.T) {
	quota := grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 1800}
	plane, key, _ := accountGrantPlane(t, quota, "u-1", "ak-alice", true, nil, nil)
	ctx := context.Background()
	held, _, err := plane.Create(ctx, key, CreateBody{TemplateID: "runner", Timeout: 1000})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	wantOp(t, plane.Timeout(ctx, "ak-root", held.SandboxID, 3000), http.StatusForbidden, "timeout_not_allowed")
	if err := plane.Timeout(ctx, "ak-root", held.SandboxID, 1500); err != nil {
		t.Fatalf("extend: %v", err)
	}
}

// TestGrantWithoutARecordedAccountReadsThePlatformKey checks that an extension with a key of a
// grant that does not record its account reads the account from the platform key of the grant
// once and records it.
func TestGrantWithoutARecordedAccountReadsThePlatformKey(t *testing.T) {
	quota := grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 1800}
	ids := grantIdentities()
	plane, key, cl := accountGrantPlaneWith(t, ids, quota, "u-8", "ak-root", false, nil, nil)
	ctx := context.Background()
	held, _, err := plane.Create(ctx, key, CreateBody{TemplateID: "runner", Timeout: 1000})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	name := types.NamespacedName{Name: accountGrantID, Namespace: "agent-sandbox-system"}
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, name, &g); err != nil {
		t.Fatal(err)
	}
	delete(g.Annotations, grant.OwnerAdminAnnotation)
	if err := cl.Update(ctx, &g); err != nil {
		t.Fatal(err)
	}
	ids.calls = 0
	for _, timeout := range []int64{3000, 3200} {
		if err := plane.Timeout(ctx, key, held.SandboxID, timeout); err != nil {
			t.Fatalf("extend to %d: %v", timeout, err)
		}
	}
	if ids.calls != 1 {
		t.Fatalf("two extensions called the identity provider %d times, want 1", ids.calls)
	}
	if err := cl.Get(ctx, name, &g); err != nil {
		t.Fatal(err)
	}
	if got := g.Annotations[grant.OwnerAdminAnnotation]; got != "true" {
		t.Fatalf("admin mark = %q, want true", got)
	}
}
