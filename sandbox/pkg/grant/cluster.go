// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/apimachinery/pkg/util/validation"
)

// Cluster kinds a template may create. Each is a SaFE Workload kind with one
// resource, image and entry point per role.
const (
	ClusterKindRayJob           = "RayJob"
	ClusterKindInferaDeployment = "InferaDeployment"
	ClusterKindSGLangRouter     = "SGLangRouter"
	ClusterKindAtom             = "Atom"
)

// SSHKeyMetadata is the sandbox metadata key that holds the sealed SSH private
// key of a cluster sandbox. No API returns it.
const SSHKeyMetadata = "agent-sandbox.io/ssh-key-sealed"

// MaxClusterRoles bounds the roles of a cluster template.
const MaxClusterRoles = 8

// MaxClusterSSHRoles bounds the roles that run sshd: each takes a 10-port
// slice of the 32-port window of one cluster.
const MaxClusterSSHRoles = 3

// MaxClusterReplicas bounds the pods of one role.
const MaxClusterReplicas = 256

// MaxClusterPodGPUs bounds the GPU count of one pod: of a cluster role, of a
// template and of a create.
const MaxClusterPodGPUs = 64

// MaxClusterSSHReplicas bounds the pods of an SSH role: one port of its
// 10-port slice per pod.
const MaxClusterSSHReplicas = 10

// clusterOptionKeys are the option keys each kind reads.
var clusterOptionKeys = map[string][]string{
	ClusterKindInferaDeployment: {"backendFramework", "kvTransferBackend"},
}

// ClusterSpec is the "cluster" object of a template spec: a multi-pod
// sandbox created as one SaFE Workload of Kind with one resource per role.
type ClusterSpec struct {
	Kind    string            `json:"kind"`
	Roles   []ClusterRole     `json:"roles"`
	Service *ClusterService   `json:"service,omitempty"`
	Options map[string]string `json:"options,omitempty"`
	// AcceptedEnvs are the Workload env names a create may set for every pod;
	// "*" accepts any name the control plane does not set.
	AcceptedEnvs []string `json:"acceptedEnvs,omitempty"`
}

// ClusterEnvWildcard in a cluster acceptedEnvs accepts any env name.
const ClusterEnvWildcard = "*"

// ReservedClusterEnv reports a Workload env name a create may not set:
// any MN_ name and the sandbox id.
func ReservedClusterEnv(name string) bool {
	return strings.HasPrefix(name, "MN_") || name == "E2B_SANDBOX_ID"
}

// ClusterRole is one role of a cluster template with its defaults and the
// bounds a create may change them within.
type ClusterRole struct {
	Name string `json:"name"`
	// Replicas is the default pod count; a multi-node role is one group of Replicas nodes.
	Replicas int32 `json:"replicas"`
	// MaxReplicas is the largest replica count a create may ask for; 0 is Replicas.
	MaxReplicas int32 `json:"maxReplicas,omitempty"`
	// GPUs is the default GPU count of each pod.
	GPUs int32 `json:"gpus,omitempty"`
	// GPUCounts are the per-pod GPU counts a create may choose besides GPUs.
	GPUCounts        []int32 `json:"gpuCounts,omitempty"`
	CPU              string  `json:"cpu"`
	Memory           string  `json:"memory"`
	EphemeralStorage string  `json:"ephemeralStorage,omitempty"`
	SharedMemory     string  `json:"sharedMemory,omitempty"`
	// Max bounds the cpu, memory and ephemeral-storage a create may ask for.
	Max          map[corev1.ResourceName]resource.Quantity `json:"max,omitempty"`
	RDMAResource string                                    `json:"rdmaResource,omitempty"`
	// EntryPoint is the role's shell script; the control plane prepends the role env.
	EntryPoint string `json:"entryPoint,omitempty"`
	// SSH makes the role's pods trust the sandbox SSH key on MN_SSH_PORT.
	SSH bool `json:"ssh,omitempty"`
	// Idle marks a role that does not open its service port until launched (InferaDeployment).
	Idle bool `json:"idle,omitempty"`
	// AcceptedEnvs are the role env names a create may set.
	AcceptedEnvs []string `json:"acceptedEnvs,omitempty"`
}

