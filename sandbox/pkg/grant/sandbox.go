// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"crypto/subtle"
	"errors"
	"math/rand/v2"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/audit"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

// BeginRequest charges one sandbox and records its E2B control-plane fields.
type BeginRequest struct {
	GrantID    string
	Role       string
	SandboxID  string
	Alias      string
	TemplateID string
	Namespace  string
	// Workspace is the SaFE workspace the sandbox runs in.
	Workspace string
	GPUs      int32
	// Resources is the size a create overrode; nil keeps the template size.
	Resources         *runtimev1alpha1.SandboxResources
	TimeoutSec        int64
	PendingTimeoutSec int64
	IdempotencyKey    string
	// RequestDigest is recorded on the ref for replay comparison.
	RequestDigest   string
	AccessTokenHash string
	Metadata        map[string]string
	Sealed          bool
	Inputs          []string
	Outputs         []string
	// UserTemplate marks a template the caller verified as a usable user
	// template; the grant template list is not consulted for it.
	UserTemplate bool
	// Account is what the other records of the account hold in flight and the
	// quota of the account; nil charges against the caps of the grant only.
	Account *AccountUsage
}

// Replay is returned when the idempotency key already names a sandbox.
// The ref is the existing record, including an ended one.
type Replay struct {
	Ref runtimev1alpha1.GrantSandboxRef
}

// Error reports an idempotency replay. Callers inspect the ref state.
func (r *Replay) Error() string { return "idempotency replay" }

// Snapshot is the grant spec the E2B control plane is allowed to see.
// It has no platform key. Attestation is copied onto each Workload.
type Snapshot struct {
	GrantID           string
	UserID            string
	UserName          string
	AppRunID          string
	SessionID         string
	Workspaces        []string
	MaxSandboxSeconds int64
	Roles             map[string]runtimev1alpha1.GrantRole
	Templates         []runtimev1alpha1.GrantTemplate
	Attestation       string
	// SandboxKey is what the grant is limited to when it is the record of a sandbox key.
	SandboxKey *runtimev1alpha1.GrantSandboxKey
	// ExpiresAt is when the grant expires; zero is never.
	ExpiresAt time.Time
}

// RunningUpdate is the data-plane address recorded once a sandbox is up.
type RunningUpdate struct {
	SandboxName string
	Namespace   string
	NodeName    string
	// Cluster is the SaFE cluster id from the Workload. Empty leaves the stored value unchanged.
	Cluster string
	// Metadata is merged into the sandbox record. Empty values are skipped.
	Metadata map[string]string
	// RunningAt is the start time of the sandbox's Workload. Zero is the time of the update.
	RunningAt time.Time
	// TimeoutAt is the time the sandbox timeout ends. Zero is the running time plus the sandbox timeout.
	TimeoutAt time.Time
}

// Snapshot returns the grant fields needed to authorize a create.
func (s *Service) Snapshot(ctx context.Context, grantID string) (Snapshot, error) {
	g, err := s.get(ctx, grantID)
	if err != nil {
		return Snapshot{}, err
	}
	roles := make(map[string]runtimev1alpha1.GrantRole, len(g.Spec.Roles))
	for k, v := range g.Spec.Roles {
		roles[k] = *v.DeepCopy()
	}
	templates := make([]runtimev1alpha1.GrantTemplate, len(g.Spec.Templates))
	for i := range g.Spec.Templates {
		g.Spec.Templates[i].DeepCopyInto(&templates[i])
	}
	return Snapshot{
		GrantID:           g.Name,
		UserID:            g.Spec.Owner.UserID,
		UserName:          g.Spec.Owner.UserName,
		AppRunID:          g.Spec.Issuer.AppRunID,
		SessionID:         g.Spec.Issuer.SessionID,
		Workspaces:        append([]string(nil), g.Spec.Owner.Workspaces...),
		MaxSandboxSeconds: g.Spec.MaxSandboxSeconds,
		Roles:             roles,
		Templates:         templates,
		Attestation:       g.Spec.Attestation,
		SandboxKey:        g.Spec.SandboxKey.DeepCopy(),
		ExpiresAt:         g.Spec.ExpiresAt.Time,
	}, nil
}

