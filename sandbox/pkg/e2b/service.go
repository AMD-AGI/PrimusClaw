// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

// sandboxDiskDefaultMB is the workload's 50Gi ephemeral storage, in MiB.
const sandboxDiskDefaultMB = 50 * 1024

// idempotencyHeaderPattern is the official Idempotency-Key alphabet.
var idempotencyHeaderPattern = regexp.MustCompile(`^[a-z0-9-]+$`)

// applyIdempotencyHeader copies a valid Idempotency-Key onto the metadata key.
// The metadata key remains the stored identity. A header that disagrees with
// it is rejected.
func applyIdempotencyHeader(body *CreateBody, header string) error {
	header = strings.TrimSpace(header)
	if header == "" {
		return nil
	}
	if len(header) > 255 || !idempotencyHeaderPattern.MatchString(header) {
		return grant.Op(http.StatusBadRequest, "invalid_sandbox", "Idempotency-Key must be 1 to 255 characters of a-z, 0-9, or -")
	}
	if body.Metadata == nil {
		body.Metadata = map[string]string{}
	}
	if existing := body.Metadata[idempotencyMetadataKey]; existing != "" && existing != header {
		return grant.Op(http.StatusConflict, "idempotency_request_mismatch", "Idempotency-Key does not match the metadata key")
	}
	body.Metadata[idempotencyMetadataKey] = header
	return nil
}

// Introspector validates an identity provider key.
type Introspector interface {
	Introspect(ctx context.Context, key string) (identity.Token, error)
}

// Service is the E2B control plane. Authorization is the caller's grant key
// or an identity provider key charged to the owner quota record.
type Service struct {
	grants    *grant.Service
	runner    Runner
	namespace string
	identity  Introspector
	// labelKeyPrefixes are the Workload label keys a caller may set.
	labelKeyPrefixes []string
	// placements holds each placement running in this process, by sandbox id.
	placements sync.Map
	// placementRenew is how often the placement of a sandbox of a sandbox key renews its
	// hold and placementLease how long a hold lasts; zero is defaultPlacementRenew and
	// defaultPlacementLease.
	placementRenew, placementLease time.Duration
	// egress switches the egress policy of a running sandbox; nil disables it.
	egress EgressSwitcher
	// egressWait is how long a create waits for its sandbox to confirm its egress policy and
	// egressPoll how often it asks; zero is defaultEgressWait and defaultEgressPoll.
	egressWait, egressPoll time.Duration
	// confirming holds the id of each adopted sandbox whose egress policy this process confirms.
	confirming sync.Map
	// metrics reads the resource samples of a running sandbox; nil answers an empty series.
	metrics MetricsReader
}

// Options configures a Service.
type Options struct {
	Grants    *grant.Service
	Runner    Runner
	Namespace string
	// Identity enables identity provider keys. Nil accepts grant keys only.
	Identity Introspector
	// LabelKeyPrefixes are the Workload label keys a caller may set through
	// label.* metadata: an entry ending in "/" admits every key under it; any
	// other entry admits that key and the keys under entry + "/". Empty refuses
	// every label.* key.
	LabelKeyPrefixes []string
	// Egress switches the egress policy of a running sandbox. Nil answers the
	// network routes with 501.
	Egress EgressSwitcher
	// Metrics reads the resource samples of a running sandbox. Nil answers the
	// metrics route with an empty series.
	Metrics MetricsReader
}

// New returns an E2B control plane.
func New(opt Options) *Service {
	return &Service{grants: opt.Grants, runner: opt.Runner, namespace: opt.Namespace, identity: opt.Identity,
		labelKeyPrefixes: append([]string(nil), opt.LabelKeyPrefixes...), egress: opt.Egress, metrics: opt.Metrics}
}

// grantKeyPrefix marks a key issued by the grant API.
const grantKeyPrefix = "e2b_"

// IsGrantKey reports whether key was issued by the grant API. Such keys are
// resolved in the cluster and are never sent to the identity provider.
func IsGrantKey(key string) bool {
	return strings.HasPrefix(key, grantKeyPrefix)
}

// caller is the grant and role an API key resolves to. groups are the
// identity groups of an identity-key owner. key holds the limits of a sandbox
// key. A create with that key sets userID to the issuing account.
type caller struct {
	grantID string
	role    string
	owner   bool
	userID  string
	groups  []string
	admin   bool
	reader  bool
	token   identity.Token
	key     *runtimev1alpha1.GrantSandboxKey
}

// lookup resolves a grant key, or introspects any other key and returns the owner quota record.
// The owner record is created or updated only when write is set; otherwise a missing
// record leaves grantID empty.
func (s *Service) lookup(ctx context.Context, apiKey string, write bool) (caller, error) {
	if s.identity == nil || IsGrantKey(apiKey) {
		grantID, role, key, err := s.grants.LookupKeyWithLimits(ctx, apiKey)
		return caller{grantID: grantID, role: role, key: key}, err
	}
	if err := s.grants.OwnerReady(); err != nil {
		return caller{}, err
	}
	token, err := s.identity.Introspect(ctx, apiKey)
	if errors.Is(err, identity.ErrInactive) {
		return caller{}, grant.Op(http.StatusUnauthorized, "invalid_key", "key is not active")
	}
	if err != nil {
		return caller{}, grant.Op(http.StatusServiceUnavailable, "identity_unavailable", "identity is temporarily unavailable")
	}
	platformRole, err := s.grants.PlatformRole(ctx, token)
	if err != nil {
		return caller{}, err
	}
	admin := platformRole == identity.RoleSystemAdmin
	var grantID string
	if write {
		grantID, err = s.grants.EnsureOwner(ctx, token.Subject, token.Email, admin)
	} else {
		grantID, err = s.grants.OwnerRecord(ctx, token.Subject)
	}
	if err != nil {
		return caller{}, err
	}
	return caller{
		grantID: grantID,
		role:    s.grants.OwnerRole(),
		owner:   true,
		userID:  token.Subject,
		groups:  token.Groups,
		admin:   admin,
		reader:  admin || platformRole == identity.RoleSystemAdminReadonly,
		token:   token,
	}, nil
}

// CreateBody is POST /sandboxes.
type CreateBody struct {
	TemplateID string            `json:"templateID"`
	Timeout    int64             `json:"timeout"`
	Metadata   map[string]string `json:"metadata"`
	EnvVars    map[string]string `json:"envVars"`
	// Image replaces the template image when the template overrides allow it.
	Image string `json:"image,omitempty"`
	// Resources replace the template resources when the template overrides allow them.
	Resources *CreateResources `json:"resources,omitempty"`
	// Topology changes the roles of a cluster template within its bounds.
	Topology *CreateTopology `json:"topology,omitempty"`
	// Privileged requests a privileged sandbox, as metadata agent-sandbox.io/privileged "true" does.
	Privileged bool `json:"privileged"`
	// Mounts are directories of the workspace mounted into the sandbox, as metadata agent-sandbox.io/mounts lists them.
	Mounts CreateMounts `json:"mounts,omitempty"`
	// DockerInPod requests a Docker endpoint in the sandbox, as metadata agent-sandbox.io/docker-in-pod "true" does.
	DockerInPod bool `json:"dockerInPod"`
}

// wantsPrivileged reports whether the create body requests a privileged sandbox.
func (b CreateBody) wantsPrivileged() bool {
	return b.Privileged || b.Metadata[privilegedMetadata] == "true"
}

// wantsDockerInPod reports whether the create body requests a Docker endpoint in the sandbox.
func (b CreateBody) wantsDockerInPod() bool {
	return b.DockerInPod || b.Metadata[dockerInPodMetadata] == "true"
}

// checkPrivileged rejects a privileged sandbox for a grant key, and for an
// identity key whose subject may not run one in workspace.
func (s *Service) checkPrivileged(ctx context.Context, who caller, workspace string) error {
	if !who.owner {
		return grant.Op(http.StatusForbidden, "privileged_not_allowed", "a grant key may not request a privileged sandbox; use a SaFE API key")
	}
	return s.grants.CheckPrivileged(ctx, who.token, workspace)
}

// CreateResources are the resources a create asks for instead of the template's.
// Empty fields keep the template value.
type CreateResources struct {
	CPU              string `json:"cpu,omitempty"`
	Memory           string `json:"memory,omitempty"`
	GPU              string `json:"gpu,omitempty"`
	EphemeralStorage string `json:"ephemeralStorage,omitempty"`
	// EphemeralStorageLimit is an ephemeral-storage limit above EphemeralStorage;
	// it requires EphemeralStorage in the same create.
	EphemeralStorageLimit string `json:"ephemeralStorageLimit,omitempty"`
}

// SandboxResponse is the E2B sandbox body.
type SandboxResponse struct {
	TemplateID      string            `json:"templateID"`
	Alias           string            `json:"alias,omitempty"`
	SandboxID       string            `json:"sandboxID"`
	ClientID        string            `json:"clientID,omitempty"`
	EnvdVersion     string            `json:"envdVersion,omitempty"`
	EnvdAccessToken string            `json:"envdAccessToken,omitempty"`
	Domain          string            `json:"domain,omitempty"`
	StartedAt       string            `json:"startedAt,omitempty"`
	EndAt           string            `json:"endAt,omitempty"`
	CPUCount        int               `json:"cpuCount"`
	MemoryMB        int               `json:"memoryMB"`
	DiskSizeMB      int               `json:"diskSizeMB"`
	State           string            `json:"state,omitempty"`
	Metadata        map[string]string `json:"metadata,omitempty"`
	// TimeoutAt is the time the sandbox timeout ends, for a sandbox that has run.
	TimeoutAt string `json:"timeoutAt,omitempty"`
	// QueuePosition is the queue position of a pending async sandbox, when known.
	QueuePosition int `json:"queuePosition,omitempty"`
	// PendingReason is the last status text of a pending async sandbox, when known.
	PendingReason string `json:"pendingReason,omitempty"`
	// WorkloadPhase is the SaFE Workload phase of a pending or running sandbox, when known.
	WorkloadPhase string `json:"workloadPhase,omitempty"`
	// PendingPods are the Workload pods of a pending async sandbox.
	PendingPods []PendingPod `json:"pendingPods,omitempty"`
	// Pods are the Workload pods of a pending or running sandbox.
	Pods []WorkloadPod `json:"pods,omitempty"`
	// EndReason is the end reason of an ended async sandbox.
	EndReason string `json:"endReason,omitempty"`
	// EndPod is the pod an ended async sandbox ended with, when known.
	EndPod *runtimev1alpha1.EndedPod `json:"endPod,omitempty"`
	// SSHPrivateKey is the OpenSSH key of a cluster sandbox, returned only by a
	// create and by a replay of its Idempotency-Key.
	SSHPrivateKey string `json:"sshPrivateKey,omitempty"`
	// Cluster lists the pods of a running cluster sandbox.
	Cluster *ClusterInfo `json:"cluster,omitempty"`
}