// ClusterService is the Service in front of the cluster.
type ClusterService struct {
	// Port is the service and target port; 0 derives one per sandbox.
	Port int32 `json:"port,omitempty"`
	// ExtraSelectors narrow the Service to some pods, for example the Ray head.
	ExtraSelectors map[string]string `json:"extraSelectors,omitempty"`
}

// ClusterMaxReplicas is the largest replica count of a role.
func (r ClusterRole) ClusterMaxReplicas() int32 {
	if r.MaxReplicas > 0 {
		return r.MaxReplicas
	}
	return r.Replicas
}

// MaxTotalGPUs is the largest GPU total a create may ask for: per role, the
// largest per-pod GPU count times the largest replica count.
func (c ClusterSpec) MaxTotalGPUs() int64 {
	var total int64
	for _, role := range c.Roles {
		perPod := role.GPUs
		for _, n := range role.GPUCounts {
			perPod = max(perPod, n)
		}
		total += int64(perPod) * int64(role.ClusterMaxReplicas())
	}
	return total
}

// specCluster reads the cluster object at the top of a template spec.
func specCluster(spec string) (*ClusterSpec, error) {
	if spec == "" {
		return nil, nil
	}
	var body struct {
		Cluster *ClusterSpec `json:"cluster"`
	}
	if err := json.Unmarshal([]byte(spec), &body); err != nil {
		return nil, err
	}
	return body.Cluster, nil
}

// checkCluster rejects a cluster on a sealed template, an unknown kind, a
// role list that is empty, too long or repeats a name, and role values that
// are out of range.
func checkCluster(sealed bool, c *ClusterSpec) error {
	if c == nil {
		return nil
	}
	if sealed {
		return fmt.Errorf("a sealed template cannot set cluster")
	}
	switch c.Kind {
	case ClusterKindRayJob, ClusterKindInferaDeployment, ClusterKindSGLangRouter, ClusterKindAtom:
	default:
		return fmt.Errorf("cluster.kind must be RayJob, InferaDeployment, SGLangRouter or Atom, got %q", c.Kind)
	}
	if len(c.Roles) == 0 || len(c.Roles) > MaxClusterRoles {
		return fmt.Errorf("cluster.roles must list 1 to %d roles, got %d", MaxClusterRoles, len(c.Roles))
	}
	seen := map[string]bool{}
	sshRoles := 0
	for _, role := range c.Roles {
		if errs := validation.IsDNS1123Label(role.Name); len(errs) > 0 {
			return fmt.Errorf("cluster role name %q: %s", role.Name, strings.Join(errs, "; "))
		}
		if seen[role.Name] {
			return fmt.Errorf("cluster role %q is listed twice", role.Name)
		}
		seen[role.Name] = true
		if err := checkClusterRole(role); err != nil {
			return fmt.Errorf("cluster role %s: %w", role.Name, err)
		}
		if role.SSH {
			sshRoles++
		}
		if role.Idle && c.Kind != ClusterKindInferaDeployment {
			return fmt.Errorf("cluster role %s: idle applies only to InferaDeployment", role.Name)
		}
	}
	if sshRoles > MaxClusterSSHRoles {
		return fmt.Errorf("cluster may run sshd in at most %d roles, got %d", MaxClusterSSHRoles, sshRoles)
	}
	if c.Service != nil && (c.Service.Port < 0 || c.Service.Port > 65535) {
		return fmt.Errorf("cluster.service.port must be from 0 to 65535, got %d", c.Service.Port)
	}
	for _, name := range c.AcceptedEnvs {
		if name == ClusterEnvWildcard {
			continue
		}
		if errs := validation.IsEnvVarName(name); len(errs) > 0 {
			return fmt.Errorf("cluster.acceptedEnvs %q: %s", name, strings.Join(errs, "; "))
		}
		if ReservedClusterEnv(name) {
			return fmt.Errorf("cluster.acceptedEnvs %q is set by the control plane", name)
		}
	}
	allowed := clusterOptionKeys[c.Kind]
	for key := range c.Options {
		if !containsString(allowed, key) {
			return fmt.Errorf("cluster.options.%s is not read by kind %s", key, c.Kind)
		}
	}
	return nil
}

