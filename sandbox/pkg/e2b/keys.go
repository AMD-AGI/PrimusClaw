// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"net/http"
	"time"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

// KeyBody is POST /ext/v1/keys: a sandbox key of the calling account.
type KeyBody struct {
	// Name is an optional label of the key.
	Name string `json:"name,omitempty"`
	// Workspace is the only workspace the key creates sandboxes in.
	Workspace string `json:"workspace"`
	// TTLSeconds is the lifetime of the key; 0 is one day.
	TTLSeconds int64 `json:"ttlSeconds,omitempty"`
	// Mounts are the only directories the key may mount, each up to its mode.
	Mounts []CreateMount `json:"mounts,omitempty"`
	// MaxSandboxes and MaxGPUs cap what the key holds in flight; absent is the cap of the account.
	MaxSandboxes *int32 `json:"maxSandboxes,omitempty"`
	MaxGPUs      *int32 `json:"maxGpus,omitempty"`
}

// KeyResponse is a sandbox key. Key is set only in the answer of the create.
type KeyResponse struct {
	ID           string        `json:"id"`
	Key          string        `json:"key,omitempty"`
	Name         string        `json:"name,omitempty"`
	Workspace    string        `json:"workspace"`
	Mounts       []CreateMount `json:"mounts"`
	MaxSandboxes int32         `json:"maxSandboxes"`
	MaxGPUs      int32         `json:"maxGpus"`
	ExpiresAt    string        `json:"expiresAt"`
	// State is active, revoked or expired.
	State string `json:"state"`
	// Sandboxes is the number of sandboxes the key holds in flight.
	Sandboxes int32 `json:"sandboxes"`
}

// keyIssuer resolves the account that manages sandbox keys with apiKey. A grant
// key, which a sandbox key is, is 403 keys_not_allowed.
func (s *Service) keyIssuer(ctx context.Context, apiKey string) (caller, error) {
	if s.identity == nil || IsGrantKey(apiKey) {
		return caller{}, grant.Op(http.StatusForbidden, "keys_not_allowed", "sandbox keys are managed with a SaFE API key")
	}
	return s.lookup(ctx, apiKey, false)
}

// CreateKey issues a sandbox key of the account of apiKey. The key creates
// sandboxes as that account in body.Workspace for as long as apiKey stays active.
func (s *Service) CreateKey(ctx context.Context, apiKey string, body KeyBody) (KeyResponse, error) {
	who, err := s.keyIssuer(ctx, apiKey)
	if err != nil {
		return KeyResponse{}, err
	}
	mounts, err := createMounts(CreateBody{Mounts: body.Mounts})
	if err != nil {
		var oe *grant.OpError
		if errors.As(err, &oe) {
			return KeyResponse{}, grant.Op(http.StatusBadRequest, "invalid_key_request", oe.Detail)
		}
		return KeyResponse{}, err
	}
	allowed := make([]runtimev1alpha1.GrantMount, 0, len(mounts))
	for _, m := range mounts {
		allowed = append(allowed, runtimev1alpha1.GrantMount{Path: m.Path, ReadWrite: m.ReadWrite})
	}
	view, key, err := s.grants.IssueSandboxKey(ctx, grant.SandboxKeyRequest{
		Token:        who.token,
		ParentKey:    apiKey,
		Name:         body.Name,
		Workspace:    body.Workspace,
		TTLSeconds:   body.TTLSeconds,
		Mounts:       allowed,
		MaxSandboxes: body.MaxSandboxes,
		MaxGPUs:      body.MaxGPUs,
	})
	if err != nil {
		return KeyResponse{}, err
	}
	out := keyResponse(view)
	out.Key = key
	return out, nil
}

// ListKeys returns the sandbox keys of the account of apiKey, without their secrets.
func (s *Service) ListKeys(ctx context.Context, apiKey string) ([]KeyResponse, error) {
	who, err := s.keyIssuer(ctx, apiKey)
	if err != nil {
		return nil, err
	}
	views, err := s.grants.ListSandboxKeys(ctx, who.userID)
	if err != nil {
		return nil, err
	}
	out := make([]KeyResponse, 0, len(views))
	for _, view := range views {
		out = append(out, keyResponse(view))
	}
	return out, nil
}

// DeleteKey revokes a sandbox key of the account of apiKey and ends its sandboxes.
func (s *Service) DeleteKey(ctx context.Context, apiKey, id string) error {
	who, err := s.keyIssuer(ctx, apiKey)
	if err != nil {
		return err
	}
	_, err = s.grants.RevokeSandboxKey(ctx, who.userID, id)
	return err
}

