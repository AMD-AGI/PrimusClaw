// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"strings"

	"k8s.io/client-go/util/retry"
)

// Policy fields that hold quotas.
const (
	ownerPolicyDefaultKey    = "default"
	ownerPolicyOwnersKey     = "owners"
	ownerPolicyWorkspacesKey = "workspaces"
)

// ownerQuotaKeys are the fields a quota write accepts.
var ownerQuotaKeys = map[string]bool{
	"maxSandboxes": true, "maxGpus": true, "maxSandboxSeconds": true, "maxPriority": true,
	"maxCpu": true, "maxMemory": true, "maxEphemeralStorage": true,
}

// EffectiveQuotas are the resolved quotas of an account by platform role.
type EffectiveQuotas struct {
	User  OwnerQuota `json:"user"`
	Admin OwnerQuota `json:"admin"`
}

// OwnerQuotaView is one stored quota entry, null when none is stored, and the
// quotas the stored policy resolves to at the same place.
type OwnerQuotaView struct {
	UserID    string          `json:"userId,omitempty"`
	Workspace string          `json:"workspace,omitempty"`
	Quota     json.RawMessage `json:"quota"`
	Effective EffectiveQuotas `json:"effective"`
}

// OwnerQuota returns the stored quota entry of userID, in workspace when it is set.
func (p *OwnerPolicyStore) OwnerQuota(ctx context.Context, userID, workspace string) (OwnerQuotaView, error) {
	if userID == "" {
		return OwnerQuotaView{}, opErr(http.StatusBadRequest, "invalid_quota", "user id is required")
	}
	return p.quotaView(ctx, userID, workspace, func(section map[string]json.RawMessage) (json.RawMessage, error) {
		owners, err := policyObject(section, ownerPolicyOwnersKey)
		return owners[userID], err
	})
}

// DefaultQuota returns the stored default quota of users, in workspace when it is set.
func (p *OwnerPolicyStore) DefaultQuota(ctx context.Context, workspace string) (OwnerQuotaView, error) {
	return p.quotaView(ctx, "", workspace, func(section map[string]json.RawMessage) (json.RawMessage, error) {
		return section[ownerPolicyDefaultKey], checkPolicyKey(section, ownerPolicyDefaultKey)
	})
}

// PutOwnerQuota replaces the quota entry of userID, in workspace when it is set.
func (p *OwnerPolicyStore) PutOwnerQuota(ctx context.Context, userID, workspace string, body json.RawMessage) (string, error) {
	quota, err := quotaEntry(body)
	if err != nil {
		return "", err
	}
	if userID == "" {
		return "", opErr(http.StatusBadRequest, "invalid_quota", "user id is required")
	}
	return p.mutateQuota(ctx, func(d *ownerPolicyDoc) error {
		return d.editSection(workspace, func(section map[string]json.RawMessage) error {
			owners, err := policyObject(section, ownerPolicyOwnersKey)
			if err != nil {
				return err
			}
			owners[userID] = quota
			return setPolicyObject(section, ownerPolicyOwnersKey, owners)
		})
	})
}

// DeleteOwnerQuota removes the quota entry of userID, in workspace when it is
// set. A workspace section left without any field is removed with it.
func (p *OwnerPolicyStore) DeleteOwnerQuota(ctx context.Context, userID, workspace string) (string, error) {
	return p.mutateQuota(ctx, func(d *ownerPolicyDoc) error {
		return d.editSection(workspace, func(section map[string]json.RawMessage) error {
			owners, err := policyObject(section, ownerPolicyOwnersKey)
			if err != nil {
				return err
			}
			if _, ok := owners[userID]; !ok {
				return opErr(http.StatusNotFound, "quota_not_found", userID)
			}
			delete(owners, userID)
			return setPolicyObject(section, ownerPolicyOwnersKey, owners)
		})
	})
}

// PutDefaultQuota replaces the default quota of users, in workspace when it is set.
func (p *OwnerPolicyStore) PutDefaultQuota(ctx context.Context, workspace string, body json.RawMessage) (string, error) {
	quota, err := quotaEntry(body)
	if err != nil {
		return "", err
	}
	return p.mutateQuota(ctx, func(d *ownerPolicyDoc) error {
		return d.editSection(workspace, func(section map[string]json.RawMessage) error {
			if err := checkPolicyKey(section, ownerPolicyDefaultKey); err != nil {
				return err
			}
			section[ownerPolicyDefaultKey] = quota
			return nil
		})
	})
}

