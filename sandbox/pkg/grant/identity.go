// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/authz"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// Introspector validates an identity provider key.
type Introspector interface {
	Introspect(ctx context.Context, key string) (identity.Token, error)
}

// Authorizer answers workspace and platform permission questions for an identity subject.
type Authorizer interface {
	CanUseWorkspace(ctx context.Context, tok identity.Token, ws string) (bool, error)
	CanUseAllWorkspaces(ctx context.Context, tok identity.Token) (bool, error)
	PlatformRole(ctx context.Context, tok identity.Token) (string, error)
	ChooseWorkspace(ctx context.Context, tok identity.Token, requested string) (string, error)
}

// PrivilegedAuthorizer answers whether an identity subject may run privileged sandboxes in a workspace.
type PrivilegedAuthorizer interface {
	CanUsePrivileged(ctx context.Context, tok identity.Token, ws string) (bool, error)
}

// CheckPrivileged rejects a privileged sandbox in workspace ws that the subject may not run.
// With workspace SAR off it accepts and leaves the decision to the SaFE Workload admission.
func (s *Service) CheckPrivileged(ctx context.Context, tok identity.Token, ws string) error {
	if !s.reviewOwner {
		return nil
	}
	az, ok := s.authz.(PrivilegedAuthorizer)
	if !ok {
		return opErr(http.StatusServiceUnavailable, "membership_unavailable", "authorization client cannot review privileged sandboxes")
	}
	allowed, err := az.CanUsePrivileged(ctx, tok, ws)
	if err != nil {
		return membershipErr(err, ws)
	}
	if !allowed {
		return opErr(http.StatusForbidden, "privileged_not_allowed", "user may not run privileged sandboxes in workspace "+ws)
	}
	return nil
}

// HoldsPrivileged reports whether the subject may run privileged sandboxes in workspace ws.
// With workspace SAR off, or an authorization client that cannot review it, it reports false.
func (s *Service) HoldsPrivileged(ctx context.Context, tok identity.Token, ws string) (bool, error) {
	if !s.reviewOwner {
		return false, nil
	}
	az, ok := s.authz.(PrivilegedAuthorizer)
	if !ok {
		return false, nil
	}
	allowed, err := az.CanUsePrivileged(ctx, tok, ws)
	if err != nil {
		return false, membershipErr(err, ws)
	}
	return allowed, nil
}

// ownerToken introspects a delegated platform key and requires its subject to be userID.
func (s *Service) ownerToken(ctx context.Context, platformKey, userID string) (identity.Token, error) {
	if s.identity == nil {
		return identity.Token{}, opErr(http.StatusServiceUnavailable, "identity_unavailable", "identity client is not configured")
	}
	tok, err := s.identity.Introspect(ctx, platformKey)
	if errors.Is(err, identity.ErrInactive) {
		return identity.Token{}, opErr(http.StatusForbidden, "platform_key_rejected", "platform key was rejected")
	}
	if err != nil {
		return identity.Token{}, opWrap(http.StatusServiceUnavailable, "identity_unavailable", "identity is temporarily unavailable", err)
	}
	if tok.Subject != userID {
		return identity.Token{}, opErr(http.StatusForbidden, "user_mismatch", "platform key user does not match owner.userId")
	}
	return tok, nil
}

// checkWorkspaces rejects any workspace the subject may not use.
func (s *Service) checkWorkspaces(ctx context.Context, tok identity.Token, workspaces []string) error {
	if s.authz == nil {
		return opErr(http.StatusServiceUnavailable, "membership_unavailable", "authorization client is not configured")
	}
	for _, ws := range workspaces {
		if ws == "" {
			return opErr(http.StatusBadRequest, "invalid_grant", "workspace name is empty")
		}
		ok, err := s.authz.CanUseWorkspace(ctx, tok, ws)
		if err != nil {
			return membershipErr(err, ws)
		}
		if !ok {
			return opErr(http.StatusForbidden, "user_not_in_workspace", ws)
		}
	}
	return nil
}

// membershipErr maps an authorizer error onto a grant error. A nil error stays nil.
func membershipErr(err error, ws string) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, authz.ErrWorkspaceRequired):
		return opErr(http.StatusBadRequest, "workspace_required", "set metadata agent-sandbox.io/workspace")
	case errors.Is(err, authz.ErrNotInWorkspace):
		if ws == "" {
			ws = "user may not use any workspace"
		}
		return opErr(http.StatusForbidden, "user_not_in_workspace", ws)
	case errors.Is(err, authz.ErrEmptyWorkspace):
		return opErr(http.StatusBadRequest, "invalid_grant", "workspace name is empty")
	default:
		return opWrap(http.StatusServiceUnavailable, "membership_unavailable", "workspace permission is temporarily unreadable", err)
	}
}

