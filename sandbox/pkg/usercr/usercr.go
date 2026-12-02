// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

// Package usercr answers workspace and platform permission from SaFE User objects.
package usercr

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"

	"sigs.k8s.io/agent-sandbox/pkg/authz"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// UserGVR is the cluster-scoped SaFE User. Its name is the user id.
var UserGVR = schema.GroupVersionResource{Group: "amd.com", Version: "v1", Resource: "users"}

// WorkspaceGVR is the cluster-scoped SaFE Workspace.
var WorkspaceGVR = schema.GroupVersionResource{Group: "amd.com", Version: "v1", Resource: "workspaces"}

// User is the SaFE User data used for membership.
type User struct {
	Found      bool
	Admin      bool
	Restricted bool
	Workspaces []string
}

// Reader reads one SaFE User. A missing User is Found=false with no error.
type Reader interface {
	Read(ctx context.Context, userID string) (User, error)
}

// UserCR reads users.amd.com objects named by user id.
type UserCR struct {
	client dynamic.Interface
}

// NewUserCR reads cluster-scoped User objects through client.
func NewUserCR(client dynamic.Interface) *UserCR {
	return &UserCR{client: client}
}

// Read returns the User once. A missing object is Found=false. Any other read error is unavailable.
func (m *UserCR) Read(ctx context.Context, userID string) (User, error) {
	if m == nil || m.client == nil {
		return User{}, fmt.Errorf("%w: User client is not configured", authz.ErrUnavailable)
	}
	obj, err := m.client.Resource(UserGVR).Get(ctx, userID, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		return User{}, nil
	}
	if err != nil {
		return User{}, fmt.Errorf("%w: %v", authz.ErrUnavailable, err)
	}
	u := User{Found: true, Admin: isSystemAdmin(obj), Restricted: isFrozen(obj)}
	listed, err := listedWorkspaces(obj)
	if err != nil {
		return User{}, fmt.Errorf("%w: %v", authz.ErrNotInWorkspace, err)
	}
	u.Workspaces = listed
	return u, nil
}

// listedWorkspaces reads spec.resources.workspaces. spec.resources.workspace is accepted when that key is absent.
func listedWorkspaces(obj *unstructured.Unstructured) ([]string, error) {
	for _, key := range []string{"workspaces", "workspace"} {
		got, found, err := unstructured.NestedStringSlice(obj.Object, "spec", "resources", key)
		if err != nil {
			return nil, err
		}
		if found {
			return got, nil
		}
	}
	return nil, nil
}

// userFrozenType is the spec.restrictedType value of a frozen SaFE User.
const userFrozenType = 1

// isFrozen reports whether spec.restrictedType is the frozen value.
func isFrozen(obj *unstructured.Unstructured) bool {
	restricted, found, err := unstructured.NestedInt64(obj.Object, "spec", "restrictedType")
	return err == nil && found && restricted == userFrozenType
}

// isSystemAdmin reports whether spec.roles contains the system-admin role.
func isSystemAdmin(obj *unstructured.Unstructured) bool {
	roles, _, err := unstructured.NestedStringSlice(obj.Object, "spec", "roles")
	if err != nil {
		return false
	}
	return contains(roles, identity.RoleSystemAdmin)
}

const (
	// userAllowTTL is how long a found User is reused.
	userAllowTTL = 30 * time.Second
	// userDenyTTL is how long a missing User is reused.
	userDenyTTL = 5 * time.Second
	// userCacheSize is the most subjects kept. A new one past this drops one entry.
	userCacheSize = 4096
	// userReadTimeout bounds one User read shared by concurrent callers.
	userReadTimeout = 5 * time.Second
)

// TeamBindings lists the workspaces bound to each team id.
type TeamBindings interface {
	// Read returns workspace names keyed by team id. A failed read wraps authz.ErrUnavailable.
	Read(ctx context.Context) (map[string][]string, error)
}

// WorkspaceCR reads the team bindings of cluster-scoped SaFE Workspaces.
type WorkspaceCR struct {
	client dynamic.Interface
}

// NewWorkspaceCR reads Workspace objects through client.
func NewWorkspaceCR(client dynamic.Interface) *WorkspaceCR {
	return &WorkspaceCR{client: client}
}