// checkClusterRole checks the counts, quantities, bounds and env names of one role.
func checkClusterRole(role ClusterRole) error {
	if role.Replicas < 1 {
		return fmt.Errorf("replicas must be at least 1, got %d", role.Replicas)
	}
	if role.MaxReplicas != 0 && role.MaxReplicas < role.Replicas {
		return fmt.Errorf("maxReplicas %d is below replicas %d", role.MaxReplicas, role.Replicas)
	}
	if role.ClusterMaxReplicas() > MaxClusterReplicas {
		return fmt.Errorf("a role runs at most %d pods, got %d", MaxClusterReplicas, role.ClusterMaxReplicas())
	}
	if role.GPUs < 0 || role.GPUs > MaxClusterPodGPUs {
		return fmt.Errorf("gpus must be from 0 to %d, got %d", MaxClusterPodGPUs, role.GPUs)
	}
	for _, n := range role.GPUCounts {
		if n < 0 || n > MaxClusterPodGPUs {
			return fmt.Errorf("gpuCounts must be from 0 to %d, got %d", MaxClusterPodGPUs, n)
		}
	}
	quantities := []struct {
		name     string
		value    string
		required bool
	}{
		{"cpu", role.CPU, true},
		{"memory", role.Memory, true},
		{"ephemeralStorage", role.EphemeralStorage, false},
		{"sharedMemory", role.SharedMemory, false},
	}
	for _, item := range quantities {
		if item.value == "" {
			if item.required {
				return fmt.Errorf("%s is required", item.name)
			}
			continue
		}
		q, err := resource.ParseQuantity(item.value)
		if err != nil || q.Sign() <= 0 {
			return fmt.Errorf("%s must be a positive quantity, got %q", item.name, item.value)
		}
	}
	if role.SharedMemory != "" {
		shm, memory := resource.MustParse(role.SharedMemory), resource.MustParse(role.Memory)
		if shm.Cmp(memory) > 0 {
			return fmt.Errorf("sharedMemory %s exceeds memory %s", role.SharedMemory, role.Memory)
		}
	}
	if role.SSH && role.ClusterMaxReplicas() > MaxClusterSSHReplicas {
		return fmt.Errorf("an ssh role runs at most %d pods, got %d", MaxClusterSSHReplicas, role.ClusterMaxReplicas())
	}
	if strings.TrimSpace(role.EntryPoint) == "" && (role.SSH || len(role.AcceptedEnvs) > 0) {
		return fmt.Errorf("ssh and acceptedEnvs need an entryPoint")
	}
	for name, q := range role.Max {
		if !sized(name) {
			return fmt.Errorf("max may set only cpu, memory and ephemeral-storage, not %s", name)
		}
		if q.Sign() <= 0 {
			return fmt.Errorf("max.%s must be positive, got %s", name, q.String())
		}
	}
	for _, name := range role.AcceptedEnvs {
		if errs := validation.IsEnvVarName(name); len(errs) > 0 {
			return fmt.Errorf("acceptedEnvs %q: %s", name, strings.Join(errs, "; "))
		}
		if ReservedClusterEnv(name) {
			return fmt.Errorf("acceptedEnvs %q is set by the control plane", name)
		}
	}
	return nil
}

// SealSecret encrypts a sandbox secret with the grant data key.
func (s *Service) SealSecret(plain string) (string, error) {
	if len(s.dataKey) == 0 {
		return "", opErr(http.StatusServiceUnavailable, "grant_data_key_missing", "GRANT_DATA_KEY is not configured")
	}
	sealed, err := Seal(s.dataKey, []byte(plain))
	if err != nil {
		return "", opWrap(http.StatusInternalServerError, "grant_seal_failed", "sandbox secret cannot be sealed", err)
	}
	return sealed, nil
}

// OpenSecret decrypts a sandbox secret sealed by SealSecret.
func (s *Service) OpenSecret(sealed string) (string, error) {
	if len(s.dataKey) == 0 {
		return "", opErr(http.StatusServiceUnavailable, "grant_data_key_missing", "GRANT_DATA_KEY is not configured")
	}
	plain, err := Open(s.dataKey, sealed)
	if err != nil {
		return "", opWrap(http.StatusInternalServerError, "grant_unseal_failed", "sandbox secret cannot be opened", err)
	}
	return string(plain), nil
}

func containsString(list []string, value string) bool {
	for _, item := range list {
		if item == value {
			return true
		}
	}
	return false
}
