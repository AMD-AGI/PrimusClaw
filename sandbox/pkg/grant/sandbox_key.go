// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/util/retry"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/audit"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

const (
	// sandboxKeyIDPrefix starts the id of a sandbox key, which names its record.
	sandboxKeyIDPrefix = "key-"
	// defaultSandboxKeyTTL is the shortest lifetime of a sandbox key issued without one (defaultKeyTTL).
	defaultSandboxKeyTTL = 24 * time.Hour
	// sandboxKeyTTLMargin is what defaultKeyTTL adds to the max lifetime of a sandbox.
	sandboxKeyTTLMargin = time.Hour
	// maxSandboxKeyTTL is the longest lifetime a sandbox key is issued with.
	maxSandboxKeyTTL = 30 * 24 * time.Hour
	// maxSandboxKeys is the number of usable sandbox keys one account holds.
	maxSandboxKeys = 256
	// accountRecheckAttempts is how many times BeginSandbox charges a sandbox whose charge takes
	// the account past its quota.
	accountRecheckAttempts = 4
	// accountRecheckBackoff bounds the wait before the second of those attempts; the bound doubles
	// with each further attempt.
	accountRecheckBackoff = 50 * time.Millisecond
	// SandboxKeyAccountLabel holds, on the record of a sandbox key and on a grant, the hash that
	// names the owner record of the account that issued the key or owns the grant.
	SandboxKeyAccountLabel = "agent-sandbox.io/sandbox-key-account"
)

// accountLabel is the SandboxKeyAccountLabel value of the sandbox keys and the grants of userID.
func accountLabel(userID string) string {
	return strings.TrimPrefix(OwnerGrantName(userID), "owner-")
}

// sandboxKeyName is the label an issuer may give a sandbox key.
var sandboxKeyName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)

// SandboxKeyRequest asks for a sandbox key of the account that presented ParentKey.
type SandboxKeyRequest struct {
	// Token is the introspection of ParentKey.
	Token identity.Token
	// ParentKey is the credential the account presented. It is stored sealed
	// and presented again on every create with the sandbox key.
	ParentKey string
	Name      string
	Workspace string
	// EgressPolicy restricts the modes the key can request at runtime.
	EgressPolicy string
	// TTLSeconds is the lifetime of the key; 0 is defaultKeyTTL.
	TTLSeconds int64
	// Mounts are the only directories the key may mount.
	Mounts []runtimev1alpha1.GrantMount
	// Templates are the only templates the key creates from; empty is every template the account may use.
	Templates []string
	// MaxSandboxes and MaxGPUs cap the key; nil is the cap of the account.
	MaxSandboxes *int32
	MaxGPUs      *int32
}

// SandboxKeyView is a sandbox key without its secret.
type SandboxKeyView struct {
	ID           string
	Name         string
	Workspace    string
	EgressPolicy string
	Mounts       []runtimev1alpha1.GrantMount
	Templates    []string
	MaxSandboxes int32
	MaxGPUs      int32
	ExpiresAt    time.Time
	// State is active, revoked or expired.
	State string
	// Sandboxes is the number of sandboxes the key holds in flight.
	Sandboxes int32
}

// AccountUsage is what the other records of an account hold in flight where a create counts, and
// the quota of the account there.
type AccountUsage struct {
	Sandboxes int64
	GPUs      int64
	Quota     OwnerQuota
	scope     accountScope
}

// accountScope names the sandboxes of an account that count against one quota: those of one
// workspace that has a section in the owner policy, or those of every workspace that has none.
type accountScope struct {
	workspace string
	sections  map[string]WorkspaceQuotas
}

// scope returns the accountScope of a sandbox that runs in workspace.
func (c *ownerConfig) scope(workspace string) accountScope {
	if _, ok := c.workspaces[workspace]; ok {
		return accountScope{workspace: workspace}
	}
	return accountScope{sections: c.workspaces}
}

// holds reports whether the sandbox ref of the record g counts in the scope.
func (a accountScope) holds(g *runtimev1alpha1.SandboxGrant, ref runtimev1alpha1.GrantSandboxRef) bool {
	workspace := SandboxWorkspace(g, ref)
	if a.workspace != "" {
		return workspace == a.workspace
	}
	_, section := a.sections[workspace]
	return !section
}

// held returns the sandboxes and GPUs the record g holds in flight in the scope.
func (a accountScope) held(g *runtimev1alpha1.SandboxGrant) (sandboxes, gpus int64) {
	for _, ref := range g.Status.Sandboxes {
		if ref.State != runtimev1alpha1.SandboxEnded && a.holds(g, ref) {
			sandboxes++
			gpus += int64(ref.GPUs)
		}
	}
	return sandboxes, gpus
}

