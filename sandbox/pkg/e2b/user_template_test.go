// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"math"
	"net/http"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// putUserTemplate stores a user template for workspace in the control-plane namespace.
func putUserTemplate(t *testing.T, cl client.Client, name, workspace, userID string, public bool, gpus int) {
	t.Helper()
	labels := map[string]string{grant.TemplateWorkspaceLabel: workspace, grant.TemplateUserLabel: userID}
	if public {
		labels[grant.TemplatePublicLabel] = "true"
	}
	ci := &runtimev1alpha1.CodeInterpreter{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "agent-sandbox-system", Labels: labels}}
	if gpus > 0 {
		ci.Spec.GPU = &runtimev1alpha1.GPUConfig{Count: gpus}
	}
	if err := cl.Create(context.Background(), ci); err != nil {
		t.Fatal(err)
	}
}

// boundedOverrides are the overrides of the user templates the tests store:
// images under harbor.example.com/team, up to 8 CPU, 32Gi memory and 100Gi pod
// storage, and 0, 1, 4 or 8 GPUs.
func boundedOverrides() *grant.TemplateOverrides {
	return &grant.TemplateOverrides{
		Image: &grant.ImageOverride{Allowed: true, Registries: []string{"harbor.example.com/team"}},
		Resources: &grant.ResourceOverride{
			Max: map[corev1.ResourceName]resource.Quantity{
				corev1.ResourceCPU:              resource.MustParse("8"),
				corev1.ResourceMemory:           resource.MustParse("32Gi"),
				corev1.ResourceEphemeralStorage: resource.MustParse("100Gi"),
			},
			GPUCounts: []int32{0, 1, 4, 8},
		},
	}
}

// putBoundedTemplate stores a private user template of userID for workspace
// with workspaceStorage off and boundedOverrides.
func putBoundedTemplate(t *testing.T, cl client.Client, name, workspace, userID string) {
	t.Helper()
	ci := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "agent-sandbox-system",
			Labels: map[string]string{grant.TemplateWorkspaceLabel: workspace, grant.TemplateUserLabel: userID}},
		Spec: runtimev1alpha1.CodeInterpreterSpec{
			Template:  &runtimev1alpha1.CodeInterpreterSandboxTemplate{WorkspaceStorage: runtimev1alpha1.WorkspaceStorageOff},
			Overrides: boundedOverrides(),
		},
	}
	if err := cl.Create(context.Background(), ci); err != nil {
		t.Fatal(err)
	}
}

// wantNotFound fails unless err is 404 template_not_found naming id.
func wantNotFound(t *testing.T, err error, id string) {
	t.Helper()
	oe, ok := err.(*grant.OpError)
	if !ok || oe.Status != http.StatusNotFound || oe.Reason != "template_not_found" || !strings.Contains(oe.Detail, id) {
		t.Fatalf("err = %v, want 404 template_not_found for %q", err, id)
	}
}

// TestIdentityKeyUserTemplates checks that an identity key runs its own and
// public user templates in the template workspace, and that any other id is 404.
// A system-admin identity key may use any user template and pass env vars.
func TestIdentityKeyUserTemplates(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{
		"ak-alice": {Subject: "u-1"},
		"ak-bob":   {Subject: "u-2"},
		"ak-admin": {Subject: "u-9", Roles: []string{"system-admin"}},
	}}
	plane, runner, cl := ownerPlane(t, ids, samplePolicy())
	ctx := context.Background()
	putUserTemplate(t, cl, "alice-tpl", "lab", "u-1", false, 2)
	putUserTemplate(t, cl, "bob-tpl", "lab", "u-2", false, 0)
	putUserTemplate(t, cl, "shared", "prod", "u-9", true, 0)

	_, _, err := plane.Create(ctx, "ak-alice", CreateBody{TemplateID: "bob-tpl"})
	wantNotFound(t, err, "bob-tpl")
	_, _, err = plane.Create(ctx, "ak-alice", CreateBody{TemplateID: "missing"})
	wantNotFound(t, err, "missing")
	if _, _, err := plane.Create(ctx, "ak-alice", CreateBody{TemplateID: "shared"}); opReason(err) != "user_not_in_workspace" {
		t.Fatalf("public template outside the caller's workspaces err = %v", err)
	}
	mismatch := CreateBody{TemplateID: "alice-tpl", Metadata: map[string]string{workspaceMetadata: "prod"}}
	if _, _, err := plane.Create(ctx, "ak-alice", mismatch); opReason(err) != "workspace_mismatch" {
		t.Fatalf("workspace other than the template's err = %v", err)
	}
	if _, _, err := plane.Create(ctx, "ak-alice", CreateBody{TemplateID: "alice-tpl", EnvVars: map[string]string{"FOO": "1"}}); opReason(err) != "env_not_allowed" {
		t.Fatalf("env on a user template err = %v", err)
	}

	if _, status, err := plane.Create(ctx, "ak-alice", CreateBody{TemplateID: "alice-tpl"}); err != nil || status != http.StatusCreated {
		t.Fatalf("own template: %d %v", status, err)
	}
	if req := runner.created[len(runner.created)-1]; req.TemplateID != "alice-tpl" || req.Workspace != "lab" || req.Namespace != "agent-sandbox-system" {
		t.Fatalf("own template request = %+v", req)
	}
	if _, _, err := plane.Create(ctx, "ak-alice", CreateBody{TemplateID: "alice-tpl"}); opReason(err) != "grant_quota_exceeded" {
		t.Fatalf("user template bypassed the owner quota: %v", err)
	}

	if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "shared"}); err != nil {
		t.Fatalf("public template: %v", err)
	}
	if got := runner.created[len(runner.created)-1].Workspace; got != "prod" {
		t.Fatalf("public template workspace = %q, want prod", got)
	}
	if _, _, err := plane.Create(ctx, "ak-admin", CreateBody{TemplateID: "bob-tpl", EnvVars: map[string]string{"FOO": "1"}}); err != nil {
		t.Fatalf("admin on a private template with env: %v", err)
	}
	if got := runner.created[len(runner.created)-1].Env["FOO"]; got != "1" {
		t.Fatalf("admin env FOO = %q, want 1", got)
	}
}

