// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
)

// quotaPolicy decodes raw as an owner policy and gives it one template.
func quotaPolicy(t *testing.T, raw string) OwnerPolicy {
	t.Helper()
	var p OwnerPolicy
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		t.Fatal(err)
	}
	p.Templates = []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1}, Spec: json.RawMessage(storeSpec)}}
	return p
}

// quantityText is the text of q, or "" for nil.
func quantityText(q *resource.Quantity) string {
	if q == nil {
		return ""
	}
	return q.String()
}

// TestQuotaOfAWorkspace checks that the quota of an account in a workspace is read from the
// section of that workspace over the top-level quotas, field by field.
func TestQuotaOfAWorkspace(t *testing.T) {
	svc, _, _, _ := testService(t, time.Now())
	policy := quotaPolicy(t, `{
		"default": {"maxSandboxes": 32, "maxGpus": 8, "maxSandboxSeconds": 3600, "maxPriority": 1, "maxCpu": "64", "maxMemory": "256Gi"},
		"owners": {"u-1": {"maxGpus": 16}},
		"workspaces": {
			"lab": {
				"default": {"maxGpus": 4, "maxMemory": "128Gi"},
				"admin": {"maxSandboxes": 100},
				"owners": {"u-1": {"maxGpus": 64, "maxPriority": 2}}
			},
			"tight": {"default": {"maxGpus": 2, "maxEphemeralStorage": "10Gi"}}
		}
	}`)
	if err := svc.ApplyOwnerPolicy(context.Background(), policy, false); err != nil {
		t.Fatal(err)
	}
	cfg := svc.owner.Load()
	type want struct {
		sandboxes, gpus   int32
		seconds           int64
		priority          int64
		cpu, mem, storage string
	}
	cases := []struct {
		name, user, workspace string
		admin                 bool
		want                  want
	}{
		{"top level", "u-2", "other", false, want{32, 8, 3600, 1, "64", "256Gi", ""}},
		{"top-level owner", "u-1", "other", false, want{32, 16, 3600, 1, "64", "256Gi", ""}},
		{"workspace default", "u-2", "lab", false, want{32, 4, 3600, 1, "64", "128Gi", ""}},
		{"workspace owner", "u-1", "lab", false, want{32, 64, 3600, 2, "64", "128Gi", ""}},
		{"workspace default over top-level owner", "u-1", "tight", false, want{32, 2, 3600, 1, "64", "256Gi", "10Gi"}},
		{"workspace admin", "u-9", "lab", true, want{100, -1, 3 * 24 * 3600, -1, "", "", ""}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			q := cfg.quotaFor(tc.user, tc.admin, tc.workspace)
			priority := int64(-1)
			if q.MaxPriority != nil {
				priority = *q.MaxPriority
			}
			got := want{q.MaxSandboxes, q.MaxGPUs, q.MaxSandboxSeconds, priority,
				quantityText(q.MaxCPU), quantityText(q.MaxMemory), quantityText(q.MaxEphemeralStorage)}
			if got != tc.want {
				t.Fatalf("quota = %+v, want %+v", got, tc.want)
			}
		})
	}
}

// TestOwnerPolicyRefusesAnInvalidQuotaField checks that a priority outside the Workload range, a
// size that is not positive and an invalid workspace section are refused.
func TestOwnerPolicyRefusesAnInvalidQuotaField(t *testing.T) {
	cases := map[string]string{
		"priority above the range":   `{"default": {"maxPriority": 3}}`,
		"priority below the range":   `{"owners": {"u-1": {"maxPriority": -1}}}`,
		"cpu not positive":           `{"default": {"maxCpu": "0"}}`,
		"workspace gpus below -1":    `{"workspaces": {"lab": {"default": {"maxGpus": -2}}}}`,
		"workspace owner memory":     `{"workspaces": {"lab": {"owners": {"u-1": {"maxMemory": "-1Gi"}}}}}`,
		"workspace without a name":   `{"workspaces": {"": {"default": {"maxGpus": 2}}}}`,
		"workspace owner without id": `{"workspaces": {"lab": {"owners": {"": {"maxGpus": 2}}}}}`,
	}
	for name, raw := range cases {
		t.Run(name, func(t *testing.T) {
			svc, _, _, _ := testService(t, time.Now())
			err := svc.ApplyOwnerPolicy(context.Background(), quotaPolicy(t, raw), false)
			if !IsReason(err, "invalid_owner_policy") {
				t.Fatalf("err = %v, want invalid_owner_policy", err)
			}
		})
	}
}

// TestWorkspaceOfARecordedSandbox checks the workspace a sandbox counts in when its record
// names none: the one its metadata names on an owner record, the workspace of a sandbox key
// record, and none otherwise, which counts with the workspaces without a section.
func TestWorkspaceOfARecordedSandbox(t *testing.T) {
	named := func(workspace string) map[string]string { return map[string]string{WorkspaceMetadataKey: workspace} }
	running := runtimev1alpha1.SandboxRunning
	owner := &runtimev1alpha1.SandboxGrant{ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{OwnerKeyLabel: "true"}}}
	owner.Status.Sandboxes = []runtimev1alpha1.GrantSandboxRef{
		{State: running, GPUs: 1, Workspace: "prod", Metadata: named("lab")},
		{State: running, GPUs: 2, Metadata: named("prod")},
		{State: running, GPUs: 4, Metadata: named("lab")},
		{State: running, GPUs: 8},
		{State: runtimev1alpha1.SandboxEnded, GPUs: 16, Workspace: "prod"},
	}
	key := &runtimev1alpha1.SandboxGrant{}
	key.Spec.Owner.Workspaces = []string{"prod"}
	key.Spec.SandboxKey = &runtimev1alpha1.GrantSandboxKey{}
	key.Status.Sandboxes = []runtimev1alpha1.GrantSandboxRef{{State: running, GPUs: 32}}
	claw := &runtimev1alpha1.SandboxGrant{}
	claw.Spec.Owner.Workspaces = []string{"prod"}
	claw.Status.Sandboxes = []runtimev1alpha1.GrantSandboxRef{{State: running, GPUs: 64}, {State: running, GPUs: 128, Workspace: "prod"}}

	cfg := &ownerConfig{workspaces: map[string]WorkspaceQuotas{"prod": {}}}
	cases := []struct {
		name      string
		workspace string
		record    *runtimev1alpha1.SandboxGrant
		sandboxes int64
		gpus      int64
	}{
		{"owner record in the section", "prod", owner, 2, 3},
		{"owner record outside the sections", "lab", owner, 2, 12},
		{"sandbox key record in the section", "prod", key, 1, 32},
		{"sandbox key record outside the sections", "lab", key, 0, 0},
		{"Claw grant record in the section", "prod", claw, 1, 128},
		{"Claw grant record outside the sections", "", claw, 1, 64},
	}
	for _, tc := range cases {
		sandboxes, gpus := cfg.scope(tc.workspace).held(tc.record)
		if sandboxes != tc.sandboxes || gpus != tc.gpus {
			t.Errorf("%s: held %d sandboxes and %d GPUs, want %d and %d", tc.name, sandboxes, gpus, tc.sandboxes, tc.gpus)
		}
	}
}