// Read lists the Workspaces and maps each bound team id to the sorted names of its workspaces.
func (w *WorkspaceCR) Read(ctx context.Context) (map[string][]string, error) {
	if w == nil || w.client == nil {
		return nil, fmt.Errorf("%w: Workspace client is not configured", authz.ErrUnavailable)
	}
	list, err := w.client.Resource(WorkspaceGVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("%w: %v", authz.ErrUnavailable, err)
	}
	out := map[string][]string{}
	for i := range list.Items {
		obj := &list.Items[i]
		teams, _, _ := unstructured.NestedSlice(obj.Object, "spec", "teams")
		for _, t := range teams {
			m, _ := t.(map[string]any)
			if name, _ := m["name"].(string); name != "" {
				out[name] = append(out[name], obj.GetName())
			}
		}
	}
	for team := range out {
		sort.Strings(out[team])
	}
	return out, nil
}

// Authorizer decides workspace use from the token, the SaFE User and the team bindings of Workspaces.
type Authorizer struct {
	users       Reader
	teams       TeamBindings
	mu          sync.Mutex
	entries     identity.TTL[cachedUser]
	teamEntries identity.TTL[map[string][]string]
	now         func() time.Time
	flight      singleflight.Group
	teamFlight  singleflight.Group
}

type cachedUser struct {
	user User
	err  error
}

// Option changes how an Authorizer reads Users.
type Option func(*Authorizer)

// WithClock sets the clock used for cache expiry. Tests advance it past a TTL.
func WithClock(now func() time.Time) Option {
	return func(a *Authorizer) { a.now = now }
}

// WithTeamBindings sets the source of the team bindings that grant workspace use.
func WithTeamBindings(t TeamBindings) Option {
	return func(a *Authorizer) { a.teams = t }
}

// New returns an authorizer that reads User objects and Workspace team bindings through client.
func New(client dynamic.Interface) *Authorizer {
	return NewFromReader(NewUserCR(client), WithTeamBindings(NewWorkspaceCR(client)))
}

// NewFromReader returns an authorizer that reads users from r.
func NewFromReader(r Reader, opts ...Option) *Authorizer {
	a := &Authorizer{users: r}
	for _, opt := range opts {
		opt(a)
	}
	return a
}

// clock is the time cache expiry uses.
func (a *Authorizer) clock() time.Time {
	if a.now != nil {
		return a.now()
	}
	return time.Now()
}

// read returns the User. A found User is reused for 30s and a missing User for 5s. A read
// that cannot reach the API server is not cached. Concurrent reads of one user share one call,
// and that call is not cancelled when the first request ends.
func (a *Authorizer) read(ctx context.Context, userID string) (User, error) {
	if a == nil || a.users == nil {
		return User{}, fmt.Errorf("%w: User client is not configured", authz.ErrUnavailable)
	}
	now := a.clock()
	a.mu.Lock()
	if e, ok := a.entries.Get(userID, now); ok {
		a.mu.Unlock()
		return e.user, e.err
	}
	a.mu.Unlock()
	v, err, _ := a.flight.Do(userID, func() (any, error) {
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), userReadTimeout)
		defer cancel()
		u, err := a.users.Read(rctx, userID)
		if err != nil && errors.Is(err, authz.ErrUnavailable) {
			return cachedUser{}, err
		}
		ttl := userAllowTTL
		if err != nil || !u.Found {
			ttl = userDenyTTL
		}
		item := cachedUser{user: u, err: err}
		a.mu.Lock()
		a.entries.Put(userID, item, now.Add(ttl), now, userCacheSize)
		a.mu.Unlock()
		return item, err
	})
	if err != nil {
		return User{}, err
	}
	return v.(cachedUser).user, v.(cachedUser).err
}

// CanUseAllWorkspaces reports whether the token or the User is a system admin.
func (a *Authorizer) CanUseAllWorkspaces(ctx context.Context, tok identity.Token) (bool, error) {
	if identity.PlatformRole(tok.Roles) == identity.RoleSystemAdmin {
		return true, nil
	}
	u, err := a.read(ctx, tok.Subject)
	if err != nil {
		return false, err
	}
	return u.Admin, nil
}

