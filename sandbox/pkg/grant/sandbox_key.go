// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"regexp"
	"sort"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/audit"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

const (
	// sandboxKeyIDPrefix starts the id of a sandbox key, which names its record.
	sandboxKeyIDPrefix = "key-"
	// defaultSandboxKeyTTL is the lifetime of a sandbox key issued without one.
	defaultSandboxKeyTTL = 24 * time.Hour
	// maxSandboxKeyTTL is the longest lifetime a sandbox key is issued with.
	maxSandboxKeyTTL = 30 * 24 * time.Hour
	// maxSandboxKeys is the number of usable sandbox keys one account holds.
	maxSandboxKeys = 256
)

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
	// TTLSeconds is the lifetime of the key; 0 is defaultSandboxKeyTTL.
	TTLSeconds int64
	// Mounts are the only directories the key may mount.
	Mounts []runtimev1alpha1.GrantMount
	// MaxSandboxes and MaxGPUs cap the key; nil is the cap of the account.
	MaxSandboxes *int32
	MaxGPUs      *int32
}

// SandboxKeyView is a sandbox key without its secret.
type SandboxKeyView struct {
	ID           string
	Name         string
	Workspace    string
	Mounts       []runtimev1alpha1.GrantMount
	MaxSandboxes int32
	MaxGPUs      int32
	ExpiresAt    time.Time
	// State is active, revoked or expired.
	State string
	// Sandboxes is the number of sandboxes the key holds in flight.
	Sandboxes int32
}

// AccountUsage is what the other records of an account hold in flight, and the quota of the account.
type AccountUsage struct {
	Sandboxes int32
	GPUs      int32
	Quota     OwnerQuota
}

// quotaFor is the quota of userID: the per-owner quota over the admin or default quota.
func (c *ownerConfig) quotaFor(userID string, admin bool) OwnerQuota {
	q := c.quota
	if admin {
		q = c.admin
	}
	if o, ok := c.owners[userID]; ok {
		q = o.over(q)
	}
	return q
}

// IssueSandboxKey creates the record of a sandbox key and returns the key, which is not stored.
// The key creates sandboxes as the account of req.Token in one workspace the account may use,
// within caps that do not exceed the quota of the account, until it expires or is revoked.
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
	ttl := time.Duration(req.TTLSeconds) * time.Second
	if req.TTLSeconds == 0 {
		ttl = defaultSandboxKeyTTL
	}
	if req.TTLSeconds < 0 || ttl > maxSandboxKeyTTL {
		return SandboxKeyView{}, "", invalidKeyRequest(fmtDetail("ttlSeconds must be 1 to %d", int64(maxSandboxKeyTTL/time.Second)))
	}
	if err := s.checkWorkspaces(ctx, req.Token, []string{req.Workspace}); err != nil {
		return SandboxKeyView{}, "", err
	}
	role, err := s.PlatformRole(ctx, req.Token)
	if err != nil {
		return SandboxKeyView{}, "", err
	}
	quota := cfg.quotaFor(userID, role == identity.RoleSystemAdmin)
	maxSandboxes, err := keyCap("maxSandboxes", req.MaxSandboxes, quota.MaxSandboxes)
	if err != nil {
		return SandboxKeyView{}, "", err
	}
	maxGPUs, err := keyCap("maxGpus", req.MaxGPUs, quota.MaxGPUs)
	if err != nil {
		return SandboxKeyView{}, "", err
	}
	held, err := s.sandboxKeys(ctx, userID)
	if err != nil {
		return SandboxKeyView{}, "", err
	}
	usableKeys := 0
	for i := range held {
		if usable(&held[i], s.now()) == nil {
			usableKeys++
		}
	}
	if usableKeys >= maxSandboxKeys {
		return SandboxKeyView{}, "", opErr(http.StatusTooManyRequests, "key_limit_exceeded",
			fmtDetail("the account holds %d sandbox keys, limit %d", usableKeys, maxSandboxKeys))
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
				Name:   req.Name,
				Mounts: append([]runtimev1alpha1.GrantMount(nil), req.Mounts...),
			},
		},
	}
	if err := s.client.Create(ctx, obj); err != nil {
		return SandboxKeyView{}, "", opWrap(http.StatusInternalServerError, "grant_create_failed", "", err)
	}
	if err := s.setStatus(ctx, id, func(g *runtimev1alpha1.SandboxGrant) error {
		g.Status.State = runtimev1alpha1.GrantStateActive
		g.Status.KeyHashes = hashes
		return nil
	}); err != nil {
		_ = s.client.Delete(ctx, obj)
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
	if err := s.CheckSandboxKey(ctx, userID, id); err != nil {
		return 0, err
	}
	out, err := s.Revoke(ctx, id)
	return out.Remaining, err
}