// SandboxDetail is the body of GET /sandboxes/{id} (SandboxDetail) and of each
// item of the lists (ListedSandbox). Since E2B Python SDK 2.67.0 those two
// schemas require pausedRetentionSeconds and expiresAt, both nullable, and the
// generated models read them with no default: a body without either key raises
// KeyError in the client. The create and connect body (Sandbox) has neither.
//
// pausedRetentionSeconds is how long a sandbox may stay paused and unused before
// it is deleted, and expiresAt is when a paused sandbox will be deleted (null
// while it runs and when it has no retention). It is not the sandbox's end time:
// endAt is. Nothing here pauses a sandbox, only a running one is read or listed,
// and no retention exists, so both are always null, which is what the schema
// says for no retention. Return a value only when a pause and a retention exist.
type SandboxDetail struct {
	SandboxResponse
	PausedRetentionSeconds *int64  `json:"pausedRetentionSeconds"`
	ExpiresAt              *string `json:"expiresAt"`
}

// ListResponse is GET /v2/sandboxes.
type ListResponse struct {
	Sandboxes []SandboxDetail `json:"sandboxes"`
	NextToken string          `json:"nextToken,omitempty"`
}

// grantWorkspace is the workspace a grant-key sandbox runs in: the one its
// template names, else the grant's first. A template workspace the grant does
// not list is refused: the attestation and the membership check covered only
// the listed ones.
func grantWorkspace(names []string, templateWorkspace string) (string, error) {
	if templateWorkspace != "" {
		if !contains(names, templateWorkspace) {
			return "", grant.Op(http.StatusForbidden, "workspace_not_allowed", "template workspace "+templateWorkspace+" is not listed on the grant")
		}
		return templateWorkspace, nil
	}
	if len(names) == 0 || names[0] == "" {
		return "", grant.Op(http.StatusBadRequest, "invalid_grant", "workspace is required")
	}
	return names[0], nil
}

// resolveUserTemplate returns the user template id when an identity key may
// use it: its creator, any caller of a public template, or a system-admin.
// A template the caller may not use is reported as not found. The template
// carries the overrides its spec sets.
func (s *Service) resolveUserTemplate(ctx context.Context, who caller, id string) (resolvedTemplate, error) {
	ut, err := s.grants.UserTemplate(ctx, id)
	if err != nil {
		return resolvedTemplate{}, err
	}
	if !ut.Public && !who.admin && (who.userID == "" || ut.UserID != who.userID) {
		return resolvedTemplate{}, grant.TemplateNotFound(id)
	}
	return resolvedTemplate{
		ID:            ut.Name,
		Alias:         ut.Name,
		GPUs:          ut.GPUs,
		Pending:       defaultPendingWait,
		Workspace:     ut.Workspace,
		User:          true,
		UID:           ut.UID,
		Generation:    ut.Generation,
		StorageOff:    ut.StorageOff,
		HostPaths:     ut.HostPaths,
		MountPaths:    ut.MountPaths,
		Overrides:     ut.Overrides,
		EgressControl: ut.EgressControl,
	}, nil
}

// createTarget resolves the template of a create and the workspace it runs in.
// An identity key falls back to a user template, which runs in its own
// workspace and accepts env vars only from a system-admin. A grant key uses
// only the templates of its grant: any other name is 403 template_not_allowed.
// A sandbox key is resolved by keyTarget.
func (s *Service) createTarget(ctx context.Context, who caller, snap grant.Snapshot, body CreateBody) (resolvedTemplate, string, error) {
	if who.key != nil {
		return s.keyTarget(ctx, who, snap, body)
	}
	tpl, err := resolveTemplate(snap, who.role, body.TemplateID)
	switch {
	case who.owner && grant.IsReason(err, "template_not_found"):
		tpl, err = s.resolveUserTemplate(ctx, who, body.TemplateID)
	case who.owner && grant.IsReason(err, "template_not_allowed"):
		if user, userErr := s.resolveUserTemplate(ctx, who, body.TemplateID); userErr == nil {
			tpl, err = user, nil
		}
	case !who.owner && grant.IsReason(err, "template_not_found"):
		err = grant.Op(http.StatusForbidden, "template_not_allowed", body.TemplateID+" is not a template of role "+who.role)
	}
	if err != nil {
		return resolvedTemplate{}, "", err
	}
	if !(tpl.User && who.admin) {
		if err := checkEnv(tpl.AcceptedEnvs, body.EnvVars); err != nil {
			return resolvedTemplate{}, "", err
		}
	}
	if !who.owner {
		workspace, err := grantWorkspace(snap.Workspaces, tpl.Workspace)
		return tpl, workspace, err
	}
	requested := body.Metadata[workspaceMetadata]
	if tpl.User {
		if requested != "" && requested != tpl.Workspace {
			return resolvedTemplate{}, "", grant.Op(http.StatusBadRequest, "workspace_mismatch", "template "+tpl.ID+" runs in workspace "+tpl.Workspace)
		}
		requested = tpl.Workspace
	}
	workspace, err := s.grants.OwnerWorkspace(ctx, who.token, requested)
	return tpl, workspace, err
}

// Create starts a sandbox, or replays an idempotency key.
// The access token is returned on this call and on connect, then only as a hash.
func (s *Service) Create(ctx context.Context, apiKey string, body CreateBody) (SandboxResponse, int, error) {
	who, err := s.lookup(ctx, apiKey, true)
	if err != nil {
		return SandboxResponse{}, 0, err
	}
	grantID, role := who.grantID, who.role
	snap, err := s.grants.Snapshot(ctx, grantID)
	if err != nil {
		return SandboxResponse{}, 0, err
	}
	if err := checkCallerMetadata(body.Metadata); err != nil {
		return SandboxResponse{}, 0, err
	}
	// A create takes the limits of the spec only: a record without them is no sandbox key here.
	// The egress policy is the one lookup read, which the record also keeps outside the spec.
	limits := who.key
	who.key = snap.SandboxKey
	if who.key != nil {
		who.userID = snap.UserID
		if limits != nil {
			who.key.EgressPolicy = limits.EgressPolicy
		}
	}
	plan, err := s.admitCreate(ctx, who, snap, apiKey, body)
	if err != nil {
		return SandboxResponse{}, 0, err
	}
	sandboxID, err := newSandboxID()
	if err != nil {
		return SandboxResponse{}, 0, grant.Op(http.StatusInternalServerError, "sandbox_create_failed", "id")
	}
	token, hash, err := newAccessToken()
	if err != nil {
		return SandboxResponse{}, 0, grant.Op(http.StatusInternalServerError, "sandbox_create_failed", "token")
	}
	keys, err := s.createKeys(sandboxID, plan, body.Metadata)
	if err != nil {
		return SandboxResponse{}, 0, err
	}
	tpl := plan.tpl
	digest := requestDigest(body, plan.extras)
	ref, err := s.grants.BeginSandbox(ctx, grant.BeginRequest{
		GrantID:           grantID,
		Role:              role,
		SandboxID:         sandboxID,
		Alias:             tpl.Alias,
		TemplateID:        tpl.ID,
		Namespace:         s.namespace,
		Workspace:         plan.workspace,
		GPUs:              plan.gpus,
		Resources:         plan.overrides.resources(),
		TimeoutSec:        plan.timeoutSec,
		PendingTimeoutSec: int64(plan.pending / time.Second),
		IdempotencyKey:    keys.metadata[idempotencyMetadataKey],
		RequestDigest:     digest,
		AccessTokenHash:   hash,
		Metadata:          keys.metadata,
		Sealed:            tpl.Sealed,
		Inputs:            tpl.Inputs,
		Outputs:           tpl.Outputs,
		UserTemplate:      tpl.User,
		Account:           plan.account,
	})
	var replay *grant.Replay
	if errors.As(err, &replay) {
		if ref.TemplateID != tpl.ID || (body.Timeout > 0 && ref.TimeoutSec != plan.timeoutSec) ||
			(ref.RequestDigest != "" && ref.RequestDigest != digest && ref.RequestDigest != writtenRequestDigest(body, plan.extras)) {
			return SandboxResponse{}, 0, grant.Op(http.StatusConflict, "idempotency_request_mismatch", ref.ID)
		}
		return s.replay(ctx, grantID, ref)
	}
	if err != nil {
		if denied(err) {
			s.grants.AuditDenied(ctx, grantID, sandboxID, err)
		}
		return SandboxResponse{}, 0, err
	}
	req := plan.request(s.namespace, sandboxID, role, who, snap, body.EnvVars, keys)
	avoidRaw := keys.metadata[avoidNodesMetadata]
	if plan.extras.async {
		s.startAsync(ctx, grantID, sandboxID, plan.pending, req, avoidRaw)
		resp := createdResponse(ref, token)
		resp.State = runtimev1alpha1.SandboxPending
		resp.Metadata = visibleMetadata(ref.Metadata)
		resp.SSHPrivateKey = keys.sshPrivateKey
		return resp, http.StatusAccepted, nil
	}
	result, err := s.startWaited(ctx, grantID, sandboxID, plan.pending, req, avoidRaw)
	if err != nil {
		return SandboxResponse{}, 0, err
	}
	ref.State = runtimev1alpha1.SandboxRunning
	ref.SandboxName = result.SandboxName
	resp := createdResponse(ref, token)
	resp.SSHPrivateKey = keys.sshPrivateKey
	return resp, http.StatusCreated, nil
}

// createPlan is an admitted create: the template, workspace and every value
// the Workload and the grant charge are built from.
type createPlan struct {
	tpl        resolvedTemplate
	workspace  string
	privileged bool
	mounts     []Mount
	// docker is the create's request for a Docker endpoint; dockerAuth is true
	// when the caller holds the privileged verb the Docker daemon takes.
	docker     bool
	dockerAuth bool
	// egress is the egress policy applied before the sandbox runs; empty applies none.
	egress     string
	cluster    *ClusterPlan
	overrides  overrideValues
	extras     workloadExtras
	gpus       int32
	pending    time.Duration
	subjectKey string
	timeoutSec int64
	// account is the usage and quota the create is also charged against; nil
	// where no account has a quota and for an account without a count limit.
	account *grant.AccountUsage
	// maxPriority is the max priority the account has in the workspace; nil sets none.
	maxPriority *int64
	// sized is set when checkSize compared the template size with a max size.
	sized bool
}

// statedPriority is the create metadata priority when applied, lowered to the
// template priority (else defaultWorkloadPriority), or else the template
// priority; nil when neither states one.
func (p createPlan) statedPriority() *int64 {
	priority := p.tpl.Priority
	if p.extras.priority != nil {
		limit := defaultWorkloadPriority
		if priority != nil {
			limit = *priority
		}
		asked := min(*p.extras.priority, limit)
		priority = &asked
	}
	return priority
}