// BeginSandbox charges a sandbox in one status update.
// A repeated idempotency key returns *Replay and does not charge again.
// With req.Account set, the total of the account is read again once the sandbox is charged:
// a total that passes the quota of the account removes the charge, with its sandbox ref and
// idempotency key. The sandbox is then charged again, up to accountRecheckAttempts times in
// all, each time after recheckPause and against the usage of the account read anew; the last
// refusal is 429 grant_quota_exceeded. A sandbox that is ended by then keeps its ref and is
// not charged again. A sandbox charged again keeps the access token hashes RotateToken stored
// on the charge that was removed.
func (s *Service) BeginSandbox(ctx context.Context, req BeginRequest) (runtimev1alpha1.GrantSandboxRef, error) {
	var tokens []string
	for attempt := 1; ; attempt++ {
		got, userID, err := s.chargeSandbox(ctx, req, tokens)
		if err != nil || req.Account == nil {
			return got, err
		}
		refused := s.recheckAccount(ctx, userID, req)
		if refused == nil {
			return got, nil
		}
		removed, added, undo := s.uncharge(context.WithoutCancel(ctx), req.GrantID, req.SandboxID)
		if undo != nil {
			log.Warn("grant charge removal failed", "grant", req.GrantID, "sandbox", req.SandboxID, "error", undo)
			return runtimev1alpha1.GrantSandboxRef{}, refused
		}
		if !removed || !IsReason(refused, "grant_quota_exceeded") || attempt == accountRecheckAttempts || s.recheckPause(ctx, attempt) != nil {
			return runtimev1alpha1.GrantSandboxRef{}, refused
		}
		account := *req.Account
		if account.Sandboxes, account.GPUs, err = s.accountHeld(ctx, userID, req.GrantID, account.scope); err != nil {
			return runtimev1alpha1.GrantSandboxRef{}, err
		}
		req.Account = &account
		tokens = added
	}
}

// uncharge removes the sandbox sandboxID from the record grantID with its charge, in one
// status update, and returns the access token hashes RotateToken stored on it. It reports
// false and changes nothing when the sandbox is ended or the record does not hold it.
func (s *Service) uncharge(ctx context.Context, grantID, sandboxID string) (bool, []string, error) {
	removed := false
	var added []string
	err := s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		ref, idx := findSandbox(g, sandboxID)
		added = ref.AccessTokenHashes
		removed = idx >= 0 && ref.State != runtimev1alpha1.SandboxEnded && releaseOne(g, sandboxID, 0)
		return nil
	})
	return removed && err == nil, added, err
}

// chargeSandbox charges the sandbox of req in one status update and returns its ref with the
// account the grant belongs to. Non-empty tokens are the access token hashes the ref holds in
// place of the one of req. A repeated idempotency key returns the ref of the first charge with
// *Replay.
func (s *Service) chargeSandbox(ctx context.Context, req BeginRequest, tokens []string) (runtimev1alpha1.GrantSandboxRef, string, error) {
	var got runtimev1alpha1.GrantSandboxRef
	var userID string
	err := s.setStatus(ctx, req.GrantID, func(g *runtimev1alpha1.SandboxGrant) error {
		if err := beginOne(g, req, s.now()); err != nil {
			var replay *Replay
			if errors.As(err, &replay) {
				got = replay.Ref
			}
			return err
		}
		if len(tokens) > 0 {
			charged := &g.Status.Sandboxes[len(g.Status.Sandboxes)-1]
			charged.AccessTokenHash, charged.AccessTokenHashes = "", tokens
		}
		got = g.Status.Sandboxes[len(g.Status.Sandboxes)-1]
		userID = g.Spec.Owner.UserID
		return nil
	})
	return got, userID, err
}

// recheckPause waits before attempt+1 of BeginSandbox: a random time below accountRecheckBackoff,
// doubled with each attempt. It returns the error of ctx when ctx ends first.
func (s *Service) recheckPause(ctx context.Context, attempt int) error {
	if s.recheckWait != nil {
		return s.recheckWait(ctx, attempt)
	}
	timer := time.NewTimer(rand.N(accountRecheckBackoff << (attempt - 1)))
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// MarkRunning records that the sandbox data plane is up and removes the hold of
// HoldPlacement. A sandbox of a sandbox key is marked only while its key is usable; a revoked
// or expired key is 401.
func (s *Service) MarkRunning(ctx context.Context, grantID, sandboxID string, up RunningUpdate) error {
	return s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		ref, idx := findSandbox(g, sandboxID)
		if idx < 0 || ref.State == runtimev1alpha1.SandboxEnded {
			return opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
		}
		if g.Spec.SandboxKey != nil {
			if err := usable(g, s.now()); err != nil {
				return err
			}
		}
		ref.State = runtimev1alpha1.SandboxRunning
		ref.PlacingUntil = metav1.Time{}
		if ref.RunningAt.IsZero() {
			ref.RunningAt = metav1.NewTime(s.now())
		}
		ref = WithWorkloadTimes(ref, up.RunningAt, up.TimeoutAt)
		if ref.TimeoutAt.IsZero() && ref.TimeoutSec > 0 {
			ref.TimeoutAt = metav1.NewTime(ref.RunningAt.Add(time.Duration(ref.TimeoutSec) * time.Second))
		}
		if up.SandboxName != "" {
			ref.SandboxName = up.SandboxName
		}
		if up.Namespace != "" {
			ref.Namespace = up.Namespace
		}
		if up.NodeName != "" {
			ref.NodeName = up.NodeName
		}
		if up.Cluster != "" {
			ref.Cluster = up.Cluster
		}
		for key, value := range up.Metadata {
			if key == "" || value == "" {
				continue
			}
			if ref.Metadata == nil {
				ref.Metadata = map[string]string{}
			}
			ref.Metadata[key] = value
		}
		g.Status.Sandboxes[idx] = ref
		return nil
	})
}