// TestIdentityKeyUserTemplateOverrides checks that an identity key replaces the
// image and resources of a user template within the template's overrides, that
// the GPU count it chooses is the one charged to its quota, and that a value
// outside the overrides and any override on a template without them are refused.
func TestIdentityKeyUserTemplateOverrides(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
	plane, runner, cl := ownerPlane(t, ids, samplePolicy())
	ctx := context.Background()
	putBoundedTemplate(t, cl, "bounded", "lab", "u-2")
	putStorageTemplate(t, cl, "plain", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	const image = "harbor.example.com/team/img:1"

	for _, c := range []struct {
		name   string
		body   CreateBody
		status int
		reason string
	}{
		{"an image on a template without overrides", CreateBody{TemplateID: "plain", Image: image}, http.StatusForbidden, "override_not_allowed"},
		{"resources on a template without overrides", CreateBody{TemplateID: "plain", Resources: &CreateResources{CPU: "2"}}, http.StatusForbidden, "override_not_allowed"},
		{"image metadata on a template without overrides", CreateBody{TemplateID: "plain", Metadata: map[string]string{imageMetadata: image}}, http.StatusForbidden, "override_not_allowed"},
		{"resources metadata on a template without overrides", CreateBody{TemplateID: "plain", Metadata: map[string]string{resourcesMetadata: "gpu=1"}}, http.StatusForbidden, "override_not_allowed"},
		{"an image of another registry", CreateBody{TemplateID: "bounded", Image: "docker.io/team/img:1"}, http.StatusForbidden, "override_not_allowed"},
		{"a sibling of the registry path", CreateBody{TemplateID: "bounded", Metadata: map[string]string{imageMetadata: "harbor.example.com/teamx/img:1"}}, http.StatusForbidden, "override_not_allowed"},
		{"cpu above the max", CreateBody{TemplateID: "bounded", Resources: &CreateResources{CPU: "16"}}, http.StatusForbidden, "override_not_allowed"},
		{"memory above the max", CreateBody{TemplateID: "bounded", Metadata: map[string]string{resourcesMetadata: "memory=64Gi"}}, http.StatusForbidden, "override_not_allowed"},
		{"a storage limit above the max", CreateBody{TemplateID: "bounded", Resources: &CreateResources{EphemeralStorage: "20Gi", EphemeralStorageLimit: "200Gi"}}, http.StatusForbidden, "override_not_allowed"},
		{"a GPU count that is not listed", CreateBody{TemplateID: "bounded", Resources: &CreateResources{GPU: "2"}}, http.StatusForbidden, "override_not_allowed"},
		{"a GPU count that is not listed, in metadata", CreateBody{TemplateID: "bounded", Metadata: map[string]string{resourcesMetadata: "gpu=16"}}, http.StatusForbidden, "override_not_allowed"},
		{"a quantity that is none", CreateBody{TemplateID: "bounded", Resources: &CreateResources{Memory: "lots"}}, http.StatusBadRequest, "invalid_sandbox"},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, _, err := plane.Create(ctx, "ak-bob", c.body)
			wantOp(t, err, c.status, c.reason)
		})
	}
	if len(runner.created) != 0 {
		t.Fatalf("refused creates started %d sandboxes", len(runner.created))
	}

	resp, status, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "bounded", Image: image,
		Resources: &CreateResources{CPU: "4", Memory: "16Gi", GPU: "4", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"}})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("create within the overrides: %d %v", status, err)
	}
	req := runner.created[0]
	if req.TemplateID != "bounded" || req.Image != image || req.CPU != "4" || req.Memory != "16Gi" || req.EphemeralStorage != "10Gi" ||
		req.EphemeralStorageLimit != "20Gi" || req.GPUs == nil || *req.GPUs != 4 {
		t.Fatalf("create request = %+v", req)
	}
	ref, err := plane.grants.Sandbox(ctx, grant.OwnerGrantName("u-2"), "e2b", resp.SandboxID)
	if err != nil || ref.GPUs != 4 {
		t.Fatalf("charged GPUs = %d, err = %v", ref.GPUs, err)
	}
	detail, err := plane.Get(ctx, "ak-bob", resp.SandboxID)
	if err != nil || detail.CPUCount != 4 || detail.MemoryMB != 16*1024 || detail.DiskSizeMB != 10*1024 {
		t.Fatalf("detail = %+v, err = %v", detail, err)
	}

	// The quota of u-2 is 8 GPUs: the count the create chooses is added to the 4 in use.
	_, _, err = plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "bounded", Resources: &CreateResources{GPU: "8"}})
	wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
	_, _, err = plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "bounded", Metadata: map[string]string{resourcesMetadata: "gpu=8"}})
	wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
	if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "bounded", Metadata: map[string]string{resourcesMetadata: "gpu=4"}}); err != nil {
		t.Fatalf("a create that fills the GPU quota: %v", err)
	}
	if req := runner.created[len(runner.created)-1]; len(runner.created) != 2 || req.GPUs == nil || *req.GPUs != 4 || req.Image != "" {
		t.Fatalf("second create request = %+v of %d", req, len(runner.created))
	}
}

