// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/audit"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

const (
	// OwnerTemplatesID is the grant id label of the CodeInterpreters
	// registered from the owner policy rather than for one grant.
	OwnerTemplatesID = "e2b-owner-templates"
	// OwnerKeyLabel marks a SandboxGrant that holds the sandboxes one owner creates with identity keys.
	OwnerKeyLabel = "agent-sandbox.io/owner-key"
	// OwnerAdminAnnotation is "true" on the owner record and on the grants of an account that
	// is a system-admin, and "false" on those of any other account. A record without it does
	// not state the role of its account.
	OwnerAdminAnnotation = "agent-sandbox.io/owner-admin"
	// ownerAppRunID prefixes the shared template names used by identity keys.
	ownerAppRunID = "e2b"
	// ownerTemplatesID owns the CodeInterpreters registered from the owner policy.
	ownerTemplatesID = OwnerTemplatesID
	// ownerRecordLifetime is the expiresAt of an owner quota record.
	ownerRecordLifetime = 10 * 365 * 24 * time.Hour
	// defaultOwnerRole is the role and Workload display name for identity keys.
	defaultOwnerRole = "e2b"
)

// Workload priority range of a sandbox.
const (
	MinWorkloadPriority int64 = 0
	MaxWorkloadPriority int64 = 2
)

// OwnerQuota is what the owner policy gives one account in one workspace.
// MaxSandboxes and MaxGPUs of -1 are unlimited. MaxSandboxSeconds of 0 is unlimited.
// MaxPriority is the highest Workload priority of a sandbox. MaxCPU, MaxMemory and
// MaxEphemeralStorage are the most one sandbox may be sized to; a nil one leaves
// the size to the template. Owner records carry no GPU-hour budget. A field left
// out of the policy JSON takes its value from a base quota: the built-in quota for
// default and admin, the default or admin quota of the user for an owners entry,
// and the top-level quota of the user for a field of a workspace section.
type OwnerQuota struct {
	MaxSandboxes        int32              `json:"maxSandboxes"`
	MaxGPUs             int32              `json:"maxGpus"`
	MaxSandboxSeconds   int64              `json:"maxSandboxSeconds"`
	MaxPriority         *int64             `json:"maxPriority,omitempty"`
	MaxCPU              *resource.Quantity `json:"maxCpu,omitempty"`
	MaxMemory           *resource.Quantity `json:"maxMemory,omitempty"`
	MaxEphemeralStorage *resource.Quantity `json:"maxEphemeralStorage,omitempty"`
	absent              quotaFields
}

// quotaFields is a set of OwnerQuota fields.
type quotaFields uint8

const (
	quotaSandboxes quotaFields = 1 << iota
	quotaGPUs
	quotaSeconds
)

// UnmarshalJSON decodes a quota and records the fields that are absent.
func (q *OwnerQuota) UnmarshalJSON(b []byte) error {
	var raw struct {
		MaxSandboxes        *int32             `json:"maxSandboxes"`
		MaxGPUs             *int32             `json:"maxGpus"`
		MaxSandboxSeconds   *int64             `json:"maxSandboxSeconds"`
		MaxPriority         *int64             `json:"maxPriority"`
		MaxCPU              *resource.Quantity `json:"maxCpu"`
		MaxMemory           *resource.Quantity `json:"maxMemory"`
		MaxEphemeralStorage *resource.Quantity `json:"maxEphemeralStorage"`
	}
	if err := json.Unmarshal(b, &raw); err != nil {
		return err
	}
	*q = OwnerQuota{MaxPriority: raw.MaxPriority, MaxCPU: raw.MaxCPU, MaxMemory: raw.MaxMemory,
		MaxEphemeralStorage: raw.MaxEphemeralStorage}
	if raw.MaxSandboxes != nil {
		q.MaxSandboxes = *raw.MaxSandboxes
	} else {
		q.absent |= quotaSandboxes
	}
	if raw.MaxGPUs != nil {
		q.MaxGPUs = *raw.MaxGPUs
	} else {
		q.absent |= quotaGPUs
	}
	if raw.MaxSandboxSeconds != nil {
		q.MaxSandboxSeconds = *raw.MaxSandboxSeconds
	} else {
		q.absent |= quotaSeconds
	}
	return nil
}

