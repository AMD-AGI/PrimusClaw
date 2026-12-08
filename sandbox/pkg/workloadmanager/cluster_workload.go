// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

const (
	// clusterRolesAnnotation records the role layout of a cluster Workload as JSON.
	clusterRolesAnnotation = "agent-sandbox.io/cluster-roles"
	// clusterServicePortAnnotation records the cluster Service port.
	clusterServicePortAnnotation = "agent-sandbox.io/cluster-service-port"
	// sshAuthorizedKeyEnv is the Workload env the SSH roles install as authorized_keys.
	sshAuthorizedKeyEnv = "MN_SSH_AUTHORIZED_KEY"
	// Derived service ports sit above the registered range and below the
	// NodePort and ephemeral ranges; RDMA pods run on the host network, so two
	// clusters on one node must not share a port.
	clusterServicePortBase = 20000
	clusterServicePortSpan = 5000
	// Each cluster owns a 32-port sshd window in 25000-29999. An SSH role takes
	// 10 ports of it: one per node of a multi-node group.
	clusterSSHPortBase   = 25000
	clusterSSHPortSpan   = 5000
	clusterSSHPortWindow = 32
	clusterSSHRoleStride = 10
)

// Infera annotations SaFE reads for an InferaDeployment.
const (
	inferaServiceRolesAnnotation      = "primus-safe.infera.service-roles"
	inferaMultinodeRolesAnnotation    = "primus-safe.infera.multinode-roles"
	inferaIdleRolesAnnotation         = "primus-safe.infera.idle-roles"
	inferaBackendFrameworkAnnotation  = "primus-safe.infera.backend-framework"
	inferaKVTransferBackendAnnotation = "primus-safe.infera.kv-transfer-backend"
)

// clusterSSHDBootstrap installs MN_SSH_AUTHORIZED_KEY for root and starts sshd
// on MN_SSH_PORT. A failure, such as a port already bound, fails the pod.
const clusterSSHDBootstrap = `if ! { mkdir -p /root/.ssh /run/sshd && chmod 700 /root/.ssh \
    && printf '%s\n' "${MN_SSH_AUTHORIZED_KEY}" > /root/.ssh/authorized_keys \
    && chmod 600 /root/.ssh/authorized_keys \
    && { [ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -A; } \
    && /usr/sbin/sshd -p "${MN_SSH_PORT}" -o PasswordAuthentication=no \
      -o KbdInteractiveAuthentication=no -o PermitRootLogin=prohibit-password; }; then
  echo "ERROR: sshd did not start on port ${MN_SSH_PORT}" >&2
  exit 1
fi`

// clusterRoleRecord is one role of clusterRolesAnnotation.
type clusterRoleRecord struct {
	Name      string `json:"name"`
	Replicas  int32  `json:"replicas"`
	SSHPort   int    `json:"sshPort,omitempty"`
	Multinode bool   `json:"multinode,omitempty"`
}

// fnv1a is the 32-bit FNV-1a hash used to derive per-cluster ports.
func fnv1a(s string) uint32 {
	h := uint32(0x811c9dc5)
	for i := 0; i < len(s); i++ {
		h ^= uint32(s[i])
		h *= 0x01000193
	}
	return h
}

// clusterServicePort is the template port, or one derived from the Workload name.
func clusterServicePort(name string, fixed int32) int {
	if fixed > 0 {
		return int(fixed)
	}
	return clusterServicePortBase + int(fnv1a(name)%clusterServicePortSpan)
}

// clusterSSHPortBase is the first sshd port of the Workload's window.
func clusterSSHPortBaseFor(name string) int {
	slots := uint32(clusterSSHPortSpan / clusterSSHPortWindow)
	return clusterSSHPortBase + int(fnv1a("ssh:"+name)%slots)*clusterSSHPortWindow
}

