// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"testing"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynfake "k8s.io/client-go/dynamic/fake"

	corev1 "k8s.io/api/core/v1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/store"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
)

func TestWaitRunningRemoteClusterSkipsPodIP(t *testing.T) {
	const name = "sbx-remote"
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	obj := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "amd.com/v1",
		"kind":       "Workload",
		"metadata": map[string]any{
			"name":   name,
			"labels": map[string]any{safeClusterIDLabel: "cluster-a"},
		},
		"status": map[string]any{
			"phase":     "Running",
			"nodeUsage": []any{map[string]any{"node": "node-a"}},
		},
	}}
	if _, err := dc.Resource(workloadGVR).Create(context.Background(), obj, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	creator := NewSafeWorkloadCreator(dc, nil)
	creator.SetRemoteClusters([]string{"cluster-a"})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ip, node, cluster, err := creator.waitRunning(ctx, name, "ws-a")
	if err != nil || ip != "" || node != "node-a" || cluster != "cluster-a" {
		t.Fatalf("ip=%q node=%q cluster=%q err=%v", ip, node, cluster, err)
	}
}

// TestNodeFromUsage checks which node a Workload reports: status.nodeUsage
// first, else its live pod in status.pods, by role order for a cluster Workload.
func TestNodeFromUsage(t *testing.T) {
	failed := map[string]any{"podId": "p-0", "podIP": "10.0.0.1", "adminNodeName": "node-x", "phase": "Failed"}
	noIP := map[string]any{"podId": "p-1", "adminNodeName": "node-x", "phase": "Pending"}
	live := map[string]any{"podId": "p-2", "podIP": "10.0.0.2", "adminNodeName": "node-y", "phase": "Running"}
	worker := map[string]any{"podId": "w-0", "podIP": "10.0.0.3", "adminNodeName": "node-w", "phase": "Running", "resourceId": float64(1)}
	roles := map[string]any{clusterRolesAnnotation: `[{"name":"router","replicas":1},{"name":"prefill","replicas":1}]`}
	cases := []struct {
		name        string
		annotations map[string]any
		status      map[string]any
		want        string
	}{
		{"node usage first", nil, map[string]any{"nodeUsage": []any{map[string]any{"node": "node-u"}}, "pods": []any{live}}, "node-u"},
		{"live pod", nil, map[string]any{"pods": []any{live}}, "node-y"},
		{"finished pod and pod without an IP are skipped", nil, map[string]any{"pods": []any{failed, noIP, live}}, "node-y"},
		{"no live pod", nil, map[string]any{"pods": []any{failed, noIP}}, ""},
		{"cluster reports the first role", roles, map[string]any{"pods": []any{worker, failed, live}}, "node-y"},
		{"cluster with a role short of pods", roles, map[string]any{"pods": []any{worker}}, ""},
	}
	for _, tc := range cases {
		obj := &unstructured.Unstructured{Object: map[string]any{
			"metadata": map[string]any{"name": "sbx-node"},
			"status":   tc.status,
		}}
		if tc.annotations != nil {
			_ = unstructured.SetNestedMap(obj.Object, tc.annotations, "metadata", "annotations")
		}
		if got := nodeFromUsage(obj); got != tc.want {
			t.Errorf("%s: node=%q, want %q", tc.name, got, tc.want)
		}
	}
}

// TestRemoteClusterNodeFromPods checks a remote Workload that records its pods
// in status.pods and has no status.nodeUsage reports the node of its live pod.
func TestRemoteClusterNodeFromPods(t *testing.T) {
	const name = "sbx-remote-pods"
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	obj := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "amd.com/v1",
		"kind":       "Workload",
		"metadata": map[string]any{
			"name":        name,
			"labels":      map[string]any{safeClusterIDLabel: "cluster-a"},
			"annotations": map[string]any{preferredNodesAnnotation: "node-a"},
		},
		"spec": map[string]any{"workspace": "ws-a"},
		"status": map[string]any{
			"phase": "Running",
			"pods": []any{
				map[string]any{"podId": "p-0", "podIP": "10.0.0.1", "adminNodeName": "node-x", "phase": "Failed"},
				map[string]any{"podId": "p-1", "podIP": "10.0.0.2", "adminNodeName": "node-a", "phase": "Running"},
			},
		},
	}}
	if _, err := dc.Resource(workloadGVR).Create(context.Background(), obj, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	creator := NewSafeWorkloadCreator(dc, nil)
	creator.SetRemoteClusters([]string{"cluster-a"})
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	ip, node, cluster, err := creator.waitRunning(ctx, name, "ws-a")
	if err != nil || ip != "" || node != "node-a" || cluster != "cluster-a" {
		t.Fatalf("waitRunning: ip=%q node=%q cluster=%q err=%v", ip, node, cluster, err)
	}
	result, phase, err := creator.Observe(context.Background(), name)
	if err != nil || phase != e2b.WorkloadRunning || result.NodeName != "node-a" || result.PreferredNodes != "node-a" {
		t.Fatalf("Observe: result=%+v phase=%q err=%v", result, phase, err)
	}
}