// LimitsSize reports whether q sets a max size of one sandbox.
func (q OwnerQuota) LimitsSize() bool {
	return q.MaxCPU != nil || q.MaxMemory != nil || q.MaxEphemeralStorage != nil
}

// CheckSize refuses with 403 resources_not_allowed a pod whose cpu, memory or
// ephemeral-storage in size is above the max q sets for it, and one that sets
// no cpu or no memory where q has a max for it, as it may use any amount.
func (q OwnerQuota) CheckSize(size corev1.ResourceList) error {
	for _, item := range []struct {
		name corev1.ResourceName
		max  *resource.Quantity
	}{
		{corev1.ResourceCPU, q.MaxCPU},
		{corev1.ResourceMemory, q.MaxMemory},
		{corev1.ResourceEphemeralStorage, q.MaxEphemeralStorage},
	} {
		asked, ok := size[item.name]
		if item.max != nil && !ok && item.name != corev1.ResourceEphemeralStorage {
			return opErr(http.StatusForbidden, "resources_not_allowed",
				string(item.name)+" is not set and the account max is "+item.max.String())
		}
		if item.max == nil || !ok || asked.Cmp(*item.max) <= 0 {
			continue
		}
		return opErr(http.StatusForbidden, "resources_not_allowed",
			string(item.name)+" "+asked.String()+" exceeds the account max "+item.max.String())
	}
	return nil
}

// over returns q with its absent fields taken from base.
func (q OwnerQuota) over(base OwnerQuota) OwnerQuota {
	out := OwnerQuota{MaxSandboxes: q.MaxSandboxes, MaxGPUs: q.MaxGPUs, MaxSandboxSeconds: q.MaxSandboxSeconds,
		MaxPriority: q.MaxPriority, MaxCPU: q.MaxCPU, MaxMemory: q.MaxMemory, MaxEphemeralStorage: q.MaxEphemeralStorage}
	if out.MaxPriority == nil {
		out.MaxPriority = base.MaxPriority
	}
	if out.MaxCPU == nil {
		out.MaxCPU = base.MaxCPU
	}
	if out.MaxMemory == nil {
		out.MaxMemory = base.MaxMemory
	}
	if out.MaxEphemeralStorage == nil {
		out.MaxEphemeralStorage = base.MaxEphemeralStorage
	}
	if q.absent&quotaSandboxes != 0 {
		out.MaxSandboxes = base.MaxSandboxes
	}
	if q.absent&quotaGPUs != 0 {
		out.MaxGPUs = base.MaxGPUs
	}
	if q.absent&quotaSeconds != 0 {
		out.MaxSandboxSeconds = base.MaxSandboxSeconds
	}
	return out
}

// Built-in quotas used when the policy omits default or admin.
var (
	defaultUserQuota  = OwnerQuota{MaxSandboxes: 8, MaxGPUs: 8, MaxSandboxSeconds: 12 * 3600}
	defaultAdminQuota = OwnerQuota{MaxSandboxes: -1, MaxGPUs: -1, MaxSandboxSeconds: 3 * 24 * 3600}
)

// BuiltInLifetime is the built-in max lifetime of a sandbox of a user, or of a
// system-admin, in seconds.
func BuiltInLifetime(admin bool) int64 {
	if admin {
		return defaultAdminQuota.MaxSandboxSeconds
	}
	return defaultUserQuota.MaxSandboxSeconds
}

// OwnerPolicy is the quota and template set for identity keys.
// Default applies to users and Admin to system-admin. Owners maps a user id to a
// quota that replaces both; its absent fields come from the quota of the user's role.
// Workspaces maps a workspace to the quotas of the sandboxes that run in it.
type OwnerPolicy struct {
	Role       string                     `json:"role"`
	Templates  []TemplateRequest          `json:"templates"`
	Default    *OwnerQuota                `json:"default,omitempty"`
	Admin      *OwnerQuota                `json:"admin,omitempty"`
	Owners     map[string]OwnerQuota      `json:"owners"`
	Workspaces map[string]WorkspaceQuotas `json:"workspaces,omitempty"`
}

