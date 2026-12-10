// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	ctrlfake "sigs.k8s.io/controller-runtime/pkg/client/fake"
)

// sandboxPod returns a Running Pod with the given workload label and session annotation.
func sandboxPod(ns, name, workloadID, sessionID, ip string) *corev1.Pod {
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: name, Annotations: map[string]string{sessionIDAnnotationKey: sessionID}},
		Status:     corev1.PodStatus{Phase: corev1.PodRunning, PodIP: ip},
	}
	if workloadID != "" {
		pod.Labels = map[string]string{safeWorkloadIDLabel: workloadID}
	}
	return pod
}

// TestSandboxPodsIgnoresSpoofedPods checks that a Pod naming another sandbox's
// session id is not taken as that sandbox's envd Pod.
func TestSandboxPodsIgnoresSpoofedPods(t *testing.T) {
	sch := k8sruntime.NewScheme()
	if err := corev1.AddToScheme(sch); err != nil {
		t.Fatal(err)
	}
	c := ctrlfake.NewClientBuilder().WithScheme(sch).WithObjects(
		sandboxPod("admitted", "sbx-1-worker-0", "sbx-1", "sbx-1", "10.0.0.1"),
		sandboxPod("denied", "x-master-0", "sbx-1", "sbx-1", "10.0.0.66"),
		sandboxPod("admitted", "y-master-0", "other", "sbx-1", "10.0.0.67"),
		sandboxPod("admitted", "z-master-0", "", "sbx-1", "10.0.0.68"),
	).Build()
	admit := func(ns string) bool { return ns == "admitted" }

	got, err := NewPodAddressFinder(c).SandboxPods(context.Background(), admit)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].SessionID != "sbx-1" || got[0].PodIP != "10.0.0.1" {
		t.Fatalf("SandboxPods = %+v, want only sbx-1 at 10.0.0.1", got)
	}
}

// TestEnvDPodsListsEveryRolePod checks that every envd Pod of a multi-node
// sandbox is listed, the master Pod first.
func TestEnvDPodsListsEveryRolePod(t *testing.T) {
	sch := k8sruntime.NewScheme()
	if err := corev1.AddToScheme(sch); err != nil {
		t.Fatal(err)
	}
	c := ctrlfake.NewClientBuilder().WithScheme(sch).WithObjects(
		sandboxPod("ws", "sbx-2-worker-1", "sbx-2", "sbx-2", "10.0.1.3"),
		sandboxPod("ws", "sbx-2-master-0", "sbx-2", "sbx-2", "10.0.1.1"),
		sandboxPod("ws", "sbx-2-worker-0", "sbx-2", "sbx-2", "10.0.1.2"),
		sandboxPod("ws", "sbx-3-master-0", "sbx-3", "sbx-3", "10.0.2.1"),
	).Build()
	f := NewPodAddressFinder(c)

	got, err := f.EnvDPods(context.Background(), "ws", "sbx-2")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, p := range got {
		names = append(names, p.PodName)
	}
	if strings.Join(names, ",") != "sbx-2-master-0,sbx-2-worker-0,sbx-2-worker-1" {
		t.Fatalf("EnvDPods = %v", names)
	}
	all, err := f.SandboxPods(context.Background(), nil)
	if err != nil || len(all) != 4 {
		t.Fatalf("SandboxPods = %+v err=%v, want 4 Pods", all, err)
	}
}
