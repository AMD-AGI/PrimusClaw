// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"encoding/base64"
	"encoding/json"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/wait"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/util/retry"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"

	sandboxv1alpha1 "sigs.k8s.io/agent-sandbox/api/v1alpha1"
	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/sandboxlayer"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

const (
	workloadAPIVersion     = "amd.com/v1"
	workloadKind           = "Workload"
	safeDisplayNameLabel   = "primus-safe.display.name"
	safeUserIDLabel        = "primus-safe.user.id"
	safeUserNameAnnotation = "primus-safe.user.name"
	safeWorkloadIDLabel    = "primus-safe.workload.id"
	safeClusterIDLabel     = "primus-safe.cluster.id"
	// ownerSessionIDLabel records the issuing Claw session. Pulse reads
	// primus-claw/session-id as the session's own sandbox, so a grant workload
	// must not use that key.
	ownerSessionIDLabel = "primus-claw/owner-session-id"
	grantIDLabel        = "agent-sandbox.io/grant-id"
	// ownerKeyLabel marks a Workload charged to an identity-key owner record.
	ownerKeyLabel                 = "agent-sandbox.io/owner-key"
	sandboxIDLabel                = "agent-sandbox.io/sandbox-id"
	grantAttestationAnnotation    = "agent-sandbox.io/grant-attestation"
	identityAttestationAnnotation = "agent-sandbox.io/identity-attestation"
	// egressModeAnnotation and egressVersionAnnotation record the egress
	// policy set on a running sandbox; the version only rises.
	egressModeAnnotation    = "agent-sandbox.io/egress-mode"
	egressVersionAnnotation = "agent-sandbox.io/egress-version"
	// egressControlAnnotation "true" asks SaFE for the egress sidecar.
	egressControlAnnotation = "agent-sandbox.io/egress-control"
	// sandboxWorkloadKind is the SaFE Workload kind of a one-pod sandbox.
	sandboxWorkloadKind = "Sandbox"
	// privilegedWorkloadAnnotation "true" asks SaFE for a privileged sandbox container.
	privilegedWorkloadAnnotation = "primus-safe.workload.privileged"
	// hostPathReadWriteAnnotation lists, as a JSON array, the host paths SaFE mounts read-write.
	hostPathReadWriteAnnotation = "primus-safe.workload.hostpath.readwrite"
	// dockerInPodAnnotation "true" asks SaFE for a Docker endpoint in the sandbox.
	dockerInPodAnnotation = "primus-safe.workload.docker.in.pod"
	// dockerInPodAuthorizedAnnotation "true" marks a Workload whose owner holds the
	// privileged verb, which the Docker daemon of Docker in Pod takes. SaFE admission
	// checks the verb for the asserted user.
	dockerInPodAuthorizedAnnotation = "primus-safe.workload.docker.in.pod.authorized"
	// excludedNodesLabel and specifiedNodesLabel are the SaFE customer labels
	// naming the nodes a Workload avoids and prefers, space-separated.
	excludedNodesLabel  = "excluded-nodes"
	specifiedNodesLabel = "specified-nodes"
	// nodesAffinityAnnotation asks SaFE to treat specified-nodes and
	// excluded-nodes as preferences rather than requirements.
	nodesAffinityAnnotation = "primus-safe.nodes.affinity"
	nodesAffinityPreferred  = "preferred"
	// preferredNodesAnnotation records the template's preferredNodes on the
	// Workload, space-separated, before avoid-nodes are removed from them.
	preferredNodesAnnotation = "agent-sandbox.io/preferred-nodes"
	workloadEphemeralStorage = "50Gi"
	// workloadPriority is medium. SaFE admits high priority only for an owner holding high-priority in the workspace.
	workloadPriority   = int64(1)
	workloadTTLSeconds = int64(10)
	envdPort           = 8080
	e2bSandboxPrefix   = "sbx-"
	// platformInferenceKey is not copied onto a grant sandbox.
	platformInferenceKey = "OPENAI_API_KEY"
	// startupEnv is a shell snippet the Sandbox template evals before exec envd.
	startupEnv = "SANDBOX_STARTUP"
	// safeGeneratedNameLength is SaFE MaxGeneratedNameLength: a 63-character
	// DNS label minus a 5-character suffix and the separating hyphen.
	// The Workload name is copied onto the Sandbox, its Pod, its Service, and a label.
	safeGeneratedNameLength = 63 - 5 - 1
	// signingSecretKey is the data key mounted from the per-sandbox Secret.
	signingSecretKey = "signing-key.pem"
	// signingSecretMountRoot is the SaFE path for a general Secret volume.
	signingSecretMountRoot = "/etc/secrets"
	// signingSecretNamespace is where SaFE stores a Secret before mirroring it.
	signingSecretNamespace = "primus-safe"
	// signingSecretWorkspaceAnnotation binds the Secret to the sandbox workspace.
	signingSecretWorkspaceAnnotation = "primus-safe.workspace.ids"
	// signingSecretTypeLabel marks a general Secret, the type SaFE mounts as a volume.
	signingSecretTypeLabel   = "primus-safe.secret.type"
	signingSecretTypeGeneral = "general"
	// signingSecretFinalizer makes deletion wait until the mirrored copy is removed.
	signingSecretFinalizer = "primus-safe/secret.finalizer"
)

// safeStopReasonAnnotation records why a Workload is stopped. SaFE names it in
// the stop event it writes on each pod when it removes them, and keeps the
// first reason recorded.
const safeStopReasonAnnotation = "primus-safe.workload.stop-reason"

const (
	// useWorkspaceStorageAnnotation "false" makes SaFE mount none of the
	// workspace's volumes into the Workload's pods; SaFE sets it to "true"
	// when a Workload is created without it.
	useWorkspaceStorageAnnotation = "primus-safe.workload.use.workspace.storage"
	// workspaceStorageReadOnlyAnnotation "true" makes SaFE mount every volume
	// of the workspace's storage read-only into the Workload's pods, init
	// containers included, and leave out the per-user directory. The name is
	// SaFE's and must match it exactly: a SaFE that does not know it mounts
	// the storage as it always does.
	workspaceStorageReadOnlyAnnotation = "primus-safe.workload.workspace.storage.readonly"
)

// secretGVR is a namespace-scoped Secret. The signing key lives in primus-safe.
var secretGVR = schema.GroupVersionResource{Version: "v1", Resource: "secrets"}

// workloadGVR is the cluster-scoped SaFE Workload.
var workloadGVR = schema.GroupVersionResource{Group: "amd.com", Version: "v1", Resource: "workloads"}

// workloadPollInterval is how often Create re-reads a Workload until it is Running.
var workloadPollInterval = time.Second

// SafeWorkloadCreator writes a SaFE Workload for an E2B sandbox and deletes it with the sandbox.
type SafeWorkloadCreator struct {
	dynamic dynamic.Interface
	client  ctrlclient.Client
	// remoteClusters are SaFE cluster ids whose pods this control plane cannot address.
	// A Running Workload in one of them is ready without a pod IP.
	remoteClusters map[string]struct{}
	identity       IdentityAttester
	// attestWorkloads copies an identity assertion onto every Workload. Off, only an
	// identity-key sandbox is attested.
	attestWorkloads bool
}

// IdentityAttester asks the identity provider for a short assertion.
// subjectKey is the owner's identity key; the assertion names its owner and
// binds workspace, the Workload kind, the Workload name sandbox, and the Workload GPU total gpus.
type IdentityAttester interface {
	Attest(ctx context.Context, subjectKey, workspace, kind, sandbox string, gpus int) (string, error)
}

// SetAttestWorkloads turns on an identity assertion for every Workload.
// Off, only an identity-key sandbox is attested.
func (c *SafeWorkloadCreator) SetAttestWorkloads(on bool) {
	if c == nil {
		return
	}
	c.attestWorkloads = on
}

// AttestWorkloads reports whether every Workload carries an identity assertion.
func (c *SafeWorkloadCreator) AttestWorkloads() bool {
	return c != nil && c.attestWorkloads
}

// SetIdentityAttester records the client that signs sandbox attestations.
func (c *SafeWorkloadCreator) SetIdentityAttester(attester IdentityAttester) {
	if c == nil {
		return
	}
	c.identity = attester
}