// RotateToken adds an access-token hash while retaining recent tokens.
// Raw tokens are never stored.
func (s *Service) RotateToken(ctx context.Context, grantID, sandboxID, hash string) error {
	if hash == "" {
		return opErr(http.StatusBadRequest, "invalid_sandbox", "access token hash is required")
	}
	return s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		ref, idx := findSandbox(g, sandboxID)
		if idx < 0 || ref.State == runtimev1alpha1.SandboxEnded {
			return opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
		}
		hashes := tokenHashes(ref)
		for _, existing := range hashes {
			if existing == hash {
				return nil
			}
		}
		const retainedAccessTokens = 8
		hashes = append(hashes, hash)
		if len(hashes) > retainedAccessTokens {
			hashes = hashes[len(hashes)-retainedAccessTokens:]
		}
		ref.AccessTokenHash = ""
		ref.AccessTokenHashes = hashes
		g.Status.Sandboxes[idx] = ref
		return nil
	})
}

// endReasonLimit caps the end reason stored on each ref of the grant status.
const endReasonLimit = 256

// createFailedReason is the end reason of a failed create that names no cause.
const createFailedReason = "create_failed"

// FailSandbox ends a sandbox whose create failed with reason.
// A ref already ended as a create failure takes reason, since the create call knows the cause.
func (s *Service) FailSandbox(ctx context.Context, grantID, sandboxID, reason string) error {
	return s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		return s.failRef(g, sandboxID, reason, time.Time{})
	})
}

// FailSandboxPod is FailSandbox that also records the pod the sandbox ended
// with. A nil pod records none, and a sandbox that keeps an earlier end keeps its pod.
func (s *Service) FailSandboxPod(ctx context.Context, grantID, sandboxID, reason string, pod *runtimev1alpha1.EndedPod) error {
	return s.FinishSandbox(ctx, grantID, sandboxID, SandboxEnd{Reason: reason, Pod: pod})
}

// ExpirePending ends a sandbox that is not running yet, as FailSandbox does.
// It reports false and leaves the ref unchanged when the sandbox is already running.
func (s *Service) ExpirePending(ctx context.Context, grantID, sandboxID, reason string) (bool, error) {
	expired := false
	err := s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		ref, idx := findSandbox(g, sandboxID)
		expired = idx < 0 || ref.State != runtimev1alpha1.SandboxRunning
		if !expired {
			return nil
		}
		return s.failRef(g, sandboxID, reason, time.Time{})
	})
	return expired, err
}

// failRef ends sandboxID with reason at endedAt (see endTime). An ended create
// failure takes the new reason, except that a pending_timeout is only replaced
// by another one.
func (s *Service) failRef(g *runtimev1alpha1.SandboxGrant, sandboxID, reason string, endedAt time.Time) error {
	ref, idx := findSandbox(g, sandboxID)
	if idx >= 0 && ref.State == runtimev1alpha1.SandboxEnded {
		if isCreateFailure(ref.EndReason) && (!isPendingTimeout(ref.EndReason) || isPendingTimeout(reason)) {
			g.Status.Sandboxes[idx].EndReason = capReason(reason)
		}
		return nil
	}
	now := s.now()
	if err := endOne(g, sandboxID, reason, endTime(ref, endedAt, now)); err != nil {
		return err
	}
	compactEndedRefs(g, now)
	return nil
}

// isPendingTimeout reports whether an end reason records a pending deadline.
func isPendingTimeout(reason string) bool {
	return strings.HasPrefix(reason, "pending_timeout")
}

// isCreateFailure reports whether an end reason records a failed create.
func isCreateFailure(reason string) bool {
	return reason == createFailedReason ||
		strings.HasPrefix(reason, "sandbox_create_failed") ||
		isPendingTimeout(reason)
}

// capReason cuts reason to endReasonLimit bytes without splitting a character.
func capReason(reason string) string {
	if len(reason) <= endReasonLimit {
		return reason
	}
	cut := endReasonLimit
	for cut > 0 && !utf8.RuneStart(reason[cut]) {
		cut--
	}
	return reason[:cut]
}