// checkPriority refuses with 403 priority_not_allowed a stated priority above maxPriority.
func (p createPlan) checkPriority() error {
	stated := p.statedPriority()
	if p.maxPriority == nil || stated == nil || *stated <= *p.maxPriority {
		return nil
	}
	return grant.Op(http.StatusForbidden, "priority_not_allowed",
		"priority "+strconv.FormatInt(*stated, 10)+" exceeds the account max "+strconv.FormatInt(*p.maxPriority, 10))
}

// workloadPriority is statedPriority; a create that states none takes
// maxPriority when that is below defaultWorkloadPriority. nil keeps the
// Workload default.
func (p createPlan) workloadPriority() *int64 {
	priority := p.statedPriority()
	if priority != nil || p.maxPriority == nil || *p.maxPriority >= defaultWorkloadPriority {
		return priority
	}
	ceiling := *p.maxPriority
	return &ceiling
}

// createKeys are the metadata a sandbox is recorded with and the keys made for it.
type createKeys struct {
	metadata      map[string]string
	signingKeyPEM string
	sshPrivateKey string
	sshAuthorized string
}

// admitCreate validates a create body against the grant snapshot and the
// template, in the order the checks are reported. A refusal is audited, except
// a negative timeout, which is a malformed body.
func (s *Service) admitCreate(ctx context.Context, who caller, snap grant.Snapshot, apiKey string, body CreateBody) (createPlan, error) {
	grantID := who.grantID
	deny := func(err error) (createPlan, error) {
		s.grants.AuditDenied(ctx, grantID, "", err)
		return createPlan{}, err
	}
	var plan createPlan
	var err error
	if plan.tpl, plan.workspace, err = s.createTarget(ctx, who, snap, body); err != nil {
		return deny(err)
	}
	if who.key != nil {
		plan.egress = who.key.EgressPolicy
	}
	plan.extras = sealedExtras(plan.tpl, parseWorkloadExtras(body.Metadata, s.labelKeyPrefixes, who.owner))
	plan.privileged = body.wantsPrivileged()
	if plan.privileged {
		if err := s.checkPrivileged(ctx, who, plan.workspace); err != nil {
			return deny(err)
		}
	}
	if plan.mounts, err = createMounts(body); err != nil {
		return deny(err)
	}
	if len(plan.mounts) > 0 {
		if err := checkMounts(who, plan.tpl, plan.mounts); err != nil {
			return deny(err)
		}
	}
	plan.docker = body.wantsDockerInPod()
	if plan.docker && who.key != nil {
		return deny(grant.Op(http.StatusForbidden, "docker_in_pod_not_allowed", "a sandbox key may not request Docker in Pod"))
	}
	if body.Image, body.Resources, err = createOverrides(body); err != nil {
		return deny(err)
	}
	if plan.cluster, err = planCluster(plan.tpl, body); err != nil {
		return deny(err)
	}
	checked := body
	if plan.cluster != nil {
		checked.Resources = nil
	}
	if plan.overrides, err = checkOverrides(plan.tpl, checked); err != nil {
		return deny(err)
	}
	plan.gpus = plan.tpl.GPUs
	if plan.overrides.gpus != nil {
		plan.gpus = int32(*plan.overrides.gpus)
	}
	if plan.cluster != nil {
		plan.gpus = plan.cluster.TotalGPUs()
	}
	if plan.pending, err = pendingWait(plan.tpl.Pending, body.Metadata[pendingTimeoutMetadata]); err != nil {
		return deny(err)
	}
	// A grant key is not an identity subject. It is replaced only when the owner is rechecked.
	// A sandbox key always rechecks the account that issued it and creates as that account.
	// Every create is held to the quota its account has in the workspace of the sandbox: a
	// grant key to that of the grant owner.
	accountID, accountAdmin, held := who.userID, who.admin, who.owner || who.key != nil
	switch {
	case who.owner:
		plan.subjectKey = apiKey
	case who.key != nil:
		if plan.subjectKey, accountAdmin, err = s.grants.CheckSandboxKeyOwner(ctx, grantID, plan.workspace); err != nil {
			return deny(err)
		}
	case s.grants.ChecksGrantOwner():
		if plan.subjectKey, accountAdmin, err = s.grants.CheckGrantOwner(ctx, grantID, plan.workspace); err != nil {
			return deny(err)
		}
		accountID, held = snap.UserID, s.grants.OwnerReady() == nil
	default:
		if accountID, accountAdmin, held, err = s.grants.GrantAccount(ctx, grantID); err != nil {
			return deny(err)
		}
	}
	// A key is held to the cap recorded on it and to the cap of its account.
	maxSec := snap.MaxSandboxSeconds
	if held {
		if plan.account, err = s.grants.AccountUsage(ctx, accountID, accountAdmin, plan.workspace, grantID); err != nil {
			return deny(err)
		}
		quota, _ := s.grants.AccountQuota(accountID, accountAdmin, plan.workspace)
		maxSec = tighterCap(maxSec, quota.MaxSandboxSeconds)
		plan.maxPriority = quota.MaxPriority
		if err := plan.checkPriority(); err != nil {
			return deny(err)
		}
		if err := s.checkSize(ctx, &plan, quota); err != nil {
			return deny(err)
		}
	}
	if snap.SessionID == "" {
		return deny(grant.Op(http.StatusBadRequest, "invalid_grant", "session is required"))
	}
	// A create without a timeout, or with one above the max lifetime of its
	// caller, runs for that max lifetime. Without a timeout and a limit it runs
	// for the built-in max lifetime of the role.
	plan.timeoutSec = body.Timeout
	if plan.timeoutSec == 0 {
		plan.timeoutSec = maxSec
		if maxSec <= 0 {
			plan.timeoutSec = grant.BuiltInLifetime(accountAdmin)
		}
	}
	if plan.timeoutSec < 0 {
		return createPlan{}, grant.Op(http.StatusBadRequest, "invalid_sandbox", "timeout must be >= 0")
	}
	if maxSec > 0 {
		plan.timeoutSec = min(plan.timeoutSec, maxSec)
	}
	// Docker in Pod needs no permission where the workspace has external capacity.
	// Elsewhere SaFE runs a Docker daemon for it, which takes the privileged verb:
	// the Workload is marked when the caller holds it, and SaFE admission decides.
	if plan.docker && who.owner {
		if plan.dockerAuth, err = s.grants.HoldsPrivileged(ctx, who.token, plan.workspace); err != nil {
			return deny(err)
		}
	}
	return plan, nil
}

// checkSize holds every pod of the create to the max size quota sets: each role
// of a cluster, else the template size with the resources of the create in
// place of the template's, and with the sidecars of the template where the
// runner runs them. Each container is also compared on its own, so that one
// without a cpu or a memory the quota has a max for is refused whatever the
// others set. Ephemeral storage is the limit the pod is given. The plan
// is marked as sized when the template size was read, and takes the UID and
// generation of that template. A create admitted with another version of a
// user template than the one that was read is 422 sandbox_refused.
func (s *Service) checkSize(ctx context.Context, plan *createPlan, quota grant.OwnerQuota) error {
	if !quota.LimitsSize() {
		return nil
	}
	if plan.cluster != nil {
		for _, role := range plan.cluster.Roles {
			if err := quota.CheckSize(sizeOf(corev1.ResourceList{}, role.CPU, role.Memory, role.EphemeralStorage)); err != nil {
				return err
			}
		}
		return nil
	}
	size, err := s.grants.TemplateSize(ctx, plan.tpl.ID)
	if err != nil {
		return err
	}
	if plan.tpl.User && (plan.tpl.UID != size.UID || plan.tpl.Generation != size.Generation) {
		return grant.Op(http.StatusUnprocessableEntity, "sandbox_refused",
			"template "+plan.tpl.ID+" changed while the create was admitted; repeat the request")
	}
	plan.sized = true
	plan.tpl.UID, plan.tpl.Generation = size.UID, size.Generation
	if _, ok := size.Sandbox[corev1.ResourceEphemeralStorage]; !ok {
		size.Sandbox[corev1.ResourceEphemeralStorage] = *resource.NewQuantity(sandboxDiskDefaultMB<<20, resource.BinarySI)
	}
	storage := plan.overrides.ephemeralStorageLimit
	if storage == "" {
		storage = plan.overrides.ephemeralStorage
	}
	pod := sizeOf(size.Sandbox, plan.overrides.cpu, plan.overrides.memory, storage)
	if err := quota.CheckSize(pod); err != nil {
		return err
	}
	if runner, ok := s.runner.(SidecarRunner); !ok || !runner.RunsSidecars() {
		return nil
	}
	for _, sidecar := range size.Sidecars {
		var refused *grant.OpError
		if errors.As(quota.CheckSize(sidecar.Size), &refused) {
			return grant.Op(refused.Status, refused.Reason, "sidecar "+sidecar.Name+": "+refused.Detail)
		}
		grant.AddResources(pod, sidecar.Size)
	}
	return quota.CheckSize(pod)
}

// sizeOf returns base with each of cpu, memory and storage that is a quantity set in it.
func sizeOf(base corev1.ResourceList, cpu, memory, storage string) corev1.ResourceList {
	for name, raw := range map[corev1.ResourceName]string{
		corev1.ResourceCPU: cpu, corev1.ResourceMemory: memory, corev1.ResourceEphemeralStorage: storage,
	} {
		if q, err := resource.ParseQuantity(raw); raw != "" && err == nil {
			base[name] = q
		}
	}
	return base
}

// createKeys copies the caller metadata and adds the mounts and the egress policy of the create,
// the signing key of a sealed template and the cluster kind and sealed SSH key of a cluster.
func (s *Service) createKeys(sandboxID string, plan createPlan, callerMetadata map[string]string) (createKeys, error) {
	out := createKeys{metadata: make(map[string]string, len(callerMetadata)+1)}
	for key, value := range callerMetadata {
		out.metadata[key] = value
	}
	if len(plan.mounts) > 0 {
		out.metadata[mountsMetadata] = formatMounts(plan.mounts)
	}
	if plan.egress != "" {
		out.metadata[grant.EgressMetadataKey] = plan.egress
	}
	if plan.tpl.Sealed {
		publicKey, key, err := newSigningIdentity()
		if err != nil {
			return createKeys{}, grant.Op(http.StatusInternalServerError, "sandbox_create_failed", "signing key")
		}
		out.metadata[signingPublicKeyMetadata] = publicKey
		out.signingKeyPEM = key
	}
	if plan.cluster == nil {
		return out, nil
	}
	out.metadata[clusterKindMetadata] = plan.cluster.Kind
	if !plan.cluster.UsesSSH() {
		return out, nil
	}
	key, line, err := newSSHKeypair(sandboxID)
	if err != nil {
		return createKeys{}, grant.Op(http.StatusInternalServerError, "sandbox_create_failed", "ssh key")
	}
	sealed, err := s.grants.SealSecret(key)
	if err != nil {
		return createKeys{}, err
	}
	out.metadata[sshKeyMetadata] = sealed
	out.sshPrivateKey, out.sshAuthorized = key, line
	return out, nil
}

