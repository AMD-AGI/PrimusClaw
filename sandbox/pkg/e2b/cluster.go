// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"math"
	"net/http"
	"strconv"
	"strings"

	"golang.org/x/crypto/ssh"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/apimachinery/pkg/util/validation"

	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

const (
	// clusterKindMetadata records the Workload kind of a cluster sandbox.
	clusterKindMetadata = metadataPrefix + "cluster-kind"
	// sshKeyMetadata holds the sealed SSH private key of a cluster sandbox.
	// It is never returned in metadata.
	sshKeyMetadata = grant.SSHKeyMetadata
	// ClusterSSHUser is the user the cluster pods accept the SSH key for.
	ClusterSSHUser = "root"
)

// CreateTopology is the "topology" of POST /sandboxes on a cluster template.
type CreateTopology struct {
	// Roles change the template roles by name.
	Roles map[string]RoleRequest `json:"roles,omitempty"`
	// Options replace template cluster options of the same key.
	Options map[string]string `json:"options,omitempty"`
	// Env is Workload env for every pod; names must be in the cluster acceptedEnvs.
	Env map[string]string `json:"env,omitempty"`
}

// RoleRequest changes one template role within the template bounds.
// Empty fields keep the template value.
type RoleRequest struct {
	Replicas         *int32 `json:"replicas,omitempty"`
	GPUs             *int32 `json:"gpus,omitempty"`
	CPU              string `json:"cpu,omitempty"`
	Memory           string `json:"memory,omitempty"`
	EphemeralStorage string `json:"ephemeralStorage,omitempty"`
	// SharedMemory is at most the role memory.
	SharedMemory string `json:"sharedMemory,omitempty"`
	// Multinode makes the role one group spanning Replicas nodes. Only an
	// InferaDeployment reads it.
	Multinode bool `json:"multinode,omitempty"`
	// Env is exported in the role entry point; names must be in the role acceptedEnvs.
	Env map[string]string `json:"env,omitempty"`
}

// ClusterPlan is the resolved cluster of one create.
type ClusterPlan struct {
	Kind           string
	Roles          []RolePlan
	ServicePort    int32
	ExtraSelectors map[string]string
	Options        map[string]string
	// Env is Workload env for every pod, below the template env.
	Env map[string]string
}

// RolePlan is one resolved role.
type RolePlan struct {
	Name             string
	Replicas         int32
	GPUs             int32
	CPU              string
	Memory           string
	EphemeralStorage string
	SharedMemory     string
	RDMAResource     string
	EntryPoint       string
	SSH              bool
	Idle             bool
	Multinode        bool
	Env              map[string]string
}

// TotalGPUs is the GPU count charged for the cluster, at most math.MaxInt32.
func (p *ClusterPlan) TotalGPUs() int32 {
	var total int64
	for _, role := range p.Roles {
		total += int64(role.GPUs) * int64(role.Replicas)
		if total > math.MaxInt32 {
			return math.MaxInt32
		}
	}
	return int32(total)
}

// UsesSSH reports whether any role runs sshd.
func (p *ClusterPlan) UsesSSH() bool {
	for _, role := range p.Roles {
		if role.SSH {
			return true
		}
	}
	return false
}

// ClusterInfo is the "cluster" of a running cluster sandbox.
type ClusterInfo struct {
	Kind       string `json:"kind"`
	ServiceURL string `json:"serviceURL,omitempty"`
	SSHUser    string `json:"sshUser,omitempty"`
	// Roles list the live pods of each role in rank order.
	Roles map[string][]ClusterPod `json:"roles"`
}

// ClusterPod is one live pod of a cluster role.
type ClusterPod struct {
	Name    string `json:"name"`
	IP      string `json:"ip"`
	Node    string `json:"node,omitempty"`
	Index   int    `json:"index"`
	SSHPort int    `json:"sshPort,omitempty"`
}

// ClusterReader reads the pods of a running cluster sandbox.
type ClusterReader interface {
	Cluster(ctx context.Context, sandboxID string) (*ClusterInfo, error)
}

// planCluster resolves the template cluster with the create topology. A
// topology on a template without a cluster, single-pod resources on a cluster
// template, an unknown role or option, and a value outside the template
// bounds are refused.
func planCluster(tpl resolvedTemplate, body CreateBody) (*ClusterPlan, error) {
	c := tpl.Cluster
	if c == nil {
		if body.Topology != nil {
			return nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "template "+tpl.ID+" is not a cluster template")
		}
		return nil, nil
	}
	if body.Resources != nil && *body.Resources != (CreateResources{}) {
		return nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "a cluster template takes topology.roles, not resources")
	}
	topo := body.Topology
	if topo == nil {
		topo = &CreateTopology{}
	}
	known := map[string]bool{}
	for _, role := range c.Roles {
		known[role.Name] = true
	}
	for name := range topo.Roles {
		if !known[name] {
			return nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "topology role "+name+" is not in template "+tpl.ID)
		}
	}
	plan := &ClusterPlan{Kind: c.Kind, Options: map[string]string{}}
	if c.Service != nil {
		plan.ServicePort = c.Service.Port
		plan.ExtraSelectors = c.Service.ExtraSelectors
	}
	for key, value := range c.Options {
		plan.Options[key] = value
	}
	for key, value := range topo.Options {
		if _, ok := c.Options[key]; !ok {
			return nil, grant.Op(http.StatusForbidden, "override_not_allowed", "topology option "+key)
		}
		if badValue(value) {
			return nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "topology option "+key+" must not contain a control character")
		}
		plan.Options[key] = value
	}
	if len(topo.Env) > 0 {
		plan.Env = make(map[string]string, len(topo.Env))
	}
	for key, value := range topo.Env {
		if !containsString(c.AcceptedEnvs, grant.ClusterEnvWildcard) && !containsString(c.AcceptedEnvs, key) {
			return nil, grant.Op(http.StatusForbidden, "env_not_allowed", "topology env "+key)
		}
		if len(validation.IsEnvVarName(key)) > 0 || grant.ReservedClusterEnv(key) {
			return nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "topology env "+key+" is not a name a create may set")
		}
		if strings.ContainsRune(value, 0) {
			return nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "topology env "+key+" must not contain NUL")
		}
		plan.Env[key] = value
	}
	for _, role := range c.Roles {
		req := topo.Roles[role.Name]
		if req.Multinode && c.Kind != grant.ClusterKindInferaDeployment {
			return nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "topology role "+role.Name+": multinode is read only by "+grant.ClusterKindInferaDeployment)
		}
		rp, err := planRole(role, req)
		if err != nil {
			return nil, err
		}
		plan.Roles = append(plan.Roles, rp)
	}
	return plan, nil
}

