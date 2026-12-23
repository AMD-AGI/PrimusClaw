// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

// testClusterRequest is a two-role cluster create whose head runs sshd.
func testClusterRequest(sandboxID string) e2b.CreateRequest {
	return e2b.CreateRequest{
		SandboxID:        sandboxID,
		TemplateID:       "ar-run-cluster-g8",
		Role:             "dev",
		SessionID:        "s-8f2a",
		Workspace:        "pool-gpu-2",
		SSHAuthorizedKey: "ssh-ed25519 AAAA test",
		Cluster: &e2b.ClusterPlan{
			Kind:        grant.ClusterKindRayJob,
			ServicePort: 8000,
			Env:         map[string]string{"MODEL": "m", platformInferenceKey: "secret"},
			Roles: []e2b.RolePlan{
				{Name: "head", Replicas: 1, GPUs: 8, CPU: "16", Memory: "64Gi", SSH: true, EntryPoint: "sleep infinity"},
				{Name: "worker", Replicas: 3, GPUs: 4, CPU: "16", Memory: "64Gi", SharedMemory: "32Gi", EntryPoint: "sleep infinity"},
			},
		},
	}
}

// TestClusterWorkloadObjectBuildsOneEntryPerRole checks the per-role lists, the env and the role layout annotation.
func TestClusterWorkloadObjectBuildsOneEntryPerRole(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := testClusterRequest(sandboxID)
	req.Timeout = 90 * time.Second
	obj, err := workloadObject(sandboxID, req, testCodeInterpreter())
	if err != nil {
		t.Fatal(err)
	}
	if timeout, _, _ := unstructured.NestedInt64(obj.Object, "spec", "timeout"); timeout != 90 {
		t.Fatalf("timeout=%d, want the sandbox timeout", timeout)
	}
	resources, _, _ := unstructured.NestedSlice(obj.Object, "spec", "resources")
	images, _, _ := unstructured.NestedSlice(obj.Object, "spec", "images")
	entryPoints, _, _ := unstructured.NestedSlice(obj.Object, "spec", "entryPoints")
	if len(resources) != 2 || len(images) != 2 || len(entryPoints) != 2 {
		t.Fatalf("resources=%d images=%d entryPoints=%d", len(resources), len(images), len(entryPoints))
	}
	worker := resources[1].(map[string]any)
	if worker["replica"] != int64(3) || worker["gpu"] != "4" || worker["sharedMemory"] != "32Gi" {
		t.Fatalf("worker=%v", worker)
	}
	kind, _, _ := unstructured.NestedString(obj.Object, "spec", "groupVersionKind", "kind")
	port, _, _ := unstructured.NestedInt64(obj.Object, "spec", "service", "port")
	if kind != grant.ClusterKindRayJob || port != 8000 {
		t.Fatalf("kind=%s port=%d", kind, port)
	}
	env, _, _ := unstructured.NestedMap(obj.Object, "spec", "env")
	if env["MODEL"] != "m" || env["E2B_SANDBOX_ID"] != sandboxID || env[sshAuthorizedKeyEnv] != "ssh-ed25519 AAAA test" {
		t.Fatalf("env=%v", env)
	}
	if _, leaked := env[platformInferenceKey]; leaked {
		t.Fatal("cluster env carries the platform inference key")
	}
	var records []clusterRoleRecord
	if err := json.Unmarshal([]byte(obj.GetAnnotations()[clusterRolesAnnotation]), &records); err != nil {
		t.Fatal(err)
	}
	if len(records) != 2 || records[0].SSHPort != clusterSSHPortBaseFor(sandboxID) || records[1].SSHPort != 0 || records[1].Replicas != 3 {
		t.Fatalf("records=%+v", records)
	}
	if obj.GetAnnotations()[clusterServicePortAnnotation] != "8000" {
		t.Fatalf("annotations=%v", obj.GetAnnotations())
	}
}

// TestClusterWorkloadObjectNeedsSSHKeyForSSHRole checks an SSH role without an SSH key is refused.
func TestClusterWorkloadObjectNeedsSSHKeyForSSHRole(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := testClusterRequest(sandboxID)
	req.SSHAuthorizedKey = ""
	if _, err := workloadObject(sandboxID, req, testCodeInterpreter()); err == nil || !strings.Contains(err.Error(), "no SSH key") {
		t.Fatalf("err=%v", err)
	}
}