// EndSandbox stops charging a sandbox and keeps the ref for idempotency.
// Ending an already ended sandbox is a no-op.
func (s *Service) EndSandbox(ctx context.Context, grantID, sandboxID, reason string) error {
	return s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		now := s.now()
		if err := endOne(g, sandboxID, reason, now); err != nil {
			return err
		}
		compactEndedRefs(g, now)
		return nil
	})
}

// SetSandboxTimeout replaces the lifetime requested for a live sandbox and
// returns the timeout it set. The caller must be the role that created it. The
// new duration is measured from now and lowered so that the sandbox runs no
// longer than MaxSandboxSeconds from the time it started.
func (s *Service) SetSandboxTimeout(ctx context.Context, grantID, role, sandboxID string, timeoutSec int64) (int64, error) {
	return s.setSandboxTimeout(ctx, grantID, sandboxID, timeoutSec, func(ref runtimev1alpha1.GrantSandboxRef) bool {
		return ref.Role == role
	}, func(g *runtimev1alpha1.SandboxGrant) int64 { return g.Spec.MaxSandboxSeconds })
}

// SetSandboxTimeoutAs is SetSandboxTimeout for a sandbox in any role.
// maxSec bounds the lifetime from the sandbox start instead of the grant cap.
func (s *Service) SetSandboxTimeoutAs(ctx context.Context, grantID, sandboxID string, timeoutSec, maxSec int64) (int64, error) {
	return s.setSandboxTimeout(ctx, grantID, sandboxID, timeoutSec, func(runtimev1alpha1.GrantSandboxRef) bool {
		return true
	}, func(*runtimev1alpha1.SandboxGrant) int64 { return maxSec })
}

// setSandboxTimeout updates the first running sandbox that match accepts and
// returns the timeout it set. A sandbox of a sandbox key runs until the key
// expires at most. A sandbox at the end of its max lifetime, or whose key
// expires within a second, is 403 timeout_not_allowed.
func (s *Service) setSandboxTimeout(ctx context.Context, grantID, sandboxID string, timeoutSec int64,
	match func(runtimev1alpha1.GrantSandboxRef) bool, capOf func(*runtimev1alpha1.SandboxGrant) int64) (int64, error) {
	if timeoutSec <= 0 {
		return 0, opErr(http.StatusBadRequest, "invalid_sandbox", "timeout must be > 0")
	}
	set := int64(0)
	err := s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		if err := usable(g, s.now()); err != nil {
			return err
		}
		maxSec := capOf(g)
		for i, ref := range g.Status.Sandboxes {
			if ref.ID != sandboxID || !match(ref) {
				continue
			}
			if ref.State != runtimev1alpha1.SandboxRunning {
				return opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
			}
			now := s.now()
			set = timeoutWithinLifetime(lifetimeStart(ref), now, timeoutSec, maxSec)
			if g.Spec.SandboxKey != nil && !g.Spec.ExpiresAt.IsZero() {
				set = min(set, int64(g.Spec.ExpiresAt.Sub(now)/time.Second))
			}
			if set < 1 {
				return opErr(http.StatusForbidden, "timeout_not_allowed",
					fmtDetail("%d > %d", timeoutSec, maxSec))
			}
			ref.TimeoutSec = set
			ref.TimeoutAt = metav1.NewTime(now.Add(time.Duration(set) * time.Second))
			g.Status.Sandboxes[i] = ref
			return nil
		}
		return opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
	})
	if err != nil {
		return 0, err
	}
	return set, nil
}

// lifetimeStart is the time a sandbox lifetime counts from: first running,
// else its create time.
func lifetimeStart(ref runtimev1alpha1.GrantSandboxRef) time.Time {
	if !ref.RunningAt.IsZero() {
		return ref.RunningAt.Time
	}
	return ref.StartedAt.Time
}

// timeoutWithinLifetime is timeoutSec lowered so that now plus it is within
// maxSec after started, below 1 when that time has passed. A zero start time
// lowers it to maxSec, and a maxSec of zero is unlimited.
func timeoutWithinLifetime(started, now time.Time, timeoutSec, maxSec int64) int64 {
	if maxSec <= 0 {
		return timeoutSec
	}
	left := maxSec
	if !started.IsZero() {
		left = int64(started.Add(time.Duration(maxSec)*time.Second).Sub(now) / time.Second)
	}
	return min(timeoutSec, maxSec, left)
}

