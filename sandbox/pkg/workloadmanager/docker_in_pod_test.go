// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"strings"
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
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
