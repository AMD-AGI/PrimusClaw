// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"encoding/json"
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

// workspacePlane returns a plane whose owner policy gives an account one sandbox of an hour, and
// two sandboxes of two hours in the workspace prod. ak-bob is u-2, who may use lab and prod, and
// ak-root is the system-admin u-8.
func workspacePlane(t *testing.T) (*Service, client.Client) {
	t.Helper()
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}, "ak-root": {Subject: "u-8"}}}
	policy := samplePolicy()
	policy.Owners = nil
	sections := `{"prod": {"default": {"maxSandboxes": 2, "maxSandboxSeconds": 7200}}}`
	if err := json.Unmarshal([]byte(sections), &policy.Workspaces); err != nil {
		t.Fatal(err)
	}
	plane, _, cl := ownerPlane(t, ids, policy)
	return plane, cl
}

// inWorkspace is a create of the template runner in workspace, with a timeout in seconds.
func inWorkspace(workspace string, timeout int64) CreateBody {
	return CreateBody{TemplateID: "runner", Timeout: timeout, Metadata: map[string]string{workspaceMetadata: workspace}}
}

// TestWorkspaceSectionCountsItsOwnSandboxes checks that the sandboxes of a workspace with a
// section in the owner policy are held to the quota of that section and counted apart from
// those of the other workspaces, and that each sandbox records its workspace.
func TestWorkspaceSectionCountsItsOwnSandboxes(t *testing.T) {
	plane, cl := workspacePlane(t)
	ctx := context.Background()
	if _, _, err := plane.Create(ctx, "ak-bob", inWorkspace("lab", 0)); err != nil {
		t.Fatalf("create in lab: %v", err)
	}
	first, _, err := plane.Create(ctx, "ak-bob", inWorkspace("prod", 0))
	if err != nil {
		t.Fatalf("first create in prod: %v", err)
	}
	if _, _, err := plane.Create(ctx, "ak-bob", inWorkspace("prod", 0)); err != nil {
		t.Fatalf("second create in prod: %v", err)
	}
	for _, workspace := range []string{"lab", "prod"} {
		_, _, err := plane.Create(ctx, "ak-bob", inWorkspace(workspace, 0))
		wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
		if !strings.Contains(err.Error(), "account sandboxes") {
			t.Fatalf("quota detail in %s = %v", workspace, err)
		}
	}
	if err := plane.Kill(ctx, "ak-bob", first.SandboxID); err != nil {
		t.Fatalf("kill: %v", err)
	}
	if _, _, err := plane.Create(ctx, "ak-bob", inWorkspace("prod", 0)); err != nil {
		t.Fatalf("create in prod after a kill: %v", err)
	}
	_, _, err = plane.Create(ctx, "ak-bob", inWorkspace("lab", 0))
	wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")

	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, types.NamespacedName{Name: grant.OwnerGrantName("u-2"), Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	held := map[string]int{}
	for _, ref := range g.Status.Sandboxes {
		if ref.State != runtimev1alpha1.SandboxEnded {
			held[ref.Workspace]++
		}
	}
	if held["lab"] != 1 || held["prod"] != 2 || len(held) != 2 {
		t.Fatalf("sandboxes in flight by workspace = %v", held)
	}
}

// TestWorkspaceSectionSetsTheLifetime checks that a create and an extension are held to the max
// lifetime of the workspace the sandbox runs in, for its owner and for a system-admin.
func TestWorkspaceSectionSetsTheLifetime(t *testing.T) {
	plane, cl := workspacePlane(t)
	ctx := context.Background()
	record := grant.OwnerGrantName("u-2")
	lab, _, err := plane.Create(ctx, "ak-bob", inWorkspace("lab", 7000))
	if err != nil {
		t.Fatalf("create in lab: %v", err)
	}
	wantLifetime(t, cl, record, lab.SandboxID, 3600)
	prod, _, err := plane.Create(ctx, "ak-bob", inWorkspace("prod", 7000))
	if err != nil {
		t.Fatalf("create in prod: %v", err)
	}
	wantLifetime(t, cl, record, prod.SandboxID, 7000)
	for _, apiKey := range []string{"ak-bob", "ak-root"} {
		for _, tc := range []struct {
			sandboxID   string
			asked, want int64
		}{{lab.SandboxID, 4000, 3600}, {lab.SandboxID, 3000, 3000}, {prod.SandboxID, 8000, 7200}, {prod.SandboxID, 7000, 7000}} {
			if err := plane.Timeout(ctx, apiKey, tc.sandboxID, tc.asked); err != nil {
				t.Fatalf("%s extends to %d: %v", apiKey, tc.asked, err)
			}
			wantLifetime(t, cl, record, tc.sandboxID, tc.want)
		}
	}
}

// TestGrantKeyIsHeldToTheLifetimeOfTheAccount checks that a create and an extension with a key
// of a Claw grant stay within the max lifetime of the account that owns the grant.
func TestGrantKeyIsHeldToTheLifetimeOfTheAccount(t *testing.T) {
	quota := grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 1800}
	plane, key, cl := accountGrantPlane(t, quota, "u-1", "ak-alice", true, nil, nil)
	ctx := context.Background()
	held, _, err := plane.Create(ctx, key, CreateBody{TemplateID: "runner", Timeout: 3000})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	wantLifetime(t, cl, accountGrantID, held.SandboxID, 1800)
	for asked, want := range map[int64]int64{3000: 1800, 1500: 1500} {
		if err := plane.Timeout(ctx, key, held.SandboxID, asked); err != nil {
			t.Fatalf("extend to %d: %v", asked, err)
		}
		wantLifetime(t, cl, accountGrantID, held.SandboxID, want)
	}
}