// SetRemoteClusters records SaFE cluster ids that are reached through another Router.
// Create treats a Running Workload in one of those clusters as ready.
func (c *SafeWorkloadCreator) SetRemoteClusters(ids []string) {
	if c == nil {
		return
	}
	remote := make(map[string]struct{}, len(ids))
	for _, id := range ids {
		if id != "" {
			remote[id] = struct{}{}
		}
	}
	c.remoteClusters = remote
}

// NewSafeWorkloadCreator uses the dynamic client for Workloads and the controller client for templates and pods.
func NewSafeWorkloadCreator(dyn dynamic.Interface, client ctrlclient.Client) *SafeWorkloadCreator {
	return &SafeWorkloadCreator{dynamic: dyn, client: client}
}

// Create writes one Sandbox Workload from the CodeInterpreter and waits until it is Running.
// A Workload in a remote cluster is ready at Running; this cluster also waits for a pod address.
// It does not set entryPoints; the Sandbox template starts envd.
func (c *SafeWorkloadCreator) Create(ctx context.Context, req e2b.CreateRequest) (*SandboxResult, error) {
	if c == nil || c.dynamic == nil || c.client == nil {
		return nil, fmt.Errorf("safe workload client is not configured")
	}
	if err := validateWorkloadRequest(req); err != nil {
		return nil, err
	}
	ci := &runtimev1alpha1.CodeInterpreter{}
	if err := c.client.Get(ctx, types.NamespacedName{Name: req.TemplateID, Namespace: req.Namespace}, ci); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("%w: CodeInterpreter %q not found in namespace %q", ErrTemplateNotFound, req.TemplateID, req.Namespace)
		}
		return nil, fmt.Errorf("get CodeInterpreter: %w", err)
	}
	if err := checkTemplateVersion(ci, req); err != nil {
		return nil, err
	}
	if req.DockerInPod && ci.Spec.Template != nil && ci.Spec.Template.EgressControl {
		return nil, fmt.Errorf("%w: template %s has egress control, which Docker in Pod is not available with", e2b.ErrCreateRefused, req.TemplateID)
	}
	// SaFE copies the Workload name into the session-id annotation. EnvD accepts
	// a token only when that annotation equals the E2B sandbox id.
	name := req.SandboxID
	// SaFE admits a privileged Workload, and one marked for the Docker daemon, only on
	// the claims of an identity assertion.
	if c.attestWorkloads || req.OwnerKey || req.Privileged || req.DockerDaemonAllowed {
		gpus := effectiveGPUs(req, ci)
		if req.Cluster != nil {
			gpus = int(req.Cluster.TotalGPUs())
		}
		token, err := c.identityAttestation(ctx, req, name, gpus)
		if err != nil {
			return nil, err
		}
		req.IdentityAttestation = token
	}
	obj, err := workloadObject(name, req, ci)
	if err != nil {
		return nil, err
	}
	secretName := ""
	if req.SigningKeyPEM != "" {
		secretName = signingSecretName(name)
		if err := c.createSigningSecret(ctx, req.Workspace, secretName, req.SigningKeyPEM); err != nil {
			return nil, fmt.Errorf("create signing secret: %w", err)
		}
	}
	created, err := c.dynamic.Resource(workloadGVR).Create(ctx, obj, metav1.CreateOptions{})
	if err != nil {
		if secretName != "" {
			_ = c.deleteSigningSecret(context.WithoutCancel(ctx), secretName)
		}
		if deniedByAdmission(err) {
			return nil, fmt.Errorf("%w: workload %s: %v", e2b.ErrCreateRefused, name, err)
		}
		return nil, fmt.Errorf("create workload: %w", err)
	}
	name = created.GetName()
	if secretName != "" {
		if err := c.adoptSigningSecret(ctx, secretName, created); err != nil {
			_ = c.Delete(context.WithoutCancel(ctx), name)
			_ = c.deleteSigningSecret(context.WithoutCancel(ctx), secretName)
			return nil, fmt.Errorf("adopt signing secret: %w", err)
		}
	}
	var (
		podIP, nodeName, cluster string
		waitErr                  error
	)
	defer func() {
		if waitErr != nil {
			_ = c.Delete(context.WithoutCancel(ctx), name)
			if secretName != "" {
				_ = c.deleteSigningSecret(context.WithoutCancel(ctx), secretName)
			}
		}
	}()
	podIP, nodeName, cluster, waitErr = c.waitRunning(ctx, name, req.Workspace)
	if waitErr != nil {
		return nil, waitErr
	}
	result := &SandboxResult{
		SandboxName:          name,
		Namespace:            req.Workspace,
		PodIP:                podIP,
		PodPort:              envdPort,
		NodeName:             nodeName,
		Cluster:              cluster,
		PreferredNodes:       workloadPreferredNodes(created),
		Kind:                 store.WorkloadKind,
		MaxSessionDuration:   req.Timeout,
		RuntimePolicy:        ci.Spec.RuntimePolicy,
		AllowedEgressHosts:   append([]string(nil), ci.Spec.AllowedEgressHosts...),
		AllowedInternalHosts: append([]string(nil), ci.Spec.AllowedInternalHosts...),
	}
	if result.RuntimePolicy == "" {
		result.RuntimePolicy = "agent-default"
	}
	return result, nil
}

// StartTimeout stores the timeout of a create on the Workload of an adopted
// sandbox. The Workload timeout is a duration from status.startTime, and so is
// the timeout of a create: the stored value is the sandbox timeout.
func (c *SafeWorkloadCreator) StartTimeout(ctx context.Context, name string, timeout time.Duration) error {
	return c.AlignTimeout(ctx, name, timeout, time.Time{})
}

// AlignTimeout stores a sandbox timeout that counts from now on the Workload.
// The Workload timeout is a duration from status.startTime, so the stored
// value is the time already running plus the sandbox timeout. A zero now
// stores the sandbox timeout.
func (c *SafeWorkloadCreator) AlignTimeout(ctx context.Context, name string, timeout time.Duration, now time.Time) error {
	if c == nil || c.dynamic == nil || name == "" {
		return fmt.Errorf("safe workload client is not configured")
	}
	if timeout <= 0 {
		return fmt.Errorf("timeout must be > 0")
	}
	return retry.RetryOnConflict(retry.DefaultRetry, func() error {
		obj, err := c.dynamic.Resource(workloadGVR).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return err
		}
		seconds := workloadTimeoutSeconds(workloadStartTime(obj), now, timeout)
		if err := unstructured.SetNestedField(obj.Object, seconds, "spec", "timeout"); err != nil {
			return err
		}
		_, err = c.dynamic.Resource(workloadGVR).Update(ctx, obj, metav1.UpdateOptions{})
		return err
	})
}

// CapDeadline shortens the timeout of a started Workload so that it ends at
// until at the latest, and returns the deadline the Workload then has. The
// deadline is compared in the write that shortens it, so a Workload that ends
// earlier by then keeps its timeout.
func (c *SafeWorkloadCreator) CapDeadline(ctx context.Context, name string, until time.Time) (time.Time, error) {
	if c == nil || c.dynamic == nil || name == "" {
		return time.Time{}, fmt.Errorf("safe workload client is not configured")
	}
	deadline := time.Time{}
	err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
		obj, err := c.dynamic.Resource(workloadGVR).Get(ctx, name, metav1.GetOptions{})
		if err != nil {
			return err
		}
		started := workloadStartTime(obj)
		if started.IsZero() {
			return fmt.Errorf("workload %s has no start time", name)
		}
		seconds, _, _ := unstructured.NestedInt64(obj.Object, "spec", "timeout")
		deadline = started.Add(time.Duration(seconds) * time.Second)
		if seconds > 0 && !deadline.After(until) {
			return nil
		}
		// Whole seconds from the start, rounded down so that the Workload does not outlast until.
		seconds = max(int64(until.Sub(started)/time.Second), 1)
		deadline = started.Add(time.Duration(seconds) * time.Second)
		if err := unstructured.SetNestedField(obj.Object, seconds, "spec", "timeout"); err != nil {
			return err
		}
		_, err = c.dynamic.Resource(workloadGVR).Update(ctx, obj, metav1.UpdateOptions{})
		return err
	})
	if err != nil {
		return time.Time{}, err
	}
	return deadline, nil
}