// WorkspaceMetadataKey is the sandbox metadata key that names the workspace of a create.
const WorkspaceMetadataKey = "agent-sandbox.io/workspace"

// SandboxWorkspace returns the workspace the sandbox ref of the record g runs in: the one
// recorded on the ref, else the one the metadata of a sandbox on an owner record names, else
// the workspace of a sandbox key record. It returns "" when none of them is set.
func SandboxWorkspace(g *runtimev1alpha1.SandboxGrant, ref runtimev1alpha1.GrantSandboxRef) string {
	if ref.Workspace != "" {
		return ref.Workspace
	}
	if g.Labels[OwnerKeyLabel] == "true" {
		return ref.Metadata[WorkspaceMetadataKey]
	}
	if g.Spec.SandboxKey != nil && len(g.Spec.Owner.Workspaces) > 0 {
		return g.Spec.Owner.Workspaces[0]
	}
	return ""
}

// quotaFor is the quota of userID in workspace: the per-owner quota over the admin or default
// quota, and over it the section of the workspace read the same way.
func (c *ownerConfig) quotaFor(userID string, admin bool, workspace string) OwnerQuota {
	q := c.quota
	if admin {
		q = c.admin
	}
	if o, ok := c.owners[userID]; ok {
		q = o.over(q)
	}
	section, ok := c.workspaces[workspace]
	if !ok {
		return q
	}
	if role := section.Default; !admin && role != nil {
		q = role.over(q)
	}
	if role := section.Admin; admin && role != nil {
		q = role.over(q)
	}
	if o, ok := section.Owners[userID]; ok {
		q = o.over(q)
	}
	return q
}

// defaultKeyTTL returns the lifetime of a sandbox key issued without one: the larger of
// defaultSandboxKeyTTL and the max sandbox lifetime maxSec plus sandboxKeyTTLMargin, at most
// maxSandboxKeyTTL. A maxSec of 0 is unlimited and counts as the built-in max lifetime.
func defaultKeyTTL(maxSec int64, admin bool) time.Duration {
	if maxSec <= 0 {
		maxSec = BuiltInLifetime(admin)
	}
	maxSec = min(maxSec, int64(maxSandboxKeyTTL/time.Second))
	return min(max(defaultSandboxKeyTTL, time.Duration(maxSec)*time.Second+sandboxKeyTTLMargin), maxSandboxKeyTTL)
}