// TestUserTemplateLargeGPUCount checks that a user template whose
// spec.gpu.count is at the top of the int32 range is held to the GPU quota of
// the account and leaves the usage of the account as it was.
func TestUserTemplateLargeGPUCount(t *testing.T) {
	plane, runner, cl, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	putUserTemplate(t, cl, "one-gpu", "lab", "u-2", false, 1)
	putUserTemplate(t, cl, "eight-gpu", "lab", "u-2", false, 8)
	putUserTemplate(t, cl, "huge-gpu", "lab", "u-2", false, math.MaxInt32)
	if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "one-gpu"}); err != nil {
		t.Fatalf("create with one GPU: %v", err)
	}
	for _, tpl := range []string{"huge-gpu", "eight-gpu"} {
		_, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: tpl})
		wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
	}
	if len(runner.created) != 1 {
		t.Fatalf("creates over the GPU quota started %d sandboxes", len(runner.created)-1)
	}
}

// TestCreatePassesTheAdmittedTemplateToTheRunner checks that a create on a
// user template passes the UID and generation of the template it was admitted
// with to the runner, with and without overrides of its own, and that a
// create on a template of the owner policy passes none.
func TestCreatePassesTheAdmittedTemplateToTheRunner(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
	plane, runner, cl := ownerPlane(t, ids, mountsPolicy())
	ctx := context.Background()
	putUserTemplate(t, cl, "two-gpu", "lab", "u-2", false, 2)
	putBoundedTemplate(t, cl, "bounded", "lab", "u-2")
	for _, tc := range []struct {
		body       CreateBody
		uid        types.UID
		generation int64
	}{
		{CreateBody{TemplateID: "two-gpu"}, "uid-two-gpu", 3},
		{CreateBody{TemplateID: "bounded", Resources: &CreateResources{GPU: "1"}}, "uid-bounded", 7},
		{CreateBody{TemplateID: "runner", Metadata: map[string]string{workspaceMetadata: "lab"}}, "", 0},
	} {
		if tc.uid != "" {
			ci := &runtimev1alpha1.CodeInterpreter{}
			if err := cl.Get(ctx, types.NamespacedName{Namespace: "agent-sandbox-system", Name: tc.body.TemplateID}, ci); err != nil {
				t.Fatal(err)
			}
			ci.UID, ci.Generation = tc.uid, tc.generation
			if err := cl.Update(ctx, ci); err != nil {
				t.Fatal(err)
			}
		}
		if _, _, err := plane.Create(ctx, "ak-bob", tc.body); err != nil {
			t.Fatalf("create on %s: %v", tc.body.TemplateID, err)
		}
		req := runner.created[len(runner.created)-1]
		if req.TemplateUID != tc.uid || req.TemplateGeneration != tc.generation {
			t.Fatalf("create on %s: template UID = %q, generation = %d, want %q and %d",
				tc.body.TemplateID, req.TemplateUID, req.TemplateGeneration, tc.uid, tc.generation)
		}
	}
}

// TestGrantKeyUserTemplates checks that a grant key runs only the templates of
// its role: a user template of the grant user or a public one is 403.
func TestGrantKeyUserTemplates(t *testing.T) {
	svc, runner, keys, cl := testPlaneWithClient(t, 600, []int32{1}, 4, `{}`, []string{"pool-gpu-2"})
	key := keys["measurement"]
	ctx := context.Background()
	putUserTemplate(t, cl, "g-own", "pool-gpu-2", "u-123", false, 1)
	putUserTemplate(t, cl, "g-public", "pool-gpu-2", "u-999", true, 0)

	for _, id := range []string{"g-own", "g-public", "missing"} {
		_, _, err := svc.Create(ctx, key, CreateBody{TemplateID: id})
		wantOp(t, err, http.StatusForbidden, "template_not_allowed")
	}
	if len(runner.created) != 0 {
		t.Fatalf("grant key started %d sandboxes from user templates", len(runner.created))
	}
}