// workloadTimeoutSeconds converts a sandbox timeout into a Workload timeout.
// A zero start means the Workload has not reported one yet, so the sandbox
// timeout is stored as-is.
func workloadTimeoutSeconds(started, now time.Time, timeout time.Duration) int64 {
	elapsed := time.Duration(0)
	if !started.IsZero() && now.After(started) {
		elapsed = now.Sub(started)
	}
	total := elapsed + timeout
	seconds := int64(total / time.Second)
	if total%time.Second != 0 {
		seconds++
	}
	if seconds < 1 {
		return 1
	}
	return seconds
}

func workloadStartTime(obj *unstructured.Unstructured) time.Time {
	return workloadStatusTime(obj, "startTime")
}

// workloadStatusTime reads the time in status field of a Workload, zero when it has none.
func workloadStatusTime(obj *unstructured.Unstructured, field string) time.Time {
	raw, _, _ := unstructured.NestedString(obj.Object, "status", field)
	if raw == "" {
		return time.Time{}
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if started, err := time.Parse(layout, raw); err == nil {
			return started
		}
	}
	return time.Time{}
}

// Present reports whether an E2B Workload still occupies its grant.
// A missing object or a finished phase does not. Pending and empty phases
// still count: status may not be written in the first seconds after create.
func (c *SafeWorkloadCreator) Present(ctx context.Context, name string) (bool, error) {
	if c == nil || c.dynamic == nil || name == "" {
		return false, nil
	}
	obj, err := c.dynamic.Resource(workloadGVR).Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	phase, _, _ := unstructured.NestedString(obj.Object, "status", "phase")
	switch phase {
	case "Failed", "Succeeded", "Stopped":
		return false, nil
	default:
		return true, nil
	}
}

// Observe reports whether a sandbox Workload is running, still pending, finished, or gone.
// A pending result carries status.queuePosition and the Workload status text.
// Every result of a Workload that exists carries its times (see withWorkloadTimes).
func (c *SafeWorkloadCreator) Observe(ctx context.Context, sandboxID string) (e2b.CreateResult, string, error) {
	if c == nil || c.dynamic == nil || !strings.HasPrefix(sandboxID, e2bSandboxPrefix) {
		return e2b.CreateResult{}, e2b.WorkloadMissing, nil
	}
	obj, err := c.dynamic.Resource(workloadGVR).Get(ctx, sandboxID, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return e2b.CreateResult{}, e2b.WorkloadMissing, nil
	}
	if err != nil {
		return e2b.CreateResult{}, "", err
	}
	result, observed := c.observe(ctx, obj, sandboxID)
	return withWorkloadTimes(result, obj), observed, nil
}

// observe is Observe for a Workload that exists, without its times.
func (c *SafeWorkloadCreator) observe(ctx context.Context, obj *unstructured.Unstructured, sandboxID string) (e2b.CreateResult, string) {
	phase, _, _ := unstructured.NestedString(obj.Object, "status", "phase")
	if obj.GetDeletionTimestamp() != nil {
		failure := pendingWorkloadError(fmt.Sprintf("workload %s is being deleted", sandboxID), phase, workloadFailureText(obj))
		deleting := phase != "Failed" && phase != "Succeeded" && phase != "Stopped"
		return e2b.CreateResult{Failure: failure.Error(), Pods: workloadPods(obj), Deleting: deleting}, e2b.WorkloadFinished
	}
	switch phase {
	case "Failed", "Succeeded", "Stopped":
		return e2b.CreateResult{Failure: terminalWorkloadError(sandboxID, phase, obj).Error(), Pods: workloadPods(obj)}, e2b.WorkloadFinished
	case "Running":
		workspace, _, _ := unstructured.NestedString(obj.Object, "spec", "workspace")
		cluster := obj.GetLabels()[safeClusterIDLabel]
		if _, remote := c.remoteClusters[cluster]; remote && cluster != "" {
			if !clusterPodsReady(obj) {
				return pendingResult(obj, phase), e2b.WorkloadPending
			}
			return e2b.CreateResult{
				SandboxName:    sandboxID,
				Namespace:      workspace,
				PodPort:        envdPort,
				NodeName:       nodeFromUsage(obj),
				Cluster:        cluster,
				PreferredNodes: workloadPreferredNodes(obj),
				WorkloadPhase:  phase,
				Pods:           workloadPods(obj),
			}, e2b.WorkloadRunning
		}
		ip, node, ok := c.address(ctx, obj, workspace, sandboxID)
		if !ok {
			return pendingResult(obj, phase), e2b.WorkloadPending
		}
		return e2b.CreateResult{
			SandboxName:    sandboxID,
			Namespace:      workspace,
			PodIP:          ip,
			PodPort:        envdPort,
			NodeName:       node,
			Cluster:        cluster,
			PreferredNodes: workloadPreferredNodes(obj),
			WorkloadPhase:  phase,
			Pods:           workloadPods(obj),
		}, e2b.WorkloadRunning
	default:
		return pendingResult(obj, phase), e2b.WorkloadPending
	}
}

// withWorkloadTimes is result with the times of the Workload:
// status.startTime, the deadline (the start time plus spec.timeout, when the
// Workload has both) and status.endTime.
func withWorkloadTimes(result e2b.CreateResult, obj *unstructured.Unstructured) e2b.CreateResult {
	result.StartedAt = workloadStartTime(obj)
	result.EndedAt = workloadStatusTime(obj, "endTime")
	if seconds, _, _ := unstructured.NestedInt64(obj.Object, "spec", "timeout"); seconds > 0 && !result.StartedAt.IsZero() {
		result.TimeoutAt = result.StartedAt.Add(time.Duration(seconds) * time.Second)
	}
	return result
}

// pendingStatusLimit bounds the pending status text. It is larger than
// workloadFailureLimit because a scale-up is told apart by the end of the text.
const pendingStatusLimit = 4096

// pendingResult reports a Workload that is not running yet: its phase, queue
// position, status text and pods.
func pendingResult(obj *unstructured.Unstructured, phase string) e2b.CreateResult {
	position, _, _ := unstructured.NestedInt64(obj.Object, "status", "queuePosition")
	message, _, _ := unstructured.NestedString(obj.Object, "status", "message")
	reason := strings.Join(strings.Fields(message), " ")
	if reason == "" {
		reason = workloadFailureText(obj)
	}
	return e2b.CreateResult{
		QueuePosition: int(position),
		PendingReason: truncateUTF8(reason, pendingStatusLimit),
		WorkloadPhase: phase,
		PendingPods:   pendingPods(obj),
		Pods:          workloadPods(obj),
	}
}

// pendingPods reads status.pods of a Workload.
func pendingPods(obj *unstructured.Unstructured) []e2b.PendingPod {
	items, _, _ := unstructured.NestedSlice(obj.Object, "status", "pods")
	var out []e2b.PendingPod
	for _, item := range items {
		pod, ok := item.(map[string]any)
		if !ok {
			continue
		}
		str := func(key string) string {
			v, _ := pod[key].(string)
			return v
		}
		containers, _ := pod["containers"].([]any)
		out = append(out, e2b.PendingPod{
			Name:           str("podId"),
			Phase:          str("phase"),
			Node:           str("adminNodeName"),
			HostIP:         str("hostIP"),
			PodIP:          str("podIP"),
			StartTime:      str("startTime"),
			ContainerCount: len(containers),
		})
	}
	return out
}

// workloadPods reads status.pods with each container's last termination.
func workloadPods(obj *unstructured.Unstructured) []e2b.WorkloadPod {
	items, _, _ := unstructured.NestedSlice(obj.Object, "status", "pods")
	var out []e2b.WorkloadPod
	for _, item := range items {
		pod, ok := item.(map[string]any)
		if !ok {
			continue
		}
		out = append(out, e2b.WorkloadPod{
			Name:       mapString(pod, "podId"),
			Phase:      mapString(pod, "phase"),
			Node:       mapString(pod, "adminNodeName"),
			HostIP:     mapString(pod, "hostIP"),
			PodIP:      mapString(pod, "podIP"),
			StartTime:  mapString(pod, "startTime"),
			EndTime:    mapString(pod, "endTime"),
			Message:    truncateUTF8(mapString(pod, "failedMessage"), workloadFailureLimit),
			Containers: podContainers(pod["containers"]),
		})
	}
	return out
}