// IssueSandboxKey creates the record of a sandbox key and returns the key, which is not stored.
// The key creates sandboxes as the account of req.Token in one workspace the account may use,
// within caps that do not exceed the quota of the account, until it expires or is revoked.
// The usable keys of the account are counted before the record is created and again once it
// exists; a record that takes the account past the key limit is removed and the issue refused.
func (s *Service) IssueSandboxKey(ctx context.Context, req SandboxKeyRequest) (SandboxKeyView, string, error) {
	if err := s.OwnerReady(); err != nil {
		return SandboxKeyView{}, "", err
	}
	cfg := s.owner.Load()
	userID := req.Token.Subject
	if userID == "" {
		return SandboxKeyView{}, "", opErr(http.StatusUnauthorized, "invalid_key", "key has no subject")
	}
	if req.Name != "" && !sandboxKeyName.MatchString(req.Name) {
		return SandboxKeyView{}, "", invalidKeyRequest("name must be 1 to 63 characters of letters, digits, '.', '_' and '-'")
	}
	if req.Workspace == "" {
		return SandboxKeyView{}, "", invalidKeyRequest("workspace is required")
	}
	if req.EgressPolicy != "" && req.EgressPolicy != "llm-only" {
		return SandboxKeyView{}, "", invalidKeyRequest("egressPolicy must be llm-only when specified")
	}
	if req.TTLSeconds < 0 || req.TTLSeconds > int64(maxSandboxKeyTTL/time.Second) {
		return SandboxKeyView{}, "", invalidKeyRequest(fmtDetail("ttlSeconds must be 1 to %d", int64(maxSandboxKeyTTL/time.Second)))
	}
	if err := s.checkWorkspaces(ctx, req.Token, []string{req.Workspace}); err != nil {
		return SandboxKeyView{}, "", err
	}
	role, err := s.PlatformRole(ctx, req.Token)
	if err != nil {
		return SandboxKeyView{}, "", err
	}
	admin := role == identity.RoleSystemAdmin
	quota := cfg.quotaFor(userID, admin, req.Workspace)
	ttl := time.Duration(req.TTLSeconds) * time.Second
	if req.TTLSeconds == 0 {
		ttl = defaultKeyTTL(quota.MaxSandboxSeconds, admin)
	}
	maxSandboxes, err := keyCap("maxSandboxes", req.MaxSandboxes, quota.MaxSandboxes)
	if err != nil {
		return SandboxKeyView{}, "", err
	}
	maxGPUs, err := keyCap("maxGpus", req.MaxGPUs, quota.MaxGPUs)
	if err != nil {
		return SandboxKeyView{}, "", err
	}
	usableKeys, err := s.usableSandboxKeys(ctx, userID)
	if err != nil {
		return SandboxKeyView{}, "", err
	}
	if usableKeys >= s.keyLimit() {
		return SandboxKeyView{}, "", s.keyLimitExceeded(usableKeys)
	}
	if len(s.dataKey) == 0 {
		return SandboxKeyView{}, "", opErr(http.StatusServiceUnavailable, "grant_data_key_missing", "GRANT_DATA_KEY is not configured")
	}
	sealed, err := Seal(s.dataKey, []byte(req.ParentKey))
	if err != nil {
		return SandboxKeyView{}, "", opWrap(http.StatusInternalServerError, "grant_seal_failed", "", err)
	}
	id, err := newSandboxKeyID()
	if err != nil {
		return SandboxKeyView{}, "", opWrap(http.StatusInternalServerError, "grant_key_failed", "", err)
	}
	key, err := NewE2BKey()
	if err != nil {
		return SandboxKeyView{}, "", opWrap(http.StatusInternalServerError, "grant_key_failed", "", err)
	}
	hashes := map[string]string{cfg.role: HashKey(key)}
	userName := req.Token.Username
	if userName == "" {
		userName = req.Token.Email
	}
	obj := &runtimev1alpha1.SandboxGrant{
		ObjectMeta: metav1.ObjectMeta{
			Name:        id,
			Namespace:   s.namespace,
			Labels:      map[string]string{SandboxKeyAccountLabel: accountLabel(userID)},
			Annotations: map[string]string{runtimev1alpha1.AnnGrantKeyHashes: FormatKeyHashes(hashes)},
		},
		Spec: runtimev1alpha1.SandboxGrantSpec{
			Owner:                 runtimev1alpha1.GrantOwner{UserID: userID, UserName: userName, Workspaces: []string{req.Workspace}},
			Issuer:                runtimev1alpha1.GrantIssuer{SessionID: id, AppRunID: ownerAppRunID},
			Roles:                 map[string]runtimev1alpha1.GrantRole{cfg.role: {MaxSandboxes: maxSandboxes, MaxGPUs: maxGPUs}},
			MaxSandboxSeconds:     quota.MaxSandboxSeconds,
			ExpiresAt:             expiresAtTime(s.now().Add(ttl)),
			PlatformKeyCiphertext: sealed,
			SandboxKey: &runtimev1alpha1.GrantSandboxKey{
				Name:         req.Name,
				EgressPolicy: req.EgressPolicy,
				Mounts:       append([]runtimev1alpha1.GrantMount(nil), req.Mounts...),
				Templates:    append([]string(nil), req.Templates...),
			},
		},
	}
	if req.EgressPolicy != "" {
		obj.Annotations[sandboxKeyEgressAnnotation] = req.EgressPolicy
	}
	if len(req.Templates) > 0 {
		obj.Annotations[sandboxKeyTemplatesAnnotation] = strings.Join(req.Templates, ",")
	}
	if err := s.client.Create(ctx, obj); err != nil {
		return SandboxKeyView{}, "", opWrap(http.StatusInternalServerError, "grant_create_failed", "", err)
	}
	// The record counts as a usable key from its creation, so keys issued at the same moment by
	// any replica see each other here; the record that takes the account past the limit is removed.
	if usableKeys, err = s.usableSandboxKeys(ctx, userID); err != nil || usableKeys > s.keyLimit() {
		if rmErr := s.client.Delete(context.WithoutCancel(ctx), obj); rmErr != nil {
			log.Warn("sandbox key record removal failed", "grant", id, "error", rmErr)
		}
		if err != nil {
			return SandboxKeyView{}, "", err
		}
		return SandboxKeyView{}, "", s.keyLimitExceeded(usableKeys - 1)
	}
	if err := s.setStatus(ctx, id, func(g *runtimev1alpha1.SandboxGrant) error {
		if err := usable(g, s.now()); err != nil {
			return err
		}
		// Activate only after the API server has persisted the requested restriction.
		if g.Spec.SandboxKey == nil || g.Spec.SandboxKey.EgressPolicy != req.EgressPolicy {
			return opErr(http.StatusInternalServerError, "egress_policy_not_stored",
				"the SandboxGrant CRD of the cluster does not store spec.sandboxKey.egressPolicy; apply the CRD of this release")
		}
		if !slices.Equal(g.Spec.SandboxKey.Templates, req.Templates) {
			return opErr(http.StatusInternalServerError, "templates_not_stored",
				"the SandboxGrant CRD of the cluster does not store spec.sandboxKey.templates; apply the CRD of this release")
		}
		g.Status.State = runtimev1alpha1.GrantStateActive
		g.Status.KeyHashes = hashes
		return nil
	}); err != nil {
		if rmErr := s.client.Delete(context.WithoutCancel(ctx), obj); rmErr != nil {
			log.Warn("sandbox key record removal failed", "grant", id, "error", rmErr)
		}
		return SandboxKeyView{}, "", opWrap(http.StatusInternalServerError, "grant_status_failed", "", err)
	}
	s.audit(ctx, audit.EventGrantCreated, id, id, ownerAppRunID, userID, userName, "")
	obj.Status.State = runtimev1alpha1.GrantStateActive
	return sandboxKeyView(obj, s.now()), key, nil
}

