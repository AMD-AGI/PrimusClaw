// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
)

// TestBeginSandboxUserTemplateSkipsTemplateList checks that a user template is
// accepted without a grant template entry and still counts against the quota.
func TestBeginSandboxUserTemplateSkipsTemplateList(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Templates[0].Spec = json.RawMessage(`{"fromImage":"example:latest"}`)
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	begin := BeginRequest{GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1", TemplateID: "my-tpl", GPUs: 1, TimeoutSec: 60}
	if _, err := svc.BeginSandbox(context.Background(), begin); !IsReason(err, "template_not_allowed") {
		t.Fatalf("template outside the list = %v, want template_not_allowed", err)
	}
	begin.UserTemplate = true
	if _, err := svc.BeginSandbox(context.Background(), begin); err != nil {
		t.Fatalf("user template: %v", err)
	}
	g, err := svc.get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if u := g.Status.Usage["measurement"]; u.Sandboxes != 1 || u.GPUs != 1 {
		t.Fatalf("usage = %+v, want one sandbox and one GPU", u)
	}
	begin.SandboxID, begin.GPUs = "sbx-2", 1000
	if _, err := svc.BeginSandbox(context.Background(), begin); err == nil {
		t.Fatal("user template bypassed the GPU quota")
	}
}

// TestUserTemplateLookup checks that only a workspace-labelled template that no
// grant owns is returned, and anything else is 404 template_not_found.
func TestUserTemplateLookup(t *testing.T) {
	svc, _, _, _ := testService(t, time.Now())
	ctx := context.Background()
	put := func(name string, labels map[string]string, gpus int) {
		ci := &runtimev1alpha1.CodeInterpreter{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: svc.namespace, Labels: labels}}
		if gpus > 0 {
			ci.Spec.GPU = &runtimev1alpha1.GPUConfig{Count: gpus}
		}
		if err := svc.client.Create(ctx, ci); err != nil {
			t.Fatal(err)
		}
	}
	put("mine", map[string]string{TemplateWorkspaceLabel: "lab", TemplateUserLabel: "u-1", TemplatePublicLabel: "true"}, 2)
	put("plain", nil, 0)
	put("granted", map[string]string{TemplateWorkspaceLabel: "lab", grantIDKey: "gr-1"}, 0)

	got, err := svc.UserTemplate(ctx, "mine")
	if err != nil {
		t.Fatal(err)
	}
	if want := (UserTemplate{Name: "mine", Workspace: "lab", UserID: "u-1", Public: true, GPUs: 2, Missing: "image"}); !reflect.DeepEqual(got, want) {
		t.Fatalf("UserTemplate = %+v, want %+v", got, want)
	}
	for _, name := range []string{"plain", "granted", "absent"} {
		_, err := svc.UserTemplate(ctx, name)
		oe, ok := err.(*OpError)
		if !ok || oe.Status != http.StatusNotFound || oe.Reason != "template_not_found" {
			t.Fatalf("UserTemplate(%s) = %v, want 404 template_not_found", name, err)
		}
	}
}

// TestUserTemplateOverrides checks that UserTemplate returns a copy of the
// overrides a user template stores, and none for a template without them.
func TestUserTemplateOverrides(t *testing.T) {
	svc, _, _, _ := testService(t, time.Now())
	ctx := context.Background()
	labels := map[string]string{TemplateWorkspaceLabel: "lab", TemplateUserLabel: "u-1"}
	bounded := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "bounded", Namespace: svc.namespace, Labels: labels},
		Spec: runtimev1alpha1.CodeInterpreterSpec{Overrides: &runtimev1alpha1.TemplateOverrides{
			Image: &runtimev1alpha1.ImageOverride{Allowed: true, Registries: []string{"harbor.example.com/team"}},
			Resources: &runtimev1alpha1.ResourceOverride{
				Max:       map[corev1.ResourceName]resource.Quantity{corev1.ResourceCPU: resource.MustParse("8")},
				GPUCounts: []int32{0, 2},
			},
		}},
	}
	plain := &runtimev1alpha1.CodeInterpreter{ObjectMeta: metav1.ObjectMeta{Name: "unbounded", Namespace: svc.namespace, Labels: labels}}
	for _, ci := range []*runtimev1alpha1.CodeInterpreter{bounded, plain} {
		if err := svc.client.Create(ctx, ci); err != nil {
			t.Fatal(err)
		}
	}

	got, err := svc.UserTemplate(ctx, "bounded")
	if err != nil {
		t.Fatal(err)
	}
	o := got.Overrides
	if o == nil || o.Image == nil || !o.Image.Allowed || !reflect.DeepEqual(o.Image.Registries, []string{"harbor.example.com/team"}) ||
		o.Resources == nil || !reflect.DeepEqual(o.Resources.GPUCounts, []int32{0, 2}) || len(o.Resources.Max) != 1 {
		t.Fatalf("overrides = %+v", o)
	}
	if cpu := o.Resources.Max[corev1.ResourceCPU]; cpu.Cmp(resource.MustParse("8")) != 0 {
		t.Fatalf("max cpu = %s, want 8", cpu.String())
	}
	o.Image.Registries[0] = "changed"
	if again, err := svc.UserTemplate(ctx, "bounded"); err != nil || again.Overrides.Image.Registries[0] != "harbor.example.com/team" {
		t.Fatalf("a second read = %+v, %v", again.Overrides, err)
	}
	if got, err := svc.UserTemplate(ctx, "unbounded"); err != nil || got.Overrides != nil {
		t.Fatalf("template without overrides = %+v, %v", got.Overrides, err)
	}
}