// request is the runner request of an admitted create. A create on a user
// template, and one whose template size was checked, carries the UID and
// generation of the template it was admitted with.
func (p createPlan) request(namespace, sandboxID, role string, who caller, snap grant.Snapshot, env map[string]string, keys createKeys) CreateRequest {
	return CreateRequest{
		SandboxID:             sandboxID,
		TemplateID:            p.tpl.ID,
		Namespace:             namespace,
		Timeout:               time.Duration(p.timeoutSec) * time.Second,
		UserID:                snap.UserID,
		UserName:              snap.UserName,
		Role:                  role,
		SessionID:             snap.SessionID,
		Workspace:             p.workspace,
		GrantID:               snap.GrantID,
		Attestation:           snap.Attestation,
		OwnerKey:              who.owner || who.key != nil,
		SandboxKey:            who.key != nil,
		EgressPolicy:          p.egress,
		SubjectKey:            p.subjectKey,
		Env:                   env,
		SigningKeyPEM:         keys.signingKeyPEM,
		AvoidNodes:            excludedNodesLabel(keys.metadata[avoidNodesMetadata]),
		Image:                 p.overrides.image,
		CPU:                   p.overrides.cpu,
		Memory:                p.overrides.memory,
		EphemeralStorage:      p.overrides.ephemeralStorage,
		EphemeralStorageLimit: p.overrides.ephemeralStorageLimit,
		GPUs:                  p.overrides.gpus,
		TemplateUID:           p.tpl.UID,
		TemplateGeneration:    p.tpl.Generation,
		TemplateSized:         p.sized,
		Labels:                p.extras.labels,
		NodeLabels:            p.extras.nodeLabels,
		Priority:              p.workloadPriority(),
		Cluster:               p.cluster,
		SSHAuthorizedKey:      keys.sshAuthorized,
		Privileged:            p.privileged,
		Mounts:                p.mounts,
		DockerInPod:           p.docker,
		DockerDaemonAllowed:   p.dockerAuth,
	}
}

// sshKey opens the sealed SSH private key of a cluster sandbox, "" when it has none.
func (s *Service) sshKey(ref runtimev1alpha1.GrantSandboxRef) (string, error) {
	sealed := ref.Metadata[sshKeyMetadata]
	if sealed == "" {
		return "", nil
	}
	return s.grants.OpenSecret(sealed)
}

// start places a charged sandbox and marks it running, with the start time and
// the deadline its Workload reports (see endWithKey). avoidRaw is the
// avoid-nodes metadata of the create. A failure ends the sandbox with its cause, and so does a
// Workload that is finished, not found or past its deadline once it is placed.
// Cancelling ctx cancels the placement.
func (s *Service) start(ctx context.Context, grantID, sandboxID string, pending time.Duration, req CreateRequest, avoidRaw string) (CreateResult, error) {
	result, err := s.place(ctx, grantID, sandboxID, pending, req)
	if err != nil {
		return CreateResult{}, err
	}
	running := grant.RunningUpdate{
		SandboxName: result.SandboxName,
		Namespace:   result.Namespace,
		NodeName:    result.NodeName,
		Cluster:     result.Cluster,
	}
	running.Metadata = placementMetadata(result, avoidRaw)
	seen := s.observeWorkload(ctx, sandboxID)
	if seen.phase == WorkloadMissing {
		seen = s.confirmPlaced(ctx, result, seen)
	}
	if seen.ended() || seen.pastDeadline(time.Now()) {
		failed := grant.Op(http.StatusInternalServerError, "sandbox_create_failed", endedText(seen))
		_ = s.grants.FailSandboxPod(context.WithoutCancel(ctx), grantID, sandboxID, failed.Error(), EndedPodOf(seen.result.Pods))
		_ = s.runner.Delete(context.WithoutCancel(ctx), sandboxID)
		if req.SandboxKey {
			_ = s.grants.ReleasePlacement(context.WithoutCancel(ctx), grantID, sandboxID)
		}
		return CreateResult{}, failed
	}
	running.RunningAt, running.TimeoutAt = seen.result.StartedAt, seen.result.TimeoutAt
	if req.SandboxKey {
		running.TimeoutAt = s.endWithKey(ctx, grantID, sandboxID, running.TimeoutAt)
	}
	if err := s.grants.MarkRunning(context.WithoutCancel(ctx), grantID, sandboxID, running); err != nil {
		_ = s.runner.Delete(context.WithoutCancel(ctx), sandboxID)
		_ = s.grants.EndSandbox(context.WithoutCancel(ctx), grantID, sandboxID, "create_failed")
		if req.SandboxKey {
			_ = s.grants.ReleasePlacement(context.WithoutCancel(ctx), grantID, sandboxID)
		}
		return CreateResult{}, err
	}
	return result, nil
}

const (
	// defaultPlacementRenew is how often the placement of a sandbox of a sandbox key
	// renews its hold (grant.HoldPlacement).
	defaultPlacementRenew = 10 * time.Second
	// defaultPlacementLease is how long a hold lasts from its last renewal.
	defaultPlacementLease = 30 * time.Second
)

// placementTimes returns how often a placement renews its hold and how long a hold lasts.
func (s *Service) placementTimes() (renew, lease time.Duration) {
	renew, lease = s.placementRenew, s.placementLease
	if renew <= 0 {
		renew = defaultPlacementRenew
	}
	if lease <= 0 {
		lease = defaultPlacementLease
	}
	return renew, lease
}

// keepPlacement renews the hold of the placement of sandboxID on the record grantID
// until ctx ends. It calls cancel once the hold is refused, because the key is
// revoked or expired or the sandbox is ended, and once a renewal failed with one
// renewal interval of the hold left. The returned stop ends the renewals, waits
// for them and returns the error keepPlacement called cancel for, or nil.
func (s *Service) keepPlacement(ctx context.Context, cancel context.CancelFunc, grantID, sandboxID string) (stop func() error) {
	renew, lease := s.placementTimes()
	ctx, end := context.WithCancel(ctx)
	done := make(chan struct{})
	var lost error
	go func() {
		defer close(done)
		ticker := time.NewTicker(renew)
		defer ticker.Stop()
		renewed := time.Now()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
			attempt, release := context.WithTimeout(ctx, renew)
			err := s.grants.HoldPlacement(attempt, grantID, sandboxID, lease)
			release()
			if err == nil {
				renewed = time.Now()
				continue
			}
			if ctx.Err() != nil {
				return
			}
			var refused *grant.OpError
			if (errors.As(err, &refused) && refused.Status < http.StatusInternalServerError) || time.Since(renewed) >= lease-renew {
				lost = err
				cancel()
				return
			}
		}
	}()
	return func() error {
		end()
		<-done
		return lost
	}
}

// placement is a placement of a sandbox of the record grantID: cancel stops it
// and done is closed once it returned. waited is true while a create waits for it.
type placement struct {
	grantID string
	waited  bool
	cancel  context.CancelFunc
	done    chan struct{}
}

// startWaited runs start for a create that waits for its sandbox, on a context
// detached from the request. A revoke of the sandbox key grantID cancels it
// through placements while it runs.
func (s *Service) startWaited(ctx context.Context, grantID, sandboxID string, pending time.Duration, req CreateRequest, avoidRaw string) (CreateResult, error) {
	runCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	p := placement{grantID: grantID, waited: true, cancel: cancel, done: make(chan struct{})}
	s.placements.Store(sandboxID, p)
	defer close(p.done)
	defer cancel()
	defer s.placements.Delete(sandboxID)
	return s.start(runCtx, grantID, sandboxID, pending, req, avoidRaw)
}

// startAsync runs start in the background on a context detached from the
// request. Kill, and a revoke of the sandbox key grantID, cancel it through
// placements while it runs.
func (s *Service) startAsync(ctx context.Context, grantID, sandboxID string, pending time.Duration, req CreateRequest, avoidRaw string) {
	runCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	p := placement{grantID: grantID, cancel: cancel, done: make(chan struct{})}
	s.placements.Store(sandboxID, p)
	go func() {
		defer close(p.done)
		defer cancel()
		defer s.placements.Delete(sandboxID)
		_, _ = s.start(runCtx, grantID, sandboxID, pending, req, avoidRaw)
	}()
}