// quotaView reads the stored policy and builds the view of the entry read selects.
func (p *OwnerPolicyStore) quotaView(ctx context.Context, userID, workspace string,
	read func(map[string]json.RawMessage) (json.RawMessage, error),
) (OwnerQuotaView, error) {
	cm, err := p.get(ctx)
	if err != nil {
		return OwnerQuotaView{}, err
	}
	raw := cm.Data[OwnerPolicyKey]
	doc, err := parseOwnerPolicyDoc(raw)
	if err != nil {
		return OwnerQuotaView{}, err
	}
	out := OwnerQuotaView{UserID: userID, Workspace: workspace}
	if err := doc.editSection(workspace, func(section map[string]json.RawMessage) error {
		out.Quota, err = read(section)
		return err
	}); err != nil {
		return OwnerQuotaView{}, err
	}
	encoded, err := doc.encode()
	if err != nil {
		return OwnerQuotaView{}, err
	}
	policy, err := decodeOwnerPolicy(encoded)
	if err != nil {
		return OwnerQuotaView{}, err
	}
	cfg, err := policy.quotas()
	if err != nil {
		return OwnerQuotaView{}, opWrap(http.StatusInternalServerError, "owner_policy_invalid", "stored owner policy has an invalid quota", err)
	}
	out.Effective = EffectiveQuotas{User: cfg.quotaFor(userID, false, workspace), Admin: cfg.quotaFor(userID, true, workspace)}
	return out, nil
}

// mutateQuota edits the quotas of the stored policy: validate, store, then
// apply. Admissions use a quota only once it is stored. The templates are not
// changed, so none is registered and applying cannot fail. When the stored
// templates are not the applied ones, the applied templates stay in effect and
// the template-sync status is kept, so the pending change is still applied by Sync.
func (p *OwnerPolicyStore) mutateQuota(ctx context.Context, edit func(*ownerPolicyDoc) error) (string, error) {
	p.writeMu.Lock()
	defer p.writeMu.Unlock()
	var rv string
	err := retry.RetryOnConflict(retry.DefaultRetry, func() error {
		cm, before, raw, cfg, err := p.prepareEdit(ctx, edit)
		if err != nil {
			return err
		}
		cur := p.grants.owner.Load()
		if cur == nil {
			return opErr(http.StatusServiceUnavailable, "owner_policy_not_applied", "the owner policy is not applied yet, so a quota cannot take effect")
		}
		beforeSum := sha256.Sum256([]byte(before))
		p.mu.Lock()
		synced := p.inSyncLocked(beforeSum)
		p.mu.Unlock()
		if !synced {
			cfg.role, cfg.roleSpec, cfg.templates = cur.role, cur.roleSpec, cur.templates
		}
		// Update carries the resourceVersion of the read above, so a concurrent edit conflicts and retries.
		if err := p.client.Update(ctx, cm); err != nil {
			return err
		}
		rv = cm.ResourceVersion
		if err := p.grants.applyOwnerConfig(ctx, cfg, false); err != nil {
			return err
		}
		p.mu.Lock()
		defer p.mu.Unlock()
		if !synced {
			// The quota with the earlier templates is no stored policy, so Sync applies whichever is stored next.
			p.applied = [sha256.Size]byte{}
			return nil
		}
		sum := sha256.Sum256([]byte(raw))
		if p.registered == beforeSum {
			p.registered = sum
		}
		p.applied = sum
		p.rejected, p.lastErr = [sha256.Size]byte{}, ""
		return nil
	})
	return rv, err
}