// SandboxByID returns the sandbox recorded on any grant, with that grant.
// The bool is false when no grant has that id.
func (s *Service) SandboxByID(ctx context.Context, sandboxID string) (OwnedSandbox, bool, error) {
	if s == nil || sandboxID == "" {
		return OwnedSandbox{}, false, nil
	}
	grants, err := s.list(ctx)
	if err != nil {
		return OwnedSandbox{}, false, err
	}
	for i := range grants {
		for _, ref := range grants[i].Status.Sandboxes {
			if ref.ID == sandboxID {
				return ownedSandbox(&grants[i], ref), true, nil
			}
		}
	}
	return OwnedSandbox{}, false, nil
}

// ownedSandbox is the sandbox ref of the grant g with what g says about it.
func ownedSandbox(g *runtimev1alpha1.SandboxGrant, ref runtimev1alpha1.GrantSandboxRef) OwnedSandbox {
	mark, stated := g.Annotations[OwnerAdminAnnotation]
	return OwnedSandbox{GrantID: g.Name, UserID: g.Spec.Owner.UserID, MaxSandboxSeconds: g.Spec.MaxSandboxSeconds,
		SandboxKey: g.Spec.SandboxKey != nil, Owner: g.Labels[OwnerKeyLabel] == "true",
		OwnerAdmin: mark == "true", RoleStated: stated, Workspace: SandboxWorkspace(g, ref), Ref: ref}
}

// OwnedSandbox is a sandbox ref with the grant and owner it is charged to.
// MaxSandboxSeconds is the lifetime cap of that grant; zero is unlimited.
// SandboxKey is true when that grant is the record of a sandbox key. Owner is true when it is
// an owner record, and OwnerAdmin when that grant records its account as a system-admin.
// RoleStated is false when that grant does not state the role of its account.
// Workspace is the workspace the sandbox runs in, as SandboxWorkspace reads it.
type OwnedSandbox struct {
	GrantID           string
	UserID            string
	MaxSandboxSeconds int64
	SandboxKey        bool
	Owner             bool
	OwnerAdmin        bool
	RoleStated        bool
	Workspace         string
	Ref               runtimev1alpha1.GrantSandboxRef
}

// RoleSandbox returns the sandbox sandboxID of the record grantID with what the record says
// about it, when the sandbox belongs to role. Other roles are not found.
func (s *Service) RoleSandbox(ctx context.Context, grantID, role, sandboxID string) (OwnedSandbox, error) {
	g, err := s.get(ctx, grantID)
	if err != nil {
		return OwnedSandbox{}, err
	}
	for _, ref := range g.Status.Sandboxes {
		if ref.ID == sandboxID && ref.Role == role {
			return ownedSandbox(g, ref), nil
		}
	}
	return OwnedSandbox{}, opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
}

// FindSandbox returns the sandbox and its grant from any grant.
func (s *Service) FindSandbox(ctx context.Context, sandboxID string) (OwnedSandbox, error) {
	all, err := s.ListAllSandboxes(ctx)
	if err != nil {
		return OwnedSandbox{}, err
	}
	for _, sb := range all {
		if sb.Ref.ID == sandboxID {
			return sb, nil
		}
	}
	return OwnedSandbox{}, opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
}

// ListAllSandboxes returns the sandboxes recorded on every grant.
func (s *Service) ListAllSandboxes(ctx context.Context) ([]OwnedSandbox, error) {
	grants, err := s.list(ctx)
	if err != nil {
		return nil, err
	}
	var out []OwnedSandbox
	for i := range grants {
		for _, ref := range grants[i].Status.Sandboxes {
			out = append(out, ownedSandbox(&grants[i], ref))
		}
	}
	return out, nil
}

// Sandbox returns one sandbox when it belongs to the role. Other roles are not found.
func (s *Service) Sandbox(ctx context.Context, grantID, role, sandboxID string) (runtimev1alpha1.GrantSandboxRef, error) {
	g, err := s.get(ctx, grantID)
	if err != nil {
		return runtimev1alpha1.GrantSandboxRef{}, err
	}
	for _, ref := range g.Status.Sandboxes {
		if ref.ID == sandboxID && ref.Role == role {
			return ref, nil
		}
	}
	return runtimev1alpha1.GrantSandboxRef{}, opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
}

// placementPoll is how often AwaitPlacements reads the record.
const placementPoll = 200 * time.Millisecond

// HoldPlacement records, in one status update, that a replica places the sandbox sandboxID of
// the record grantID until lease from now, while the sandbox may be placed: the record is
// usable and the sandbox is not ended. A revoked or expired record is 401, and a sandbox that
// is ended, or whose record is deleted, is 404 sandbox_not_found. A repeat renews the hold.
func (s *Service) HoldPlacement(ctx context.Context, grantID, sandboxID string, lease time.Duration) error {
	err := s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		now := s.now()
		if err := usable(g, now); err != nil {
			return err
		}
		ref, idx := findSandbox(g, sandboxID)
		if idx < 0 || ref.State == runtimev1alpha1.SandboxEnded {
			return opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
		}
		g.Status.Sandboxes[idx].PlacingUntil = metav1.NewTime(now.Add(lease))
		return nil
	})
	if IsReason(err, "grant_not_found") {
		return opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
	}
	return err
}