// place waits up to pending for the runner to start the sandbox.
// Cancelling ctx cancels the placement; the grant record is still updated.
// At the deadline a sandbox that is not running yet is ended as
// pending_timeout before the runner is cancelled. A sandbox of a sandbox key
// is placed only while its key is usable and the sandbox is not ended: the
// placement holds the sandbox record (grant.HoldPlacement) before the runner
// starts, within one renewal interval, and renews the hold while the runner
// works (keepPlacement). A placement that could not take the hold fails. A
// placement that fails releases the hold once the runner returned; one that
// keepPlacement cancelled deletes its Workload first and, unless it is past
// its deadline, fails with the error of keepPlacement. A placement that
// succeeds leaves the hold to MarkRunning. A sandbox with an egress policy is
// placed once it confirmed the policy, within pending; one that does not is
// ended and deleted.
func (s *Service) place(ctx context.Context, grantID, sandboxID string, pending time.Duration, req CreateRequest) (result CreateResult, err error) {
	if s.runner == nil {
		_ = s.grants.EndSandbox(context.WithoutCancel(ctx), grantID, sandboxID, "create_failed")
		return CreateResult{}, grant.Op(http.StatusServiceUnavailable, "sandbox_unavailable", "runner is not configured")
	}
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	timedOut := false
	if req.SandboxKey {
		renew, lease := s.placementTimes()
		attempt, release := context.WithTimeout(ctx, renew)
		held := s.grants.HoldPlacement(attempt, grantID, sandboxID, lease)
		release()
		if held != nil {
			_ = s.grants.EndSandbox(context.WithoutCancel(ctx), grantID, sandboxID, "create_failed")
			_ = s.grants.ReleasePlacement(context.WithoutCancel(ctx), grantID, sandboxID)
			return CreateResult{}, held
		}
		stop := s.keepPlacement(runCtx, cancel, grantID, sandboxID)
		defer func() {
			lost := stop()
			if err == nil {
				return
			}
			if lost != nil {
				_ = s.runner.Delete(context.WithoutCancel(ctx), sandboxID)
				if !timedOut {
					err = lost
				}
			}
			_ = s.grants.ReleasePlacement(context.WithoutCancel(ctx), grantID, sandboxID)
		}()
	}
	expired := make(chan bool, 1)
	timer := time.AfterFunc(pending, func() {
		ended, err := s.grants.ExpirePending(context.WithoutCancel(ctx), grantID, sandboxID, pendingTimeoutError(pending, "").Error())
		if err == nil && !ended {
			expired <- false
			return
		}
		expired <- true
		cancel()
	})
	result, runErr := s.runner.Create(runCtx, req)
	var egressErr error
	if runErr == nil {
		egressErr = s.confirmEgress(runCtx, sandboxID, req.EgressPolicy)
	}
	timedOut = !timer.Stop() && <-expired
	if runErr != nil {
		if errors.Is(runErr, ErrTemplateMissing) {
			_ = s.grants.EndSandbox(context.WithoutCancel(ctx), grantID, sandboxID, "create_failed")
			return CreateResult{}, grant.Op(http.StatusServiceUnavailable, "template_unavailable", req.TemplateID)
		}
		failed := grant.Op(http.StatusInternalServerError, "sandbox_create_failed", runErr.Error())
		if errors.Is(runErr, ErrCreateRefused) {
			failed = refusedError(runErr)
		}
		if timedOut {
			failed = pendingTimeoutError(pending, runErr.Error())
		}
		var finished *WorkloadFinishedError
		var pod *runtimev1alpha1.EndedPod
		if errors.As(runErr, &finished) {
			pod = EndedPodOf(finished.Pods)
		}
		_ = s.grants.FailSandboxPod(context.WithoutCancel(ctx), grantID, sandboxID, failed.Error(), pod)
		// A status and code the runner answers with are the create's answer; the
		// sandbox record keeps the create failure.
		var answered *grant.OpError
		if !timedOut && errors.As(runErr, &answered) {
			return CreateResult{}, answered
		}
		return CreateResult{}, failed
	}
	if timedOut {
		_ = s.runner.Delete(context.WithoutCancel(ctx), sandboxID)
		failed := pendingTimeoutError(pending, "")
		_ = s.grants.FailSandbox(context.WithoutCancel(ctx), grantID, sandboxID, failed.Error())
		return CreateResult{}, failed
	}
	if egressErr != nil {
		if err := s.refuseEgress(ctx, grantID, sandboxID, egressCreateError(egressErr)); err != nil {
			return CreateResult{}, err
		}
	}
	return result, nil
}

// refusedError reports a sandbox the cluster refused, with the refusal text.
// 422: the request reached the cluster and was judged; it is not retryable as is.
func refusedError(err error) *grant.OpError {
	detail := strings.TrimPrefix(err.Error(), ErrCreateRefused.Error()+": ")
	return grant.Op(http.StatusUnprocessableEntity, sandboxRefusedReason, detail)
}

// sandboxRefusedReason is the error code of a sandbox the cluster refused.
const sandboxRefusedReason = "sandbox_refused"

// pendingTimeoutError reports a sandbox that was not running within its pending wait.
// cause is the last state the runner observed, when known.
func pendingTimeoutError(pending time.Duration, cause string) *grant.OpError {
	detail := "not running after " + pending.String() + " (pendingTimeoutSec=" + strconv.FormatInt(int64(pending/time.Second), 10) + ")"
	if cause != "" {
		detail += ": " + cause
	}
	return grant.Op(http.StatusServiceUnavailable, "pending_timeout", detail)
}

// spentDetail is the 410 body of a spent key: the sandbox id, then the stored end reason.
func spentDetail(ref runtimev1alpha1.GrantSandboxRef) string {
	if ref.EndReason == "" {
		return ref.ID
	}
	return ref.ID + ": " + ref.EndReason
}

// replayPoll is the first wait before a queued idempotency key is read again.
// The wait doubles up to replayPollMax.
var (
	replayPoll    = 200 * time.Millisecond
	replayPollMax = 2 * time.Second
)

// replay returns a finished attempt. A key that is still pending keeps waiting
// until the sandbox is running or the request ends. An async create does not
// wait: while pending it returns 202 with state pending.
func (s *Service) replay(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef) (SandboxResponse, int, error) {
	async := ref.Metadata[asyncMetadata] == "true"
	if !async {
		var err error
		if ref, err = s.waitReplay(ctx, grantID, ref); err != nil {
			return SandboxResponse{}, 0, err
		}
	}
	if ref.State == runtimev1alpha1.SandboxEnded {
		return SandboxResponse{}, 0, grant.Op(http.StatusGone, "idempotency_key_spent", spentDetail(ref))
	}
	token, err := s.addAccessToken(ctx, grantID, ref.ID)
	if err != nil {
		return SandboxResponse{}, 0, err
	}
	resp := createdResponse(ref, token)
	if resp.SSHPrivateKey, err = s.sshKey(ref); err != nil {
		return SandboxResponse{}, 0, err
	}
	if async && ref.State == runtimev1alpha1.SandboxPending {
		resp.State = runtimev1alpha1.SandboxPending
		resp.Metadata = visibleMetadata(ref.Metadata)
		return resp, http.StatusAccepted, nil
	}
	return resp, http.StatusCreated, nil
}

// PromotePending adopts a pending sandbox whose Workload is already running or finished.
func (s *Service) PromotePending(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef) error {
	_, _, err := s.adoptPending(ctx, grantID, ref)
	return err
}

// workloadFinishedReason is the end reason of a running sandbox whose
// Workload finished.
const workloadFinishedReason = "workload_finished"

// FinishRunning ends a running sandbox whose Workload has finished: the
// sandbox ends as workload_finished with the failure text and the pod it
// ended with, then the Workload is deleted.
func (s *Service) FinishRunning(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef) error {
	_, _, err := s.finishRunning(ctx, grantID, ref)
	return err
}

// finishRunning observes a running sandbox. It ends the sandbox when its
// Workload has finished, at the end time of the Workload, or is gone after
// the deadline of the sandbox, as expired at that deadline, and reports true;
// otherwise it stores the start time and the deadline the Workload reports
// and returns what it observed.
// A Workload that is only being deleted is left to its deleter.
func (s *Service) finishRunning(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef) (CreateResult, bool, error) {
	if _, ok := s.runner.(WorkloadObserver); !ok || ref.State != runtimev1alpha1.SandboxRunning {
		return CreateResult{}, false, nil
	}
	return s.settleRunning(ctx, grantID, ref, s.observeWorkload(ctx, ref.ID))
}

// settleRunning is finishRunning for a running sandbox whose Workload was read as seen.
func (s *Service) settleRunning(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef, seen observation) (CreateResult, bool, error) {
	result, phase := seen.result, seen.phase
	if seen.err != nil {
		return result, false, seen.err
	}
	switch {
	case phase == WorkloadMissing:
		if ref.TimeoutAt.IsZero() || time.Now().Before(ref.TimeoutAt.Time) {
			return result, false, nil
		}
		if err := s.grants.EndMissing(context.WithoutCancel(ctx), grantID, ref.ID); err != nil {
			return result, false, err
		}
	case phase != WorkloadFinished || result.Deleting:
		s.followWorkload(ctx, grantID, ref, result)
		return result, false, nil
	default:
		end := grant.SandboxEnd{
			Reason: workloadFinishedReason, Pod: EndedPodOf(result.Pods),
			EndedAt: result.EndedAt, RunningAt: result.StartedAt, TimeoutAt: result.TimeoutAt,
		}
		if result.Failure != "" {
			end.Reason += ": " + result.Failure
		}
		if err := s.grants.FinishSandbox(context.WithoutCancel(ctx), grantID, ref.ID, end); err != nil {
			return result, false, err
		}
	}
	if err := s.runner.Delete(context.WithoutCancel(ctx), ref.ID); err != nil {
		return result, true, err
	}
	return result, true, nil
}

// workloadTimesWait bounds one read of the Workload of a sandbox and one
// write of its times to the sandbox record.
var workloadTimesWait = 5 * time.Second

// listObserveWorkers is how many Workloads a list reads at a time.
var listObserveWorkers = 8

// observation is one read of the Workload of a sandbox.
type observation struct {
	result CreateResult
	phase  string
	err    error
}

// ended reports whether the Workload was read as finished or not found.
func (o observation) ended() bool {
	return o.err == nil && (o.phase == WorkloadFinished || o.phase == WorkloadMissing)
}

// pastDeadline reports whether the Workload was read with a deadline that is
// not after now.
func (o observation) pastDeadline(now time.Time) bool {
	return o.err == nil && !o.result.TimeoutAt.IsZero() && !now.Before(o.result.TimeoutAt)
}

// observeWorkload reads the Workload of a sandbox within workloadTimesWait.
// The observation is empty when the runner observes no Workload.
func (s *Service) observeWorkload(ctx context.Context, sandboxID string) observation {
	observer, ok := s.runner.(WorkloadObserver)
	if !ok {
		return observation{}
	}
	ctx, cancel := context.WithTimeout(ctx, workloadTimesWait)
	defer cancel()
	var seen observation
	seen.result, seen.phase, seen.err = observer.Observe(ctx, sandboxID)
	return seen
}

// confirmPlaced re-reads a placed sandbox when Observe reported it missing.
// A PlacementConfirmer that finds it replaces the missing observation; a SaFE
// Workload that is still missing stays missing.
func (s *Service) confirmPlaced(ctx context.Context, placed CreateResult, seen observation) observation {
	confirmer, ok := s.runner.(PlacementConfirmer)
	if !ok {
		return seen
	}
	ctx, cancel := context.WithTimeout(ctx, workloadTimesWait)
	defer cancel()
	var next observation
	next.result, next.phase, next.err = confirmer.ConfirmPlaced(ctx, placed)
	if next.err != nil || next.phase == WorkloadMissing || next.phase == "" {
		return seen
	}
	return next
}

// observePage reads the Workloads of the running sandboxes of a list page,
// listObserveWorkers at a time. The observations are in the order of the page;
// nil when the runner observes no Workload.
func (s *Service) observePage(ctx context.Context, page []grant.OwnedSandbox) []observation {
	if _, ok := s.runner.(WorkloadObserver); !ok {
		return nil
	}
	seen := make([]observation, len(page))
	slots := make(chan struct{}, max(listObserveWorkers, 1))
	var reads sync.WaitGroup
	for i, sb := range page {
		if sb.Ref.State != runtimev1alpha1.SandboxRunning {
			continue
		}
		slots <- struct{}{}
		reads.Go(func() {
			defer func() { <-slots }()
			seen[i] = s.observeWorkload(ctx, sb.Ref.ID)
		})
	}
	reads.Wait()
	return seen
}

// endedText is the failure text of a Workload read as finished, not found or
// past its deadline.
func endedText(seen observation) string {
	switch {
	case seen.result.Failure != "":
		return seen.result.Failure
	case seen.phase == WorkloadMissing:
		return "workload not found"
	case seen.phase == WorkloadFinished:
		return "workload finished"
	}
	return "the sandbox was not running within its timeout"
}