// PlatformRole returns the platform role of the subject. With no authorizer it reads the token roles.
func (s *Service) PlatformRole(ctx context.Context, tok identity.Token) (string, error) {
	if s.authz == nil {
		return identity.PlatformRole(tok.Roles), nil
	}
	role, err := s.authz.PlatformRole(ctx, tok)
	if err != nil {
		return "", opWrap(http.StatusServiceUnavailable, "membership_unavailable", "platform role is temporarily unreadable", err)
	}
	return role, nil
}

// ChecksGrantOwner reports whether a grant-key create must call CheckGrantOwner.
// That is workspace SAR, which reviews the owner, or a Workload assertion, which needs the owner's key.
func (s *Service) ChecksGrantOwner() bool {
	return s != nil && (s.reviewOwner || s.attestWorkloads)
}

// CheckGrantOwner confirms that the sealed platform key of a grant still belongs
// to the grant owner and that the owner may use workspace. It returns the platform key and,
// where an owner policy is applied, whether the owner is a system-admin, which it records on
// the grant.
func (s *Service) CheckGrantOwner(ctx context.Context, grantID, workspace string) (string, bool, error) {
	key, tok, err := s.grantOwner(ctx, grantID, workspace)
	if err != nil || s.owner.Load() == nil {
		return key, false, err
	}
	admin, err := s.recordAccount(ctx, grantID, tok)
	if err != nil {
		return "", false, err
	}
	return key, admin, nil
}

// accountAdmin reports whether the subject of tok is a system-admin.
func (s *Service) accountAdmin(ctx context.Context, tok identity.Token) (bool, error) {
	role, err := s.PlatformRole(ctx, tok)
	if err != nil {
		return false, err
	}
	return role == identity.RoleSystemAdmin, nil
}

// recordAccount records on the grant grantID whether tok, the introspection of its owner, is
// a system-admin, and returns it.
func (s *Service) recordAccount(ctx context.Context, grantID string, tok identity.Token) (bool, error) {
	admin, err := s.accountAdmin(ctx, tok)
	if err != nil {
		return false, err
	}
	mark := strconv.FormatBool(admin)
	err = s.rewrite(grantID, func() error {
		g, err := s.get(ctx, grantID)
		if err != nil {
			return err
		}
		if g.Annotations[OwnerAdminAnnotation] == mark {
			return nil
		}
		if g.Annotations == nil {
			g.Annotations = map[string]string{}
		}
		g.Annotations[OwnerAdminAnnotation] = mark
		return s.client.Update(ctx, g)
	})
	if _, ok := err.(*OpError); ok {
		return false, err
	}
	if err != nil {
		return false, opWrap(http.StatusInternalServerError, "grant_update_failed", "", err)
	}
	return admin, nil
}

// grantOwner opens the sealed platform key of a grant, introspects it as the grant owner and
// checks that the owner may use workspace. It returns the platform key and its introspection.
func (s *Service) grantOwner(ctx context.Context, grantID, workspace string) (string, identity.Token, error) {
	g, err := s.get(ctx, grantID)
	if err != nil {
		return "", identity.Token{}, err
	}
	key, tok, err := s.sealedOwner(ctx, g)
	if err != nil {
		return "", identity.Token{}, err
	}
	if err := s.checkWorkspaces(ctx, tok, []string{workspace}); err != nil {
		return "", identity.Token{}, err
	}
	return key, tok, nil
}

// sealedOwner opens the sealed platform key of g and introspects it as the owner of g. It
// returns the platform key and its introspection.
func (s *Service) sealedOwner(ctx context.Context, g *runtimev1alpha1.SandboxGrant) (string, identity.Token, error) {
	if g.Spec.PlatformKeyCiphertext == "" {
		return "", identity.Token{}, opErr(http.StatusForbidden, "platform_key_rejected", "grant holds no platform key")
	}
	if len(s.dataKey) == 0 {
		return "", identity.Token{}, opErr(http.StatusServiceUnavailable, "grant_data_key_missing", "GRANT_DATA_KEY is not configured")
	}
	plain, err := Open(s.dataKey, g.Spec.PlatformKeyCiphertext)
	if err != nil {
		return "", identity.Token{}, opWrap(http.StatusInternalServerError, "grant_unseal_failed", "platform key cannot be opened", err)
	}
	key := string(plain)
	tok, err := s.ownerToken(ctx, key, g.Spec.Owner.UserID)
	if err != nil {
		return "", identity.Token{}, err
	}
	return key, tok, nil
}