// podContainers reads the containers of one status.pods entry.
func podContainers(raw any) []e2b.PodContainer {
	items, _ := raw.([]any)
	var out []e2b.PodContainer
	for _, item := range items {
		container, ok := item.(map[string]any)
		if !ok {
			continue
		}
		c := e2b.PodContainer{
			Name:    mapString(container, "name"),
			Reason:  mapString(container, "reason"),
			Message: truncateUTF8(mapString(container, "message"), workloadFailureLimit),
		}
		if code, ok := jsonNumber(container["exitCode"]); ok {
			exit := int32(code)
			c.ExitCode = &exit
		}
		out = append(out, c)
	}
	return out
}

// mapString is m[key] when it is a string, else "".
func mapString(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return v
}

// Session rebuilds the session record of an E2B Workload named by the sandbox id.
// A missing Workload, a finished phase, a Workload not created for E2B, or a
// Workload in a remote cluster is store.ErrNotFound.
func (c *SafeWorkloadCreator) Session(ctx context.Context, name string) (*store.SandboxInfo, error) {
	if c == nil || c.dynamic == nil || !strings.HasPrefix(name, e2bSandboxPrefix) || !dnsLabel(name, safeGeneratedNameLength) {
		return nil, store.ErrNotFound
	}
	obj, err := c.dynamic.Resource(workloadGVR).Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	labels := obj.GetLabels()
	if _, ok := labels[ownerSessionIDLabel]; !ok || obj.GetDeletionTimestamp() != nil {
		return nil, store.ErrNotFound
	}
	if _, remote := c.remoteClusters[labels[safeClusterIDLabel]]; remote {
		return nil, store.ErrNotFound
	}
	phase, _, _ := unstructured.NestedString(obj.Object, "status", "phase")
	switch phase {
	case "Failed", "Succeeded", "Stopped":
		return nil, store.ErrNotFound
	}
	workspace, _, _ := unstructured.NestedString(obj.Object, "spec", "workspace")
	info := &store.SandboxInfo{
		Kind:        store.WorkloadKind,
		SessionID:   name,
		SandboxName: name,
		Namespace:   workspace,
		PodPort:     envdPort,
		CreatedAt:   obj.GetCreationTimestamp().Time,
		Status:      "creating",
		UserID:      labels[safeUserIDLabel],
		UserName:    obj.GetAnnotations()[safeUserNameAnnotation],
	}
	started := workloadStartTime(obj)
	if seconds, _, _ := unstructured.NestedInt64(obj.Object, "spec", "timeout"); seconds > 0 && !started.IsZero() {
		info.ExpiresAt = started.Add(time.Duration(seconds) * time.Second)
	}
	if phase == "Running" {
		ip, _, ok := addressFromStatus(obj)
		if !ok && c.client != nil {
			ip, _, ok = c.address(ctx, obj, workspace, name)
		}
		if ok {
			info.PodIP = ip
			info.Status = "running"
		}
	}
	return info, nil
}

// Locate reports the cluster, workspace, and owner of any live SaFE Workload named name.
// A missing, deleting, or finished Workload, or a name that is not a DNS label, is store.ErrNotFound.
func (c *SafeWorkloadCreator) Locate(ctx context.Context, name string) (cluster, namespace, ownerID string, err error) {
	obj, err := c.liveWorkload(ctx, name)
	if err != nil {
		return "", "", "", err
	}
	workspace, _, _ := unstructured.NestedString(obj.Object, "spec", "workspace")
	labels := obj.GetLabels()
	return labels[safeClusterIDLabel], workspace, labels[safeUserIDLabel], nil
}

// liveWorkload reads the SaFE Workload named name. A missing, deleting, or
// finished Workload, or a name that is not a DNS label, is store.ErrNotFound.
func (c *SafeWorkloadCreator) liveWorkload(ctx context.Context, name string) (*unstructured.Unstructured, error) {
	if c == nil || c.dynamic == nil || !dnsLabel(name, 63) {
		return nil, store.ErrNotFound
	}
	obj, err := c.dynamic.Resource(workloadGVR).Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if obj.GetDeletionTimestamp() != nil {
		return nil, store.ErrNotFound
	}
	phase, _, _ := unstructured.NestedString(obj.Object, "status", "phase")
	switch phase {
	case "Failed", "Succeeded", "Stopped":
		return nil, store.ErrNotFound
	}
	return obj, nil
}

// EgressPolicy returns the egress mode and version recorded on the live
// Workload named name; a Workload that records none is ("", 0).
func (c *SafeWorkloadCreator) EgressPolicy(ctx context.Context, name string) (string, int64, error) {
	obj, err := c.liveWorkload(ctx, name)
	if err != nil {
		return "", 0, err
	}
	mode, version := egressAnnotations(obj)
	return mode, version, nil
}

// SetEgressMode records mode on the live Workload named name with the next
// version and returns that version.
func (c *SafeWorkloadCreator) SetEgressMode(ctx context.Context, name, mode string) (int64, error) {
	var version int64
	err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
		obj, err := c.liveWorkload(ctx, name)
		if err != nil {
			return err
		}
		_, current := egressAnnotations(obj)
		version = current + 1
		annotations := obj.GetAnnotations()
		if annotations == nil {
			annotations = map[string]string{}
		}
		annotations[egressModeAnnotation] = mode
		annotations[egressVersionAnnotation] = strconv.FormatInt(version, 10)
		obj.SetAnnotations(annotations)
		_, err = c.dynamic.Resource(workloadGVR).Update(ctx, obj, metav1.UpdateOptions{})
		return err
	})
	return version, err
}

// egressAnnotations reads the egress mode and version recorded on a Workload.
func egressAnnotations(obj *unstructured.Unstructured) (string, int64) {
	annotations := obj.GetAnnotations()
	version, err := strconv.ParseInt(annotations[egressVersionAnnotation], 10, 64)
	if err != nil || version < 0 {
		return "", 0
	}
	return annotations[egressModeAnnotation], version
}

// signingSecretName is one Secret per sandbox. SaFE copies this name into the workspace.
func signingSecretName(sandboxID string) string {
	return sandboxID
}

// signingKeyFile is the private key after the init container copies it onto a writable emptyDir.
// The Secret mount itself stays on the init container.
const signingKeyFilePath = "/run/signing-key/" + signingSecretKey

func signingKeyFile(string) string {
	return signingKeyFilePath
}

// createSigningSecret writes the private key where SaFE mirrors workspace secrets.
func (c *SafeWorkloadCreator) createSigningSecret(ctx context.Context, workspace, name, pem string) error {
	bound, err := json.Marshal([]string{workspace})
	if err != nil {
		return err
	}
	obj := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "v1",
		"kind":       "Secret",
		"metadata": map[string]any{
			"name":      name,
			"namespace": signingSecretNamespace,
			"labels": map[string]any{
				signingSecretTypeLabel: signingSecretTypeGeneral,
			},
			"annotations": map[string]any{
				signingSecretWorkspaceAnnotation: string(bound),
			},
			"finalizers": []any{signingSecretFinalizer},
		},
		"type": "Opaque",
		"data": map[string]any{
			signingSecretKey: base64.StdEncoding.EncodeToString([]byte(pem)),
		},
	}}
	_, err = c.dynamic.Resource(secretGVR).Namespace(signingSecretNamespace).Create(ctx, obj, metav1.CreateOptions{})
	return err
}

// adoptSigningSecret makes the Workload the Secret owner so deleting the Workload deletes the key.
func (c *SafeWorkloadCreator) adoptSigningSecret(ctx context.Context, name string, owner *unstructured.Unstructured) error {
	secret, err := c.dynamic.Resource(secretGVR).Namespace(signingSecretNamespace).Get(ctx, name, metav1.GetOptions{})
	if err != nil {
		return err
	}
	refs := []any{map[string]any{
		"apiVersion":         workloadAPIVersion,
		"kind":               workloadKind,
		"name":               owner.GetName(),
		"uid":                string(owner.GetUID()),
		"controller":         true,
		"blockOwnerDeletion": true,
	}}
	if err := unstructured.SetNestedSlice(secret.Object, refs, "metadata", "ownerReferences"); err != nil {
		return err
	}
	_, err = c.dynamic.Resource(secretGVR).Namespace(signingSecretNamespace).Update(ctx, secret, metav1.UpdateOptions{})
	return err
}