// ReleasePlacement removes the hold of HoldPlacement from the sandbox sandboxID of the record
// grantID. A sandbox that holds none, and a record that is deleted, is a no-op.
func (s *Service) ReleasePlacement(ctx context.Context, grantID, sandboxID string) error {
	err := s.setStatus(ctx, grantID, func(g *runtimev1alpha1.SandboxGrant) error {
		if ref, idx := findSandbox(g, sandboxID); idx >= 0 && !ref.PlacingUntil.IsZero() {
			g.Status.Sandboxes[idx].PlacingUntil = metav1.Time{}
		}
		return nil
	})
	if IsReason(err, "grant_not_found") {
		return nil
	}
	return err
}

// AwaitPlacements waits until no sandbox of the record grantID is held by a placement
// (placing). It returns the number of sandboxes still held when ctx ends first. A record that
// is deleted holds none.
func (s *Service) AwaitPlacements(ctx context.Context, grantID string) (int, error) {
	for {
		g, err := s.get(ctx, grantID)
		if IsReason(err, "grant_not_found") {
			return 0, nil
		}
		if err != nil {
			return 0, err
		}
		held := 0
		for _, ref := range g.Status.Sandboxes {
			if placing(ref, s.now()) {
				held++
			}
		}
		if held == 0 {
			return 0, nil
		}
		timer := time.NewTimer(placementPoll)
		select {
		case <-ctx.Done():
			timer.Stop()
			return held, nil
		case <-timer.C:
		}
	}
}

// placing reports whether a placement holds ref at now: the hold is set and has not lapsed.
func placing(ref runtimev1alpha1.GrantSandboxRef, now time.Time) bool {
	return !ref.PlacingUntil.IsZero() && now.Before(ref.PlacingUntil.Time)
}

// ListRoleSandboxes returns the sandboxes recorded under one role.
func (s *Service) ListRoleSandboxes(ctx context.Context, grantID, role string) ([]runtimev1alpha1.GrantSandboxRef, error) {
	g, err := s.get(ctx, grantID)
	if err != nil {
		return nil, err
	}
	var out []runtimev1alpha1.GrantSandboxRef
	for _, ref := range g.Status.Sandboxes {
		if ref.Role == role {
			out = append(out, ref)
		}
	}
	return out, nil
}

// LookupAccess matches a sandbox id and access token.
// An unknown id is 404. An ended sandbox is 502 so the E2B SDK can see
// "was not found". A live sandbox with a different token is 401. A pending
// sandbox with an egress policy (EgressMetadataKey) is 502 sandbox_unavailable:
// it is reached only once the policy is applied.
func (s *Service) LookupAccess(ctx context.Context, sandboxID, token string) (runtimev1alpha1.GrantSandboxRef, error) {
	if sandboxID == "" || token == "" {
		return runtimev1alpha1.GrantSandboxRef{}, opErr(http.StatusUnauthorized, "invalid_token", "access token is required")
	}
	want := HashKey(token)
	list, err := s.list(ctx)
	if err != nil {
		return runtimev1alpha1.GrantSandboxRef{}, err
	}
	ended := false
	for i := range list {
		for _, ref := range list[i].Status.Sandboxes {
			if ref.ID != sandboxID {
				continue
			}
			if ref.State == runtimev1alpha1.SandboxEnded || (ref.AccessTokenHash == "" && len(ref.AccessTokenHashes) == 0) {
				ended = true
				continue
			}
			if !tokenHashMatches(ref, want) {
				return runtimev1alpha1.GrantSandboxRef{}, opErr(http.StatusUnauthorized, "invalid_token", "access token does not match")
			}
			if err := usable(&list[i], s.now()); err != nil {
				return runtimev1alpha1.GrantSandboxRef{}, err
			}
			if ref.State == runtimev1alpha1.SandboxPending && ref.Metadata[EgressMetadataKey] != "" {
				return runtimev1alpha1.GrantSandboxRef{}, opErr(http.StatusBadGateway, "sandbox_unavailable", "the sandbox is not running yet")
			}
			return ref, nil
		}
	}
	if ended {
		return runtimev1alpha1.GrantSandboxRef{}, opErr(http.StatusBadGateway, "sandbox_not_found", "the sandbox was not found")
	}
	return runtimev1alpha1.GrantSandboxRef{}, opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
}