// TestAccountPriorityCeiling checks that a create whose priority, asked for or set by its
// template, is above the max priority its account has in the workspace of the sandbox is
// refused, and that a create that states no priority runs at the default lowered to that max.
func TestAccountPriorityCeiling(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
	policy := samplePolicy()
	policy.Owners = nil
	policy.Templates = append(policy.Templates, grant.TemplateRequest{
		Name: "urgent", PerGPUCount: []int32{1},
		Spec: json.RawMessage(`{"fromImage":"harbor.example/runner@sha256:0123456789abcdef","priority":2,"resources":{"requests":{"cpu":"1","memory":"1Gi"}}}`),
	})
	if err := json.Unmarshal([]byte(`{"maxSandboxes": 16, "maxGpus": 16, "maxPriority": 0}`), policy.Default); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"prod": {"default": {"maxPriority": 2}}}`), &policy.Workspaces); err != nil {
		t.Fatal(err)
	}
	plane, runner, _ := ownerPlane(t, ids, policy)
	const refused = int64(-2)
	cases := []struct {
		workspace, template, asked string
		want                       int64
	}{
		{"lab", "runner", "", 0},
		{"lab", "runner", "0", 0},
		{"lab", "runner", "1", refused},
		{"lab", "runner", "2", refused},
		{"lab", "urgent", "", refused},
		{"lab", "urgent", "0", 0},
		{"prod", "runner", "2", 1},
		{"prod", "runner", "", -1},
		{"prod", "urgent", "", 2},
		{"prod", "urgent", "2", 2},
	}
	for _, tc := range cases {
		body := inWorkspace(tc.workspace, 0)
		body.TemplateID = tc.template
		if tc.asked != "" {
			body.Metadata[priorityMetadata] = tc.asked
		}
		_, _, err := plane.Create(context.Background(), "ak-bob", body)
		if tc.want == refused {
			wantOp(t, err, http.StatusForbidden, "priority_not_allowed")
			continue
		}
		if err != nil {
			t.Fatalf("create of %s in %s with priority %q: %v", tc.template, tc.workspace, tc.asked, err)
		}
		got := int64(-1)
		if p := runner.created[len(runner.created)-1].Priority; p != nil {
			got = *p
		}
		if got != tc.want {
			t.Fatalf("priority of %s in %s asked %q = %d, want %d", tc.template, tc.workspace, tc.asked, got, tc.want)
		}
	}
}

// TestAccountSizeCeiling checks that a create is refused when a pod of the sandbox is sized
// above the max cpu, memory or ephemeral storage its account has in the workspace of the sandbox.
func TestAccountSizeCeiling(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
	policy := samplePolicy()
	policy.Owners = nil
	policy.Templates = []grant.TemplateRequest{{
		Name: "runner", PerGPUCount: []int32{1},
		Spec: json.RawMessage(`{"fromImage":"harbor.example/runner@sha256:0123456789abcdef",
			"resources":{"requests":{"cpu":"4","memory":"8Gi","ephemeral-storage":"20Gi"}},
			"overrides":{"resources":{"max":{"cpu":"16","memory":"64Gi","ephemeral-storage":"200Gi"}}}}`),
	}, {
		Name: "ray", PerGPUCount: []int32{1},
		Spec: json.RawMessage(`{"fromImage":"harbor.example/ray@sha256:0123456789abcdef",
			"cluster":{"kind":"RayJob","options":{},"service":{"port":8000},"roles":[
			{"name":"head","replicas":1,"gpus":1,"cpu":"4","memory":"8Gi","entryPoint":"sleep infinity"},
			{"name":"worker","replicas":1,"gpus":1,"cpu":"4","memory":"8Gi","max":{"cpu":"32"},"entryPoint":"sleep infinity"}]}}`),
	}}
	quota := `{"maxSandboxes": 16, "maxGpus": 64, "maxCpu": "8", "maxMemory": "16Gi", "maxEphemeralStorage": "50Gi"}`
	if err := json.Unmarshal([]byte(quota), policy.Default); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"prod": {"default": {"maxCpu": "2"}}}`), &policy.Workspaces); err != nil {
		t.Fatal(err)
	}
	plane, _, _ := ownerPlane(t, ids, policy)
	worker := func(cpu string) *CreateTopology {
		return &CreateTopology{Roles: map[string]RoleRequest{"worker": {CPU: cpu}}}
	}
	cases := []struct {
		name, workspace string
		body            CreateBody
		refused         string
	}{
		{"the template size", "lab", CreateBody{TemplateID: "runner"}, ""},
		{"cpu at the max", "lab", CreateBody{TemplateID: "runner", Resources: &CreateResources{CPU: "8"}}, ""},
		{"cpu above the max", "lab", CreateBody{TemplateID: "runner", Resources: &CreateResources{CPU: "12"}}, "cpu"},
		{"memory above the max", "lab", CreateBody{TemplateID: "runner", Resources: &CreateResources{Memory: "32Gi"}}, "memory"},
		{"storage within the max", "lab", CreateBody{TemplateID: "runner", Resources: &CreateResources{EphemeralStorage: "40Gi"}}, ""},
		{"a storage limit above the max", "lab", CreateBody{TemplateID: "runner",
			Resources: &CreateResources{EphemeralStorage: "20Gi", EphemeralStorageLimit: "100Gi"}}, "ephemeral-storage"},
		{"the template size above the max of the workspace", "prod", CreateBody{TemplateID: "runner"}, "cpu"},
		{"cpu lowered to the max of the workspace", "prod", CreateBody{TemplateID: "runner", Resources: &CreateResources{CPU: "2"}}, ""},
		{"the roles of a cluster", "lab", CreateBody{TemplateID: "ray"}, ""},
		{"a cluster role above the max", "lab", CreateBody{TemplateID: "ray", Topology: worker("12")}, "cpu"},
	}
	for _, tc := range cases {
		tc.body.Metadata = map[string]string{workspaceMetadata: tc.workspace}
		_, _, err := plane.Create(context.Background(), "ak-bob", tc.body)
		if tc.refused == "" {
			if err != nil {
				t.Fatalf("%s: %v", tc.name, err)
			}
			continue
		}
		wantOp(t, err, http.StatusForbidden, "resources_not_allowed")
		if !strings.Contains(err.Error(), tc.refused+" ") {
			t.Fatalf("%s: detail = %v, want %s", tc.name, err, tc.refused)
		}
	}
}