// WorkspaceQuotas is the section of one workspace in the owner policy. Each of its
// quotas is read over the top-level quota of the user: Default for users, Admin for
// system-admin, and the Owners entry of the user over either.
type WorkspaceQuotas struct {
	Default *OwnerQuota           `json:"default,omitempty"`
	Admin   *OwnerQuota           `json:"admin,omitempty"`
	Owners  map[string]OwnerQuota `json:"owners,omitempty"`
}

// ownerConfig is the resolved policy used to build owner quota records.
type ownerConfig struct {
	role       string
	roleSpec   []string
	templates  []runtimev1alpha1.GrantTemplate
	quota      OwnerQuota
	admin      OwnerQuota
	owners     map[string]OwnerQuota
	workspaces map[string]WorkspaceQuotas
}

// OwnerPolicyFromEnv reads E2B_OWNER_POLICY, or the file named by E2B_OWNER_POLICY_FILE.
// A nil policy means none is configured: identity keys are checked by introspection
// and answered 503 until a policy is applied.
func OwnerPolicyFromEnv() (*OwnerPolicy, error) {
	p, _, err := OwnerPolicyRawFromEnv()
	return p, err
}

// OwnerPolicyRawFromEnv is OwnerPolicyFromEnv and the exact bytes it decoded.
func OwnerPolicyRawFromEnv() (*OwnerPolicy, string, error) {
	var raw []byte
	if path := strings.TrimSpace(os.Getenv("E2B_OWNER_POLICY_FILE")); path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return nil, "", err
		}
		raw = b
	} else if v := strings.TrimSpace(os.Getenv("E2B_OWNER_POLICY")); v != "" {
		raw = []byte(v)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return nil, "", nil
	}
	var p OwnerPolicy
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, "", fmt.Errorf("owner policy is not JSON: %w", err)
	}
	return &p, string(raw), nil
}

// ValidTemplateName reports whether name is a DNS label suitable for a policy
// template (at most 40 characters, as for a SaFE Workload display name).
func ValidTemplateName(name string) bool {
	return roleLabel(name)
}

// SetOwnerPolicy validates the policy, registers its templates, and applies it.
func (s *Service) SetOwnerPolicy(ctx context.Context, p OwnerPolicy) error {
	cfg, err := s.prepareOwnerPolicy(ctx, p)
	if err != nil {
		return err
	}
	return s.applyOwnerConfig(ctx, cfg, true)
}

// ApplyOwnerPolicy validates the policy and makes it the applied policy.
// With registerTemplates it also creates, updates and deletes the owner
// CodeInterpreters. Prefer SetOwnerPolicy; this form remains for callers that
// apply without registering.
func (s *Service) ApplyOwnerPolicy(ctx context.Context, p OwnerPolicy, registerTemplates bool) error {
	cfg, err := s.prepareOwnerPolicy(ctx, p)
	if err != nil {
		return err
	}
	return s.applyOwnerConfig(ctx, cfg, registerTemplates)
}

// applyOwnerConfig stores cfg as the applied policy. With registerTemplates it
// also creates, updates and deletes the owner CodeInterpreters.
func (s *Service) applyOwnerConfig(ctx context.Context, cfg *ownerConfig, registerTemplates bool) error {
	if registerTemplates {
		if err := s.upsertOwnerTemplates(ctx, cfg.templates); err != nil {
			return err
		}
	}
	s.owner.Store(cfg)
	s.ownerFault.Store(false)
	return nil
}