// CheckSandboxKey confirms that id is the record of a sandbox key of userID, in any state. A
// record of another account, and one that is not a sandbox key, is 404 key_not_found.
func (s *Service) CheckSandboxKey(ctx context.Context, userID, id string) error {
	g, err := s.get(ctx, id)
	if IsReason(err, "grant_not_found") || (err == nil && (g.Spec.SandboxKey == nil || g.Spec.Owner.UserID != userID)) {
		return opErr(http.StatusNotFound, "key_not_found", id)
	}
	return err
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
				return OwnedSandbox{GrantID: held[i].Name, UserID: userID, MaxSandboxSeconds: held[i].Spec.MaxSandboxSeconds, Ref: ref}, nil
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

// AccountUsage returns what the owner record and the sandbox keys of userID hold in flight, leaving
// out the record exclude, together with the quota of the account. It returns nil when the quota
// caps neither sandboxes nor GPUs.
func (s *Service) AccountUsage(ctx context.Context, userID string, admin bool, exclude string) (*AccountUsage, error) {
	if err := s.OwnerReady(); err != nil {
		return nil, err
	}
	quota := s.owner.Load().quotaFor(userID, admin)
	if quota.MaxSandboxes < 0 && quota.MaxGPUs < 0 {
		return nil, nil
	}
	list, err := s.list(ctx)
	if err != nil {
		return nil, err
	}
	out := &AccountUsage{Quota: quota}
	ownerRecord := OwnerGrantName(userID)
	for i := range list {
		g := &list[i]
		if g.Name == exclude || g.Spec.Owner.UserID != userID || (g.Name != ownerRecord && g.Spec.SandboxKey == nil) {
			continue
		}
		for _, usage := range g.Status.Usage {
			out.Sandboxes += usage.Sandboxes
			out.GPUs += usage.GPUs
		}
	}
	return out, nil
}

// checkAccountQuota refuses one more sandbox with gpus GPUs on g when it passes the quota of the
// account, counting what g and the other records of the account hold in flight.
func checkAccountQuota(g *runtimev1alpha1.SandboxGrant, account *AccountUsage, gpus int32) error {
	if account == nil {
		return nil
	}
	sandboxes, inUseGPUs := account.Sandboxes, account.GPUs
	for _, usage := range g.Status.Usage {
		sandboxes += usage.Sandboxes
		inUseGPUs += usage.GPUs
	}
	if account.Quota.MaxSandboxes >= 0 && sandboxes+1 > account.Quota.MaxSandboxes {
		return quotaExceeded("account sandboxes", 1, sandboxes, account.Quota.MaxSandboxes)
	}
	if account.Quota.MaxGPUs >= 0 && inUseGPUs+gpus > account.Quota.MaxGPUs {
		return quotaExceeded("account gpus", gpus, inUseGPUs, account.Quota.MaxGPUs)
	}
	return nil
}

// sandboxKeys returns the records of the sandbox keys userID issued.
func (s *Service) sandboxKeys(ctx context.Context, userID string) ([]runtimev1alpha1.SandboxGrant, error) {
	list, err := s.list(ctx)
	if err != nil {
		return nil, err
	}
	var out []runtimev1alpha1.SandboxGrant
	for i := range list {
		if list[i].Spec.SandboxKey != nil && list[i].Spec.Owner.UserID == userID {
			out = append(out, list[i])
		}
	}
	return out, nil
}

// sandboxKeyView renders the record of a sandbox key. A record past its expiry reads expired.
func sandboxKeyView(g *runtimev1alpha1.SandboxGrant, now time.Time) SandboxKeyView {
	out := SandboxKeyView{
		ID:        g.Name,
		Name:      g.Spec.SandboxKey.Name,
		Mounts:    append([]runtimev1alpha1.GrantMount(nil), g.Spec.SandboxKey.Mounts...),
		ExpiresAt: g.Spec.ExpiresAt.Time,
		State:     g.Status.State,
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
