// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"sort"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"sigs.k8s.io/agent-sandbox/pkg/router"
	"sigs.k8s.io/agent-sandbox/pkg/store"
	"sigs.k8s.io/agent-sandbox/pkg/workloadmanager"
)

// workloadPod is a running envd Pod of the sandbox Workload id.
func workloadPod(name, id, ip string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Namespace:   "ws",
			Name:        name,
			Labels:      map[string]string{"primus-safe.workload.id": id, "primus-safe.user.id": "u-1"},
			Annotations: map[string]string{"runtime.agent-sandbox.io/session-id": id},
		},
		Status: corev1.PodStatus{Phase: corev1.PodRunning, PodIP: ip},
	}
}

// crPod is a Sandbox CR's Pod in phase with the Ready condition ready.
func crPod(name, ip string, phase corev1.PodPhase, ready corev1.ConditionStatus) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Namespace: "ws", Name: name},
		Status: corev1.PodStatus{
			Phase: phase, PodIP: ip,
			Conditions: []corev1.PodCondition{{Type: corev1.PodReady, Status: ready}},
		},
	}
}

// TestLocalSandboxesListsEveryPod checks that the exporter lists one entry per
// envd Pod, a Sandbox CR of the store once when its Pod, named by PodName or
// else SandboxName, is running and ready, and every Pod of a Workload,
// including one whose store entry names a Pod that is not running.
func TestLocalSandboxesListsEveryPod(t *testing.T) {
	scheme := runtime.NewScheme()
	if err := corev1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithObjects(
		workloadPod("wl-1-worker-0", "wl-1", "10.0.0.2"),
		workloadPod("wl-1-master-0", "wl-1", "10.0.0.1"),
		workloadPod("cr-1-copy", "cr-1", "10.0.0.9"),
		crPod("cr-1-pod", "10.0.1.1", corev1.PodRunning, corev1.ConditionTrue),
		crPod("cr-2-pod", "10.0.1.2", corev1.PodPending, corev1.ConditionFalse),
		crPod("cr-4", "10.0.1.4", corev1.PodRunning, corev1.ConditionTrue),
		crPod("cr-6-pod", "10.0.1.6", corev1.PodRunning, corev1.ConditionFalse),
		workloadPod("wl-2-master-0", "wl-2", "10.0.0.5"),
	).Build()
	st := store.NewMemoryStore()
	if err := st.StoreSandbox(context.Background(), &store.SandboxInfo{
		SessionID: "cr-1", Namespace: "ws", PodName: "cr-1-pod", PodIP: "10.0.1.1", PodPort: 49983, UserID: "u-2",
	}); err != nil {
		t.Fatal(err)
	}
	for _, info := range []*store.SandboxInfo{
		{SessionID: "cr-2", Namespace: "ws", PodName: "cr-2-pod", PodIP: "10.0.1.2", PodPort: 49983},
		{SessionID: "cr-3", Namespace: "ws", PodName: "cr-3-gone", PodIP: "10.0.1.3", PodPort: 49983},
		{SessionID: "cr-4", Namespace: "ws", SandboxName: "cr-4", PodIP: "10.0.1.4", PodPort: 49983},
		{SessionID: "wl-2", Namespace: "ws", SandboxName: "wl-2", PodName: "wl-2-gone", PodIP: "10.0.0.5", PodPort: 8080},
		{SessionID: "cr-5", Namespace: "ws", PodIP: "10.0.1.5", PodPort: 49983},
		{SessionID: "cr-6", Namespace: "ws", PodName: "cr-6-pod", PodIP: "10.0.1.6", PodPort: 49983},
	} {
		if err := st.StoreSandbox(context.Background(), info); err != nil {
			t.Fatal(err)
		}
	}
	finder := workloadmanager.NewPodAddressFinder(cl)

	got, err := localSandboxes(finder, st, nil)(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	sort.Slice(got, func(i, j int) bool {
		if got[i].ID != got[j].ID {
			return got[i].ID < got[j].ID
		}
		return got[i].Pod < got[j].Pod
	})
	want := []router.LocalSandbox{
		{ID: "cr-1", Namespace: "ws", Pod: "cr-1-pod", PodIP: "10.0.1.1", Port: 49983, UserID: "u-2"},
		{ID: "cr-4", Namespace: "ws", Pod: "cr-4", PodIP: "10.0.1.4", Port: 49983},
		{ID: "wl-1", Namespace: "ws", Pod: "wl-1-master-0", PodIP: "10.0.0.1", UserID: "u-1"},
		{ID: "wl-1", Namespace: "ws", Pod: "wl-1-worker-0", PodIP: "10.0.0.2", UserID: "u-1"},
		{ID: "wl-2", Namespace: "ws", Pod: "wl-2-master-0", PodIP: "10.0.0.5", UserID: "u-1"},
	}
	if len(got) != len(want) || got[2].Port == 0 {
		t.Fatalf("localSandboxes = %+v", got)
	}
	want[2].Port, want[3].Port, want[4].Port = got[2].Port, got[2].Port, got[2].Port
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("entry %d = %+v, want %+v", i, got[i], want[i])
		}
	}

	pods, err := envdPods(finder)(context.Background(), "ws", "wl-1")
	if err != nil || len(pods) != 2 || pods[0].Name != "wl-1-master-0" || pods[1].IP != "10.0.0.2" || pods[0].Port == 0 {
		t.Fatalf("envdPods = %+v err=%v", pods, err)
	}
}