// ListSandboxKeys returns the sandbox keys of userID whose records still exist, oldest first.
func (s *Service) ListSandboxKeys(ctx context.Context, userID string) ([]SandboxKeyView, error) {
	held, err := s.sandboxKeys(ctx, userID)
	if err != nil {
		return nil, err
	}
	sort.Slice(held, func(i, j int) bool {
		if !held[i].CreationTimestamp.Equal(&held[j].CreationTimestamp) {
			return held[i].CreationTimestamp.Before(&held[j].CreationTimestamp)
		}
		return held[i].Name < held[j].Name
	})
	out := make([]SandboxKeyView, 0, len(held))
	for i := range held {
		out = append(out, sandboxKeyView(&held[i], s.now()))
	}
	return out, nil
}

// RevokeSandboxKey revokes the sandbox key id of userID and ends its sandboxes. It returns the
// number of sandboxes still being reclaimed. A key of another account is 404 key_not_found.
func (s *Service) RevokeSandboxKey(ctx context.Context, userID, id string) (int, error) {
	if _, err := s.CheckSandboxKey(ctx, userID, id); err != nil {
		return 0, err
	}
	out, err := s.Revoke(ctx, id)
	return out.Remaining, err
}

// RemoveSandboxKey deletes the record of the sandbox key id of userID when the key is revoked or
// expired, holds no sandbox in flight, none a placement holds (placing) and has no ended sandbox
// left (endedLeftover); any other record is kept. A record that does not exist, and one of
// another account, is 404 key_not_found.
func (s *Service) RemoveSandboxKey(ctx context.Context, userID, id string) error {
	if _, err := s.CheckSandboxKey(ctx, userID, id); err != nil {
		return err
	}
	_, err := s.removeEndedKey(ctx, id)
	return err
}

// removeEndedKey deletes the record name when it is the record of a sandbox key that is revoked
// or expired, holds no sandbox in flight, none a placement holds (placing) and has no ended
// sandbox left (endedLeftover). It reports whether the record is gone. The record is read,
// its sandboxes are looked up and it is deleted at the version that was read, without the
// write lock of the record; a record that was written in between is read again.
func (s *Service) removeEndedKey(ctx context.Context, name string) (bool, error) {
	gone := false
	err := retry.RetryOnConflict(conflictBackoff, func() error {
		g, err := s.get(ctx, name)
		if IsReason(err, "grant_not_found") {
			gone = true
			return nil
		}
		if err != nil {
			return err
		}
		if g.Spec.SandboxKey == nil || usable(g, s.now()) == nil {
			return nil
		}
		for _, ref := range g.Status.Sandboxes {
			if ref.State != runtimev1alpha1.SandboxEnded || placing(ref, s.now()) {
				return nil
			}
		}
		if s.endedLeftover(ctx, g) {
			return nil
		}
		version := g.ResourceVersion
		err = s.client.Delete(ctx, g, ctrlclient.Preconditions{ResourceVersion: &version})
		if err == nil || apierrors.IsNotFound(err) {
			gone = true
			return nil
		}
		return err
	})
	return gone, err
}