// keyRecord resolves the sandbox key id of the account of apiKey as the caller
// that holds its sandboxes. A key of another account is 404 key_not_found.
func (s *Service) keyRecord(ctx context.Context, apiKey, id string) (caller, error) {
	who, err := s.keyIssuer(ctx, apiKey)
	if err != nil {
		return caller{}, err
	}
	if err := s.grants.CheckSandboxKey(ctx, who.userID, id); err != nil {
		return caller{}, err
	}
	return caller{grantID: id, role: s.grants.OwnerRole()}, nil
}

// ListKeySandboxes returns the sandboxes of the sandbox key id of the account
// of apiKey, with the filters and pages of ListExtended.
func (s *Service) ListKeySandboxes(ctx context.Context, apiKey, id, metadataQuery, state, nextToken string, limit int) (ListResponse, error) {
	held, err := s.keyRecord(ctx, apiKey, id)
	if err != nil {
		return ListResponse{}, err
	}
	return s.listFor(ctx, held, metadataQuery, state, nextToken, limit, true)
}

// KillKeySandbox ends a sandbox of the sandbox key id of the account of apiKey
// as Kill does. A sandbox the key does not hold is 404 sandbox_not_found.
func (s *Service) KillKeySandbox(ctx context.Context, apiKey, id, sandboxID string) error {
	held, err := s.keyRecord(ctx, apiKey, id)
	if err != nil {
		return err
	}
	ref, err := s.grants.Sandbox(ctx, held.grantID, held.role, sandboxID)
	if err != nil {
		return err
	}
	return s.kill(ctx, held.grantID, ref)
}

// keyResponse renders a sandbox key without its secret.
func keyResponse(view grant.SandboxKeyView) KeyResponse {
	out := KeyResponse{
		ID:           view.ID,
		Name:         view.Name,
		Workspace:    view.Workspace,
		Mounts:       make([]CreateMount, 0, len(view.Mounts)),
		MaxSandboxes: view.MaxSandboxes,
		MaxGPUs:      view.MaxGPUs,
		ExpiresAt:    view.ExpiresAt.UTC().Format(time.RFC3339),
		State:        view.State,
		Sandboxes:    view.Sandboxes,
	}
	for _, m := range view.Mounts {
		mode := mountModeReadOnly
		if m.ReadWrite {
			mode = mountModeReadWrite
		}
		out.Mounts = append(out.Mounts, CreateMount{Path: m.Path, Mode: mode})
	}
	return out
}

// keyTarget resolves the template and workspace of a create with a sandbox key:
// a user template the issuing account may use, with workspaceStorage off and
// without hostPath volumes, in the workspace of the key.
func (s *Service) keyTarget(ctx context.Context, who caller, snap grant.Snapshot, body CreateBody) (resolvedTemplate, string, error) {
	if body.TemplateID == "" {
		return resolvedTemplate{}, "", grant.Op(http.StatusBadRequest, "invalid_sandbox", "templateID is required")
	}
	tpl, err := s.resolveUserTemplate(ctx, who, body.TemplateID)
	if err != nil {
		return resolvedTemplate{}, "", err
	}
	if !tpl.StorageOff || tpl.HostPaths {
		return resolvedTemplate{}, "", grant.Op(http.StatusForbidden, "template_not_allowed",
			"a sandbox key runs a user template with workspaceStorage off and without hostPath volumes; "+tpl.ID+" is not one")
	}
	if err := checkEnv(tpl.AcceptedEnvs, body.EnvVars); err != nil {
		return resolvedTemplate{}, "", err
	}
	workspace, err := grantWorkspace(snap.Workspaces, tpl.Workspace)
	if err != nil {
		return resolvedTemplate{}, "", err
	}
	if requested := body.Metadata[workspaceMetadata]; requested != "" && requested != workspace {
		return resolvedTemplate{}, "", grant.Op(http.StatusBadRequest, "workspace_mismatch", "the key creates sandboxes in workspace "+workspace)
	}
	return tpl, workspace, nil
}

// keyAllowsMounts refuses with 403 mounts_not_allowed a mount that is not a
// directory of the sandbox key, and a read-write mount of a directory the key
// holds read-only. A directory below a directory of the key is not one of them.
func keyAllowsMounts(key *runtimev1alpha1.GrantSandboxKey, mounts []Mount) error {
	for _, m := range mounts {
		var held *runtimev1alpha1.GrantMount
		for i := range key.Mounts {
			if key.Mounts[i].Path == m.Path {
				held = &key.Mounts[i]
			}
		}
		if held == nil {
			return grant.Op(http.StatusForbidden, "mounts_not_allowed", "mount "+m.Path+" is not a mount of the key")
		}
		if m.ReadWrite && !held.ReadWrite {
			return grant.Op(http.StatusForbidden, "mounts_not_allowed", "the key mounts "+m.Path+" read-only")
		}
	}
	return nil
}