// withWorkloadTimes is ref with the start time and the deadline result
// reports. A time result does not report keeps the value of ref.
func withWorkloadTimes(ref runtimev1alpha1.GrantSandboxRef, result CreateResult) runtimev1alpha1.GrantSandboxRef {
	return grant.WithWorkloadTimes(ref, result.StartedAt, result.TimeoutAt)
}

// followWorkload stores the start time and the deadline result reports on the
// record of a running sandbox when they differ from the stored ones, within
// workloadTimesWait. A write that did not finish is made by a later read.
func (s *Service) followWorkload(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef, result CreateResult) {
	next := withWorkloadTimes(ref, result)
	if next.RunningAt.Unix() == ref.RunningAt.Unix() && next.TimeoutAt.Unix() == ref.TimeoutAt.Unix() {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, workloadTimesWait)
	defer cancel()
	_ = s.grants.SetSandboxTimes(ctx, grantID, ref.ID, result.StartedAt, result.TimeoutAt)
}

// adoptPending marks a pending sandbox running, or ended when its Workload has finished.
// A sandbox with an egress policy stays pending here: adoptRestricted marks it running, or ends
// it, in the background, and one this process is placing is left to its placement.
// The second result is true when the grant record was updated.
func (s *Service) adoptPending(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef) (runtimev1alpha1.GrantSandboxRef, bool, error) {
	observer, ok := s.runner.(WorkloadObserver)
	if !ok || ref.State != runtimev1alpha1.SandboxPending {
		return ref, false, nil
	}
	policy := ref.Metadata[grant.EgressMetadataKey]
	if policy != "" && s.confirmsEgress(ref.ID) {
		return ref, false, nil
	}
	result, phase, err := observer.Observe(ctx, ref.ID)
	if err != nil || phase == WorkloadPending || phase == WorkloadMissing || phase == "" {
		return ref, false, err
	}
	if phase == WorkloadFinished {
		return s.failAdopted(ctx, grantID, ref, result)
	}
	if phase != WorkloadRunning {
		return ref, false, nil
	}
	up := grant.RunningUpdate{SandboxName: result.SandboxName, Namespace: result.Namespace, NodeName: result.NodeName, Cluster: result.Cluster}
	up.Metadata = placementMetadata(result, ref.Metadata[avoidNodesMetadata])
	if adopter, ok := s.runner.(Adopter); ok {
		timeout := time.Duration(ref.TimeoutSec) * time.Second
		if err := adopter.Adopt(context.WithoutCancel(ctx), ref.ID, result, timeout); err != nil {
			return ref, false, err
		}
	}
	if policy != "" {
		s.adoptRestricted(ctx, grantID, ref, up, policy)
		return ref, false, nil
	}
	return s.finishAdoption(ctx, grantID, ref, up)
}

// endWithKey returns the deadline of a sandbox that runs: deadline, which its
// Workload reports, or the expiry of its sandbox key when that is earlier. The
// timeout of the Workload is then shortened to that expiry. The sandbox is ended
// when its key expires in any case, so a timeout that cannot be set is logged
// and the Workload keeps its deadline. A sandbox of another grant keeps deadline.
func (s *Service) endWithKey(ctx context.Context, grantID, sandboxID string, deadline time.Time) time.Time {
	setter, ok := s.runner.(TimeoutRunner)
	if !ok || deadline.IsZero() {
		return deadline
	}
	ctx, cancel := context.WithTimeout(ctx, workloadTimesWait)
	defer cancel()
	snap, err := s.grants.Snapshot(ctx, grantID)
	if err != nil || snap.SandboxKey == nil || snap.ExpiresAt.IsZero() || !deadline.After(snap.ExpiresAt) {
		return deadline
	}
	left := time.Until(snap.ExpiresAt).Truncate(time.Second)
	if left <= 0 {
		return deadline
	}
	if err := setter.SetTimeout(ctx, sandboxID, left); err != nil {
		log.Warn("sandbox timeout not shortened to the expiry of its key", "sandboxId", sandboxID, "grantId", grantID, "error", err)
		return deadline
	}
	return snap.ExpiresAt
}

// finishAdoption marks an adopted sandbox running with the times its Workload
// reports, or ended when the Workload has finished.
func (s *Service) finishAdoption(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef, up grant.RunningUpdate) (runtimev1alpha1.GrantSandboxRef, bool, error) {
	// The times are read after the adoption, which sets the timeout of the Workload.
	seen := s.observeWorkload(ctx, ref.ID)
	if seen.ended() {
		if seen.phase == WorkloadMissing {
			return ref, false, nil
		}
		return s.failAdopted(ctx, grantID, ref, seen.result)
	}
	up.RunningAt = seen.result.StartedAt
	up.TimeoutAt = s.endWithKey(ctx, grantID, ref.ID, seen.result.TimeoutAt)
	if err := s.grants.MarkRunning(context.WithoutCancel(ctx), grantID, ref.ID, up); err != nil {
		return ref, false, err
	}
	ref.State = runtimev1alpha1.SandboxRunning
	ref.SandboxName = up.SandboxName
	ref.NodeName = up.NodeName
	return ref, true, nil
}

// failAdopted ends a pending sandbox whose Workload finished as result
// reports, as a create failure with the pod it ended with, and returns the
// ended sandbox.
func (s *Service) failAdopted(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef, result CreateResult) (runtimev1alpha1.GrantSandboxRef, bool, error) {
	reason := "create_failed"
	if result.Failure != "" {
		reason = grant.Op(http.StatusInternalServerError, "sandbox_create_failed", result.Failure).Error()
	}
	if err := s.grants.FailSandboxPod(context.WithoutCancel(ctx), grantID, ref.ID, reason, EndedPodOf(result.Pods)); err != nil {
		return ref, false, err
	}
	ended, err := s.grants.Sandbox(ctx, grantID, ref.Role, ref.ID)
	if err != nil {
		return ref, false, err
	}
	return ended, true, nil
}

// waitReplay blocks while the sandbox is still queued.
// A Workload that is already running is adopted, so a restarted control plane does not wait out the pending timeout.
func (s *Service) waitReplay(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef) (runtimev1alpha1.GrantSandboxRef, error) {
	wait := replayPoll
	for ref.State == runtimev1alpha1.SandboxPending {
		if next, done, err := s.adoptPending(ctx, grantID, ref); err != nil || done {
			return next, err
		}
		current, err := s.grants.Sandbox(ctx, grantID, ref.Role, ref.ID)
		if err != nil {
			return ref, err
		}
		if current.State != runtimev1alpha1.SandboxPending {
			return current, nil
		}
		select {
		case <-ctx.Done():
			return ref, grant.Op(http.StatusServiceUnavailable, "sandbox_unavailable", "sandbox is still pending")
		case <-time.After(wait):
		}
		wait = min(2*wait, replayPollMax)
	}
	return ref, nil
}

// target returns the sandbox the caller may operate on and the grant it is charged to.
// A system-admin identity key reaches a sandbox on any grant; other keys only their own role.
func (s *Service) target(ctx context.Context, who caller, sandboxID string) (string, runtimev1alpha1.GrantSandboxRef, error) {
	if who.owner && who.admin {
		sb, err := s.grants.FindSandbox(ctx, sandboxID)
		return sb.GrantID, sb.Ref, err
	}
	if who.grantID == "" {
		return "", runtimev1alpha1.GrantSandboxRef{}, grant.Op(http.StatusNotFound, "sandbox_not_found", sandboxID)
	}
	ref, err := s.grants.Sandbox(ctx, who.grantID, who.role, sandboxID)
	return who.grantID, ref, err
}

// Get returns one running sandbox for this key's role. A pending or ended
// sandbox and other roles are not found.
func (s *Service) Get(ctx context.Context, apiKey, sandboxID string) (SandboxDetail, error) {
	out, err := s.Detail(ctx, apiKey, sandboxID)
	if err == nil && out.State != runtimev1alpha1.SandboxRunning {
		return SandboxDetail{}, grant.Op(http.StatusNotFound, "sandbox_not_found", sandboxID)
	}
	return out, err
}

// Detail returns a sandbox in any state: a pending one with its pending
// detail, a running one with its Workload pods and the start time and the
// deadline of its Workload, and an ended one with its end reason and end pod.
// A running sandbox whose Workload finished is ended first.
func (s *Service) Detail(ctx context.Context, apiKey, sandboxID string) (SandboxDetail, error) {
	who, err := s.lookup(ctx, apiKey, false)
	if err != nil {
		return SandboxDetail{}, err
	}
	grantID, ref, err := s.target(ctx, who, sandboxID)
	if err != nil {
		return SandboxDetail{}, err
	}
	if ref.State == runtimev1alpha1.SandboxRunning {
		result, ended, _ := s.finishRunning(ctx, grantID, ref)
		if !ended {
			out := s.detail(ctx, grantID, withWorkloadTimes(ref, result))
			out.WorkloadPhase, out.Pods = result.WorkloadPhase, result.Pods
			return out, nil
		}
		if ref, err = s.grants.Sandbox(ctx, grantID, ref.Role, ref.ID); err != nil {
			return SandboxDetail{}, err
		}
	}
	return s.stateDetail(ctx, grantID, ref), nil
}

// stateDetail is the detail of a sandbox that is not running: state
// pending with no endAt, no timeoutAt and the queue position and status text
// of its Workload when the runner observes them, or state ended with the end
// reason, the end time and the deadline recorded while it ran.
func (s *Service) stateDetail(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef) SandboxDetail {
	out := s.detail(ctx, grantID, ref)
	out.State = ref.State
	if ref.State == runtimev1alpha1.SandboxEnded {
		out.EndReason = ref.EndReason
		out.EndPod = ref.EndPod.DeepCopy()
		if !ref.EndedAt.IsZero() {
			out.EndAt = ref.EndedAt.UTC().Format(time.RFC3339)
		}
		if ref.TimeoutAt.IsZero() {
			out.TimeoutAt = ""
		}
		return out
	}
	if ref.State == runtimev1alpha1.SandboxPending {
		out.EndAt, out.TimeoutAt = "", ""
	}
	if observer, ok := s.runner.(WorkloadObserver); ok {
		if result, phase, err := observer.Observe(ctx, ref.ID); err == nil && phase == WorkloadPending {
			out.QueuePosition = result.QueuePosition
			out.PendingReason = result.PendingReason
			out.WorkloadPhase = result.WorkloadPhase
			out.PendingPods = result.PendingPods
			out.Pods = result.Pods
		}
	}
	return out
}