// prepareOwnerPolicy validates the policy and resolves it. It only reads the cluster.
func (s *Service) prepareOwnerPolicy(ctx context.Context, p OwnerPolicy) (*ownerConfig, error) {
	role := p.Role
	if role == "" {
		role = defaultOwnerRole
	}
	if !roleLabel(role) {
		return nil, opErr(http.StatusBadRequest, "invalid_owner_policy", "role "+role+" is not a workload display name")
	}
	if len(p.Templates) == 0 {
		return nil, opErr(http.StatusBadRequest, "invalid_owner_policy", "at least one template is required")
	}
	for id, q := range p.Owners {
		if id == "" || !validQuota(q) {
			return nil, opErr(http.StatusBadRequest, "invalid_owner_policy", "owner "+id+" quota is invalid")
		}
	}
	workspaces, err := workspaceQuotas(p.Workspaces)
	if err != nil {
		return nil, err
	}
	quota, admin := defaultUserQuota, defaultAdminQuota
	if p.Default != nil {
		quota = p.Default.over(defaultUserQuota)
	}
	if p.Admin != nil {
		admin = p.Admin.over(defaultAdminQuota)
	}
	if !validQuota(quota) || !validQuota(admin) {
		return nil, opErr(http.StatusBadRequest, "invalid_owner_policy", "default or admin quota is invalid")
	}
	if err := s.checkOwnerRole(ctx, role); err != nil {
		return nil, err
	}
	names := make([]string, 0, len(p.Templates))
	for _, tpl := range p.Templates {
		names = append(names, tpl.Name)
	}
	roles, _, stored, err := expandTemplates(ownerAppRunID, map[string]RoleRequest{role: {Templates: names}}, p.Templates)
	if err != nil {
		return nil, err
	}
	if err := validateSpecKeys(stored, "invalid_owner_policy"); err != nil {
		return nil, err
	}
	if err := validateTemplateResources(stored, "invalid_owner_policy"); err != nil {
		return nil, err
	}
	if err := validateTemplatePreferredNodes(stored, "invalid_owner_policy"); err != nil {
		return nil, err
	}
	if err := validateTemplateOverrides(stored, "invalid_owner_policy"); err != nil {
		return nil, err
	}
	if err := s.resolveTemplateGPUCounts(ctx, ownerAppRunID, stored); err != nil {
		return nil, err
	}
	owners := make(map[string]OwnerQuota, len(p.Owners))
	for id, q := range p.Owners {
		owners[id] = q
	}
	return &ownerConfig{role: role, roleSpec: roles[role].Templates, templates: stored, quota: quota, admin: admin,
		owners: owners, workspaces: workspaces}, nil
}

// workspaceQuotas returns a copy of the workspace sections of a policy, and refuses a section
// without a workspace name, an owners entry without a user id and an invalid quota.
func workspaceQuotas(sections map[string]WorkspaceQuotas) (map[string]WorkspaceQuotas, error) {
	out := make(map[string]WorkspaceQuotas, len(sections))
	for workspace, section := range sections {
		invalid := opErr(http.StatusBadRequest, "invalid_owner_policy", "workspace "+workspace+" quota is invalid")
		if workspace == "" {
			return nil, invalid
		}
		for _, q := range []*OwnerQuota{section.Default, section.Admin} {
			if q != nil && !validQuota(*q) {
				return nil, invalid
			}
		}
		owners := make(map[string]OwnerQuota, len(section.Owners))
		for id, q := range section.Owners {
			if id == "" || !validQuota(q) {
				return nil, invalid
			}
			owners[id] = q
		}
		out[workspace] = WorkspaceQuotas{Default: section.Default, Admin: section.Admin, Owners: owners}
	}
	return out, nil
}

// ownerTemplateCI returns the CodeInterpreter when it exists and is owned by
// the owner policy. A missing object returns nil. A name held by another grant
// returns 409 template_exists.
func (s *Service) ownerTemplateCI(ctx context.Context, name string) (*runtimev1alpha1.CodeInterpreter, error) {
	existing := &runtimev1alpha1.CodeInterpreter{}
	err := s.reader.Get(ctx, types.NamespacedName{Name: name, Namespace: s.namespace}, existing)
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, opWrap(http.StatusInternalServerError, "template_get_failed", name, err)
	}
	if !ownedByGrant(existing, ownerTemplatesID) {
		return nil, opErr(http.StatusConflict, "template_exists", name)
	}
	return existing, nil
}