// endedLeftover reports whether a sandbox of g that ended within endedSweepWindow is still
// present, or cannot be told to be gone. It is false without a SandboxExists.
func (s *Service) endedLeftover(ctx context.Context, g *runtimev1alpha1.SandboxGrant) bool {
	if s.exists == nil {
		return false
	}
	cutoff := s.now().Add(-endedSweepWindow)
	for _, ref := range g.Status.Sandboxes {
		if ref.State != runtimev1alpha1.SandboxEnded || ref.EndedAt.IsZero() || ref.EndedAt.Time.Before(cutoff) {
			continue
		}
		present, err := s.exists.Exists(ctx, SandboxRef{ID: ref.ID, Role: ref.Role, GPUs: ref.GPUs, SessionID: ref.SessionID})
		if err != nil || present {
			return true
		}
	}
	return false
}

// ConfirmDeleted reclaims again each sandbox of the record grantID that ended within
// endedSweepWindow and still runs, and returns the number that still run after it or cannot be
// told to be deleted. A sandbox that is being deleted is not counted. It is 0 without a
// SandboxLive, and for a record that is deleted.
func (s *Service) ConfirmDeleted(ctx context.Context, grantID string) (int, error) {
	check, ok := s.exists.(SandboxLive)
	if !ok {
		return 0, nil
	}
	g, err := s.get(ctx, grantID)
	if IsReason(err, "grant_not_found") {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	left := 0
	cutoff := s.now().Add(-endedSweepWindow)
	for _, ref := range g.Status.Sandboxes {
		if ref.State != runtimev1alpha1.SandboxEnded || ref.EndedAt.IsZero() || ref.EndedAt.Time.Before(cutoff) {
			continue
		}
		sb := SandboxRef{ID: ref.ID, Role: ref.Role, GPUs: ref.GPUs, SessionID: ref.SessionID}
		live, err := check.Live(ctx, sb)
		if err == nil && live && s.reclaimer != nil {
			if err = s.reclaimer.Reclaim(ctx, sb); err == nil {
				live, err = check.Live(ctx, sb)
			}
		}
		if err != nil {
			log.Warn("ended sandbox is not confirmed deleted", "grant", g.Name, "sandbox", ref.ID, "error", err)
		}
		if err != nil || live {
			left++
		}
	}
	return left, nil
}

// labelAccount sets SandboxKeyAccountLabel on the record name when it is the record of a
// sandbox key or a grant that does not carry the label.
func (s *Service) labelAccount(ctx context.Context, name string) error {
	return s.rewrite(name, func() error {
		g, err := s.get(ctx, name)
		if err != nil {
			return err
		}
		if !needsAccountLabel(g) {
			return nil
		}
		if g.Labels == nil {
			g.Labels = map[string]string{}
		}
		g.Labels[SandboxKeyAccountLabel] = accountLabel(g.Spec.Owner.UserID)
		return s.client.Update(ctx, g)
	})
}

// CheckSandboxKey confirms that id is the record of a sandbox key of userID, in any state, and
// returns the role the key was issued with. A record of another account, and one that is not a
// sandbox key, is 404 key_not_found.
func (s *Service) CheckSandboxKey(ctx context.Context, userID, id string) (string, error) {
	g, err := s.get(ctx, id)
	if IsReason(err, "grant_not_found") || (err == nil && (g.Spec.SandboxKey == nil || g.Spec.Owner.UserID != userID)) {
		return "", opErr(http.StatusNotFound, "key_not_found", id)
	}
	if err != nil {
		return "", err
	}
	for role := range g.Spec.Roles {
		return role, nil
	}
	return "", nil
}

// FindSandboxKeySandbox returns the sandbox sandboxID when a sandbox key of userID holds it, with
// the record of that key. A sandbox no key of userID holds is 404 sandbox_not_found.
func (s *Service) FindSandboxKeySandbox(ctx context.Context, userID, sandboxID string) (OwnedSandbox, error) {
	held, err := s.sandboxKeys(ctx, userID)
	if err != nil {
		return OwnedSandbox{}, err
	}
	for i := range held {
		for _, ref := range held[i].Status.Sandboxes {
			if ref.ID == sandboxID {
				return ownedSandbox(&held[i], ref), nil
			}
		}
	}
	return OwnedSandbox{}, opErr(http.StatusNotFound, "sandbox_not_found", sandboxID)
}

// CheckSandboxKeyOwner confirms that the credential sealed in the record of a sandbox key is still
// active for the account that issued the key and that the account may use workspace. It returns
// the credential and whether the account is a system-admin.
func (s *Service) CheckSandboxKeyOwner(ctx context.Context, grantID, workspace string) (string, bool, error) {
	key, tok, err := s.grantOwner(ctx, grantID, workspace)
	if err != nil {
		return "", false, err
	}
	role, err := s.PlatformRole(ctx, tok)
	if err != nil {
		return "", false, err
	}
	return key, role == identity.RoleSystemAdmin, nil
}

// AccountUsage returns what the owner record, the sandbox keys and the grants of userID hold in
// flight where a sandbox of workspace counts, leaving out the record exclude, together with the
// quota of the account in workspace. A workspace with a section in the owner policy counts its
// own sandboxes, and the workspaces without one count theirs together. It returns nil when the
// quota caps neither sandboxes nor GPUs.
func (s *Service) AccountUsage(ctx context.Context, userID string, admin bool, workspace, exclude string) (*AccountUsage, error) {
	if err := s.OwnerReady(); err != nil {
		return nil, err
	}
	cfg := s.owner.Load()
	quota := cfg.quotaFor(userID, admin, workspace)
	if quota.MaxSandboxes < 0 && quota.MaxGPUs < 0 {
		return nil, nil
	}
	out := &AccountUsage{Quota: quota, scope: cfg.scope(workspace)}
	var err error
	if out.Sandboxes, out.GPUs, err = s.accountHeld(ctx, userID, exclude, out.scope); err != nil {
		return nil, err
	}
	return out, nil
}

// GrantAccount returns the account that owns the grant grantID and whether it is a
// system-admin, as recorded on the grant. A grant without the record takes it from the
// platform key sealed in the grant and records it. ok is false where no owner policy is
// applied, or the grant has no record and no identity client is configured, as no account has
// a quota there.
func (s *Service) GrantAccount(ctx context.Context, grantID string) (userID string, admin, ok bool, err error) {
	if s.owner.Load() == nil {
		return "", false, false, nil
	}
	g, err := s.get(ctx, grantID)
	if err != nil {
		return "", false, false, err
	}
	if mark, recorded := g.Annotations[OwnerAdminAnnotation]; recorded {
		return g.Spec.Owner.UserID, mark == "true", true, nil
	}
	if s.identity == nil {
		return "", false, false, nil
	}
	_, tok, err := s.sealedOwner(ctx, g)
	if err != nil {
		return "", false, false, err
	}
	if admin, err = s.recordAccount(ctx, grantID, tok); err != nil {
		return "", false, false, err
	}
	return g.Spec.Owner.UserID, admin, true, nil
}

// GrantLifetimeCap returns the longest lifetime the owner policy gives a sandbox of the account
// that owns the grant grantID in workspace, in seconds; zero is unlimited. A grant that does
// not state the role of its account, and whose platform key is no longer active, is held to the
// quota of a user, and no role is recorded. ok is that of GrantAccount.
func (s *Service) GrantLifetimeCap(ctx context.Context, grantID, workspace string) (maxSec int64, ok bool, err error) {
	userID, admin, ok, err := s.GrantAccount(ctx, grantID)
	if IsReason(err, "platform_key_rejected") {
		g, err := s.get(ctx, grantID)
		if err != nil {
			return 0, false, err
		}
		return s.AccountLifetimeCap(g.Spec.Owner.UserID, false, workspace), true, nil
	}
	if err != nil || !ok {
		return 0, false, err
	}
	return s.AccountLifetimeCap(userID, admin, workspace), true, nil
}

// AccountQuota returns the quota the owner policy gives userID in workspace. ok is false
// while no owner policy is applied.
func (s *Service) AccountQuota(userID string, admin bool, workspace string) (quota OwnerQuota, ok bool) {
	cfg := s.owner.Load()
	if cfg == nil {
		return OwnerQuota{}, false
	}
	return cfg.quotaFor(userID, admin, workspace), true
}

// AccountLifetimeCap returns the longest lifetime the owner policy gives a sandbox of userID in
// workspace, in seconds; zero is unlimited.
func (s *Service) AccountLifetimeCap(userID string, admin bool, workspace string) int64 {
	cfg := s.owner.Load()
	if cfg == nil {
		return 0
	}
	return cfg.quotaFor(userID, admin, workspace).MaxSandboxSeconds
}

// accountHeld returns the sandboxes and GPUs the owner record, the sandbox key records and the
// grants of userID hold in flight in scope, leaving out the record exclude. The owner record is
// read by name and the other records as accountRecords reads them.
func (s *Service) accountHeld(ctx context.Context, userID, exclude string, scope accountScope) (sandboxes, gpus int64, err error) {
	records, err := s.accountRecords(ctx, userID)
	if err != nil {
		return 0, 0, err
	}
	owner, err := s.get(ctx, OwnerGrantName(userID))
	switch {
	case err == nil && owner.Spec.Owner.UserID == userID:
		records = append(records, *owner)
	case err != nil && !IsReason(err, "grant_not_found"):
		return 0, 0, err
	}
	for i := range records {
		if records[i].Name == exclude {
			continue
		}
		held, heldGPUs := scope.held(&records[i])
		sandboxes += held
		gpus += heldGPUs
	}
	return sandboxes, gpus, nil
}

// recheckAccount reads what every record of the account userID holds in flight, the sandbox req
// charged included, and refuses a total that passes the quota of the account.
func (s *Service) recheckAccount(ctx context.Context, userID string, req BeginRequest) error {
	sandboxes, gpus, err := s.accountHeld(ctx, userID, "", req.Account.scope)
	if err != nil {
		return err
	}
	quota := req.Account.Quota
	if quota.MaxSandboxes >= 0 && sandboxes > int64(quota.MaxSandboxes) {
		return quotaExceeded("account sandboxes", 1, sandboxes-1, int64(quota.MaxSandboxes))
	}
	if quota.MaxGPUs >= 0 && gpus > int64(quota.MaxGPUs) {
		return quotaExceeded("account gpus", int64(req.GPUs), gpus-int64(req.GPUs), int64(quota.MaxGPUs))
	}
	return nil
}

// checkAccountQuota refuses one more sandbox with gpus GPUs on g when it passes the quota of the
// account, counting what g and the other records of the account hold in flight where the
// sandbox counts. The sums are 64-bit.
func checkAccountQuota(g *runtimev1alpha1.SandboxGrant, account *AccountUsage, gpus int32) error {
	if account == nil {
		return nil
	}
	sandboxes, inUseGPUs := account.scope.held(g)
	sandboxes += account.Sandboxes
	inUseGPUs += account.GPUs
	if account.Quota.MaxSandboxes >= 0 && sandboxes+1 > int64(account.Quota.MaxSandboxes) {
		return quotaExceeded("account sandboxes", 1, sandboxes, int64(account.Quota.MaxSandboxes))
	}
	if account.Quota.MaxGPUs >= 0 && inUseGPUs+int64(gpus) > int64(account.Quota.MaxGPUs) {
		return quotaExceeded("account gpus", int64(gpus), inUseGPUs, int64(account.Quota.MaxGPUs))
	}
	return nil
}

// sandboxKeys returns the records of the sandbox keys userID issued, as accountRecords reads them.
func (s *Service) sandboxKeys(ctx context.Context, userID string) ([]runtimev1alpha1.SandboxGrant, error) {
	records, err := s.accountRecords(ctx, userID)
	if err != nil {
		return nil, err
	}
	var out []runtimev1alpha1.SandboxGrant
	for i := range records {
		if records[i].Spec.SandboxKey != nil {
			out = append(out, records[i])
		}
	}
	return out, nil
}

// accountRecords returns the records of userID beside its owner record: those of the sandbox
// keys it issued and the grants it owns. They are listed by SandboxKeyAccountLabel once a reap
// has seen the label on every such record, and picked out of every record until then.
func (s *Service) accountRecords(ctx context.Context, userID string) ([]runtimev1alpha1.SandboxGrant, error) {
	opts := []ctrlclient.ListOption{ctrlclient.InNamespace(s.namespace)}
	if s.keysLabelled.Load() {
		opts = append(opts, ctrlclient.MatchingLabels{SandboxKeyAccountLabel: accountLabel(userID)})
	}
	var list runtimev1alpha1.SandboxGrantList
	if err := s.reader.List(ctx, &list, opts...); err != nil {
		return nil, opWrap(http.StatusInternalServerError, "grant_list_failed", "", err)
	}
	owner := OwnerGrantName(userID)
	var out []runtimev1alpha1.SandboxGrant
	for i := range list.Items {
		if list.Items[i].Spec.Owner.UserID == userID && list.Items[i].Name != owner {
			out = append(out, list.Items[i])
		}
	}
	return out, nil
}

// needsAccountLabel reports whether g is the record of a sandbox key or a grant that does not
// carry SandboxKeyAccountLabel. An owner record is read by its name and carries no such label.
func needsAccountLabel(g *runtimev1alpha1.SandboxGrant) bool {
	return g.Labels[OwnerKeyLabel] != "true" && g.Labels[SandboxKeyAccountLabel] == ""
}

// usableSandboxKeys counts the sandbox keys of userID that are neither revoked nor expired.
func (s *Service) usableSandboxKeys(ctx context.Context, userID string) (int, error) {
	held, err := s.sandboxKeys(ctx, userID)
	if err != nil {
		return 0, err
	}
	n := 0
	for i := range held {
		if usable(&held[i], s.now()) == nil {
			n++
		}
	}
	return n, nil
}

// keyLimit is the number of usable sandbox keys one account holds.
func (s *Service) keyLimit() int {
	if s.maxKeys > 0 {
		return s.maxKeys
	}
	return maxSandboxKeys
}

// keyLimitExceeded is the 429 of an account that holds held usable sandbox keys.
func (s *Service) keyLimitExceeded(held int) error {
	return opErr(http.StatusTooManyRequests, "key_limit_exceeded",
		fmtDetail("the account holds %d sandbox keys, limit %d", held, s.keyLimit()))
}

// sandboxKeyEgressAnnotation repeats, on the record of a sandbox key, the egress policy the key
// was issued with. It stays when a CRD without spec.sandboxKey.egressPolicy is applied.
const sandboxKeyEgressAnnotation = "agent-sandbox.io/sandbox-key-egress-policy"

// sandboxKeyTemplatesAnnotation repeats, on the record of a sandbox key, the templates the key was
// issued with, separated by commas. It stays when a CRD without spec.sandboxKey.templates is applied.
const sandboxKeyTemplatesAnnotation = "agent-sandbox.io/sandbox-key-templates"

// sandboxKeyLimits returns a copy of the limits of the sandbox key record g, with the egress
// policy of sandboxKeyEgressAnnotation and the templates of sandboxKeyTemplatesAnnotation where
// the spec has none. It returns nil for a record that has none of them, which is no sandbox key.
func sandboxKeyLimits(g *runtimev1alpha1.SandboxGrant) *runtimev1alpha1.GrantSandboxKey {
	limits := g.Spec.SandboxKey.DeepCopy()
	policy, templates := g.Annotations[sandboxKeyEgressAnnotation], g.Annotations[sandboxKeyTemplatesAnnotation]
	if policy == "" && templates == "" {
		return limits
	}
	if limits == nil {
		limits = &runtimev1alpha1.GrantSandboxKey{}
	}
	if limits.EgressPolicy == "" {
		limits.EgressPolicy = policy
	}
	if len(limits.Templates) == 0 && templates != "" {
		limits.Templates = strings.Split(templates, ",")
	}
	return limits
}

// sandboxKeyView renders the record of a sandbox key. A record past its expiry reads expired.
func sandboxKeyView(g *runtimev1alpha1.SandboxGrant, now time.Time) SandboxKeyView {
	limits := sandboxKeyLimits(g)
	out := SandboxKeyView{
		ID:           g.Name,
		Name:         g.Spec.SandboxKey.Name,
		EgressPolicy: limits.EgressPolicy,
		Mounts:       limits.Mounts,
		Templates:    limits.Templates,
		ExpiresAt:    g.Spec.ExpiresAt.Time,
		State:        g.Status.State,
	}
	if len(g.Spec.Owner.Workspaces) > 0 {
		out.Workspace = g.Spec.Owner.Workspaces[0]
	}
	for _, limit := range g.Spec.Roles {
		out.MaxSandboxes, out.MaxGPUs = limit.MaxSandboxes, limit.MaxGPUs
	}
	for _, usage := range g.Status.Usage {
		out.Sandboxes += usage.Sandboxes
	}
	if out.State == runtimev1alpha1.GrantStateActive && !now.Before(out.ExpiresAt) {
		out.State = runtimev1alpha1.GrantStateExpired
	}
	return out
}

// keyCap returns the cap of a sandbox key: the requested one, or the cap of the account when none
// is requested. A negative cap, and one above a limited cap of the account, is 400 invalid_key_request.
func keyCap(field string, requested *int32, account int32) (int32, error) {
	if requested == nil {
		return account, nil
	}
	if *requested < 0 {
		return 0, invalidKeyRequest(field + " must be >= 0")
	}
	if account >= 0 && *requested > account {
		return 0, invalidKeyRequest(fmtDetail("%s %d exceeds the quota of the account, %d", field, *requested, account))
	}
	return *requested, nil
}

// invalidKeyRequest is the 400 of a malformed sandbox key request.
func invalidKeyRequest(detail string) error {
	return opErr(http.StatusBadRequest, "invalid_key_request", detail)
}

// newSandboxKeyID returns "key-" plus 20 hex characters.
func newSandboxKeyID() (string, error) {
	buf := make([]byte, 10)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return sandboxKeyIDPrefix + hex.EncodeToString(buf), nil
}