func tokenHashes(ref runtimev1alpha1.GrantSandboxRef) []string {
	hashes := make([]string, 0, 1+len(ref.AccessTokenHashes))
	if ref.AccessTokenHash != "" {
		hashes = append(hashes, ref.AccessTokenHash)
	}
	hashes = append(hashes, ref.AccessTokenHashes...)
	return hashes
}

func tokenHashMatches(ref runtimev1alpha1.GrantSandboxRef, want string) bool {
	matched := 0
	for _, hash := range tokenHashes(ref) {
		matched |= subtle.ConstantTimeCompare([]byte(hash), []byte(want))
	}
	return matched == 1
}

// AuditDenied records a create that the grant refused, with the reason and detail of cause.
func (s *Service) AuditDenied(ctx context.Context, grantID, sandboxID string, cause error) {
	userID, userName, sessionID, appRunID := "", "", "", ""
	if g, err := s.get(ctx, grantID); err == nil {
		userID, userName = g.Spec.Owner.UserID, g.Spec.Owner.UserName
		sessionID, appRunID = g.Spec.Issuer.SessionID, g.Spec.Issuer.AppRunID
	}
	reason, detail := "", ""
	var oe *OpError
	if errors.As(cause, &oe) {
		reason, detail = oe.Reason, oe.Detail
	}
	s.auditReason(ctx, audit.EventSandboxDenied, grantID, sessionID, appRunID, userID, userName, sandboxID, reason, detail)
}

func beginOne(g *runtimev1alpha1.SandboxGrant, req BeginRequest, now time.Time) error {
	if err := usable(g, now); err != nil {
		return err
	}
	if req.SandboxID == "" || req.Role == "" || req.TemplateID == "" {
		return opErr(http.StatusBadRequest, "invalid_sandbox", "sandbox id, role, and template are required")
	}
	if req.TimeoutSec < 0 || req.PendingTimeoutSec < 0 {
		return opErr(http.StatusBadRequest, "invalid_sandbox", "timeouts must be >= 0")
	}
	if req.GPUs < 0 {
		return opErr(http.StatusBadRequest, "invalid_sandbox", "gpus must be >= 0")
	}
	for _, ref := range g.Status.Sandboxes {
		if req.IdempotencyKey != "" && ref.IdempotencyKey == req.IdempotencyKey {
			if ref.Role != req.Role {
				return opErr(http.StatusConflict, "idempotency_conflict", req.IdempotencyKey)
			}
			return &Replay{Ref: ref}
		}
		if ref.ID == req.SandboxID {
			return opErr(http.StatusConflict, "sandbox_exists", req.SandboxID)
		}
	}
	limit, ok := g.Spec.Roles[req.Role]
	if !ok {
		return opErr(http.StatusForbidden, "role_not_allowed", req.Role)
	}
	if !req.UserTemplate && !containsStr(limit.Templates, req.TemplateID) {
		return opErr(http.StatusForbidden, "template_not_allowed", req.TemplateID)
	}
	if g.Spec.MaxSandboxSeconds > 0 && req.TimeoutSec > g.Spec.MaxSandboxSeconds {
		return opErr(http.StatusForbidden, "timeout_not_allowed",
			fmtDetail("%d > %d", req.TimeoutSec, g.Spec.MaxSandboxSeconds))
	}
	if err := checkQuota(g, req.Role, limit, req.GPUs); err != nil {
		return err
	}
	if err := checkAccountQuota(g, req.Account, req.GPUs); err != nil {
		return err
	}
	usage := g.Status.Usage[req.Role]
	if g.Status.Usage == nil {
		g.Status.Usage = map[string]runtimev1alpha1.GrantRoleUsage{}
	}
	usage.Sandboxes++
	usage.GPUs += req.GPUs
	g.Status.Usage[req.Role] = usage
	g.Status.Sandboxes = append(g.Status.Sandboxes, runtimev1alpha1.GrantSandboxRef{
		ID:                req.SandboxID,
		Role:              req.Role,
		GPUs:              req.GPUs,
		SessionID:         req.SandboxID,
		StartedAt:         metav1.NewTime(now),
		Alias:             req.Alias,
		TemplateID:        req.TemplateID,
		Namespace:         req.Namespace,
		Workspace:         req.Workspace,
		State:             runtimev1alpha1.SandboxPending,
		TimeoutSec:        req.TimeoutSec,
		PendingTimeoutSec: req.PendingTimeoutSec,
		IdempotencyKey:    req.IdempotencyKey,
		RequestDigest:     req.RequestDigest,
		Resources:         req.Resources,
		AccessTokenHash:   req.AccessTokenHash,
		Sealed:            req.Sealed,
		Inputs:            append([]string(nil), req.Inputs...),
		Outputs:           append([]string(nil), req.Outputs...),
		Metadata:          copyMap(req.Metadata),
	})
	return nil
}