// planRole applies one role request to a template role.
func planRole(role grant.ClusterRole, req RoleRequest) (RolePlan, error) {
	rp := RolePlan{
		Name:             role.Name,
		Replicas:         role.Replicas,
		GPUs:             role.GPUs,
		CPU:              role.CPU,
		Memory:           role.Memory,
		EphemeralStorage: role.EphemeralStorage,
		SharedMemory:     role.SharedMemory,
		RDMAResource:     role.RDMAResource,
		EntryPoint:       role.EntryPoint,
		SSH:              role.SSH,
		Idle:             role.Idle,
		Multinode:        req.Multinode,
		Env:              map[string]string{},
	}
	if req.Replicas != nil {
		n := *req.Replicas
		if n < 1 || n > role.ClusterMaxReplicas() {
			return rp, grant.Op(http.StatusForbidden, "override_not_allowed",
				"topology role "+role.Name+" replicas "+strconv.Itoa(int(n))+" (allowed 1 to "+strconv.Itoa(int(role.ClusterMaxReplicas()))+")")
		}
		rp.Replicas = n
	}
	if req.GPUs != nil {
		n := *req.GPUs
		if n != role.GPUs && !containsGPUCount(role.GPUCounts, int(n)) {
			return rp, grant.Op(http.StatusForbidden, "override_not_allowed", "topology role "+role.Name+" gpus "+strconv.Itoa(int(n)))
		}
		rp.GPUs = n
	}
	quantities := []struct {
		name  corev1.ResourceName
		value string
		dst   *string
	}{
		{corev1.ResourceCPU, req.CPU, &rp.CPU},
		{corev1.ResourceMemory, req.Memory, &rp.Memory},
		{corev1.ResourceEphemeralStorage, req.EphemeralStorage, &rp.EphemeralStorage},
	}
	for _, item := range quantities {
		if item.value == "" {
			continue
		}
		q, err := resource.ParseQuantity(item.value)
		if err != nil || q.Sign() <= 0 {
			return rp, grant.Op(http.StatusBadRequest, "invalid_sandbox", "topology role "+role.Name+" "+string(item.name)+" must be a positive quantity")
		}
		max, ok := role.Max[item.name]
		if !ok || q.Cmp(max) > 0 {
			return rp, grant.Op(http.StatusForbidden, "override_not_allowed", "topology role "+role.Name+" "+string(item.name)+" "+q.String())
		}
		*item.dst = q.String()
	}
	if req.SharedMemory != "" {
		q, err := resource.ParseQuantity(req.SharedMemory)
		if err != nil || q.Sign() <= 0 {
			return rp, grant.Op(http.StatusBadRequest, "invalid_sandbox", "topology role "+role.Name+" sharedMemory must be a positive quantity")
		}
		rp.SharedMemory = q.String()
	}
	if rp.SharedMemory != "" {
		shm, errShm := resource.ParseQuantity(rp.SharedMemory)
		memory, errMem := resource.ParseQuantity(rp.Memory)
		if errShm != nil || errMem != nil || shm.Cmp(memory) > 0 {
			return rp, grant.Op(http.StatusForbidden, "override_not_allowed", "topology role "+role.Name+" sharedMemory "+rp.SharedMemory+" exceeds memory "+rp.Memory)
		}
	}
	for key, value := range req.Env {
		if !containsString(role.AcceptedEnvs, key) {
			return rp, grant.Op(http.StatusForbidden, "env_not_allowed", "topology role "+role.Name+" env "+key)
		}
		if strings.ContainsRune(value, 0) {
			return rp, grant.Op(http.StatusBadRequest, "invalid_sandbox", "topology role "+role.Name+" env "+key+" must not contain NUL")
		}
		rp.Env[key] = value
	}
	return rp, nil
}

// badValue reports a value with a control character.
func badValue(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func containsString(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}

// newSSHKeypair returns an OpenSSH ed25519 private key and its authorized_keys line.
func newSSHKeypair(comment string) (privatePEM, authorized string, err error) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return "", "", err
	}
	block, err := ssh.MarshalPrivateKey(priv, comment)
	if err != nil {
		return "", "", err
	}
	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		return "", "", err
	}
	line := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(sshPub)))
	if comment != "" {
		line += " " + comment
	}
	return string(pem.EncodeToMemory(block)), line, nil
}

// visibleMetadata is md without the platform keys a caller never reads.
func visibleMetadata(md map[string]string) map[string]string {
	if _, ok := md[sshKeyMetadata]; !ok {
		return md
	}
	out := make(map[string]string, len(md))
	for key, value := range md {
		if key != sshKeyMetadata {
			out[key] = value
		}
	}
	return out
}
