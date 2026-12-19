// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynfake "k8s.io/client-go/dynamic/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
)

// A Docker in Pod create reaches SaFE as Workload annotations: the request
// itself, and the daemon mark only when the caller holds the privileged verb.
func TestWorkloadObjectCarriesDockerInPod(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	cases := map[string]struct {
		request, authorized bool
		want                map[string]string
	}{
		"off":        {want: map[string]string{}},
		"requested":  {request: true, want: map[string]string{dockerInPodAnnotation: "true"}},
		"authorized": {request: true, authorized: true, want: map[string]string{dockerInPodAnnotation: "true", dockerInPodAuthorizedAnnotation: "true"}},
		"mark alone": {authorized: true, want: map[string]string{}},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			req := e2b.CreateRequest{SandboxID: sandboxID, TemplateID: "ar-run-dev-g2", Role: "dev", SessionID: "s-8f2a",
				Workspace: "pool-gpu-2", GrantID: "gr-1", Attestation: "eyJ.test",
				DockerInPod: tc.request, DockerDaemonAllowed: tc.authorized}
			obj, err := workloadObject(sandboxID, req, testCodeInterpreter())
			if err != nil {
				t.Fatal(err)
			}
			annotations := obj.GetAnnotations()
			for _, key := range []string{dockerInPodAnnotation, dockerInPodAuthorizedAnnotation} {
				if got, set := annotations[key]; got != tc.want[key] || set != (tc.want[key] != "") {
					t.Fatalf("annotation %s = %q (set %v), want %q", key, got, set, tc.want[key])
				}
			}
		})
	}
}

// A Workload marked for the Docker daemon carries the identity assertion SaFE
// checks the mark against, whatever else the request says.
func TestDockerDaemonMarkCarriesTheIdentityAssertion(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	prev := workloadPollInterval
	workloadPollInterval = time.Millisecond
	t.Cleanup(func() { workloadPollInterval = prev })

	creator, dc := signingWorkloadCreator(t, sandboxID, "Running")
	var call attestCall
	creator.SetIdentityAttester(staticAttester{token: "eyJ.identity", call: &call})
	req := signingCreateRequest(sandboxID)
	req.DockerInPod, req.DockerDaemonAllowed = true, true
	if _, err := creator.Create(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if !call.called || call.key != req.SubjectKey || call.ws != req.Workspace {
		t.Fatalf("attest call=%+v", call)
	}
	stored, err := dc.Tracker().Get(workloadGVR, "", sandboxID)
	if err != nil {
		t.Fatal(err)
	}
	annotations := stored.(*unstructured.Unstructured).GetAnnotations()
	if annotations[dockerInPodAuthorizedAnnotation] != "true" || annotations[identityAttestationAnnotation] != "eyJ.identity" {
		t.Fatalf("mark=%q identity=%q", annotations[dockerInPodAuthorizedAnnotation], annotations[identityAttestationAnnotation])
	}
}

// A template of several roles carries the Docker in Pod request and the daemon
// mark on its one Workload, so SaFE applies it to the Pods of every role.
func TestClusterWorkloadObjectCarriesDockerInPod(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := testClusterRequest(sandboxID)
	req.DockerInPod, req.DockerDaemonAllowed = true, true
	obj, err := workloadObject(sandboxID, req, testCodeInterpreter())
	if err != nil {
		t.Fatal(err)
	}
	annotations := obj.GetAnnotations()
	if annotations[dockerInPodAnnotation] != "true" || annotations[dockerInPodAuthorizedAnnotation] != "true" {
		t.Fatalf("annotations=%v", annotations)
	}
	if resources, _, _ := unstructured.NestedSlice(obj.Object, "spec", "resources"); len(resources) != 2 {
		t.Fatalf("resources=%d, want one entry per role", len(resources))
	}
}

// A template without a sandbox spec answers a Docker in Pod create with the
// error it gives any other create.
func TestDockerInPodOnATemplateWithoutASpec(t *testing.T) {
	scheme := k8sruntime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	ci := testCodeInterpreter()
	ci.Spec.Template = nil
	cl := fake.NewClientBuilder().WithScheme(scheme).WithObjects(ci).Build()
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	creator := NewSafeWorkloadCreator(dc, cl)
	creator.SetIdentityAttester(staticAttester{token: "eyJ.identity"})

	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := e2b.CreateRequest{
		SandboxID: sandboxID, TemplateID: ci.Name, Namespace: ci.Namespace, Role: "dev", SessionID: "s-8f2a",
		Workspace: "pool-gpu-2", GrantID: "gr-1", Attestation: "eyJ.test",
	}
	_, plain := creator.Create(context.Background(), req)
	req.DockerInPod = true
	_, docker := creator.Create(context.Background(), req)
	if plain == nil || docker == nil || docker.Error() != plain.Error() {
		t.Fatalf("plain=%v docker=%v, want the same error", plain, docker)
	}
}

// A template with egress control refuses a Docker in Pod create before a Workload exists.
func TestDockerInPodIsRefusedWithEgressControl(t *testing.T) {
	scheme := k8sruntime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	ci := testCodeInterpreter()
	ci.Spec.Template.EgressControl = true
	cl := fake.NewClientBuilder().WithScheme(scheme).WithObjects(ci).Build()
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	creator := NewSafeWorkloadCreator(dc, cl)
	creator.SetIdentityAttester(staticAttester{token: "eyJ.identity"})

	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	_, err := creator.Create(context.Background(), e2b.CreateRequest{
		SandboxID: sandboxID, TemplateID: ci.Name, Namespace: ci.Namespace, Role: "dev", SessionID: "s-8f2a",
		Workspace: "pool-gpu-2", GrantID: "gr-1", Attestation: "eyJ.test", DockerInPod: true,
	})
	if !errors.Is(err, e2b.ErrCreateRefused) || !strings.Contains(err.Error(), "egress control") {
		t.Fatalf("err = %v, want a refusal that names egress control", err)
	}
	list, listErr := dc.Resource(workloadGVR).Namespace("pool-gpu-2").List(context.Background(), metav1.ListOptions{})
	if listErr != nil || len(list.Items) != 0 {
		t.Fatalf("workloads = %d, err = %v; a refused create reached SaFE", len(list.Items), listErr)
	}
}