// deleteSigningSecret removes the key. A missing Secret is already gone.
func (c *SafeWorkloadCreator) deleteSigningSecret(ctx context.Context, name string) error {
	err := c.dynamic.Resource(secretGVR).Namespace(signingSecretNamespace).Delete(ctx, name, metav1.DeleteOptions{})
	if apierrors.IsNotFound(err) {
		return nil
	}
	return err
}

// Delete removes the Workload. A missing object is already gone.
func (c *SafeWorkloadCreator) Delete(ctx context.Context, name string) error {
	if c == nil || c.dynamic == nil || name == "" {
		return nil
	}
	err := c.dynamic.Resource(workloadGVR).Delete(ctx, name, metav1.DeleteOptions{})
	if apierrors.IsNotFound(err) {
		return nil
	}
	return err
}

// MarkStopReason records the stop reason on a Workload. A missing or deleting
// Workload, or one that has a reason already, is left unchanged.
func (c *SafeWorkloadCreator) MarkStopReason(ctx context.Context, name, reason string) error {
	if c == nil || c.dynamic == nil || name == "" || reason == "" {
		return nil
	}
	return retry.RetryOnConflict(retry.DefaultRetry, func() error {
		obj, err := c.dynamic.Resource(workloadGVR).Get(ctx, name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		annotations := obj.GetAnnotations()
		if obj.GetDeletionTimestamp() != nil || annotations[safeStopReasonAnnotation] != "" {
			return nil
		}
		if annotations == nil {
			annotations = map[string]string{}
		}
		annotations[safeStopReasonAnnotation] = reason
		obj.SetAnnotations(annotations)
		_, err = c.dynamic.Resource(workloadGVR).Update(ctx, obj, metav1.UpdateOptions{})
		return err
	})
}

// A timeout or a Workload removed while pending names the last phase and status SaFE reported.
func (c *SafeWorkloadCreator) waitRunning(ctx context.Context, name, workspace string) (string, string, string, error) {
	var podIP, nodeName, cluster, lastPhase, lastText string
	err := wait.PollUntilContextCancel(ctx, workloadPollInterval, true, func(ctx context.Context) (bool, error) {
		obj, err := c.dynamic.Resource(workloadGVR).Get(ctx, name, metav1.GetOptions{})
		if apierrors.IsNotFound(err) {
			return false, pendingWorkloadError(fmt.Sprintf("workload %s was removed while pending", name), lastPhase, lastText)
		}
		if err != nil {
			return false, err
		}
		cluster = obj.GetLabels()[safeClusterIDLabel]
		phase, _, _ := unstructured.NestedString(obj.Object, "status", "phase")
		lastPhase, lastText = phase, workloadFailureText(obj)
		if phase != "Running" {
			if refusal := workloadRefusal(obj); refusal != "" {
				return false, fmt.Errorf("%w: workload %s: %s", e2b.ErrCreateRefused, name, refusal)
			}
		}
		switch phase {
		case "Failed", "Succeeded", "Stopped":
			return false, terminalWorkloadError(name, phase, obj)
		case "Running":
			if _, remote := c.remoteClusters[cluster]; remote && cluster != "" {
				if !clusterPodsReady(obj) {
					return false, nil
				}
				podIP = ""
				nodeName = nodeFromUsage(obj)
				return true, nil
			}
			ip, node, ok := c.address(ctx, obj, workspace, name)
			if !ok {
				return false, nil
			}
			podIP, nodeName = ip, node
			return true, nil
		default:
			return false, nil
		}
	})
	if err != nil && ctx.Err() != nil {
		return "", "", cluster, pendingWorkloadError(fmt.Sprintf("workload %s is not running", name), lastPhase, lastText)
	}
	if err != nil {
		return "", "", cluster, err
	}
	return podIP, nodeName, cluster, nil
}

// workloadRefusalLimit bounds the refusal text returned to the caller.
const workloadRefusalLimit = 1024

// deniedByAdmission reports whether err is an admission webhook of the cluster
// denying the Workload with 400, 403 or 422. The same Workload is denied the
// same way on every create. A webhook that answers with another code (429, or
// a 5xx) is saying try again.
func deniedByAdmission(err error) bool {
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return false
	}
	switch status.Status().Code {
	case http.StatusBadRequest, http.StatusForbidden, http.StatusUnprocessableEntity:
		message := status.Status().Message
		return strings.Contains(message, "admission webhook") && strings.Contains(message, "denied the request")
	}
	return false
}

// workloadRefusal is the API server's refusal of the sandbox Pod, as the
// sandbox controller published it (SandboxPodCreateRefusedPrefix) and SaFE
// copied it onto the Workload status or a condition, or "" when there is none.
// The same spec is refused the same way on every dispatch, so waiting for the
// Workload to run cannot end in anything but the pending deadline.
func workloadRefusal(obj *unstructured.Unstructured) string {
	texts := []string{}
	if message, _, _ := unstructured.NestedString(obj.Object, "status", "message"); message != "" {
		texts = append(texts, message)
	}
	conditions, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
	for _, item := range conditions {
		condition, ok := item.(map[string]any)
		if !ok || condition["status"] != "True" {
			continue
		}
		if message, _ := condition["message"].(string); message != "" {
			texts = append(texts, message)
		}
	}
	for _, text := range texts {
		_, refusal, ok := strings.Cut(text, sandboxv1alpha1.SandboxPodCreateRefusedPrefix)
		if !ok {
			continue
		}
		// SaFE appends the failed pod list after ", details: "; a refused Pod
		// never existed, so nothing there explains it.
		refusal, _, _ = strings.Cut(refusal, ", details: ")
		refusal = strings.Join(strings.Fields(refusal), " ")
		if refusal != "" {
			return truncateUTF8(refusal, workloadRefusalLimit)
		}
	}
	return ""
}

// pendingWorkloadError appends the last observed Workload phase and status to head.
func pendingWorkloadError(head, phase, text string) error {
	if phase == "" {
		phase = "Pending"
	}
	if text == "" {
		return fmt.Errorf("%s: phase %s", head, phase)
	}
	return fmt.Errorf("%s: phase %s: %s", head, phase, text)
}

// nodeFromUsage reads the admin node of a Workload: the first node of
// status.nodeUsage, else the node of its live pod in status.pods.
func nodeFromUsage(obj *unstructured.Unstructured) string {
	usage, _, _ := unstructured.NestedSlice(obj.Object, "status", "nodeUsage")
	for _, item := range usage {
		raw, ok := item.(map[string]any)
		if !ok {
			continue
		}
		node, _, _ := unstructured.NestedString(raw, "node")
		if node != "" {
			return node
		}
	}
	return nodeFromPods(obj)
}

// nodeFromPods reads the node of the first live pod in status.pods: a pod with
// an IP whose phase is not finished. A cluster Workload reports the node
// clusterAddress does.
func nodeFromPods(obj *unstructured.Unstructured) string {
	if roles, ok := clusterRoles(obj); ok {
		_, node, _ := clusterAddress(obj, roles)
		return node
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
		node, _ := pod["adminNodeName"].(string)
		return node
	}
	return ""
}

const workloadFailureLimit = 480

// terminalWorkloadError names the finished phase and the failure text SaFE stored.
// The error carries the Workload pods (e2b.WorkloadFinishedError).
func terminalWorkloadError(name, phase string, obj *unstructured.Unstructured) error {
	text := fmt.Sprintf("workload %s phase %s", name, phase)
	if failure := workloadFailureText(obj); failure != "" {
		text += ": " + failure
	}
	return &e2b.WorkloadFinishedError{Text: text, Pods: workloadPods(obj)}
}