// ownerPolicyRejectedDetail is the only text a rejected owner policy returns.
// The cause stays in the control plane log.
const ownerPolicyRejectedDetail = "owner policy was rejected; see the control plane log"

// SetOwnerPolicyFault records that the owner policy was rejected and will not apply
// on retry. The error is logged by the caller and is not returned to API callers.
func (s *Service) SetOwnerPolicyFault(_ error) {
	s.ownerFault.Store(true)
}

// OwnerReady returns nil once an owner policy is applied. Otherwise it returns 503
// owner_policy_not_applied while the policy is absent or pending, and 500
// owner_policy_invalid when it was rejected.
func (s *Service) OwnerReady() error {
	if s.owner.Load() != nil {
		return nil
	}
	if s.ownerFault.Load() {
		return opErr(http.StatusInternalServerError, "owner_policy_invalid", ownerPolicyRejectedDetail)
	}
	return opErr(http.StatusServiceUnavailable, "owner_policy_not_applied", "owner policy is not applied")
}

// checkOwnerRole rejects a role that differs from the role of existing owner records.
// Sandbox refs keep the role they were created with.
func (s *Service) checkOwnerRole(ctx context.Context, role string) error {
	var list runtimev1alpha1.SandboxGrantList
	if err := s.reader.List(ctx, &list, ctrlclient.InNamespace(s.namespace), ctrlclient.MatchingLabels{OwnerKeyLabel: "true"}); err != nil {
		return opWrap(http.StatusInternalServerError, "grant_list_failed", "", err)
	}
	for _, g := range list.Items {
		if _, ok := g.Spec.Roles[role]; !ok {
			return opErr(http.StatusBadRequest, "invalid_owner_policy", "role "+role+" differs from existing owner record "+g.Name)
		}
	}
	return nil
}

// validQuota reports whether the counts, the lifetime, the priority and the sizes of q are in range.
func validQuota(q OwnerQuota) bool {
	if q.MaxSandboxes < -1 || q.MaxGPUs < -1 || q.MaxSandboxSeconds < 0 {
		return false
	}
	if p := q.MaxPriority; p != nil && (*p < MinWorkloadPriority || *p > MaxWorkloadPriority) {
		return false
	}
	for _, size := range []*resource.Quantity{q.MaxCPU, q.MaxMemory, q.MaxEphemeralStorage} {
		if size != nil && size.Sign() <= 0 {
			return false
		}
	}
	return true
}

// OwnerRole returns the role used by identity keys, or "" while no owner policy is applied.
func (s *Service) OwnerRole() string {
	if cfg := s.owner.Load(); cfg != nil {
		return cfg.role
	}
	return ""
}

// OwnerGrantName returns the SandboxGrant name that holds the quota of userID.
func OwnerGrantName(userID string) string {
	sum := sha256.Sum256([]byte(userID))
	return "owner-" + hex.EncodeToString(sum[:])[:24]
}

// EnsureOwner returns the owner record of userID, creating it on first use and
// updating it when the templates of the policy or the admin role changed. The
// record carries no caps: the quota of the account is read from the owner policy
// for the workspace of each sandbox.
func (s *Service) EnsureOwner(ctx context.Context, userID, userName string, admin bool) (string, error) {
	if err := s.OwnerReady(); err != nil {
		return "", err
	}
	cfg := s.owner.Load()
	if userID == "" {
		return "", opErr(http.StatusUnauthorized, "invalid_key", "key has no subject")
	}
	name := OwnerGrantName(userID)
	want := cfg.spec(userID, userName, s.now())
	g, err := s.get(ctx, name)
	if IsReason(err, "grant_not_found") {
		g, err = s.createOwner(ctx, name, want, admin)
	}
	if err != nil {
		return "", err
	}
	if g.Spec.Owner.UserID != userID {
		return "", opErr(http.StatusConflict, "owner_conflict", name)
	}
	if err := usable(g, s.now()); err != nil {
		return "", err
	}
	if !ownerSpecMatches(g.Spec, want) || g.Annotations[OwnerAdminAnnotation] != strconv.FormatBool(admin) {
		if err := s.updateOwner(ctx, name, want, admin); err != nil {
			return "", err
		}
	}
	return name, nil
}

