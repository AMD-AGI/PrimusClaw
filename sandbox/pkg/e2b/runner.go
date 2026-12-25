// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

// Package e2b serves the E2B-compatible sandbox control plane on top of a grant.
package e2b

import (
	"context"
	"errors"
	"time"

	"k8s.io/apimachinery/pkg/types"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
)

// ErrTemplateMissing is returned by a Runner when the CodeInterpreter does not exist.
var ErrTemplateMissing = errors.New("code interpreter template not found")

// ErrCreateRefused is wrapped by a Runner error when the cluster refused the
// sandbox for good, such as an admission webhook that denied its Pod. Waiting
// does not change the answer, so the create fails now with the reason.
var ErrCreateRefused = errors.New("sandbox refused")

// CreateRequest is one sandbox to place in the cluster.
// SandboxID is also the session id.
type CreateRequest struct {
	SandboxID  string
	TemplateID string
	Namespace  string
	Timeout    time.Duration
	UserID     string
	UserName   string
	// Role is the grant role and the Workload display name.
	Role string
	// SessionID is the Claw session copied onto the Workload label.
	SessionID string
	// Workspace is the SaFE workspace the Workload runs in.
	Workspace string
	// GrantID is the SandboxGrant name copied onto the Workload label.
	GrantID string
	// Attestation is the Claw JWT copied onto the Workload annotation.
	Attestation string
	// IdentityAttestation is the identity provider JWT copied onto the Workload annotation.
	IdentityAttestation string
	// OwnerKey marks a sandbox charged to an identity-key owner record, which has no Claw attestation.
	OwnerKey bool
	// SandboxKey marks a create with a sandbox key.
	SandboxKey bool
	// EgressPolicy is the egress policy the sandbox is switched to once the runner
	// placed it and before it is marked running; empty switches nothing.
	EgressPolicy string
	// SubjectKey is the identity key attested for the sandbox owner. An identity-key
	// create uses the caller's key. A grant-key create uses the grant's platform key
	// when the owner is rechecked, and is empty otherwise.
	SubjectKey string
	Env        map[string]string
	// SigningKeyPEM is the PKCS#8 Ed25519 private key written into a sealed sandbox.
	SigningKeyPEM string
	// AvoidNodes are node names the Workload prefers not to run on, space-separated.
	AvoidNodes string
	// Privileged asks SaFE for a privileged sandbox container.
	Privileged bool
	// DockerInPod asks SaFE for a Docker endpoint in the sandbox.
	DockerInPod bool
	// DockerDaemonAllowed marks the Workload for the Docker daemon SaFE runs for
	// Docker in Pod in a workspace without external capacity. It is set when the
	// caller holds the privileged verb on the workspace.
	DockerDaemonAllowed bool
	// Image replaces the template image when set.
	Image string
	// CPU, Memory and EphemeralStorage replace the template quantities when set.
	CPU              string
	Memory           string
	EphemeralStorage string
	// EphemeralStorageLimit is the Workload ephemeral-storage limit; empty sets none.
	EphemeralStorageLimit string
	// GPUs replaces the template GPU count when not nil.
	GPUs *int
	// TemplateUID and TemplateGeneration are the UID and generation of the user
	// template the create was admitted with, or of the template whose size was
	// compared with the max size of the account; the UID is empty for any other
	// template. The sandbox is created only while the template has both.
	TemplateUID        types.UID
	TemplateGeneration int64
	// TemplateSized is set when the template size was compared with the max size
	// of the account. The sandbox pod is then built from that template and not
	// taken from a warm pool, whose pods may be of an earlier generation.
	TemplateSized bool
	// Labels are added to the Workload labels. Platform labels win.
	Labels map[string]string
	// NodeLabels are required node labels merged into the Workload customerLabels.
	NodeLabels map[string]string
	// Priority is the Workload priority. Nil keeps the default.
	Priority *int64
	// Cluster is the resolved multi-pod layout; nil creates one Sandbox pod.
	Cluster *ClusterPlan
	// SSHAuthorizedKey is the authorized_keys line the cluster SSH roles trust.
	SSHAuthorizedKey string
	// Mounts are directories of the workspace mounted into the sandbox at the same path.
	Mounts []Mount
}

// CreateResult is the running sandbox address.
type CreateResult struct {
	SandboxName string
	Namespace   string
	PodIP       string
	PodPort     int
	NodeName    string
	// Cluster is the SaFE cluster id copied from the Workload, when known.
	Cluster string
	// Failure is the failure text of a finished Workload, when known.
	Failure string
	// PreferredNodes are the nodes the sandbox's template prefers,
	// space-separated (including any the create also avoided), or "" when it
	// prefers none.
	PreferredNodes string
	// QueuePosition is the queue position of a pending Workload, 0 when unknown.
	QueuePosition int
	// PendingReason is the status text of a pending Workload, when known.
	PendingReason string
	// WorkloadPhase is the SaFE phase of a pending Workload, when known.
	WorkloadPhase string
	// PendingPods are the pods of a pending Workload as SaFE reports them.
	PendingPods []PendingPod
	// Pods are the pods of the Workload as SaFE reports them.
	Pods []WorkloadPod
	// Deleting is true for a Workload with a deletionTimestamp whose phase is not terminal.
	Deleting bool
	// StartedAt is the start time of the Workload, zero when it reports none.
	StartedAt time.Time
	// TimeoutAt is the time the platform stops the Workload: its start time
	// plus its timeout. Zero when it reports no start time or no timeout.
	TimeoutAt time.Time
	// EndedAt is the end time of a finished Workload, zero when it reports none.
	EndedAt time.Time
}

