// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strconv"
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
	// EgressPolicy, when specified, is llm-only: every sandbox of the key is switched to it
	// before it runs, and the key sets no other policy.
	EgressPolicy string `json:"egressPolicy,omitempty"`
	// TTLSeconds is the lifetime of the key; 0 is one day, or the max sandbox lifetime of the
	// account plus one hour when that is longer.
	TTLSeconds int64 `json:"ttlSeconds,omitempty"`
	// Mounts are the only directories the key may mount, each up to its mode.
	Mounts []CreateMount `json:"mounts,omitempty"`
	// Templates, when specified, are the only templates the key creates from.
	Templates []string `json:"templates,omitempty"`
	// MaxSandboxes and MaxGPUs cap what the key holds in flight; absent is the cap of the account.
	MaxSandboxes *int32 `json:"maxSandboxes,omitempty"`
	MaxGPUs      *int32 `json:"maxGpus,omitempty"`
}

const (
	// maxKeyBodyBytes bounds the body of POST /ext/v1/keys.
	maxKeyBodyBytes = 1 << 20
	// maxKeyTemplates is the number of templates a sandbox key may name.
	maxKeyTemplates = 16
)

// decodeKeyBody decodes the body of POST /ext/v1/keys from one JSON object
// whose keys are the fields of KeyBody as written, each set once. Any other
// body is 400 invalid_key_request, and a body r cuts off is 413.
func decodeKeyBody(r io.Reader) (KeyBody, error) {
	dec := json.NewDecoder(r)
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return KeyBody{}, keyBodyError(err, "request body is not a JSON object")
	}
	var out KeyBody
	seen := map[string]bool{}
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return KeyBody{}, keyBodyError(err, "request body is not valid JSON")
		}
		key, _ := tok.(string)
		if seen[key] {
			return KeyBody{}, keyBodyError(nil, "field "+strconv.Quote(key)+" is set more than once")
		}
		seen[key] = true
		var field any
		switch key {
		case "name":
			field = &out.Name
		case "workspace":
			field = &out.Workspace
		case "egressPolicy":
			field = &out.EgressPolicy
		case "ttlSeconds":
			field = &out.TTLSeconds
		case "mounts":
			field = &out.Mounts
		case "templates":
			field = &out.Templates
		case "maxSandboxes":
			field = &out.MaxSandboxes
		case "maxGpus":
			field = &out.MaxGPUs
		default:
			return KeyBody{}, keyBodyError(nil, "field "+strconv.Quote(key)+" is not a field of a sandbox key request")
		}
		if err := dec.Decode(field); err != nil {
			return KeyBody{}, keyBodyError(err, "field "+key+" has a malformed value")
		}
	}
	if _, err := dec.Token(); err != nil {
		return KeyBody{}, keyBodyError(err, "request body is not valid JSON")
	}
	if _, err := dec.Token(); err != io.EOF {
		return KeyBody{}, keyBodyError(err, "request body has data after the JSON object")
	}
	if seen["egressPolicy"] && out.EgressPolicy == "" {
		return KeyBody{}, keyBodyError(nil, "egressPolicy must be llm-only when specified")
	}
	if seen["templates"] && len(out.Templates) == 0 {
		return KeyBody{}, keyBodyError(nil, "templates must name at least one template when specified")
	}
	return out, nil
}

// keyBodyError is the error of a sandbox key request that does not decode:
// 413 for a body past maxKeyBodyBytes, the detail of a mount that fails, else detail.
func keyBodyError(err error, detail string) error {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return grant.Op(http.StatusRequestEntityTooLarge, "invalid_key_request",
			"request body is larger than "+strconv.Itoa(maxKeyBodyBytes)+" bytes")
	}
	var oe *grant.OpError
	if errors.As(err, &oe) {
		detail = oe.Detail
	}
	return grant.Op(http.StatusBadRequest, "invalid_key_request", detail)
}