// TestGrantKeyIsHeldToTheSizeCeilingOfTheAccount checks that a create with a key of a Claw
// grant is refused when its template is sized above the max the account of the grant has.
func TestGrantKeyIsHeldToTheSizeCeilingOfTheAccount(t *testing.T) {
	half := resource.MustParse("500m")
	quota := grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 3600, MaxCPU: &half}
	plane, key, cl := accountGrantPlane(t, quota, "u-1", "ak-alice", true, nil, nil)
	ci := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "ar-01ja-runner-g1", Namespace: "agent-sandbox-system"},
		Spec: runtimev1alpha1.CodeInterpreterSpec{Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{
			FromImage: "harbor.example/runner@sha256:0123456789abcdef",
			Resources: corev1.ResourceRequirements{Limits: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("1")}},
		}},
	}
	if err := cl.Create(context.Background(), ci); err != nil {
		t.Fatal(err)
	}
	_, _, err := plane.Create(context.Background(), key, CreateBody{TemplateID: "runner"})
	wantOp(t, err, http.StatusForbidden, "resources_not_allowed")
}

// sidecarRunner is a Runner whose pods run the sidecars of their template.
type sidecarRunner struct{ lockedRunner }

func (*sidecarRunner) RunsSidecars() bool { return true }

// TestAccountSizeCeilingCountsSidecars checks that the max size of an account is compared with
// the sandbox container and the sidecars of the template together where the backend runs the
// sidecars, and with the sandbox container alone where it does not.
func TestAccountSizeCeilingCountsSidecars(t *testing.T) {
	sized := func(list corev1.ResourceList) corev1.Container {
		return corev1.Container{Name: "sidecar", Resources: corev1.ResourceRequirements{Limits: list}}
	}
	cpu, memory, storage := corev1.ResourceCPU, corev1.ResourceMemory, corev1.ResourceEphemeralStorage
	requested := corev1.Container{Name: "requested", Resources: corev1.ResourceRequirements{
		Requests: corev1.ResourceList{cpu: resource.MustParse("2"), memory: resource.MustParse("1Gi")}}}
	cases := []struct {
		name, quota, refused string
		sidecars             []corev1.Container
	}{
		{"cpu limits and requests", `{"maxCpu": "4"}`, "cpu", []corev1.Container{sized(corev1.ResourceList{cpu: resource.MustParse("2")}), requested}},
		{"memory", `{"maxMemory": "4Gi"}`, "memory", []corev1.Container{sized(corev1.ResourceList{memory: resource.MustParse("3Gi")})}},
		{"pod storage over the default", `{"maxEphemeralStorage": "55Gi"}`, "ephemeral-storage",
			[]corev1.Container{sized(corev1.ResourceList{storage: resource.MustParse("10Gi")})}},
		{"within the max", `{"maxCpu": "5", "maxMemory": "4Gi"}`, "",
			[]corev1.Container{sized(corev1.ResourceList{cpu: resource.MustParse("2"), memory: resource.MustParse("1Gi")}), requested}},
	}
	for _, tc := range cases {
		for _, runs := range []bool{true, false} {
			ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
			policy := samplePolicy()
			policy.Owners = nil
			if err := json.Unmarshal([]byte(tc.quota), policy.Default); err != nil {
				t.Fatal(err)
			}
			plane, _, cl := ownerPlane(t, ids, policy)
			if runs {
				plane.runner = &sidecarRunner{}
			}
			ci := &runtimev1alpha1.CodeInterpreter{
				ObjectMeta: metav1.ObjectMeta{Name: "aided", Namespace: "agent-sandbox-system",
					Labels: map[string]string{grant.TemplateWorkspaceLabel: "lab", grant.TemplateUserLabel: "u-2"}},
				Spec: runtimev1alpha1.CodeInterpreterSpec{Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{
					Resources: corev1.ResourceRequirements{Limits: corev1.ResourceList{cpu: resource.MustParse("1"), memory: resource.MustParse("2Gi")}},
					Sidecars:  tc.sidecars,
				}},
			}
			if err := cl.Create(context.Background(), ci); err != nil {
				t.Fatal(err)
			}
			_, _, err := plane.Create(context.Background(), "ak-bob", CreateBody{TemplateID: "aided"})
			if tc.refused == "" || !runs {
				if err != nil {
					t.Fatalf("%s, sidecars run %t: %v", tc.name, runs, err)
				}
				continue
			}
			wantOp(t, err, http.StatusForbidden, "resources_not_allowed")
			if !strings.Contains(err.Error(), tc.refused+" ") {
				t.Fatalf("%s: detail = %v, want %s", tc.name, err, tc.refused)
			}
		}
	}
}