// workloadFailureText is status.message, else the failed condition, plus the first pod detail.
func workloadFailureText(obj *unstructured.Unstructured) string {
	if obj == nil {
		return ""
	}
	message, _, _ := unstructured.NestedString(obj.Object, "status", "message")
	head, detail := splitFailureDetails(strings.TrimSpace(message))
	if head == "" && detail == "" {
		head, detail = splitFailureDetails(conditionFailureMessage(obj))
	}
	if detail == "" {
		detail = firstPodFailure(obj)
	}
	text := head
	if detail != "" {
		if text != "" {
			text += "; " + detail
		} else {
			text = detail
		}
	}
	text = strings.Join(strings.Fields(text), " ")
	return truncateUTF8(text, workloadFailureLimit)
}

// truncateUTF8 cuts text to at most limit bytes without splitting a character.
func truncateUTF8(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	cut := limit
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut]
}

func splitFailureDetails(message string) (string, string) {
	const marker = ", details: "
	head, raw, ok := strings.Cut(message, marker)
	if !ok {
		return strings.TrimSpace(message), ""
	}
	var items []map[string]any
	if err := json.Unmarshal([]byte(raw), &items); err != nil || len(items) == 0 {
		return strings.TrimSpace(message), ""
	}
	return strings.TrimSpace(head), formatFailureDetail(items[0])
}

func formatFailureDetail(item map[string]any) string {
	var parts []string
	if pod, _ := item["pod"].(string); pod != "" {
		parts = append(parts, "pod "+pod)
	}
	if node, _ := item["node"].(string); node != "" {
		parts = append(parts, "node "+node)
	}
	if message, _ := item["message"].(string); message != "" {
		parts = append(parts, message)
	}
	if container, ok := item["container"].(map[string]any); ok {
		if name, _ := container["name"].(string); name != "" {
			parts = append(parts, "container "+name)
		}
		if reason, _ := container["reason"].(string); reason != "" {
			parts = append(parts, "reason "+reason)
		}
		if exit, ok := jsonNumber(container["exitCode"]); ok {
			parts = append(parts, fmt.Sprintf("exit %d", exit))
		}
	}
	return strings.Join(parts, " ")
}

func jsonNumber(value any) (int64, bool) {
	switch n := value.(type) {
	case float64:
		return int64(n), true
	case int64:
		return n, true
	case json.Number:
		v, err := n.Int64()
		return v, err == nil
	default:
		return 0, false
	}
}

func conditionFailureMessage(obj *unstructured.Unstructured) string {
	conditions, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
	var found string
	for _, item := range conditions {
		condition, ok := item.(map[string]any)
		if !ok || condition["status"] != "True" {
			continue
		}
		kind, _ := condition["type"].(string)
		if kind != "K8sFailed" && kind != "AdminFailed" {
			continue
		}
		message, _ := condition["message"].(string)
		if strings.TrimSpace(message) != "" {
			found = strings.TrimSpace(message)
		}
	}
	return found
}

func firstPodFailure(obj *unstructured.Unstructured) string {
	pods, _, _ := unstructured.NestedSlice(obj.Object, "status", "pods")
	for _, item := range pods {
		pod, ok := item.(map[string]any)
		if !ok {
			continue
		}
		phase, _ := pod["phase"].(string)
		if phase != "" && phase != "Failed" {
			continue
		}
		detail := map[string]any{
			"pod":     pod["podId"],
			"node":    pod["adminNodeName"],
			"message": pod["failedMessage"],
		}
		if containers, ok := pod["containers"].([]any); ok {
			for _, raw := range containers {
				container, ok := raw.(map[string]any)
				if !ok {
					continue
				}
				exit, hasExit := jsonNumber(container["exitCode"])
				reason, _ := container["reason"].(string)
				if reason == "" && (!hasExit || exit == 0) {
					continue
				}
				detail["container"] = container
				break
			}
		}
		if text := formatFailureDetail(detail); text != "" {
			return text
		}
	}
	return ""
}

// address reads the pod IP from workload status, then from a pod labeled with the workload id.
func (c *SafeWorkloadCreator) address(ctx context.Context, obj *unstructured.Unstructured, workspace, name string) (string, string, bool) {
	if roles, ok := clusterRoles(obj); ok {
		return clusterAddress(obj, roles)
	}
	if ip, node, ok := addressFromStatus(obj); ok {
		return ip, node, true
	}
	var pods corev1.PodList
	err := c.client.List(ctx, &pods,
		ctrlclient.InNamespace(workspace),
		ctrlclient.MatchingLabels{safeWorkloadIDLabel: name},
	)
	if err != nil {
		return "", "", false
	}
	for i := range pods.Items {
		pod := &pods.Items[i]
		if pod.Status.PodIP == "" {
			continue
		}
		return pod.Status.PodIP, pod.Spec.NodeName, true
	}
	return "", "", false
}

func addressFromStatus(obj *unstructured.Unstructured) (string, string, bool) {
	pods, found, err := unstructured.NestedSlice(obj.Object, "status", "pods")
	if err != nil || !found {
		return "", "", false
	}
	for _, item := range pods {
		raw, ok := item.(map[string]any)
		if !ok {
			continue
		}
		ip, _, _ := unstructured.NestedString(raw, "podIP")
		node, _, _ := unstructured.NestedString(raw, "adminNodeName")
		if ip != "" {
			return ip, node, true
		}
	}
	return "", "", false
}

// identityAttestation asks the identity provider for the token copied onto a Workload.
// name is the Workload name and gpus the template GPU count the Workload requests.
func (c *SafeWorkloadCreator) identityAttestation(ctx context.Context, req e2b.CreateRequest, name string, gpus int) (string, error) {
	if c == nil || c.identity == nil {
		return "", fmt.Errorf("identity attester is not configured")
	}
	if req.SubjectKey == "" {
		return "", fmt.Errorf("identity attestation needs the owner's identity key")
	}
	token, err := c.identity.Attest(ctx, req.SubjectKey, req.Workspace, specKind(req), name, gpus)
	if err != nil {
		return "", fmt.Errorf("identity attestation: %w", err)
	}
	if token == "" {
		return "", fmt.Errorf("identity attestation is empty")
	}
	return token, nil
}

// specKind returns the SaFE Workload spec kind of a create: the cluster kind of a cluster template, else Sandbox.
func specKind(req e2b.CreateRequest) string {
	if req.Cluster != nil {
		return req.Cluster.Kind
	}
	return sandboxWorkloadKind
}

func validateWorkloadRequest(req e2b.CreateRequest) error {
	if req.TemplateID == "" || req.Namespace == "" {
		return fmt.Errorf("template and namespace are required")
	}
	if !dnsLabel(req.SandboxID, safeGeneratedNameLength) {
		return fmt.Errorf("sandbox id %q is not a workload name", req.SandboxID)
	}
	if !dnsLabel(req.Role, 40) {
		return fmt.Errorf("role %q is not a workload display name", req.Role)
	}
	if !dnsLabel(req.Workspace, 63) {
		return fmt.Errorf("workspace %q is not a namespace name", req.Workspace)
	}
	if !labelValue(req.SessionID) {
		return fmt.Errorf("session id %q is not a label value", req.SessionID)
	}
	if req.UserID != "" && !labelValue(req.UserID) {
		return fmt.Errorf("user id %q is not a label value", req.UserID)
	}
	if !labelValue(req.GrantID) {
		return fmt.Errorf("grant id %q is not a label value", req.GrantID)
	}
	if req.Attestation == "" && !req.OwnerKey {
		return fmt.Errorf("grant attestation is required")
	}
	return nil
}