// quotas validates and resolves the quota fields of the policy.
func (p OwnerPolicy) quotas() (*ownerConfig, error) {
	owners := make(map[string]OwnerQuota, len(p.Owners))
	for id, q := range p.Owners {
		if id == "" || !validQuota(q) {
			return nil, opErr(http.StatusBadRequest, "invalid_owner_policy", "owner "+id+" quota is invalid")
		}
		owners[id] = q
	}
	workspaces, err := workspaceQuotas(p.Workspaces)
	if err != nil {
		return nil, err
	}
	cfg := &ownerConfig{quota: defaultUserQuota, admin: defaultAdminQuota, owners: owners, workspaces: workspaces}
	if p.Default != nil {
		cfg.quota = p.Default.over(defaultUserQuota)
	}
	if p.Admin != nil {
		cfg.admin = p.Admin.over(defaultAdminQuota)
	}
	if !validQuota(cfg.quota) || !validQuota(cfg.admin) {
		return nil, opErr(http.StatusBadRequest, "invalid_owner_policy", "default or admin quota is invalid")
	}
	return cfg, nil
}

// editSection runs edit on the top-level fields, or on the section of workspace
// when it is set. A section without fields after the edit is not stored.
func (d *ownerPolicyDoc) editSection(workspace string, edit func(map[string]json.RawMessage) error) error {
	if workspace == "" {
		return edit(d.fields)
	}
	workspaces, err := policyObject(d.fields, ownerPolicyWorkspacesKey)
	if err != nil {
		return err
	}
	section, err := decodePolicyObject(workspaces[workspace])
	if err != nil {
		return err
	}
	if err := edit(section); err != nil {
		return err
	}
	if err := setPolicyObject(workspaces, workspace, section); err != nil {
		return err
	}
	return setPolicyObject(d.fields, ownerPolicyWorkspacesKey, workspaces)
}

// checkPolicyKey refuses fields that differ from key only in case.
func checkPolicyKey(fields map[string]json.RawMessage, key string) error {
	for k := range fields {
		if k != key && strings.EqualFold(k, key) {
			return opErr(http.StatusInternalServerError, "owner_policy_invalid", "stored owner policy has field "+k+"; use "+key)
		}
	}
	return nil
}

// policyObject returns the object stored in field key, empty when it is absent.
func policyObject(fields map[string]json.RawMessage, key string) (map[string]json.RawMessage, error) {
	if err := checkPolicyKey(fields, key); err != nil {
		return nil, err
	}
	return decodePolicyObject(fields[key])
}

// decodePolicyObject decodes raw as an object; absent and null are empty.
func decodePolicyObject(raw json.RawMessage) (map[string]json.RawMessage, error) {
	out := map[string]json.RawMessage{}
	if len(raw) == 0 {
		return out, nil
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, opWrap(http.StatusInternalServerError, "owner_policy_invalid", "stored owner policy quota section is not an object", err)
	}
	if out == nil {
		out = map[string]json.RawMessage{}
	}
	return out, nil
}

// setPolicyObject stores value in field key, and removes the field when value is empty.
func setPolicyObject(fields map[string]json.RawMessage, key string, value map[string]json.RawMessage) error {
	if len(value) == 0 {
		delete(fields, key)
		return nil
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return opWrap(http.StatusInternalServerError, "owner_policy_invalid", "", err)
	}
	fields[key] = raw
	return nil
}

// quotaEntry validates a quota write and returns it with only the fields it sets.
func quotaEntry(body json.RawMessage) (json.RawMessage, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil {
		return nil, opWrap(http.StatusBadRequest, "invalid_quota", "quota is not a JSON object", err)
	}
	if len(fields) == 0 {
		return nil, opErr(http.StatusBadRequest, "invalid_quota", "quota sets no field")
	}
	for key, value := range fields {
		if !ownerQuotaKeys[key] {
			return nil, opErr(http.StatusBadRequest, "invalid_quota", "unknown quota field "+key)
		}
		if string(value) == "null" {
			return nil, opErr(http.StatusBadRequest, "invalid_quota", "quota field "+key+" is null")
		}
	}
	raw, err := json.Marshal(fields)
	if err != nil {
		return nil, opWrap(http.StatusBadRequest, "invalid_quota", "", err)
	}
	var quota OwnerQuota
	if err := json.Unmarshal(raw, &quota); err != nil {
		return nil, opWrap(http.StatusBadRequest, "invalid_quota", "quota has a value of the wrong type", err)
	}
	if !validQuota(quota) {
		return nil, opErr(http.StatusBadRequest, "invalid_quota", "quota value is out of range")
	}
	return raw, nil
}