// TestAccountSizeCeilingRefusesAContainerWithoutASize checks that a create is refused when its
// sandbox container, or a sidecar the backend runs, sets no cpu or no memory the account has a
// max for, whatever the other containers of the pod set. A quantity of zero sets no limit.
func TestAccountSizeCeilingRefusesAContainerWithoutASize(t *testing.T) {
	cpu, memory := corev1.ResourceCPU, corev1.ResourceMemory
	one, gib, zero := resource.MustParse("1"), resource.MustParse("1Gi"), resource.MustParse("0")
	both := corev1.ResourceList{cpu: one, memory: gib}
	cases := []struct {
		name, quota      string
		sandbox, sidecar corev1.ResourceList
		create           *CreateResources
		// refused is the detail where the sidecar runs, and alone where it does not.
		refused, alone string
	}{
		{"cpu of the sandbox", `{"maxCpu": "4"}`, corev1.ResourceList{memory: gib}, both, nil, "cpu is not set", "cpu is not set"},
		{"memory of the sandbox", `{"maxMemory": "4Gi"}`, corev1.ResourceList{cpu: one}, both, nil, "memory is not set", "memory is not set"},
		{"zero cpu of the sandbox", `{"maxCpu": "4"}`, corev1.ResourceList{cpu: zero}, both, nil, "cpu is not set", "cpu is not set"},
		{"cpu the create sets", `{"maxCpu": "4"}`, corev1.ResourceList{memory: gib}, both, &CreateResources{CPU: "2"}, "", ""},
		{"cpu of the sidecar", `{"maxCpu": "4"}`, both, corev1.ResourceList{memory: gib}, nil, "sidecar aide: cpu is not set", ""},
		{"memory of the sidecar", `{"maxMemory": "4Gi"}`, both, corev1.ResourceList{cpu: one}, nil, "sidecar aide: memory is not set", ""},
		{"zero memory of the sidecar", `{"maxMemory": "4Gi"}`, both, corev1.ResourceList{memory: zero}, nil, "sidecar aide: memory is not set", ""},
		{"memory without a max", `{"maxCpu": "4"}`, corev1.ResourceList{cpu: one}, corev1.ResourceList{cpu: one}, nil, "", ""},
	}
	for _, tc := range cases {
		for _, runs := range []bool{true, false} {
			ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
			policy := samplePolicy()
			policy.Owners = nil
			if err := json.Unmarshal([]byte(tc.quota), policy.Default); err != nil {
				t.Fatal(err)
			}
			plane, _, cl := ownerPlane(t, ids, policy)
			want := tc.alone
			if runs {
				plane.runner, want = &sidecarRunner{}, tc.refused
			}
			putBoundedTemplate(t, cl, "aided", "lab", "u-2")
			var ci runtimev1alpha1.CodeInterpreter
			if err := cl.Get(context.Background(), types.NamespacedName{Name: "aided", Namespace: "agent-sandbox-system"}, &ci); err != nil {
				t.Fatal(err)
			}
			ci.Spec.Template.Resources = corev1.ResourceRequirements{Limits: tc.sandbox}
			ci.Spec.Template.Sidecars = []corev1.Container{{Name: "aide", Resources: corev1.ResourceRequirements{Limits: tc.sidecar}}}
			if err := cl.Update(context.Background(), &ci); err != nil {
				t.Fatal(err)
			}
			_, _, err := plane.Create(context.Background(), "ak-bob", CreateBody{TemplateID: "aided", Resources: tc.create})
			if want == "" {
				if err != nil {
					t.Fatalf("%s, sidecars run %t: %v", tc.name, runs, err)
				}
				continue
			}
			if !grant.IsReason(err, "resources_not_allowed") || !strings.Contains(err.Error(), ": "+want) {
				t.Errorf("%s, sidecars run %t: err = %v, want %s", tc.name, runs, err, want)
			}
		}
	}
}