func endOne(g *runtimev1alpha1.SandboxGrant, sandboxID, reason string, now time.Time) error {
	ref, idx := findSandbox(g, sandboxID)
	if idx < 0 {
		return opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
	}
	if ref.State == runtimev1alpha1.SandboxEnded {
		return nil
	}
	seconds := chargedGPUSeconds(ref, now)
	ref.State = runtimev1alpha1.SandboxEnded
	ref.EndReason = capReason(reason)
	ref.EndedAt = metav1.NewTime(now)
	ref.AccessTokenHash = ""
	ref.AccessTokenHashes = nil
	ref.SandboxName = ""
	ref.Namespace = ""
	ref.NodeName = ""
	ref.Metadata = endedMetadata(ref.Metadata)
	ref.Inputs = nil
	ref.Outputs = nil
	g.Status.Sandboxes[idx] = ref
	if g.Status.Usage != nil {
		usage := g.Status.Usage[ref.Role]
		usage.Sandboxes--
		usage.GPUs -= ref.GPUs
		if usage.Sandboxes < 0 {
			usage.Sandboxes = 0
		}
		if usage.GPUs < 0 {
			usage.GPUs = 0
		}
		g.Status.Usage[ref.Role] = usage
	}
	if seconds > 0 {
		g.Status.GPUSeconds += seconds
	}
	return nil
}

// AsyncMetadataKey is the sandbox metadata key whose value "true" marks a
// create that returned before the sandbox was running.
const AsyncMetadataKey = "agent-sandbox.io/async"

// EgressMetadataKey is the sandbox metadata key that holds the egress policy
// the control plane applies before it marks the sandbox running.
const EgressMetadataKey = "agent-sandbox.io/egress-policy"

// endedMetadata is the metadata an ended ref keeps: only AsyncMetadataKey
// when it is "true", else nil.
func endedMetadata(md map[string]string) map[string]string {
	if md[AsyncMetadataKey] != "true" {
		return nil
	}
	return map[string]string{AsyncMetadataKey: "true"}
}

// chargedGPUSeconds is the GPU time a sandbox ending at now spends from the grant budget.
// Only running time counts: a sandbox that never left pending (queued, scheduling-gated,
// pulling its image) charges nothing. A running ref without runningAt predates the field
// and is charged from startedAt, as it was when it began.
func chargedGPUSeconds(ref runtimev1alpha1.GrantSandboxRef, now time.Time) int64 {
	if ref.GPUs <= 0 {
		return 0
	}
	from := ref.RunningAt
	if from.IsZero() {
		if ref.State != runtimev1alpha1.SandboxRunning {
			return 0
		}
		from = ref.StartedAt
	}
	if from.IsZero() {
		return 0
	}
	d := now.Sub(from.Time)
	if d <= 0 {
		return 0
	}
	return int64(d.Seconds()) * int64(ref.GPUs)
}

const maxEndedSandboxRefs = 1000

// compactEndedRefs retains recent ended refs for idempotency and audit while
// bounding the status size. Live refs, and refs a placement holds, are never removed.
func compactEndedRefs(g *runtimev1alpha1.SandboxGrant, now time.Time) bool {
	cutoff := now.Add(-retention)
	kept := make([]runtimev1alpha1.GrantSandboxRef, 0, len(g.Status.Sandboxes))
	ended := make([]runtimev1alpha1.GrantSandboxRef, 0, len(g.Status.Sandboxes))
	for _, ref := range g.Status.Sandboxes {
		if ref.State != runtimev1alpha1.SandboxEnded || placing(ref, now) {
			kept = append(kept, ref)
			continue
		}
		if !ref.EndedAt.IsZero() && ref.EndedAt.Time.Before(cutoff) {
			continue
		}
		ended = append(ended, ref)
	}
	if len(ended) > maxEndedSandboxRefs {
		ended = ended[len(ended)-maxEndedSandboxRefs:]
	}
	kept = append(kept, ended...)
	if len(kept) == len(g.Status.Sandboxes) {
		return false
	}
	g.Status.Sandboxes = kept
	return true
}

func findSandbox(g *runtimev1alpha1.SandboxGrant, sandboxID string) (runtimev1alpha1.GrantSandboxRef, int) {
	for i, ref := range g.Status.Sandboxes {
		if ref.ID == sandboxID {
			return ref, i
		}
	}
	return runtimev1alpha1.GrantSandboxRef{}, -1
}

func containsStr(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

func copyMap(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}