// TestCheckTemplateOverrides checks that the overrides of a user template are
// held to the rules of an owner policy template.
func TestCheckTemplateOverrides(t *testing.T) {
	max := func(name corev1.ResourceName, value string) *TemplateOverrides {
		return &TemplateOverrides{Resources: &ResourceOverride{Max: map[corev1.ResourceName]resource.Quantity{name: resource.MustParse(value)}}}
	}
	for name, o := range map[string]*TemplateOverrides{
		"none":  nil,
		"empty": {},
		"image and resources": {
			Image: &ImageOverride{Allowed: true, Registries: []string{"harbor.example.com/team", "docker.io"}},
			Resources: &ResourceOverride{GPUCounts: []int32{0, 1, 8, MaxClusterPodGPUs}, Max: map[corev1.ResourceName]resource.Quantity{
				corev1.ResourceCPU: resource.MustParse("8"), corev1.ResourceMemory: resource.MustParse("32Gi"),
				corev1.ResourceEphemeralStorage: resource.MustParse("100Gi"),
			}},
		},
	} {
		if err := CheckTemplateOverrides(o); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	for name, o := range map[string]*TemplateOverrides{
		"an empty registry":       {Image: &ImageOverride{Allowed: true, Registries: []string{""}}},
		"a registry with a blank": {Image: &ImageOverride{Allowed: true, Registries: []string{"harbor.example.com/a b"}}},
		"a max of another name":   max("amd.com/gpu", "1"),
		"a max of zero":           max(corev1.ResourceCPU, "0"),
		"a negative max":          max(corev1.ResourceMemory, "-1Gi"),
		"a negative GPU count":    {Resources: &ResourceOverride{GPUCounts: []int32{1, -1}}},
		"a GPU count above 64":    {Resources: &ResourceOverride{GPUCounts: []int32{1, MaxClusterPodGPUs + 1}}},
		"the largest GPU count":   {Resources: &ResourceOverride{GPUCounts: []int32{math.MaxInt32}}},
	} {
		if err := CheckTemplateOverrides(o); err == nil {
			t.Fatalf("%s was accepted", name)
		}
	}
}

// schemaBelow returns the lines of a CRD schema nested under the first line
// that is key after from, and the index of that line; -1 when there is none.
func schemaBelow(lines []string, from int, key string) ([]string, int) {
	for i := from; i < len(lines); i++ {
		if strings.TrimSpace(lines[i]) != key {
			continue
		}
		indent := len(lines[i]) - len(strings.TrimLeft(lines[i], " "))
		end := i + 1
		for end < len(lines) && (strings.TrimSpace(lines[end]) == "" || len(lines[end])-len(strings.TrimLeft(lines[end], " ")) > indent) {
			end++
		}
		return lines[i+1 : end], i
	}
	return nil, -1
}

// TestTemplateGPUCountBoundInCRD checks that the CodeInterpreter CRD holds
// spec.gpu.count and every entry of overrides.resources.gpuCounts to
// MaxClusterPodGPUs, the bound of the template API.
func TestTemplateGPUCountBoundInCRD(t *testing.T) {
	raw, err := os.ReadFile("../../deploy/crds/runtime/codeinterpreter-crd.yaml")
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(string(raw), "\n")
	want := fmt.Sprintf("maximum: %d", MaxClusterPodGPUs)
	gpu, _ := schemaBelow(lines, 0, "gpu:")
	count, _ := schemaBelow(gpu, 0, "count:")
	counts, _ := schemaBelow(lines, 0, "gpuCounts:")
	for field, schema := range map[string][]string{"spec.gpu.count": count, "overrides.resources.gpuCounts": counts} {
		if len(schema) == 0 {
			t.Fatalf("%s is not in the CRD", field)
		}
		if text := strings.Join(schema, "\n"); !strings.Contains(text, want) {
			t.Errorf("%s in the CRD has no %q:\n%s", field, want, text)
		}
	}
}