// TestSizedTemplateIsCarriedToTheRunner checks that a create whose template size is compared
// with a max size is marked as sized and carries the UID and generation of the template that
// was read, on a template of a grant too, and that a create under a quota without a max size
// is not marked and carries none.
func TestSizedTemplateIsCarriedToTheRunner(t *testing.T) {
	two := resource.MustParse("2")
	for _, limited := range []bool{true, false} {
		quota := grant.OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 3600}
		wantUID, wantGeneration := types.UID(""), int64(0)
		if limited {
			quota.MaxCPU, wantUID, wantGeneration = &two, "uid-1", 4
		}
		plane, key, cl := accountGrantPlane(t, quota, "u-1", "ak-alice", true, nil, nil)
		ci := &runtimev1alpha1.CodeInterpreter{
			ObjectMeta: metav1.ObjectMeta{Name: "ar-01ja-runner-g1", Namespace: "agent-sandbox-system", UID: "uid-1", Generation: 4},
			Spec: runtimev1alpha1.CodeInterpreterSpec{Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{
				Resources: corev1.ResourceRequirements{Limits: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("1")}},
			}},
		}
		if err := cl.Create(context.Background(), ci); err != nil {
			t.Fatal(err)
		}
		if _, _, err := plane.Create(context.Background(), key, CreateBody{TemplateID: "runner"}); err != nil {
			t.Fatalf("limited %t: create: %v", limited, err)
		}
		req := plane.runner.(*lockedRunner).created[0]
		if req.TemplateUID != wantUID || req.TemplateGeneration != wantGeneration || req.TemplateSized != limited {
			t.Fatalf("limited %t: the runner got template %q generation %d sized %t, want %q and %d",
				limited, req.TemplateUID, req.TemplateGeneration, req.TemplateSized, wantUID, wantGeneration)
		}
	}
}