// TestObserveRemoteClusterWaitsForRolePods checks a cluster Workload on a remote cluster runs
// only once every role has as many live pods as replicas.
func TestObserveRemoteClusterWaitsForRolePods(t *testing.T) {
	const name = "sbx-remote-cluster"
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	obj := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "amd.com/v1",
		"kind":       "Workload",
		"metadata": map[string]any{
			"name":        name,
			"labels":      map[string]any{safeClusterIDLabel: "cluster-a"},
			"annotations": map[string]any{clusterRolesAnnotation: `[{"name":"router","replicas":1},{"name":"prefill","replicas":1}]`},
		},
		"spec": map[string]any{"workspace": "ws-a"},
		"status": map[string]any{
			"phase": "Running",
			"pods":  []any{map[string]any{"podId": "r-0", "podIP": "10.0.0.2", "phase": "Running"}},
		},
	}}
	created, err := dc.Resource(workloadGVR).Create(context.Background(), obj, metav1.CreateOptions{})
	if err != nil {
		t.Fatal(err)
	}
	creator := NewSafeWorkloadCreator(dc, nil)
	creator.SetRemoteClusters([]string{"cluster-a"})
	if _, state, err := creator.Observe(context.Background(), name); err != nil || state != e2b.WorkloadPending {
		t.Fatalf("one of two roles: state=%q err=%v", state, err)
	}
	pods := []any{
		map[string]any{"podId": "r-0", "podIP": "10.0.0.2", "phase": "Running"},
		map[string]any{"podId": "p-0", "podIP": "10.0.0.3", "phase": "Running", "resourceId": float64(1)},
	}
	if err := unstructured.SetNestedSlice(created.Object, pods, "status", "pods"); err != nil {
		t.Fatal(err)
	}
	if _, err := dc.Resource(workloadGVR).Update(context.Background(), created, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if _, state, err := creator.Observe(context.Background(), name); err != nil || state != e2b.WorkloadRunning {
		t.Fatalf("every role: state=%q err=%v", state, err)
	}
}

func TestSessionSkipsRemoteWorkload(t *testing.T) {
	const name = "sbx-remote"
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	obj := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "amd.com/v1",
		"kind":       "Workload",
		"metadata": map[string]any{
			"name":   name,
			"labels": map[string]any{safeClusterIDLabel: "cluster-a", ownerSessionIDLabel: name},
		},
		"spec":   map[string]any{"workspace": "ws-a"},
		"status": map[string]any{"phase": "Running"},
	}}
	if _, err := dc.Resource(workloadGVR).Create(context.Background(), obj, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	creator := NewSafeWorkloadCreator(dc, nil)
	if _, err := creator.Session(context.Background(), name); err != nil {
		t.Fatalf("local session: %v", err)
	}
	creator.SetRemoteClusters([]string{"cluster-a"})
	if info, err := creator.Session(context.Background(), name); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("remote session info=%+v err=%v", info, err)
	}
}

func TestLocateAnyWorkload(t *testing.T) {
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	for name, phase := range map[string]string{"claw-brain-1": "Running", "claw-done": "Succeeded"} {
		obj := &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "amd.com/v1",
			"kind":       "Workload",
			"metadata": map[string]any{
				"name":   name,
				"labels": map[string]any{safeClusterIDLabel: "cluster-a", safeUserIDLabel: "u1"},
			},
			"spec":   map[string]any{"workspace": "ws-a"},
			"status": map[string]any{"phase": phase},
		}}
		if _, err := dc.Resource(workloadGVR).Create(context.Background(), obj, metav1.CreateOptions{}); err != nil {
			t.Fatal(err)
		}
	}
	creator := NewSafeWorkloadCreator(dc, nil)
	cluster, ns, owner, err := creator.Locate(context.Background(), "claw-brain-1")
	if err != nil || cluster != "cluster-a" || ns != "ws-a" || owner != "u1" {
		t.Fatalf("cluster=%q ns=%q owner=%q err=%v", cluster, ns, owner, err)
	}
	for _, name := range []string{"claw-done", "missing", "Not_A_Label"} {
		if _, _, _, err := creator.Locate(context.Background(), name); !errors.Is(err, store.ErrNotFound) {
			t.Fatalf("%s: err=%v", name, err)
		}
	}
}

func TestPodAddressPrefersMaster(t *testing.T) {
	scheme := k8sruntime.NewScheme()
	if err := corev1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	worker := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{
		Name: "job-worker-0", Namespace: "ws", Labels: map[string]string{safeWorkloadIDLabel: "sbx-1"},
	}, Status: corev1.PodStatus{PodIP: "10.0.0.2"}}
	master := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{
		Name: "job-master-0", Namespace: "ws", Labels: map[string]string{safeWorkloadIDLabel: "sbx-1"},
	}, Status: corev1.PodStatus{PodIP: "10.0.0.1"}}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithObjects(worker, master).Build()
	ip, port, err := NewPodAddressFinder(cl).PodAddress(context.Background(), "ws", "sbx-1")
	if err != nil || ip != "10.0.0.1" || port != envdPort {
		t.Fatalf("ip=%s port=%d err=%v", ip, port, err)
	}
}

func TestPodAddressStaysInNamespace(t *testing.T) {
	scheme := k8sruntime.NewScheme()
	if err := corev1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	decoy := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{
		Name: "x-master-0", Namespace: "other", Labels: map[string]string{safeWorkloadIDLabel: "sbx-1"},
	}, Status: corev1.PodStatus{PodIP: "10.9.9.9"}}
	real := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{
		Name: "job-worker-0", Namespace: "pool-gpu-2", Labels: map[string]string{safeWorkloadIDLabel: "sbx-1"},
	}, Status: corev1.PodStatus{PodIP: "10.0.0.4"}}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithObjects(decoy, real).Build()
	finder := NewPodAddressFinder(cl)
	ip, _, err := finder.PodAddress(context.Background(), "pool-gpu-2", "sbx-1")
	if err != nil || ip != "10.0.0.4" {
		t.Fatalf("ip=%s err=%v", ip, err)
	}
	if _, _, err := finder.PodAddress(context.Background(), "", "sbx-1"); err == nil {
		t.Fatal("empty namespace searched the cluster")
	}
}