// workloadObject builds the SaFE Workload of a sandbox from its CodeInterpreter.
// The request image, cpu, memory, ephemeral storage, GPU count and priority
// replace the template values when set; request labels and node labels are
// added, and the platform labels and customerLabels win over them.
func workloadObject(name string, req e2b.CreateRequest, ci *runtimev1alpha1.CodeInterpreter) (*unstructured.Unstructured, error) {
	if ci.Spec.Template == nil || ci.Spec.Template.FromImage == "" {
		return nil, fmt.Errorf("template %s has no image", req.TemplateID)
	}
	image := ci.Spec.Template.FromImage
	if req.Image != "" {
		image = req.Image
	}
	if req.Cluster != nil {
		return clusterWorkloadObject(name, req, ci, image)
	}
	cpu, memory := resourcePair(ci.Spec.Template.Resources)
	if req.CPU != "" {
		cpu = req.CPU
	}
	if req.Memory != "" {
		memory = req.Memory
	}
	if cpu == "" || memory == "" {
		return nil, fmt.Errorf("template %s has no cpu or memory", req.TemplateID)
	}
	storageSize := ephemeralStorage(ci.Spec.Template.Resources)
	if req.EphemeralStorage != "" {
		storageSize = req.EphemeralStorage
	}
	resource := map[string]any{
		"replica":          int64(1),
		"cpu":              cpu,
		"memory":           memory,
		"ephemeralStorage": storageSize,
	}
	if req.EphemeralStorageLimit != "" {
		resource["ephemeralStorageLimit"] = req.EphemeralStorageLimit
	}
	gpus := effectiveGPUs(req, ci)
	if gpus > 0 {
		resource["gpu"] = strconv.Itoa(gpus)
		if ci.Spec.GPU != nil && ci.Spec.GPU.SharedMemory != "" {
			resource["sharedMemory"] = ci.Spec.GPU.SharedMemory
		}
	}
	priority := workloadPriority
	if req.Priority != nil {
		priority = *req.Priority
	}
	spec := map[string]any{
		"workspace":               req.Workspace,
		"images":                  []any{image},
		"priority":                priority,
		"ttlSecondsAfterFinished": workloadTTLSeconds,
		"maxRetry":                int64(0),
		"groupVersionKind": map[string]any{
			"kind":    sandboxWorkloadKind,
			"version": "v1",
		},
		"resources": []any{resource},
	}
	env := sandboxEnv(ci.Spec.Template.Environment, req.Env)
	applyTemplateRuntime(ci.Spec.Template, env)
	for key, value := range platformSandboxEnv(req, gpus) {
		env[key] = value
	}
	if len(env) > 0 {
		spec["env"] = env
	}
	return finishWorkloadObject(name, req, ci, spec)
}

// applyNodePlacement sets spec.customerLabels from the create's node labels,
// avoided nodes and the template's preferred nodes. It reports whether the
// create avoids or prefers any node.
func applyNodePlacement(req e2b.CreateRequest, ci *runtimev1alpha1.CodeInterpreter, spec map[string]any) bool {
	avoid := strings.TrimSpace(req.AvoidNodes)
	preferred := preferredNodes(ci.Spec.Template.PreferredNodes, avoid)
	customerLabels := map[string]any{}
	for key, value := range req.NodeLabels {
		customerLabels[key] = value
	}
	if avoid != "" {
		customerLabels[excludedNodesLabel] = avoid
	}
	if preferred != "" {
		customerLabels[specifiedNodesLabel] = preferred
	}
	if len(customerLabels) > 0 {
		spec["customerLabels"] = customerLabels
	}
	return avoid != "" || preferred != ""
}

// workloadObjectLabels are the Workload labels: the caller labels, then the
// platform labels, which win on a clash.
func workloadObjectLabels(name string, req e2b.CreateRequest) map[string]any {
	labels := map[string]any{}
	for key, value := range req.Labels {
		labels[key] = value
	}
	labels[safeDisplayNameLabel] = req.Role
	labels[ownerSessionIDLabel] = req.SessionID
	labels[sandboxIDLabel] = name
	if req.UserID != "" {
		labels[safeUserIDLabel] = req.UserID
	}
	if req.GrantID != "" {
		labels[grantIDLabel] = req.GrantID
	}
	if req.OwnerKey {
		labels[ownerKeyLabel] = "true"
	}
	return labels
}

// workloadObjectAnnotations are the Workload annotations for workspace
// storage, user, attestations, privilege and node placement.
func workloadObjectAnnotations(req e2b.CreateRequest, ci *runtimev1alpha1.CodeInterpreter, storage runtimev1alpha1.WorkspaceStorageMode, placed bool) map[string]any {
	annotations := map[string]any{}
	switch storage {
	case runtimev1alpha1.WorkspaceStorageOff:
		annotations[useWorkspaceStorageAnnotation] = "false"
	case runtimev1alpha1.WorkspaceStorageReadOnly:
		annotations[workspaceStorageReadOnlyAnnotation] = "true"
	}
	if req.UserName != "" {
		annotations[safeUserNameAnnotation] = req.UserName
	}
	if req.Attestation != "" {
		annotations[grantAttestationAnnotation] = req.Attestation
	}
	if req.IdentityAttestation != "" {
		annotations[identityAttestationAnnotation] = req.IdentityAttestation
	}
	if req.Privileged {
		annotations[privilegedWorkloadAnnotation] = "true"
	}
	if readWrite := readWriteMounts(req.Mounts); len(readWrite) > 0 {
		encoded, _ := json.Marshal(readWrite)
		annotations[hostPathReadWriteAnnotation] = string(encoded)
	}
	if req.DockerInPod {
		annotations[dockerInPodAnnotation] = "true"
		if req.DockerDaemonAllowed {
			annotations[dockerInPodAuthorizedAnnotation] = "true"
		}
	}
	// A preferred node list never leaves a sandbox pending when the nodes are
	// full or not in the workspace.
	if placed {
		annotations[nodesAffinityAnnotation] = nodesAffinityPreferred
	}
	if len(ci.Spec.Template.PreferredNodes) > 0 {
		annotations[preferredNodesAnnotation] = strings.Join(ci.Spec.Template.PreferredNodes, " ")
	}
	if ci.Spec.Template.EgressControl {
		annotations[egressControlAnnotation] = "true"
	}
	return annotations
}

// finishWorkloadObject adds the template host paths, the mounts of the create,
// workspace storage mode, node placement, secrets, labels and annotations to
// spec and wraps it in a Workload.
func finishWorkloadObject(name string, req e2b.CreateRequest, ci *runtimev1alpha1.CodeInterpreter, spec map[string]any) (*unstructured.Unstructured, error) {
	paths := templateHostPaths(ci.Spec.Template)
	storage := ci.Spec.Template.WorkspaceStorageMode()
	if !storage.Valid() {
		return nil, fmt.Errorf("template %s: workspaceStorage %q is none of on, off and readOnly", req.TemplateID, storage)
	}
	// The mounts of a create are the only host paths of its sandbox: SaFE
	// admits a read-write host path only with the workspace's storage off.
	// A sandbox key has the same template rule with and without mounts.
	if (len(req.Mounts) > 0 || req.SandboxKey) && (len(paths) > 0 || storage != runtimev1alpha1.WorkspaceStorageOff) {
		subject := "mounts need"
		if req.SandboxKey {
			subject = "a sandbox key needs"
		}
		return nil, fmt.Errorf("template %s: %s a template with workspaceStorage off and no hostPath volumes", req.TemplateID, subject)
	}
	if len(req.Mounts) > 0 {
		if m, taken := e2b.MountOverlapping(req.Mounts, grant.TemplateMountPaths(ci.Spec.Template)); m != "" {
			return nil, fmt.Errorf("template %s: mount %s overlaps the template's mount %s", req.TemplateID, m, taken)
		}
		for _, m := range req.Mounts {
			paths = append(paths, m.Path)
		}
	}
	if len(paths) > 0 {
		spec["hostpath"] = paths
	}
	// SaFE counts the Workload timeout from status.startTime, the first time
	// the Workload is Running, and so does the timeout of a create.
	if req.Timeout > 0 {
		spec["timeout"] = workloadTimeoutSeconds(time.Time{}, time.Time{}, req.Timeout)
	}
	// A grant template's hostPath volumes are read-only views of the
	// workspace's storage, which the grant service accepts only with the
	// workspace's storage off or read-only. A template that reaches here with
	// hostPath volumes and the storage on (for example one stored before the
	// CodeInterpreter schema kept workspaceStorage, which would have dropped
	// it) is refused rather than created with a read-write parent over its
	// read-only mounts.
	if len(paths) > 0 && grantTemplate(ci) && storage.Writable() {
		return nil, fmt.Errorf("template %s mounts host paths with its workspace's storage on; a grant template's host paths need workspaceStorage off or readOnly", req.TemplateID)
	}
	if err := runtimev1alpha1.ValidatePreferredNodes(ci.Spec.Template.PreferredNodes); err != nil {
		return nil, fmt.Errorf("template %s: %w", req.TemplateID, err)
	}
	placed := applyNodePlacement(req, ci, spec)
	if req.SigningKeyPEM != "" {
		spec["secrets"] = []any{map[string]any{"id": signingSecretName(req.SandboxID), "type": "general"}}
	}
	labels := workloadObjectLabels(name, req)
	annotations := workloadObjectAnnotations(req, ci, storage, placed)
	layers, err := sandboxlayer.Resolve(ci.Spec.Template.Layers, sandboxlayer.TemplateMounts(ci.Spec.Template))
	if err != nil {
		return nil, fmt.Errorf("template %s: %w", req.TemplateID, err)
	}
	if encoded, err := sandboxlayer.Encode(layers); err != nil {
		return nil, fmt.Errorf("template %s: encode layers: %w", req.TemplateID, err)
	} else if encoded != "" {
		annotations[sandboxlayer.Annotation] = encoded
	}
	obj := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": workloadAPIVersion,
		"kind":       workloadKind,
		"metadata": map[string]any{
			"name":        name,
			"labels":      labels,
			"annotations": annotations,
		},
		"spec": spec,
	}}
	return obj, nil
}

