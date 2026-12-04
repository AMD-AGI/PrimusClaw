// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import "testing"

// clusterWithRole is a RayJob cluster of one role.
func clusterWithRole(role ClusterRole) *ClusterSpec {
	return &ClusterSpec{Kind: ClusterKindRayJob, Roles: []ClusterRole{role}}
}

// TestCheckClusterRoleRefusals checks role combinations the control plane cannot honour are refused.
func TestCheckClusterRoleRefusals(t *testing.T) {
	base := ClusterRole{Name: "head", Replicas: 1, CPU: "8", Memory: "32Gi", EntryPoint: "sleep infinity"}
	if err := checkCluster(false, clusterWithRole(base)); err != nil {
		t.Fatalf("baseline: %v", err)
	}
	cases := []struct {
		name string
		edit func(r *ClusterRole)
	}{
		{"ssh without entryPoint", func(r *ClusterRole) { r.SSH = true; r.EntryPoint = "" }},
		{"role env without entryPoint", func(r *ClusterRole) { r.AcceptedEnvs = []string{"NCCL_DEBUG"}; r.EntryPoint = " " }},
		{"ssh replicas above the port stride", func(r *ClusterRole) { r.SSH = true; r.Replicas = MaxClusterSSHReplicas + 1 }},
		{"ssh maxReplicas above the port stride", func(r *ClusterRole) { r.SSH = true; r.MaxReplicas = MaxClusterSSHReplicas + 1 }},
		{"role env sets the sandbox id", func(r *ClusterRole) { r.AcceptedEnvs = []string{"E2B_SANDBOX_ID"} }},
		{"role env sets an MN_ name", func(r *ClusterRole) { r.AcceptedEnvs = []string{"MN_NODE_RANK"} }},
		{"sharedMemory above memory", func(r *ClusterRole) { r.SharedMemory = "64Gi" }},
		{"replicas above the cap", func(r *ClusterRole) { r.Replicas = MaxClusterReplicas + 1 }},
		{"maxReplicas above the cap", func(r *ClusterRole) { r.MaxReplicas = MaxClusterReplicas + 1 }},
		{"gpus above the cap", func(r *ClusterRole) { r.GPUs = MaxClusterPodGPUs + 1 }},
		{"gpuCounts above the cap", func(r *ClusterRole) { r.GPUCounts = []int32{MaxClusterPodGPUs + 1} }},
		{"wrapping counts", func(r *ClusterRole) { r.GPUs, r.MaxReplicas = 2147483647, 2147483647 }},
	}
	for _, tc := range cases {
		role := base
		tc.edit(&role)
		if err := checkCluster(false, clusterWithRole(role)); err == nil {
			t.Errorf("%s: accepted", tc.name)
		}
	}
	ok := base
	ok.SSH = true
	ok.MaxReplicas = MaxClusterSSHReplicas
	ok.SharedMemory = "32Gi"
	if err := checkCluster(false, clusterWithRole(ok)); err != nil {
		t.Fatalf("ssh role at the stride with sharedMemory equal to memory: %v", err)
	}
}