// TestPendingResultReportsPhasePodsAndWholeMessage checks the pending detail read from a Workload.
func TestPendingResultReportsPhasePodsAndWholeMessage(t *testing.T) {
	long := strings.Repeat("x", 600) + "  pod\ttriggered scale-up"
	obj := &unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{
			"phase":         "Pending",
			"queuePosition": int64(2),
			"message":       long,
			"pods": []any{
				map[string]any{"podId": "p-0", "phase": "Pending", "adminNodeName": "n1", "hostIP": "10.0.0.1", "containers": []any{map[string]any{}}},
				"not a pod",
			},
		},
	}}
	got := pendingResult(obj, "Pending")
	if got.QueuePosition != 2 || got.WorkloadPhase != "Pending" || !strings.HasSuffix(got.PendingReason, "x pod triggered scale-up") {
		t.Fatalf("got=%+v", got)
	}
	if len(got.PendingPods) != 1 || got.PendingPods[0] != (e2b.PendingPod{Name: "p-0", Phase: "Pending", Node: "n1", HostIP: "10.0.0.1", ContainerCount: 1}) {
		t.Fatalf("pods=%+v", got.PendingPods)
	}
	capped := pendingResult(&unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{"message": strings.Repeat("y", 2*pendingStatusLimit)},
	}}, "")
	if len(capped.PendingReason) > pendingStatusLimit {
		t.Fatalf("reason length=%d", len(capped.PendingReason))
	}
}

// TestTerminalWorkloadErrorCarriesPods checks a finished Workload's error
// carries its pods with each container's last termination.
func TestTerminalWorkloadErrorCarriesPods(t *testing.T) {
	obj := &unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{
			"phase": "Failed",
			"pods": []any{map[string]any{
				"podId": "p-0", "phase": "Failed", "adminNodeName": "n1", "endTime": "2026-01-01T00:00:05Z",
				"failedMessage": "OOM",
				"containers": []any{
					map[string]any{"name": "side"},
					map[string]any{"name": "main", "exitCode": float64(137), "reason": "OOMKilled"},
				},
			}},
		},
	}}
	err := terminalWorkloadError("sbx-1", "Failed", obj)
	var finished *e2b.WorkloadFinishedError
	if !errors.As(err, &finished) || !strings.HasPrefix(err.Error(), "workload sbx-1 phase Failed") {
		t.Fatalf("err=%v", err)
	}
	if len(finished.Pods) != 1 {
		t.Fatalf("pods=%+v", finished.Pods)
	}
	pod := finished.Pods[0]
	if pod.Name != "p-0" || pod.Node != "n1" || pod.Message != "OOM" || pod.EndTime == "" || len(pod.Containers) != 2 {
		t.Fatalf("pod=%+v", pod)
	}
	if c := pod.Containers[1]; c.ExitCode == nil || *c.ExitCode != 137 || c.Reason != "OOMKilled" || pod.Containers[0].ExitCode != nil {
		t.Fatalf("containers=%+v", pod.Containers)
	}
}

// TestClusterPodsResourceID checks a pod without resourceId is filed under the
// first role, and a pod whose resourceId is not a number is left out.
func TestClusterPodsResourceID(t *testing.T) {
	obj := &unstructured.Unstructured{Object: map[string]any{"status": map[string]any{"pods": []any{
		map[string]any{"podId": "w-0", "podIP": "10.0.0.2", "phase": "Running"},
		map[string]any{"podId": "w-1", "podIP": "10.0.0.3", "phase": "Running", "resourceId": "1"},
		map[string]any{"podId": "w-2", "podIP": "10.0.0.4", "phase": "Running", "resourceId": float64(1)},
	}}}}
	got := clusterPods(obj, []clusterRoleRecord{{Name: "head", Replicas: 1}, {Name: "worker", Replicas: 1}})
	if len(got["head"]) != 1 || got["head"][0].Name != "w-0" || len(got["worker"]) != 1 || got["worker"][0].Name != "w-2" {
		t.Fatalf("pods=%+v", got)
	}
}

// TestClusterWorkloadObjectAppliesTemplateEnvAndRoleDevices checks cluster
// pods get the template env steps, a GPU role exports its visible devices, and
// a failed sshd start fails the pod.
func TestClusterWorkloadObjectAppliesTemplateEnvAndRoleDevices(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	ci := testCodeInterpreter()
	ci.Spec.Template.Steps = []runtimev1alpha1.SandboxBuildStep{{Type: "env", Args: []string{"HF_HOME=/cache"}}}
	obj, err := workloadObject(sandboxID, testClusterRequest(sandboxID), ci)
	if err != nil {
		t.Fatal(err)
	}
	env, _, _ := unstructured.NestedMap(obj.Object, "spec", "env")
	if env["HF_HOME"] != "/cache" {
		t.Fatalf("env=%v", env)
	}
	entryPoints, _, _ := unstructured.NestedSlice(obj.Object, "spec", "entryPoints")
	head, _ := base64.StdEncoding.DecodeString(entryPoints[0].(string))
	worker, _ := base64.StdEncoding.DecodeString(entryPoints[1].(string))
	if !strings.Contains(string(head), "export ROCR_VISIBLE_DEVICES='0,1,2,3,4,5,6,7'") ||
		!strings.Contains(string(worker), "export ROCR_VISIBLE_DEVICES='0,1,2,3'") {
		t.Fatalf("head=%s\nworker=%s", head, worker)
	}
	if !strings.Contains(string(head), "exit 1") {
		t.Fatalf("a failed sshd start must fail the pod: %s", head)
	}
}
