// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package usercr

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"

	"sigs.k8s.io/agent-sandbox/pkg/authz"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// userCR returns a UserCR over a fake client holding objs.
func userCR(objs ...runtime.Object) (*UserCR, *dynfake.FakeDynamicClient) {
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{UserGVR: "UserList"}, objs...)
	return NewUserCR(dc), dc
}

// user builds a SaFE User with spec.
func user(name string, spec map[string]any) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "amd.com/v1",
		"kind":       "User",
		"metadata":   map[string]any{"name": name},
		"spec":       spec,
	}}
}

func TestUserCRRead(t *testing.T) {
	m, _ := userCR(
		user("u-list", map[string]any{"resources": map[string]any{"workspaces": []any{"lab", "prod"}}}),
		user("u-single", map[string]any{"resources": map[string]any{"workspace": []any{"lab"}}}),
		user("u-both", map[string]any{"resources": map[string]any{"workspaces": []any{"prod"}, "workspace": []any{"lab"}}}),
		user("u-admin", map[string]any{"roles": []any{"default", identity.RoleSystemAdmin}}),
		user("u-readonly", map[string]any{"roles": []any{identity.RoleSystemAdminReadonly}}),
	)
	for _, tc := range []struct {
		id   string
		want User
	}{
		{"u-list", User{Found: true, Workspaces: []string{"lab", "prod"}}},
		{"u-single", User{Found: true, Workspaces: []string{"lab"}}},
		{"u-both", User{Found: true, Workspaces: []string{"prod"}}},
		{"u-admin", User{Found: true, Admin: true}},
		{"u-readonly", User{Found: true}},
		{"u-missing", User{}},
	} {
		got, err := m.Read(context.Background(), tc.id)
		if err != nil || !reflect.DeepEqual(got, tc.want) {
			t.Errorf("%s: %+v %v, want %+v", tc.id, got, err, tc.want)
		}
	}
}

func TestUserCRReadAPIErrorIsUnavailable(t *testing.T) {
	m, dc := userCR()
	dc.PrependReactor("get", "users", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, errors.New("connection refused")
	})
	if _, err := m.Read(context.Background(), "u-1"); !errors.Is(err, authz.ErrUnavailable) {
		t.Fatalf("err=%v", err)
	}
	var none *UserCR
	if _, err := none.Read(context.Background(), "u-1"); !errors.Is(err, authz.ErrUnavailable) {
		t.Fatalf("unconfigured err=%v", err)
	}
}

func TestUserCRReadMalformedWorkspacesIsNotAMember(t *testing.T) {
	m, _ := userCR(user("u-bad", map[string]any{"resources": map[string]any{"workspaces": "lab"}}))
	if _, err := m.Read(context.Background(), "u-bad"); !errors.Is(err, authz.ErrNotInWorkspace) {
		t.Fatalf("err=%v", err)
	}
}

// fakeTeams returns fixed team bindings and counts the reads.
type fakeTeams struct {
	bound map[string][]string
	err   error
	calls int
}

func (f *fakeTeams) Read(context.Context) (map[string][]string, error) {
	f.calls++
	return f.bound, f.err
}

func TestTeamGrantsWorkspaceUse(t *testing.T) {
	ctx := context.Background()
	teams := &fakeTeams{bound: map[string][]string{"hou-chaojun": {"ccs300-gpu"}}}
	r := &countingReader{user: User{Found: true, Workspaces: []string{"lab"}}}
	a := NewFromReader(r, WithTeamBindings(teams))
	member := identity.Token{Subject: "u-1", Teams: []string{"hou-chaojun"}}

	if ok, err := a.CanUseWorkspace(ctx, member, "ccs300-gpu"); err != nil || !ok {
		t.Fatalf("team workspace: ok=%v err=%v", ok, err)
	}
	if ok, err := a.CanUseWorkspace(ctx, member, "other"); err != nil || ok {
		t.Fatalf("unbound workspace: ok=%v err=%v", ok, err)
	}
	if ws, err := a.ChooseWorkspace(ctx, member, "ccs300-gpu"); err != nil || ws != "ccs300-gpu" {
		t.Fatalf("choose team workspace: %q %v", ws, err)
	}
	if ws, err := a.ChooseWorkspace(ctx, member, ""); err != nil || ws != "lab" {
		t.Fatalf("omitted workspace must stay the listed one: %q %v", ws, err)
	}
	if ok, err := a.CanUseWorkspace(ctx, identity.Token{Subject: "u-1"}, "ccs300-gpu"); err != nil || ok {
		t.Fatalf("no team in token: ok=%v err=%v", ok, err)
	}

	frozen := NewFromReader(&countingReader{user: User{Found: true, Restricted: true, Workspaces: []string{"lab"}}}, WithTeamBindings(teams))
	if ok, err := frozen.CanUseWorkspace(ctx, member, "ccs300-gpu"); err != nil || ok {
		t.Fatalf("frozen user through a team: ok=%v err=%v", ok, err)
	}
}

func TestTeamBindingsUnavailableIsNotADenial(t *testing.T) {
	teams := &fakeTeams{err: fmt.Errorf("%w: list failed", authz.ErrUnavailable)}
	r := &countingReader{user: User{Found: true, Workspaces: []string{"lab"}}}
	a := NewFromReader(r, WithTeamBindings(teams))
	member := identity.Token{Subject: "u-1", Teams: []string{"hou-chaojun"}}
	if _, err := a.CanUseWorkspace(context.Background(), member, "ccs300-gpu"); !errors.Is(err, authz.ErrUnavailable) {
		t.Fatalf("err=%v, want unavailable", err)
	}
	if ok, err := a.CanUseWorkspace(context.Background(), member, "lab"); err != nil || !ok {
		t.Fatalf("listed workspace during a team outage: ok=%v err=%v", ok, err)
	}
}

func TestWorkspaceCRTeamBindings(t *testing.T) {
	ws := func(name string, teams ...any) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: map[string]any{
			"apiVersion": "amd.com/v1",
			"kind":       "Workspace",
			"metadata":   map[string]any{"name": name},
			"spec":       map[string]any{"teams": teams},
		}}
	}
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(),
		map[schema.GroupVersionResource]string{WorkspaceGVR: "WorkspaceList"},
		ws("ccs300-gpu", map[string]any{"name": "hou-chaojun", "role": "member"}, map[string]any{"name": "ops"}),
		ws("crusoe", map[string]any{"name": "ops", "role": "manager"}),
		ws("empty"),
	)
	got, err := NewWorkspaceCR(dc).Read(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := map[string][]string{"hou-chaojun": {"ccs300-gpu"}, "ops": {"ccs300-gpu", "crusoe"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("bindings = %v, want %v", got, want)
	}
}