// ephemeralStorage returns the template pod storage, or the default when unset.
// workloadPreferredNodes reads the template's preferred nodes recorded on a
// Workload, including any the create also avoided.
func workloadPreferredNodes(obj *unstructured.Unstructured) string {
	return obj.GetAnnotations()[preferredNodesAnnotation]
}

// preferredNodes is the specified-nodes value for a template's preferred
// nodes: the names space-separated, without any name in avoid (space-separated).
// A node both preferred and avoided would score like any other node, so the
// avoid wins and the node is only avoided.
func preferredNodes(names []string, avoid string) string {
	avoided := map[string]struct{}{}
	for _, name := range strings.Fields(avoid) {
		avoided[name] = struct{}{}
	}
	out := make([]string, 0, len(names))
	for _, name := range names {
		if _, ok := avoided[name]; ok {
			continue
		}
		out = append(out, name)
	}
	return strings.Join(out, " ")
}

func ephemeralStorage(req corev1.ResourceRequirements) string {
	if s := quantityString(req.Limits, corev1.ResourceEphemeralStorage); s != "" {
		return s
	}
	if s := quantityString(req.Requests, corev1.ResourceEphemeralStorage); s != "" {
		return s
	}
	return workloadEphemeralStorage
}

func resourcePair(req corev1.ResourceRequirements) (string, string) {
	cpu := quantityString(req.Limits, corev1.ResourceCPU)
	memory := quantityString(req.Limits, corev1.ResourceMemory)
	if cpu == "" {
		cpu = quantityString(req.Requests, corev1.ResourceCPU)
	}
	if memory == "" {
		memory = quantityString(req.Requests, corev1.ResourceMemory)
	}
	return cpu, memory
}

func quantityString(list corev1.ResourceList, name corev1.ResourceName) string {
	q, ok := list[name]
	if !ok {
		return ""
	}
	return q.String()
}

// gpuCount is the number of GPUs the template requests.
func gpuCount(ci *runtimev1alpha1.CodeInterpreter) int {
	if ci == nil || ci.Spec.GPU == nil || ci.Spec.GPU.Count < 1 {
		return 0
	}
	return ci.Spec.GPU.Count
}

// effectiveGPUs is the GPU count the Workload requests: the request count when
// set, else the template count.
func effectiveGPUs(req e2b.CreateRequest, ci *runtimev1alpha1.CodeInterpreter) int {
	if req.GPUs != nil {
		return *req.GPUs
	}
	return gpuCount(ci)
}

// rocrVisibleDevices lists GPU indexes from zero. One GPU is "0".
func rocrVisibleDevices(count int) string {
	if count < 1 {
		return ""
	}
	parts := make([]string, count)
	for i := range parts {
		parts[i] = strconv.Itoa(i)
	}
	return strings.Join(parts, ",")
}

// platformSandboxEnv sets the sandbox id, the signing key, and visible GPUs.
// These win over template and caller env.
func platformSandboxEnv(req e2b.CreateRequest, gpus int) map[string]string {
	env := map[string]string{}
	if req.SandboxID != "" {
		env["E2B_SANDBOX_ID"] = req.SandboxID
	}
	if req.SigningKeyPEM != "" {
		env["HYPERLOOM_SIGNING_KEY_FILE"] = signingKeyFile(req.SandboxID)
	}
	if devices := rocrVisibleDevices(gpus); devices != "" {
		env["ROCR_VISIBLE_DEVICES"] = devices
	}
	return env
}

func sandboxEnv(template []corev1.EnvVar, extra map[string]string) map[string]any {
	env := map[string]any{}
	for _, item := range template {
		if item.Name == "" || item.Name == platformInferenceKey || item.Name == startupEnv || item.Value == "" {
			continue
		}
		env[item.Name] = item.Value
	}
	for key, value := range extra {
		if key == "" || key == platformInferenceKey || key == startupEnv {
			continue
		}
		env[key] = value
	}
	return env
}

// applyTemplateRuntime copies env and workdir/run steps onto the Workload.
// SaFE has no steps field. Env steps become spec.env. Run and workdir steps
// become SANDBOX_STARTUP, which the Sandbox template evals before exec envd.
func applyTemplateRuntime(tmpl *runtimev1alpha1.CodeInterpreterSandboxTemplate, env map[string]any) {
	if tmpl == nil {
		return
	}
	applyTemplateEnvSteps(tmpl, env)
	var steps []string
	for _, step := range tmpl.Steps {
		if len(step.Args) == 0 || step.Args[0] == "" {
			continue
		}
		switch step.Type {
		case "workdir":
			steps = append(steps, "cd "+shellSingleQuote(step.Args[0]))
		case "run":
			steps = append(steps, step.Args[0])
		}
	}
	if script := strings.Join(steps, " && "); script != "" {
		env[startupEnv] = script
	}
}

// applyTemplateEnvSteps copies the env steps of a template onto the Workload env.
func applyTemplateEnvSteps(tmpl *runtimev1alpha1.CodeInterpreterSandboxTemplate, env map[string]any) {
	if tmpl == nil {
		return
	}
	for _, step := range tmpl.Steps {
		if step.Type != "env" || len(step.Args) == 0 {
			continue
		}
		key, value, ok := strings.Cut(step.Args[0], "=")
		if ok && key != "" && key != platformInferenceKey && key != startupEnv {
			env[key] = value
		}
	}
}

// grantTemplate reports whether ci was registered for one grant, whose
// templates the grant service holds to its mount rules; the owner policy's
// templates are an administrator's and are not.
func grantTemplate(ci *runtimev1alpha1.CodeInterpreter) bool {
	id := ci.Labels[grantIDLabel]
	if id == "" {
		id = ci.Annotations[grantIDLabel]
	}
	return id != "" && id != grant.OwnerTemplatesID
}

// readWriteMounts returns the paths of the mounts a create asks for read-write.
func readWriteMounts(mounts []e2b.Mount) []string {
	var out []string
	for _, m := range mounts {
		if m.ReadWrite {
			out = append(out, m.Path)
		}
	}
	return out
}

// templateHostPaths returns host paths SaFE mounts at the same path.
// A Sandbox host path is read-only. Volumes that are not hostPath have no
// Workload field.
func templateHostPaths(tmpl *runtimev1alpha1.CodeInterpreterSandboxTemplate) []any {
	if tmpl == nil {
		return nil
	}
	var out []any
	seen := map[string]struct{}{}
	for _, vol := range tmpl.Volumes {
		if vol.HostPath == nil || vol.HostPath.Path == "" {
			continue
		}
		if _, ok := seen[vol.HostPath.Path]; ok {
			continue
		}
		seen[vol.HostPath.Path] = struct{}{}
		out = append(out, vol.HostPath.Path)
	}
	return out
}

func dnsLabel(value string, max int) bool {
	if value == "" || len(value) > max {
		return false
	}
	for i, r := range value {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
		case r == '-' && i > 0 && i < len(value)-1:
		default:
			return false
		}
	}
	return true
}

func labelValue(value string) bool {
	if value == "" || len(value) > 63 {
		return false
	}
	for i, r := range value {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case (r == '-' || r == '_' || r == '.') && i > 0 && i < len(value)-1:
		default:
			return false
		}
	}
	return true
}