// clusterWorkloadObject builds the SaFE Workload of a cluster sandbox: one
// resource, image and entry point per role, the Service, and the role layout
// annotation the readiness check and GET read.
func clusterWorkloadObject(name string, req e2b.CreateRequest, ci *runtimev1alpha1.CodeInterpreter, image string) (*unstructured.Unstructured, error) {
	plan := req.Cluster
	servicePort := clusterServicePort(name, plan.ServicePort)
	layout, err := clusterRoleLayout(name, req, image, servicePort)
	if err != nil {
		return nil, err
	}
	priority := workloadPriority
	if req.Priority != nil {
		priority = *req.Priority
	}
	spec := map[string]any{
		"workspace":               req.Workspace,
		"images":                  layout.images,
		"entryPoints":             layout.entryPoints,
		"priority":                priority,
		"ttlSecondsAfterFinished": workloadTTLSeconds,
		"maxRetry":                int64(0),
		"groupVersionKind": map[string]any{
			"kind":    plan.Kind,
			"version": "v1",
		},
		"resources": layout.resources,
		"service":   clusterServiceSpec(plan, servicePort),
	}
	if env := clusterEnv(ci, req); len(env) > 0 {
		spec["env"] = env
	}
	obj, err := finishWorkloadObject(name, req, ci, spec)
	if err != nil {
		return nil, err
	}
	records, err := json.Marshal(layout.records)
	if err != nil {
		return nil, err
	}
	annotations := obj.GetAnnotations()
	if annotations == nil {
		annotations = map[string]string{}
	}
	annotations[clusterRolesAnnotation] = string(records)
	annotations[clusterServicePortAnnotation] = strconv.Itoa(servicePort)
	if plan.Kind == grant.ClusterKindInferaDeployment {
		applyInferaAnnotations(annotations, plan)
	}
	obj.SetAnnotations(annotations)
	return obj, nil
}

// clusterLayout holds the per-role Workload lists of a cluster and its role records.
type clusterLayout struct {
	resources   []any
	images      []any
	entryPoints []any
	records     []clusterRoleRecord
}

// clusterRoleLayout builds one resource, image and entry point per role and
// assigns each SSH role its port slice. An SSH role without an SSH key is an error.
func clusterRoleLayout(name string, req e2b.CreateRequest, image string, servicePort int) (clusterLayout, error) {
	roles := req.Cluster.Roles
	out := clusterLayout{
		resources:   make([]any, 0, len(roles)),
		images:      make([]any, 0, len(roles)),
		entryPoints: make([]any, 0, len(roles)),
		records:     make([]clusterRoleRecord, 0, len(roles)),
	}
	sshBase := clusterSSHPortBaseFor(name)
	sshIndex := 0
	for _, role := range roles {
		record := clusterRoleRecord{Name: role.Name, Replicas: role.Replicas, Multinode: role.Multinode}
		if role.SSH {
			if req.SSHAuthorizedKey == "" {
				return clusterLayout{}, fmt.Errorf("template %s: role %s runs sshd but the create has no SSH key", req.TemplateID, role.Name)
			}
			record.SSHPort = sshBase + sshIndex*clusterSSHRoleStride
			sshIndex++
		}
		out.resources = append(out.resources, clusterRoleResource(role))
		out.images = append(out.images, image)
		out.records = append(out.records, record)
		out.entryPoints = append(out.entryPoints, roleEntryPoint(role, record.SSHPort, servicePort))
	}
	return out, nil
}

// clusterRoleResource is the Workload resource entry of one role.
func clusterRoleResource(role e2b.RolePlan) map[string]any {
	res := map[string]any{
		"replica": int64(role.Replicas),
		"cpu":     role.CPU,
		"memory":  role.Memory,
	}
	if role.GPUs > 0 {
		res["gpu"] = strconv.Itoa(int(role.GPUs))
	}
	if role.EphemeralStorage != "" {
		res["ephemeralStorage"] = role.EphemeralStorage
	}
	if role.SharedMemory != "" {
		res["sharedMemory"] = role.SharedMemory
	}
	if role.RDMAResource != "" {
		res["rdmaResource"] = role.RDMAResource
	}
	return res
}

// clusterServiceSpec is the ClusterIP Service in front of a cluster on servicePort.
func clusterServiceSpec(plan *e2b.ClusterPlan, servicePort int) map[string]any {
	service := map[string]any{
		"protocol":    "TCP",
		"port":        int64(servicePort),
		"targetPort":  int64(servicePort),
		"serviceType": "ClusterIP",
	}
	if len(plan.ExtraSelectors) > 0 {
		selectors := map[string]any{}
		for key, value := range plan.ExtraSelectors {
			selectors[key] = value
		}
		service["extraSelectors"] = selectors
	}
	return service
}