// OwnerRecord returns the owner quota record of userID without creating it.
// It returns "" when the record does not exist.
func (s *Service) OwnerRecord(ctx context.Context, userID string) (string, error) {
	if err := s.OwnerReady(); err != nil {
		return "", err
	}
	if userID == "" {
		return "", opErr(http.StatusUnauthorized, "invalid_key", "key has no subject")
	}
	name := OwnerGrantName(userID)
	g, err := s.get(ctx, name)
	if IsReason(err, "grant_not_found") {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if g.Spec.Owner.UserID != userID {
		return "", opErr(http.StatusConflict, "owner_conflict", name)
	}
	return name, nil
}

// spec builds the owner record spec for userID from the policy. Its role and its
// lifetime are unlimited.
func (c *ownerConfig) spec(userID, userName string, now time.Time) runtimev1alpha1.SandboxGrantSpec {
	templates := make([]runtimev1alpha1.GrantTemplate, len(c.templates))
	for i := range c.templates {
		c.templates[i].DeepCopyInto(&templates[i])
	}
	return runtimev1alpha1.SandboxGrantSpec{
		Owner: runtimev1alpha1.GrantOwner{UserID: userID, UserName: userName, Workspaces: []string{}},
		Issuer: runtimev1alpha1.GrantIssuer{
			SessionID: OwnerGrantName(userID),
			AppRunID:  ownerAppRunID,
		},
		Roles: map[string]runtimev1alpha1.GrantRole{c.role: {
			Templates:    append([]string(nil), c.roleSpec...),
			MaxSandboxes: -1,
			MaxGPUs:      -1,
		}},
		Templates: templates,
		ExpiresAt: expiresAtTime(now.Add(ownerRecordLifetime)),
	}
}

// createOwner creates an active owner record. A concurrent create returns the existing one.
func (s *Service) createOwner(ctx context.Context, name string, spec runtimev1alpha1.SandboxGrantSpec, admin bool) (*runtimev1alpha1.SandboxGrant, error) {
	obj := &runtimev1alpha1.SandboxGrant{
		ObjectMeta: metav1.ObjectMeta{
			Name:        name,
			Namespace:   s.namespace,
			Labels:      map[string]string{OwnerKeyLabel: "true"},
			Annotations: map[string]string{OwnerAdminAnnotation: strconv.FormatBool(admin)},
		},
		Spec: spec,
	}
	if err := s.client.Create(ctx, obj); err != nil {
		if apierrors.IsAlreadyExists(err) {
			return s.get(ctx, name)
		}
		return nil, opWrap(http.StatusInternalServerError, "grant_create_failed", "", err)
	}
	if err := s.setStatus(ctx, name, func(g *runtimev1alpha1.SandboxGrant) error {
		if g.Status.State == "" {
			g.Status.State = runtimev1alpha1.GrantStateActive
		}
		return nil
	}); err != nil {
		return nil, err
	}
	s.audit(ctx, audit.EventGrantCreated, name, name, ownerAppRunID, spec.Owner.UserID, spec.Owner.UserName, "")
	return s.get(ctx, name)
}

// updateOwner replaces the caps, templates, user name and admin mark of an owner record.
func (s *Service) updateOwner(ctx context.Context, name string, want runtimev1alpha1.SandboxGrantSpec, admin bool) error {
	err := s.rewrite(name, func() error {
		current, err := s.get(ctx, name)
		if err != nil {
			return err
		}
		current.Spec.Owner.UserName = want.Owner.UserName
		current.Spec.Roles = want.Roles
		current.Spec.Templates = want.Templates
		current.Spec.MaxSandboxSeconds = want.MaxSandboxSeconds
		if current.Annotations == nil {
			current.Annotations = map[string]string{}
		}
		current.Annotations[OwnerAdminAnnotation] = strconv.FormatBool(admin)
		return s.client.Update(ctx, current)
	})
	if _, ok := err.(*OpError); ok {
		return err
	}
	if err != nil {
		return opWrap(http.StatusInternalServerError, "grant_update_failed", "", err)
	}
	return nil
}

// ownerSpecMatches compares the fields the policy controls.
func ownerSpecMatches(got, want runtimev1alpha1.SandboxGrantSpec) bool {
	return got.Owner.UserName == want.Owner.UserName &&
		got.MaxSandboxSeconds == want.MaxSandboxSeconds &&
		sameRoles(got.Roles, want.Roles) &&
		sameTemplates(got.Templates, want.Templates)
}

// upsertOwnerTemplates creates or updates the CodeInterpreters of the owner policy
// and deletes the owner CodeInterpreters the policy no longer lists. Ownership
// conflicts use ownerTemplateCI.
func (s *Service) upsertOwnerTemplates(ctx context.Context, templates []runtimev1alpha1.GrantTemplate) error {
	wanted := map[string]bool{}
	for _, tpl := range templates {
		base, ok, err := templateFromSpec(tpl.Spec)
		if err != nil {
			return specError("invalid_owner_policy", tpl.Name, err)
		}
		if !ok {
			continue
		}
		for i, name := range expandOne(ownerAppRunID, TemplateRequest{Name: tpl.Name, PerGPUCount: tpl.PerGPUCount}) {
			wanted[name] = true
			want, err := codeInterpreter(ownerTemplatesID, name, base, templateGPUCount(tpl, i), s.namespace)
			if err != nil {
				return opWrap(http.StatusBadRequest, "invalid_owner_policy", "template "+tpl.Name+": "+err.Error(), err)
			}
			existing, err := s.ownerTemplateCI(ctx, name)
			if err != nil {
				return err
			}
			if existing == nil {
				if err := s.client.Create(ctx, want); err != nil {
					return opWrap(http.StatusInternalServerError, "template_register_failed", name, err)
				}
				continue
			}
			existing.Labels = want.Labels
			existing.Annotations = want.Annotations
			existing.Spec = want.Spec
			if err := s.client.Update(ctx, existing); err != nil {
				return opWrap(http.StatusInternalServerError, "template_register_failed", name, err)
			}
		}
	}
	return s.deleteDroppedOwnerTemplates(ctx, wanted)
}

// deleteDroppedOwnerTemplates deletes owner CodeInterpreters whose names are not in wanted.
func (s *Service) deleteDroppedOwnerTemplates(ctx context.Context, wanted map[string]bool) error {
	var list runtimev1alpha1.CodeInterpreterList
	if err := s.reader.List(ctx, &list, ctrlclient.InNamespace(s.namespace), ctrlclient.MatchingLabels{grantIDKey: ownerTemplatesID}); err != nil {
		return opWrap(http.StatusInternalServerError, "template_list_failed", "", err)
	}
	for i := range list.Items {
		ci := &list.Items[i]
		if wanted[ci.Name] || !ownedByGrant(ci, ownerTemplatesID) {
			continue
		}
		if err := s.client.Delete(ctx, ci); err != nil && !apierrors.IsNotFound(err) {
			return opWrap(http.StatusInternalServerError, "template_delete_failed", ci.Name, err)
		}
	}
	return nil
}

// OwnerWorkspace picks the workspace for an identity-key sandbox.
// The authorizer decides: workspace SAR requires a named workspace, and the User authorizer
// may return the only workspace listed on the User.
func (s *Service) OwnerWorkspace(ctx context.Context, tok identity.Token, requested string) (string, error) {
	if s.authz == nil {
		return "", opErr(http.StatusServiceUnavailable, "membership_unavailable", "authorization client is not configured")
	}
	ws, err := s.authz.ChooseWorkspace(ctx, tok, requested)
	if err != nil {
		return "", membershipErr(err, requested)
	}
	return ws, nil
}