// WorkloadPod is one pod of a sandbox Workload.
type WorkloadPod struct {
	Name      string `json:"name,omitempty"`
	Phase     string `json:"phase,omitempty"`
	Node      string `json:"node,omitempty"`
	HostIP    string `json:"hostIP,omitempty"`
	PodIP     string `json:"podIP,omitempty"`
	StartTime string `json:"startTime,omitempty"`
	EndTime   string `json:"endTime,omitempty"`
	// Message is the pod failure message.
	Message    string         `json:"message,omitempty"`
	Containers []PodContainer `json:"containers,omitempty"`
}

// PodContainer is one container of a WorkloadPod. ExitCode, Reason and
// Message are those of its last termination, when it has terminated.
type PodContainer struct {
	Name     string `json:"name,omitempty"`
	ExitCode *int32 `json:"exitCode,omitempty"`
	Reason   string `json:"reason,omitempty"`
	Message  string `json:"message,omitempty"`
}

// WorkloadFinishedError is a create whose Workload finished before it ran.
// Pods are the Workload pods at that time.
type WorkloadFinishedError struct {
	Text string
	Pods []WorkloadPod
}

func (e *WorkloadFinishedError) Error() string { return e.Text }

// EndedPodOf is the pod a finished Workload ended with: the failed pod that
// ended last, else the pod that ended last, with the first container that
// exited non-zero, else the first that reports an exit code. Nil when there are no pods.
func EndedPodOf(pods []WorkloadPod) *runtimev1alpha1.EndedPod {
	var pick *WorkloadPod
	for i := range pods {
		p := &pods[i]
		if pick == nil {
			pick = p
			continue
		}
		pickFailed, failed := pick.Phase == "Failed", p.Phase == "Failed"
		if failed != pickFailed {
			if failed {
				pick = p
			}
			continue
		}
		if p.EndTime > pick.EndTime {
			pick = p
		}
	}
	if pick == nil {
		return nil
	}
	out := &runtimev1alpha1.EndedPod{Name: pick.Name, Node: pick.Node, Phase: pick.Phase, Message: pick.Message}
	for _, c := range pick.Containers {
		if c.ExitCode == nil || (out.ExitCode != nil && *c.ExitCode == 0) {
			continue
		}
		code := *c.ExitCode
		out.ExitCode, out.Reason = &code, c.Reason
		if code != 0 {
			break
		}
	}
	return out
}

// PendingPod is one pod of a Workload that is not running yet.
type PendingPod struct {
	Name           string `json:"name,omitempty"`
	Phase          string `json:"phase,omitempty"`
	Node           string `json:"node,omitempty"`
	HostIP         string `json:"hostIP,omitempty"`
	PodIP          string `json:"podIP,omitempty"`
	StartTime      string `json:"startTime,omitempty"`
	ContainerCount int    `json:"containerCount,omitempty"`
}

// Runner creates and deletes sandboxes. It must not inject a platform inference key.
type Runner interface {
	Create(ctx context.Context, req CreateRequest) (CreateResult, error)
	Delete(ctx context.Context, sandboxID string) error
}

// StopReasonManual is the stop reason of a sandbox its caller killed.
const StopReasonManual = "manual"

// StopMarker is implemented by a Runner that records on a sandbox's Workload
// why it is stopped, so the platform states that reason when it removes the pods.
type StopMarker interface {
	MarkStopped(ctx context.Context, sandboxID, reason string) error
}

// Workload phases returned by WorkloadObserver.
const (
	WorkloadRunning  = "running"
	WorkloadPending  = "pending"
	WorkloadFinished = "finished"
	WorkloadMissing  = "missing"
)

// WorkloadObserver reads a sandbox Workload left behind by a restarted control plane.
type WorkloadObserver interface {
	Observe(ctx context.Context, sandboxID string) (CreateResult, string, error)
}

// PlacementConfirmer confirms a sandbox that place just returned when Observe
// reported it missing. The direct backend can miss a warm-pool Sandbox whose
// session annotation is not in the cache yet; a SaFE Workload is already
// authoritative from Observe.
type PlacementConfirmer interface {
	ConfirmPlaced(ctx context.Context, placed CreateResult) (CreateResult, string, error)
}

// Adopter finishes a running sandbox whose create call no longer runs.
// It stores the timeout, counted from the start time of the Workload, and the
// running session record.
type Adopter interface {
	Adopt(ctx context.Context, sandboxID string, result CreateResult, timeout time.Duration) error
}

// SidecarRunner is implemented by a Runner that tells whether the pod of a
// sandbox runs the sidecars of its template.
type SidecarRunner interface {
	RunsSidecars() bool
}

// DeadlineCapper shortens the timeout of the Workload of a sandbox so that it
// ends at until at the latest, and returns the deadline the Workload then has. A
// Workload that ends earlier keeps its timeout, also one that is changed at the
// same moment.
type DeadlineCapper interface {
	CapDeadline(ctx context.Context, sandboxID string, until time.Time) (time.Time, error)
}

// TimeoutRunner updates the stored lifetime of a sandbox.
type TimeoutRunner interface {
	SetTimeout(ctx context.Context, sandboxID string, timeout time.Duration) error
}