// clusterEnv is the env of every cluster pod: the template env and env steps,
// the create env, the cluster env where none sets the name, the sandbox id and the SSH key.
func clusterEnv(ci *runtimev1alpha1.CodeInterpreter, req e2b.CreateRequest) map[string]any {
	env := sandboxEnv(ci.Spec.Template.Environment, req.Env)
	applyTemplateEnvSteps(ci.Spec.Template, env)
	for key, value := range req.Cluster.Env {
		if _, set := env[key]; !set && key != platformInferenceKey && key != startupEnv {
			env[key] = value
		}
	}
	if req.SandboxID != "" {
		env["E2B_SANDBOX_ID"] = req.SandboxID
	}
	if req.SSHAuthorizedKey != "" {
		env[sshAuthorizedKeyEnv] = req.SSHAuthorizedKey
	}
	return env
}

// applyInferaAnnotations sets the InferaDeployment role and option annotations.
func applyInferaAnnotations(annotations map[string]string, plan *e2b.ClusterPlan) {
	var roles, multinode, idle []string
	for _, role := range plan.Roles {
		roles = append(roles, role.Name)
		if role.Multinode {
			multinode = append(multinode, role.Name)
		}
		if role.Idle {
			idle = append(idle, role.Name)
		}
	}
	annotations[inferaServiceRolesAnnotation] = strings.Join(roles, ",")
	if len(multinode) > 0 {
		annotations[inferaMultinodeRolesAnnotation] = strings.Join(multinode, ",")
	}
	if len(idle) > 0 {
		annotations[inferaIdleRolesAnnotation] = strings.Join(idle, ",")
	}
	if v := plan.Options["backendFramework"]; v != "" {
		annotations[inferaBackendFrameworkAnnotation] = v
	}
	if v := plan.Options["kvTransferBackend"]; v != "" {
		annotations[inferaKVTransferBackendAnnotation] = v
	}
}