// TestSizeOfAnotherVersionOfAUserTemplateIsRefused checks that a create is refused with
// 422 sandbox_refused when the template whose size is read is not the version the create was
// admitted with, and is sized when it is.
func TestSizeOfAnotherVersionOfAUserTemplateIsRefused(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
	plane, _, cl := ownerPlane(t, ids, samplePolicy())
	ci := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "shrunk", Namespace: "agent-sandbox-system", UID: "uid-1", Generation: 4},
		Spec: runtimev1alpha1.CodeInterpreterSpec{Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{
			Resources: corev1.ResourceRequirements{Limits: corev1.ResourceList{corev1.ResourceCPU: resource.MustParse("1")}},
		}},
	}
	if err := cl.Create(context.Background(), ci); err != nil {
		t.Fatal(err)
	}
	four := resource.MustParse("4")
	for name, tc := range map[string]struct {
		uid        types.UID
		generation int64
		refused    bool
	}{
		"the admitted version": {uid: "uid-1", generation: 4},
		"another generation":   {uid: "uid-1", generation: 3, refused: true},
		"another UID":          {uid: "uid-0", generation: 4, refused: true},
	} {
		plan := createPlan{tpl: resolvedTemplate{ID: "shrunk", User: true, UID: tc.uid, Generation: tc.generation}}
		err := plane.checkSize(context.Background(), &plan, grant.OwnerQuota{MaxCPU: &four})
		if !tc.refused {
			if err != nil || !plan.sized {
				t.Fatalf("%s: err = %v, sized %t", name, err, plan.sized)
			}
			continue
		}
		wantOp(t, err, http.StatusUnprocessableEntity, "sandbox_refused")
	}
}