// List returns the sandboxes of this key's role in the states of the filter:
// running or paused (see listStates). Ended sandboxes are not listed: a
// running sandbox of the page whose Workload finished is ended and left out.
// A system-admin or system-admin-readonly identity key lists every sandbox only
// with metadata scope=all; other keys ignore that filter.
func (s *Service) List(ctx context.Context, apiKey, metadataQuery, state, nextToken string, limit int) (ListResponse, error) {
	return s.list(ctx, apiKey, metadataQuery, state, nextToken, limit, false)
}

// ListExtended is List that also accepts state pending; a pending sandbox
// carries its pending detail.
func (s *Service) ListExtended(ctx context.Context, apiKey, metadataQuery, state, nextToken string, limit int) (ListResponse, error) {
	return s.list(ctx, apiKey, metadataQuery, state, nextToken, limit, true)
}

// list serves List and ListExtended; pending is true when state may name pending.
func (s *Service) list(ctx context.Context, apiKey, metadataQuery, state, nextToken string, limit int, pending bool) (ListResponse, error) {
	who, err := s.lookup(ctx, apiKey, false)
	if err != nil {
		return ListResponse{}, err
	}
	return s.listFor(ctx, who, metadataQuery, state, nextToken, limit, pending)
}

// listFor is the page of the sandboxes who lists.
func (s *Service) listFor(ctx context.Context, who caller, metadataQuery, state, nextToken string, limit int, pending bool) (ListResponse, error) {
	grantID, role := who.grantID, who.role
	want, err := parseMetadataQuery(metadataQuery)
	if err != nil {
		return ListResponse{}, err
	}
	all := who.owner && who.reader && want[scopeMetadata] == scopeAll
	delete(want, scopeMetadata)
	offset, err := decodeOffset(nextToken)
	if err != nil {
		return ListResponse{}, err
	}
	if limit <= 0 {
		limit = defaultListLimit
	}
	states, err := listStates(state, pending)
	if err != nil {
		return ListResponse{}, err
	}
	var refs []grant.OwnedSandbox
	if all {
		refs, err = s.grants.ListAllSandboxes(ctx)
	} else if grantID != "" {
		var own []runtimev1alpha1.GrantSandboxRef
		own, err = s.grants.ListRoleSandboxes(ctx, grantID, role)
		for _, ref := range own {
			refs = append(refs, grant.OwnedSandbox{GrantID: grantID, Ref: ref})
		}
	}
	if err != nil {
		return ListResponse{}, err
	}
	var filtered []grant.OwnedSandbox
	for _, sb := range refs {
		if !states[sb.Ref.State] {
			continue
		}
		md := visibleMetadata(sb.Ref.Metadata)
		if all {
			md = withOwner(md, sb.UserID)
		}
		if !metadataMatch(md, want) {
			continue
		}
		filtered = append(filtered, sb)
	}
	sort.Slice(filtered, func(i, j int) bool { return filtered[i].Ref.ID < filtered[j].Ref.ID })
	offset, end := pageBounds(offset, limit, len(filtered))
	page := filtered[offset:end]
	out := ListResponse{Sandboxes: make([]SandboxDetail, 0, len(page))}
	seen := s.observePage(ctx, page)
	// endedOnPage counts the sandboxes this page ended: the next list does not hold them.
	endedOnPage := 0
	for i, sb := range page {
		var resp SandboxDetail
		if sb.Ref.State == runtimev1alpha1.SandboxRunning {
			var result CreateResult
			ended := false
			if seen != nil {
				result, ended, _ = s.settleRunning(ctx, sb.GrantID, sb.Ref, seen[i])
			}
			if ended {
				endedOnPage++
				continue
			}
			resp = s.detail(ctx, sb.GrantID, withWorkloadTimes(sb.Ref, result))
		} else {
			resp = s.stateDetail(ctx, sb.GrantID, sb.Ref)
		}
		if all {
			resp.Metadata = withOwner(resp.Metadata, sb.UserID)
		}
		out.Sandboxes = append(out.Sandboxes, resp)
	}
	if end < len(filtered) {
		out.NextToken = encodeOffset(end - endedOnPage)
	}
	return out, nil
}

// listStates reads a comma-separated state filter: running or paused, and
// pending when pending is true. Empty is running. No sandbox is ever paused.
func listStates(raw string, pending bool) (map[string]bool, error) {
	out := map[string]bool{}
	if strings.TrimSpace(raw) == "" {
		out[runtimev1alpha1.SandboxRunning] = true
		return out, nil
	}
	for _, part := range strings.Split(raw, ",") {
		switch part = strings.TrimSpace(part); {
		case part == runtimev1alpha1.SandboxRunning, pending && part == runtimev1alpha1.SandboxPending:
			out[part] = true
		case part == "paused":
		case pending:
			return nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "state must be running, paused or pending")
		default:
			return nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "state must be running or paused")
		}
	}
	return out, nil
}

// Kill ends a sandbox as killed, cancels and awaits its async placement in
// this process, records the manual stop reason on its Workload, then deletes
// the Workload. An ended sandbox is not found; it
// keeps its end reason and its Workload is deleted again, and the grant reaper
// deletes what a failed delete left. An identity key also ends the sandboxes of
// the sandbox keys of its account.
func (s *Service) Kill(ctx context.Context, apiKey, sandboxID string) error {
	who, err := s.lookup(ctx, apiKey, false)
	if err != nil {
		return err
	}
	grantID, ref, err := s.target(ctx, who, sandboxID)
	if who.owner && !who.admin && grant.IsReason(err, "sandbox_not_found") {
		// An account also ends the sandboxes of its sandbox keys.
		var sb grant.OwnedSandbox
		sb, err = s.grants.FindSandboxKeySandbox(ctx, who.userID, sandboxID)
		grantID, ref = sb.GrantID, sb.Ref
	}
	if err != nil {
		return err
	}
	return s.kill(ctx, grantID, ref)
}