// roleEntryPoint is the base64 entry point of one role: the role env, the
// visible devices of a GPU role, the sshd bootstrap of an SSH role, then the template script. A role without a
// script keeps an empty entry point.
func roleEntryPoint(role e2b.RolePlan, sshPort, servicePort int) string {
	if strings.TrimSpace(role.EntryPoint) == "" {
		return ""
	}
	lines := []string{
		"export MN_ROLE=" + shellSingleQuote(role.Name),
		"export MN_SERVICE_PORT=" + strconv.Itoa(servicePort),
	}
	if sshPort > 0 {
		lines = append(lines, fmt.Sprintf("export MN_SSH_PORT=$(( %d + ${LWS_WORKER_INDEX:-0} ))", sshPort))
	}
	keys := make([]string, 0, len(role.Env))
	for key := range role.Env {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, key := range keys {
		lines = append(lines, "export "+key+"="+shellSingleQuote(role.Env[key]))
	}
	if devices := rocrVisibleDevices(int(role.GPUs)); devices != "" {
		lines = append(lines, "export ROCR_VISIBLE_DEVICES="+shellSingleQuote(devices))
	}
	if sshPort > 0 {
		lines = append(lines, clusterSSHDBootstrap)
	}
	lines = append(lines, role.EntryPoint)
	return base64.StdEncoding.EncodeToString([]byte(strings.Join(lines, "\n")))
}

// clusterRoles reads the role layout of a cluster Workload.
func clusterRoles(obj *unstructured.Unstructured) ([]clusterRoleRecord, bool) {
	raw := obj.GetAnnotations()[clusterRolesAnnotation]
	if raw == "" {
		return nil, false
	}
	var roles []clusterRoleRecord
	if err := json.Unmarshal([]byte(raw), &roles); err != nil || len(roles) == 0 {
		return nil, false
	}
	return roles, true
}

// lwsOrdinal is the LeaderWorkerSet index at the end of a pod name; a leader has none.
var lwsOrdinal = regexp.MustCompile(`-(\d+)$`)

// clusterPods groups the live pods of a cluster Workload by role, from
// status.pods resourceId. SaFE omits a zero resourceId, so a pod without one
// belongs to the first role. A pod without an IP or in a finished phase is left out.
func clusterPods(obj *unstructured.Unstructured, roles []clusterRoleRecord) map[string][]e2b.ClusterPod {
	out := make(map[string][]e2b.ClusterPod, len(roles))
	for _, role := range roles {
		out[role.Name] = []e2b.ClusterPod{}
	}
	pods, _, _ := unstructured.NestedSlice(obj.Object, "status", "pods")
	for _, item := range pods {
		pod, ok := item.(map[string]any)
		if !ok {
			continue
		}
		ip, _ := pod["podIP"].(string)
		phase, _ := pod["phase"].(string)
		if ip == "" || phase == "Failed" || phase == "Succeeded" {
			continue
		}
		index := int64(0)
		if raw, present := pod["resourceId"]; present {
			if index, ok = jsonNumber(raw); !ok {
				continue
			}
		}
		if index < 0 || int(index) >= len(roles) {
			continue
		}
		role := roles[index]
		name, _ := pod["podId"].(string)
		node, _ := pod["adminNodeName"].(string)
		ordinal := 0
		if role.Multinode {
			if m := lwsOrdinal.FindStringSubmatch(name); m != nil {
				ordinal, _ = strconv.Atoi(m[1])
			}
		}
		entry := e2b.ClusterPod{Name: name, IP: ip, Node: node, Index: ordinal}
		if role.SSHPort > 0 {
			entry.SSHPort = role.SSHPort + ordinal
		}
		out[role.Name] = append(out[role.Name], entry)
	}
	for name, list := range out {
		sort.Slice(list, func(i, j int) bool {
			if list[i].Index != list[j].Index {
				return list[i].Index < list[j].Index
			}
			return list[i].Name < list[j].Name
		})
		out[name] = list
	}
	return out
}

// clusterPodsReady reports whether every role of a cluster Workload has as many live pods
// as replicas. A Workload without cluster roles is ready.
func clusterPodsReady(obj *unstructured.Unstructured) bool {
	roles, ok := clusterRoles(obj)
	if !ok {
		return true
	}
	_, _, ready := clusterAddress(obj, roles)
	return ready
}

// clusterAddress reports the first pod of a cluster Workload once every role
// has as many live pods as replicas.
func clusterAddress(obj *unstructured.Unstructured, roles []clusterRoleRecord) (string, string, bool) {
	grouped := clusterPods(obj, roles)
	for _, role := range roles {
		if int32(len(grouped[role.Name])) < role.Replicas {
			return "", "", false
		}
	}
	first := grouped[roles[0].Name][0]
	return first.IP, first.Node, true
}

// Cluster reads the role pods and Service URL of a running cluster sandbox.
func (c *SafeWorkloadCreator) Cluster(ctx context.Context, sandboxID string) (*e2b.ClusterInfo, error) {
	if c == nil || c.dynamic == nil || !strings.HasPrefix(sandboxID, e2bSandboxPrefix) {
		return nil, fmt.Errorf("cluster %s not found", sandboxID)
	}
	obj, err := c.dynamic.Resource(workloadGVR).Get(ctx, sandboxID, metav1.GetOptions{})
	if err != nil {
		return nil, err
	}
	roles, ok := clusterRoles(obj)
	if !ok {
		return nil, fmt.Errorf("workload %s is not a cluster", sandboxID)
	}
	workspace, _, _ := unstructured.NestedString(obj.Object, "spec", "workspace")
	kind, _, _ := unstructured.NestedString(obj.Object, "spec", "groupVersionKind", "kind")
	info := &e2b.ClusterInfo{Kind: kind, Roles: clusterPods(obj, roles)}
	if port := obj.GetAnnotations()[clusterServicePortAnnotation]; port != "" && workspace != "" {
		info.ServiceURL = fmt.Sprintf("http://%s.%s.svc.cluster.local:%s", obj.GetName(), workspace, port)
	}
	for _, role := range roles {
		if role.SSHPort > 0 {
			info.SSHUser = e2b.ClusterSSHUser
			break
		}
	}
	return info, nil
}