// TestTemplateWithoutASizeIsRefusedUnderACeiling checks that a create on a template that sets no
// cpu or no memory is refused when the account has a max for it, that a create that sets it is
// not, and that an account without that max runs the template.
func TestTemplateWithoutASizeIsRefusedUnderACeiling(t *testing.T) {
	cases := []struct {
		name, quota, refused string
		resources            *CreateResources
	}{
		{"no cpu", `{"maxCpu": "4"}`, "cpu", nil},
		{"no memory", `{"maxMemory": "8Gi"}`, "memory", nil},
		{"cpu set by the create", `{"maxCpu": "4"}`, "", &CreateResources{CPU: "2"}},
		{"no max for either", `{"maxEphemeralStorage": "60Gi"}`, "", nil},
	}
	for _, tc := range cases {
		ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
		policy := samplePolicy()
		policy.Owners = nil
		if err := json.Unmarshal([]byte(tc.quota), policy.Default); err != nil {
			t.Fatal(err)
		}
		plane, _, cl := ownerPlane(t, ids, policy)
		putBoundedTemplate(t, cl, "unsized", "lab", "u-2")
		_, _, err := plane.Create(context.Background(), "ak-bob", CreateBody{TemplateID: "unsized", Resources: tc.resources})
		if tc.refused == "" {
			if err != nil {
				t.Fatalf("%s: %v", tc.name, err)
			}
			continue
		}
		wantOp(t, err, http.StatusForbidden, "resources_not_allowed")
		if !strings.Contains(err.Error(), tc.refused+" is not set") {
			t.Fatalf("%s: detail = %v, want %s is not set", tc.name, err, tc.refused)
		}
	}
}

// TestAccountCeilingsOnAUserTemplate checks that a create on a user template, with the SaFE
// API key of the account and with one of its sandbox keys, is held to the max size and the max
// priority of the account.
func TestAccountCeilingsOnAUserTemplate(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2", Username: "bob"}}}
	policy := samplePolicy()
	policy.Owners = nil
	quota := `{"maxSandboxes": 16, "maxGpus": 16, "maxPriority": 0, "maxCpu": "4", "maxEphemeralStorage": "40Gi"}`
	if err := json.Unmarshal([]byte(quota), policy.Default); err != nil {
		t.Fatal(err)
	}
	plane, _, cl := ownerPlaneOptions(t, ids, policy, grant.Options{
		Authz: defaultAuthz(), ReviewOwner: true, Identity: ids, DataKey: []byte("0123456789abcdef0123456789abcdef"),
	})
	putBoundedTemplate(t, cl, "bounded", "lab", "u-2")
	key := issueKey(t, plane, KeyBody{})
	fits := CreateResources{CPU: "2", Memory: "4Gi", EphemeralStorage: "20Gi"}
	cases := []struct {
		name      string
		resources CreateResources
		priority  string
		reason    string
	}{
		{"cpu above the max", CreateResources{CPU: "8", EphemeralStorage: "20Gi"}, "", "resources_not_allowed"},
		{"the default pod storage above the max", CreateResources{CPU: "2"}, "", "resources_not_allowed"},
		{"a priority above the max", fits, "1", "priority_not_allowed"},
		{"within the max", fits, "0", ""},
	}
	for _, apiKey := range []string{"ak-bob", key.Key} {
		for _, tc := range cases {
			resources := tc.resources
			body := CreateBody{TemplateID: "bounded", Resources: &resources, Metadata: map[string]string{}}
			if tc.priority != "" {
				body.Metadata[priorityMetadata] = tc.priority
			}
			_, _, err := plane.Create(context.Background(), apiKey, body)
			if tc.reason != "" {
				wantOp(t, err, http.StatusForbidden, tc.reason)
			} else if err != nil {
				t.Fatalf("%s: %v", tc.name, err)
			}
		}
	}
}