// teamBindings returns the workspaces bound to each team. A successful read is reused for 30s.
// A failed read is not cached, and the caller sees it as unavailable.
func (a *Authorizer) teamBindings(ctx context.Context) (map[string][]string, error) {
	now := a.clock()
	a.mu.Lock()
	if b, ok := a.teamEntries.Get("bindings", now); ok {
		a.mu.Unlock()
		return b, nil
	}
	a.mu.Unlock()
	v, err, _ := a.teamFlight.Do("bindings", func() (any, error) {
		rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), userReadTimeout)
		defer cancel()
		b, err := a.teams.Read(rctx)
		if err != nil {
			return map[string][]string(nil), err
		}
		a.mu.Lock()
		a.teamEntries.Put("bindings", b, now.Add(userAllowTTL), now, 1)
		a.mu.Unlock()
		return b, nil
	})
	if err != nil {
		return nil, err
	}
	return v.(map[string][]string), nil
}

// teamGrants reports whether a team of the token is bound to ws. A frozen User gets no team grant,
// and a token without teams or an authorizer without team bindings reads nothing.
func (a *Authorizer) teamGrants(ctx context.Context, tok identity.Token, ws string, u User) (bool, error) {
	if u.Restricted || len(tok.Teams) == 0 || a.teams == nil {
		return false, nil
	}
	bound, err := a.teamBindings(ctx)
	if err != nil {
		return false, err
	}
	for _, t := range tok.Teams {
		if contains(bound[t], ws) {
			return true, nil
		}
	}
	return false, nil
}

// CanUseWorkspace reports whether the subject may use ws, by its User list or a team bound to ws.
// An empty name is rejected.
func (a *Authorizer) CanUseWorkspace(ctx context.Context, tok identity.Token, ws string) (bool, error) {
	if ws == "" {
		return false, authz.ErrEmptyWorkspace
	}
	if identity.PlatformRole(tok.Roles) == identity.RoleSystemAdmin {
		return true, nil
	}
	u, err := a.read(ctx, tok.Subject)
	if err != nil {
		return false, err
	}
	if u.Admin || (u.Found && contains(u.Workspaces, ws)) {
		return true, nil
	}
	return a.teamGrants(ctx, tok, ws, u)
}

// ChooseWorkspace returns the requested workspace, or the only listed one when none was requested.
// A system admin must name a workspace and may use any.
func (a *Authorizer) ChooseWorkspace(ctx context.Context, tok identity.Token, requested string) (string, error) {
	if identity.PlatformRole(tok.Roles) == identity.RoleSystemAdmin {
		if requested == "" {
			return "", authz.ErrWorkspaceRequired
		}
		return requested, nil
	}
	u, err := a.read(ctx, tok.Subject)
	if err != nil {
		return "", err
	}
	if u.Admin {
		if requested == "" {
			return "", authz.ErrWorkspaceRequired
		}
		return requested, nil
	}
	if requested != "" {
		if u.Found && contains(u.Workspaces, requested) {
			return requested, nil
		}
		ok, err := a.teamGrants(ctx, tok, requested, u)
		if err != nil {
			return "", err
		}
		if ok {
			return requested, nil
		}
		return "", authz.ErrNotInWorkspace
	}
	if !u.Found {
		return "", authz.ErrNotInWorkspace
	}
	if len(u.Workspaces) != 1 || u.Workspaces[0] == "" {
		return "", authz.ErrWorkspaceRequired
	}
	return u.Workspaces[0], nil
}

// PlatformRole returns the token role. A User with the system-admin role upgrades it.
func (a *Authorizer) PlatformRole(ctx context.Context, tok identity.Token) (string, error) {
	role := identity.PlatformRole(tok.Roles)
	if role == identity.RoleSystemAdmin {
		return role, nil
	}
	u, err := a.read(ctx, tok.Subject)
	if err != nil {
		return "", err
	}
	if u.Admin {
		return identity.RoleSystemAdmin, nil
	}
	return role, nil
}

// CallerRole returns the platform role of an introspected caller.
func (a *Authorizer) CallerRole(ctx context.Context, tok identity.Token) (string, error) {
	return a.PlatformRole(ctx, tok)
}

// contains reports whether list holds want.
func contains(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}