// KeyResponse is a sandbox key. Key is set only in the answer of the create.
type KeyResponse struct {
	ID           string        `json:"id"`
	Key          string        `json:"key,omitempty"`
	Name         string        `json:"name,omitempty"`
	Workspace    string        `json:"workspace"`
	EgressPolicy string        `json:"egressPolicy,omitempty"`
	Mounts       []CreateMount `json:"mounts"`
	// Templates are the templates the key is bound to; absent for a key that is bound to none.
	Templates    []string `json:"templates,omitempty"`
	MaxSandboxes int32    `json:"maxSandboxes"`
	MaxGPUs      int32    `json:"maxGpus"`
	ExpiresAt    string   `json:"expiresAt"`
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
	if err := s.checkKeyTemplates(ctx, who, body); err != nil {
		return KeyResponse{}, err
	}
	view, key, err := s.grants.IssueSandboxKey(ctx, grant.SandboxKeyRequest{
		Token:        who.token,
		ParentKey:    apiKey,
		Name:         body.Name,
		Workspace:    body.Workspace,
		EgressPolicy: body.EgressPolicy,
		TTLSeconds:   body.TTLSeconds,
		Mounts:       allowed,
		Templates:    body.Templates,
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

// checkKeyTemplates refuses a sandbox key bound to a template that no create with the key could use:
// with the error of such a create, or 403 template_not_allowed where the template lacks what every sandbox needs.
// A body without a workspace is left to IssueSandboxKey.
func (s *Service) checkKeyTemplates(ctx context.Context, who caller, body KeyBody) error {
	if len(body.Templates) > maxKeyTemplates {
		return grant.Op(http.StatusBadRequest, "invalid_key_request", "templates names more than "+strconv.Itoa(maxKeyTemplates)+" templates")
	}
	for i, id := range body.Templates {
		if id == "" || slices.Contains(body.Templates[:i], id) {
			return grant.Op(http.StatusBadRequest, "invalid_key_request", "templates has an empty or repeated id "+strconv.Quote(id))
		}
	}
	if body.Workspace == "" {
		return nil
	}
	for _, id := range body.Templates {
		// The key creates as the account and not with its platform role.
		tpl, err := s.keyTemplate(ctx, caller{userID: who.userID}, id, body.EgressPolicy)
		if err != nil {
			return err
		}
		if _, err := grantWorkspace([]string{body.Workspace}, tpl.Workspace); err != nil {
			return err
		}
		if tpl.Missing != "" {
			return grant.Op(http.StatusForbidden, "template_not_allowed",
				"no create can run template "+tpl.ID+": it has no "+tpl.Missing)
		}
	}
	return nil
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

// DeleteKey revokes a sandbox key of the account of apiKey, ends its sandboxes,
// cancels its placements running in this process, waits until no placement of
// another replica holds a sandbox of the key (grant.AwaitPlacements), confirms
// that each sandbox it ended is gone or being deleted (grant.ConfirmDeleted)
// and deletes its record. While a sandbox could not be ended, a placement
// still holds or is stopping one when ctx ends, or an ended sandbox is not
// being deleted, the key stays revoked with its record and the answer is 500
// sandbox_delete_failed; a repeat ends what is left.
func (s *Service) DeleteKey(ctx context.Context, apiKey, id string) error {
	who, err := s.keyIssuer(ctx, apiKey)
	if err != nil {
		return err
	}
	remaining, err := s.grants.RevokeSandboxKey(ctx, who.userID, id)
	if err != nil {
		return err
	}
	if err := s.cancelPlacements(ctx, id); err != nil {
		return err
	}
	if remaining > 0 {
		return grant.Op(http.StatusInternalServerError, "sandbox_delete_failed",
			strconv.Itoa(remaining)+" sandboxes of the key are not ended yet; repeat the request")
	}
	held, err := s.grants.AwaitPlacements(ctx, id)
	if err != nil {
		return err
	}
	if held > 0 {
		return grant.Op(http.StatusInternalServerError, "sandbox_delete_failed",
			strconv.Itoa(held)+" sandboxes of the key are still being placed; repeat the request")
	}
	left, err := s.grants.ConfirmDeleted(ctx, id)
	if err != nil {
		return err
	}
	if left > 0 {
		return grant.Op(http.StatusInternalServerError, "sandbox_delete_failed",
			strconv.Itoa(left)+" sandboxes of the key are not being deleted yet; repeat the request")
	}
	if err := s.grants.RemoveSandboxKey(ctx, who.userID, id); err != nil && !grant.IsReason(err, "key_not_found") {
		return err
	}
	return nil
}

// cancelPlacements cancels the placements of the record grantID that run in
// this process, waits for each to return and deletes its Workload.
func (s *Service) cancelPlacements(ctx context.Context, grantID string) error {
	var failed error
	s.placements.Range(func(key, value any) bool {
		p := value.(placement)
		if p.grantID != grantID {
			return true
		}
		p.cancel()
		select {
		case <-p.done:
		case <-ctx.Done():
			failed = grant.Op(http.StatusInternalServerError, "sandbox_delete_failed",
				"a placement of the key is still stopping; repeat the request")
			return false
		}
		if s.runner == nil {
			return true
		}
		if err := s.runner.Delete(ctx, key.(string)); err != nil {
			failed = grant.Op(http.StatusInternalServerError, "sandbox_delete_failed", err.Error())
		}
		return true
	})
	return failed
}

// keyRecord resolves the sandbox key id of the account of apiKey as the caller
// that holds its sandboxes, under the role the key was issued with. A key of
// another account is 404 key_not_found.
func (s *Service) keyRecord(ctx context.Context, apiKey, id string) (caller, error) {
	who, err := s.keyIssuer(ctx, apiKey)
	if err != nil {
		return caller{}, err
	}
	role, err := s.grants.CheckSandboxKey(ctx, who.userID, id)
	if err != nil {
		return caller{}, err
	}
	return caller{grantID: id, role: role}, nil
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
		EgressPolicy: view.EgressPolicy,
		Mounts:       make([]CreateMount, 0, len(view.Mounts)),
		Templates:    view.Templates,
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

// keyTemplate resolves the template id for a sandbox key of the account who: a
// user template the account may use, with workspaceStorage off and without
// hostPath volumes, and with egressControl where the key has the egress policy egress.
func (s *Service) keyTemplate(ctx context.Context, who caller, id, egress string) (resolvedTemplate, error) {
	tpl, err := s.resolveUserTemplate(ctx, who, id)
	if err != nil {
		return resolvedTemplate{}, err
	}
	if !tpl.StorageOff || tpl.HostPaths {
		return resolvedTemplate{}, grant.Op(http.StatusForbidden, "template_not_allowed",
			"a sandbox key runs a user template with workspaceStorage off and without hostPath volumes; "+tpl.ID+" is not one")
	}
	if egress != "" && !tpl.EgressControl {
		return resolvedTemplate{}, grant.Op(http.StatusForbidden, "template_not_allowed",
			"a sandbox key issued with egressPolicy runs a user template with egressControl; "+tpl.ID+" is not one")
	}
	return tpl, nil
}

// keyTarget resolves the template and workspace of a create with a sandbox key:
// a template of keyTemplate in the workspace of the key, and one of the key's
// templates where it is bound to templates.
func (s *Service) keyTarget(ctx context.Context, who caller, snap grant.Snapshot, body CreateBody) (resolvedTemplate, string, error) {
	if body.TemplateID == "" {
		return resolvedTemplate{}, "", grant.Op(http.StatusBadRequest, "invalid_sandbox", "templateID is required")
	}
	if len(who.key.Templates) > 0 && !slices.Contains(who.key.Templates, body.TemplateID) {
		return resolvedTemplate{}, "", grant.Op(http.StatusForbidden, "template_not_allowed",
			strconv.Quote(body.TemplateID)+" is not a template of the sandbox key")
	}
	tpl, err := s.keyTemplate(ctx, who, body.TemplateID, who.key.EgressPolicy)
	if err != nil {
		return resolvedTemplate{}, "", err
	}
	if who.key.EgressPolicy != "" && (s.egress == nil || !s.egress.SwitchesTo(who.key.EgressPolicy)) {
		return resolvedTemplate{}, "", grant.Op(http.StatusNotImplemented, "egress_unavailable", "egress control is not configured for "+who.key.EgressPolicy)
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