// kill ends the sandbox ref of the record grantID as Kill describes.
func (s *Service) kill(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef) error {
	sandboxID := ref.ID
	if s.runner == nil {
		return grant.Op(http.StatusServiceUnavailable, "sandbox_unavailable", "runner is not configured")
	}
	if ref.State != runtimev1alpha1.SandboxEnded {
		if err := s.grants.EndSandbox(ctx, grantID, sandboxID, "killed"); err != nil {
			return err
		}
		// Best effort, before a cancelled placement deletes the Workload: a
		// Workload without the reason is still deleted.
		if marker, ok := s.runner.(StopMarker); ok {
			_ = marker.MarkStopped(ctx, sandboxID, StopReasonManual)
		}
	}
	if value, ok := s.placements.Load(sandboxID); ok && !value.(placement).waited {
		p := value.(placement)
		p.cancel()
		select {
		case <-p.done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if ref.State == runtimev1alpha1.SandboxEnded {
		if err := s.runner.Delete(ctx, sandboxID); err != nil {
			return grant.Op(http.StatusInternalServerError, "sandbox_delete_failed", err.Error())
		}
		return grant.Op(http.StatusNotFound, "sandbox_not_found", sandboxID)
	}
	if err := s.runner.Delete(ctx, sandboxID); err != nil {
		return grant.Op(http.StatusInternalServerError, "sandbox_delete_failed", err.Error())
	}
	return nil
}

// Connect issues another access token without invalidating recent tokens.
func (s *Service) Connect(ctx context.Context, apiKey, sandboxID string) (SandboxResponse, error) {
	who, err := s.lookup(ctx, apiKey, false)
	if err != nil {
		return SandboxResponse{}, err
	}
	grantID, ref, err := s.target(ctx, who, sandboxID)
	if err != nil {
		return SandboxResponse{}, err
	}
	if ref.State != runtimev1alpha1.SandboxRunning {
		return SandboxResponse{}, grant.Op(http.StatusNotFound, "sandbox_not_found", sandboxID)
	}
	token, err := s.addAccessToken(ctx, grantID, sandboxID)
	if err != nil {
		return SandboxResponse{}, err
	}
	return createdResponse(ref, token), nil
}

func (s *Service) addAccessToken(ctx context.Context, grantID, sandboxID string) (string, error) {
	token, hash, err := newAccessToken()
	if err != nil {
		return "", grant.Op(http.StatusInternalServerError, "sandbox_create_failed", "token")
	}
	if err := s.grants.RotateToken(ctx, grantID, sandboxID, hash); err != nil {
		return "", err
	}
	return token, nil
}

// pageBounds returns a slice range that cannot overflow.
func pageBounds(offset, limit, n int) (int, int) {
	if offset > n {
		offset = n
	}
	if offset < 0 {
		offset = 0
	}
	if limit < 0 || limit > n-offset {
		return offset, n
	}
	return offset, offset + limit
}

// Timeout sets a new lifetime from now. Only the role that created the sandbox
// can change it. A value over the grant cap, or over the max lifetime the account
// of the sandbox has in its workspace, is lowered to the lifetime the sandbox has
// left within it. A system-admin identity key may change any sandbox, bounded by
// its own max lifetime and that of the sandbox. A sandbox of a sandbox key is also
// bounded by keyLifetimeCap, for the key and for a system-admin.
func (s *Service) Timeout(ctx context.Context, apiKey, sandboxID string, timeoutSec int64) error {
	who, err := s.lookup(ctx, apiKey, true)
	if err != nil {
		return err
	}
	switch {
	case who.owner && who.admin:
		timeoutSec, err = s.adminTimeout(ctx, who, sandboxID, timeoutSec)
	case who.owner:
		timeoutSec, err = s.ownerTimeout(ctx, who, sandboxID, timeoutSec)
	default:
		timeoutSec, err = s.grantTimeout(ctx, who, sandboxID, timeoutSec)
	}
	if err != nil {
		return err
	}
	if setter, ok := s.runner.(TimeoutRunner); ok {
		setErr := setter.SetTimeout(ctx, sandboxID, time.Duration(timeoutSec)*time.Second)
		// The deadline the Workload reports now is stored on the sandbox record.
		ended := false
		if grantID, ref, err := s.target(ctx, who, sandboxID); err == nil {
			_, ended, _ = s.finishRunning(ctx, grantID, ref)
		}
		if setErr != nil {
			return grant.Op(http.StatusInternalServerError, "sandbox_timeout_failed", setErr.Error())
		}
		if ended {
			return grant.Op(http.StatusNotFound, "sandbox_not_found", sandboxID)
		}
	}
	return nil
}

// ownerTimeout sets the lifetime of a sandbox the account who created with its identity
// key, within the max lifetime the account has in the workspace of the sandbox, and
// returns the timeout it set.
func (s *Service) ownerTimeout(ctx context.Context, who caller, sandboxID string, timeoutSec int64) (int64, error) {
	sb, err := s.grants.RoleSandbox(ctx, who.grantID, who.role, sandboxID)
	if err != nil {
		return 0, err
	}
	maxSec := s.grants.AccountLifetimeCap(who.userID, who.admin, sb.Workspace)
	return s.grants.SetSandboxTimeoutAs(ctx, who.grantID, sandboxID, timeoutSec, maxSec)
}

// adminTimeout sets the lifetime of a sandbox on any grant, capped by the max lifetime
// the admin has in the workspace of the sandbox, by the grant that holds the sandbox and
// by the max lifetime the account of that grant has in that workspace. An owner record
// has no cap of its own; one that does not state the role of its account is held to the
// longer max lifetime of the two roles. It returns the timeout it set.
func (s *Service) adminTimeout(ctx context.Context, who caller, sandboxID string, timeoutSec int64) (int64, error) {
	sb, err := s.grants.FindSandbox(ctx, sandboxID)
	if err != nil {
		return 0, err
	}
	maxSec := s.grants.AccountLifetimeCap(who.userID, who.admin, sb.Workspace)
	if !sb.Owner {
		maxSec = tighterCap(maxSec, sb.MaxSandboxSeconds)
	}
	switch {
	case sb.Owner:
		held := s.grants.AccountLifetimeCap(sb.UserID, sb.OwnerAdmin, sb.Workspace)
		if !sb.RoleStated {
			held = looserCap(held, s.grants.AccountLifetimeCap(sb.UserID, true, sb.Workspace))
		}
		maxSec = tighterCap(maxSec, held)
	case sb.SandboxKey:
		held, _, err := s.keyLifetimeCap(ctx, sb.GrantID)
		if err != nil {
			return 0, err
		}
		maxSec = tighterCap(maxSec, held)
	default:
		held, ok, err := s.grants.GrantLifetimeCap(ctx, sb.GrantID, sb.Workspace)
		if err != nil {
			return 0, err
		}
		if ok {
			maxSec = tighterCap(maxSec, held)
		}
	}
	return s.grants.SetSandboxTimeoutAs(ctx, sb.GrantID, sandboxID, timeoutSec, maxSec)
}

// grantTimeout sets the lifetime of a sandbox of the grant key who, in the role
// of the key, and returns the timeout it set. A sandbox key is held to keyLifetimeCap,
// and a key of a Claw grant to the cap of the grant and to the max lifetime the account
// that owns the grant has in the workspace of the sandbox.
func (s *Service) grantTimeout(ctx context.Context, who caller, sandboxID string, timeoutSec int64) (int64, error) {
	maxSec, key, err := s.keyLifetimeCap(ctx, who.grantID)
	if err != nil {
		return 0, err
	}
	sb, err := s.grants.RoleSandbox(ctx, who.grantID, who.role, sandboxID)
	if err != nil {
		return 0, err
	}
	if !key {
		held, ok, err := s.grants.GrantLifetimeCap(ctx, who.grantID, sb.Workspace)
		if err != nil {
			return 0, err
		}
		if !ok {
			return s.grants.SetSandboxTimeout(ctx, who.grantID, who.role, sandboxID, timeoutSec)
		}
		maxSec = tighterCap(sb.MaxSandboxSeconds, held)
	}
	return s.grants.SetSandboxTimeoutAs(ctx, who.grantID, sandboxID, timeoutSec, maxSec)
}

// keyLifetimeCap returns the lifetime cap of the sandboxes of the sandbox key
// record grantID: the cap recorded on the key or the cap the owner policy gives
// the account that issued it, whichever is smaller. The credential that issued
// the key must still be active for that account in the workspace of the key,
// and an owner policy must be applied (OwnerReady).
// key is false, and the cap is not read, when grantID is no sandbox key record.
func (s *Service) keyLifetimeCap(ctx context.Context, grantID string) (maxSec int64, key bool, err error) {
	snap, err := s.grants.Snapshot(ctx, grantID)
	if err != nil {
		return 0, false, err
	}
	if snap.SandboxKey == nil {
		return 0, false, nil
	}
	if err := s.grants.OwnerReady(); err != nil {
		return 0, false, err
	}
	workspace := ""
	if len(snap.Workspaces) > 0 {
		workspace = snap.Workspaces[0]
	}
	_, admin, err := s.grants.CheckSandboxKeyOwner(ctx, grantID, workspace)
	if err != nil {
		return 0, false, err
	}
	return tighterCap(snap.MaxSandboxSeconds, s.grants.AccountLifetimeCap(snap.UserID, admin, workspace)), true, nil
}

// looserCap returns the larger of two lifetime caps. Zero is unlimited.
func looserCap(a, b int64) int64 {
	if a <= 0 || b <= 0 {
		return 0
	}
	return max(a, b)
}

// tighterCap returns the smaller of two lifetime caps. Zero is unlimited.
func tighterCap(a, b int64) int64 {
	if a <= 0 {
		return b
	}
	if b <= 0 || a < b {
		return a
	}
	return b
}

// withOwner returns a copy of md with the owner user id.
func withOwner(md map[string]string, userID string) map[string]string {
	out := make(map[string]string, len(md)+1)
	for k, v := range md {
		out[k] = v
	}
	out[ownerUserMetadata] = userID
	return out
}

func createdResponse(ref runtimev1alpha1.GrantSandboxRef, token string) SandboxResponse {
	return SandboxResponse{
		TemplateID:      ref.TemplateID,
		Alias:           ref.Alias,
		SandboxID:       ref.ID,
		ClientID:        ref.ID,
		EnvdVersion:     envdVersion,
		EnvdAccessToken: token,
		Domain:          ref.ID,
	}
}

// detail is the SandboxDetail body. startedAt is the time the sandbox was
// first running, else its create time; endAt and timeoutAt are the deadline
// of the sandbox, else startedAt plus the sandbox timeout, and state is
// running. cpuCount and memoryMB meet the schema minimum when the template
// does not set them. pausedRetentionSeconds and expiresAt are null (see
// SandboxDetail).
func (s *Service) detail(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef) SandboxDetail {
	spec := ""
	if snap, err := s.grants.Snapshot(ctx, grantID); err == nil {
		if tpl, _, _ := templateForExpansion(snap, ref.TemplateID); tpl.Spec != "" {
			spec = tpl.Spec
		}
	}
	cpu, mem, disk := sandboxSize(spec, ref.Resources)
	started := ref.RunningAt.Time
	if started.IsZero() {
		started = ref.StartedAt.Time
	}
	if started.IsZero() {
		started = time.Now()
	}
	started = started.UTC()
	end := started.Add(time.Duration(ref.TimeoutSec) * time.Second)
	if !ref.TimeoutAt.IsZero() {
		end = ref.TimeoutAt.UTC()
	}
	out := SandboxDetail{SandboxResponse: SandboxResponse{
		TemplateID:  ref.TemplateID,
		Alias:       ref.Alias,
		SandboxID:   ref.ID,
		ClientID:    ref.ID,
		EnvdVersion: envdVersion,
		StartedAt:   started.Format(time.RFC3339),
		EndAt:       end.Format(time.RFC3339),
		TimeoutAt:   end.Format(time.RFC3339),
		State:       runtimev1alpha1.SandboxRunning,
		Metadata:    visibleMetadata(ref.Metadata),
		CPUCount:    cpu,
		MemoryMB:    mem,
		DiskSizeMB:  disk,
	}}
	if ref.State == runtimev1alpha1.SandboxRunning && ref.Metadata[clusterKindMetadata] != "" {
		if reader, ok := s.runner.(ClusterReader); ok {
			if info, err := reader.Cluster(ctx, ref.ID); err == nil {
				out.Cluster = info
			}
		}
	}
	return out
}

// sandboxSize reads cpu cores, memory MiB, and disk MiB from a template spec,
// with each quantity over sets in place of the template's.
func sandboxSize(spec string, over *runtimev1alpha1.SandboxResources) (int, int, int) {
	cpu, mem, disk := 1, 128, sandboxDiskDefaultMB
	var body struct {
		Resources corev1.ResourceRequirements `json:"resources"`
	}
	if spec != "" {
		_ = json.Unmarshal([]byte(spec), &body)
	}
	if over != nil {
		if body.Resources.Limits == nil {
			body.Resources.Limits = corev1.ResourceList{}
		}
		for name, raw := range map[corev1.ResourceName]string{
			corev1.ResourceCPU: over.CPU, corev1.ResourceMemory: over.Memory, corev1.ResourceEphemeralStorage: over.EphemeralStorage,
		} {
			if q, err := resource.ParseQuantity(raw); err == nil {
				body.Resources.Limits[name] = q
			}
		}
	}
	if q, ok := resourceQuantity(body.Resources, corev1.ResourceCPU); ok {
		cores := int((q.MilliValue() + 999) / 1000)
		if cores < 1 {
			cores = 1
		}
		cpu = cores
	}
	if q, ok := resourceQuantity(body.Resources, corev1.ResourceMemory); ok {
		mb := int((q.Value() + (1 << 20) - 1) / (1 << 20))
		if mb < 128 {
			mb = 128
		}
		mem = mb
	}
	if q, ok := resourceQuantity(body.Resources, corev1.ResourceEphemeralStorage); ok {
		disk = int((q.Value() + (1 << 20) - 1) / (1 << 20))
	}
	return cpu, mem, disk
}

func resourceQuantity(req corev1.ResourceRequirements, name corev1.ResourceName) (resource.Quantity, bool) {
	if q, ok := req.Limits[name]; ok {
		return q, true
	}
	if q, ok := req.Requests[name]; ok {
		return q, true
	}
	return resource.Quantity{}, false
}

func denied(err error) bool {
	var oe *grant.OpError
	if !errors.As(err, &oe) {
		return false
	}
	return oe.Status == http.StatusForbidden || oe.Status == http.StatusTooManyRequests
}

// newSigningIdentity returns a new Ed25519 key pair as PEM.
// The public key is PKIX. The private key is PKCS#8.
func newSigningIdentity() (publicPEM, privatePEM string, err error) {
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return "", "", err
	}
	publicDER, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		return "", "", err
	}
	privateDER, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return "", "", err
	}
	publicPEM = string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: publicDER}))
	privatePEM = string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privateDER}))
	return publicPEM, privatePEM, nil
}

func newSandboxID() (string, error) {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return "sbx-" + hex.EncodeToString(buf), nil
}

func newAccessToken() (string, string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", err
	}
	raw := "sat_" + hex.EncodeToString(buf)
	return raw, grant.HashKey(raw), nil
}

func encodeOffset(n int) string {
	return base64.RawURLEncoding.EncodeToString([]byte(strconv.Itoa(n)))
}

func decodeOffset(token string) (int, error) {
	if token == "" {
		return 0, nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil {
		return 0, grant.Op(http.StatusBadRequest, "invalid_next_token", "nextToken is not valid")
	}
	n, err := strconv.Atoi(string(raw))
	if err != nil || n < 0 {
		return 0, grant.Op(http.StatusBadRequest, "invalid_next_token", "nextToken is not valid")
	}
	return n, nil
}
