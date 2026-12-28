// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// keyPlane builds an identity-key plane that issues sandbox keys: u-1 uses lab
// with the default quota of one sandbox, u-2 uses lab and prod with two.
func keyPlane(t *testing.T, now func() time.Time) (*Service, *fakeRunner, client.Client, *fakeIntrospector, *fakeAuthz) {
	t.Helper()
	ids := &fakeIntrospector{tokens: map[string]identity.Token{
		"ak-alice": {Subject: "u-1"},
		"ak-bob":   {Subject: "u-2", Username: "bob"},
	}}
	az := defaultAuthz()
	plane, runner, cl := ownerPlaneOptions(t, ids, samplePolicy(), grant.Options{
		Authz: az, ReviewOwner: true, Identity: ids, DataKey: []byte("0123456789abcdef0123456789abcdef"), Now: now,
	})
	putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	return plane, runner, cl, ids, az
}

// ticketMounts are the mounts of the sandbox key the tests issue.
var ticketMounts = []CreateMount{{Path: "/shared/models"}, {Path: "/shared/tickets/t-1", Mode: "rw"}}

// issueKey issues a sandbox key of ak-bob for lab with ticketMounts.
func issueKey(t *testing.T, plane *Service, body KeyBody) KeyResponse {
	t.Helper()
	if body.Workspace == "" {
		body.Workspace = "lab"
	}
	if body.Mounts == nil {
		body.Mounts = ticketMounts
	}
	key, err := plane.CreateKey(context.Background(), "ak-bob", body)
	if err != nil {
		t.Fatalf("issue key: %v", err)
	}
	return key
}

// staticTokens is an Introspector over a fixed set of keys. It is safe for concurrent use.
type staticTokens map[string]identity.Token

func (s staticTokens) Introspect(_ context.Context, key string) (identity.Token, error) {
	tok, ok := s[key]
	if !ok {
		return identity.Token{}, identity.ErrInactive
	}
	return tok, nil
}

// lockedRunner is a Runner that is safe for concurrent creates.
type lockedRunner struct {
	mu      sync.Mutex
	created []CreateRequest
	deleted []string
}

func (r *lockedRunner) Create(_ context.Context, req CreateRequest) (CreateResult, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.created = append(r.created, req)
	return CreateResult{SandboxName: "pod-" + req.SandboxID, Namespace: req.Namespace, PodIP: "10.0.0.8", PodPort: 8080, NodeName: "node-a"}, nil
}

func (r *lockedRunner) Delete(_ context.Context, sandboxID string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.deleted = append(r.deleted, sandboxID)
	return nil
}

// quotaKeyPlane builds the plane of keyPlane with the quota q for u-2, with
// maxKeys usable sandbox keys per account (0 is the built-in limit) and with
// fakes that are safe for concurrent use.
func quotaKeyPlane(t *testing.T, q grant.OwnerQuota) (*Service, *lockedRunner, client.Client) {
	t.Helper()
	ids := staticTokens{"ak-alice": {Subject: "u-1"}, "ak-bob": {Subject: "u-2", Username: "bob"}}
	policy := samplePolicy()
	policy.Owners = map[string]grant.OwnerQuota{"u-2": q}
	scheme := runtime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).Build()
	gs := grant.New(grant.Options{
		Client: cl, Namespace: "agent-sandbox-system", Authz: defaultAuthz(), ReviewOwner: true, Identity: ids,
		DataKey: []byte("0123456789abcdef0123456789abcdef"),
	})
	if err := gs.SetOwnerPolicy(context.Background(), policy); err != nil {
		t.Fatal(err)
	}
	putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	runner := &lockedRunner{}
	return New(Options{Grants: gs, Runner: runner, Namespace: "agent-sandbox-system", Identity: ids}), runner, cl
}

// keyRecords returns the records of the sandbox keys stored in cl.
func keyRecords(t *testing.T, cl client.Client) []runtimev1alpha1.SandboxGrant {
	t.Helper()
	var list runtimev1alpha1.SandboxGrantList
	if err := cl.List(context.Background(), &list); err != nil {
		t.Fatal(err)
	}
	var out []runtimev1alpha1.SandboxGrant
	for _, g := range list.Items {
		if g.Spec.SandboxKey != nil {
			out = append(out, g)
		}
	}
	return out
}

// TestSandboxKeyLifecycle checks that a sandbox key is issued once with its
// secret, keeps its record while it is usable, creates a sandbox as the account
// that issued it with the mounts it holds, sees only its own sandboxes, and is
// gone once it is revoked: the key is then an unknown key and its id an unknown
// key id.
func TestSandboxKeyLifecycle(t *testing.T) {
	plane, runner, cl, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	one := int32(1)
	key := issueKey(t, plane, KeyBody{Name: "ticket-1", MaxSandboxes: &one})
	if !strings.HasPrefix(key.ID, "key-") || !IsGrantKey(key.Key) || key.State != runtimev1alpha1.GrantStateActive ||
		key.Workspace != "lab" || key.MaxSandboxes != 1 || key.MaxGPUs != 8 || !reflect.DeepEqual(key.Mounts, []CreateMount{
		{Path: "/shared/models", Mode: "ro"}, {Path: "/shared/tickets/t-1", Mode: "rw"}}) {
		t.Fatalf("issued key = %+v", key)
	}
	expires, err := time.Parse(time.RFC3339, key.ExpiresAt)
	if err != nil || time.Until(expires) < 23*time.Hour || time.Until(expires) > 25*time.Hour {
		t.Fatalf("expiresAt = %q, %v", key.ExpiresAt, err)
	}
	listed, err := plane.ListKeys(ctx, "ak-bob")
	if err != nil || len(listed) != 1 || listed[0].ID != key.ID || listed[0].Key != "" || listed[0].Name != "ticket-1" {
		t.Fatalf("list keys = %+v, %v", listed, err)
	}
	if others, err := plane.ListKeys(ctx, "ak-alice"); err != nil || len(others) != 0 {
		t.Fatalf("keys of another account = %+v, %v", others, err)
	}
	if err := plane.grants.RemoveSandboxKey(ctx, "u-2", key.ID); err != nil || len(keyRecords(t, cl)) != 1 {
		t.Fatalf("remove the record of a usable key: %v; records = %d", err, len(keyRecords(t, cl)))
	}

	resp, status, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl", Mounts: []CreateMount{
		{Path: "/shared/tickets/t-1", Mode: "rw"}, {Path: "/shared/models"}}})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("create with the key: %d %v", status, err)
	}
	req := runner.created[0]
	if req.Workspace != "lab" || req.UserID != "u-2" || req.UserName != "bob" || req.GrantID != key.ID || req.SessionID != key.ID ||
		!req.OwnerKey || !req.SandboxKey || req.SubjectKey != "ak-bob" || req.Attestation != "" || req.Privileged ||
		!reflect.DeepEqual(req.Mounts, []Mount{{Path: "/shared/models"}, {Path: "/shared/tickets/t-1", ReadWrite: true}}) {
		t.Fatalf("create request = %+v", req)
	}
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); opReason(err) != "grant_quota_exceeded" {
		t.Fatalf("create over the cap of the key err = %v", err)
	}
	if _, err := plane.Get(ctx, key.Key, resp.SandboxID); err != nil {
		t.Fatalf("get with the key: %v", err)
	}
	if own, err := plane.List(ctx, "ak-bob", "", "", "", 0); err != nil || len(own.Sandboxes) != 0 {
		t.Fatalf("the account lists %d sandboxes of its key, err = %v", len(own.Sandboxes), err)
	}
	if listed, _ := plane.ListKeys(ctx, "ak-bob"); len(listed) != 1 || listed[0].Sandboxes != 1 {
		t.Fatalf("list keys with a sandbox = %+v", listed)
	}

	if err := plane.DeleteKey(ctx, "ak-alice", key.ID); opReason(err) != "key_not_found" {
		t.Fatalf("delete by another account err = %v", err)
	}
	if err := plane.DeleteKey(ctx, "ak-bob", grant.OwnerGrantName("u-2")); opReason(err) != "key_not_found" {
		t.Fatalf("delete of a record that is not a key err = %v", err)
	}
	if err := plane.DeleteKey(ctx, "ak-bob", key.ID); err != nil {
		t.Fatalf("delete key: %v", err)
	}
	_, _, err = plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusUnauthorized, "invalid_key")
	_, err = plane.Get(ctx, key.Key, resp.SandboxID)
	wantOp(t, err, http.StatusUnauthorized, "invalid_key")
	if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 0 || len(keyRecords(t, cl)) != 0 {
		t.Fatalf("keys after the revoke = %+v, %v; records = %d", listed, err, len(keyRecords(t, cl)))
	}
	wantOp(t, plane.DeleteKey(ctx, "ak-bob", key.ID), http.StatusNotFound, "key_not_found")
	_, err = plane.ListKeySandboxes(ctx, "ak-bob", key.ID, "", "", "", 0)
	wantOp(t, err, http.StatusNotFound, "key_not_found")
	if len(runner.created) != 1 {
		t.Fatalf("runner calls = %d", len(runner.created))
	}
	if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl"}); err != nil || runner.created[1].SandboxKey {
		t.Fatalf("create with the SaFE API key: %v, request = %+v", err, runner.created[len(runner.created)-1])
	}
}

// TestSandboxKeySandboxes checks that the account of a sandbox key lists the
// sandboxes of the key and ends one of them, that another account and a
// sandbox key do neither, and that a sandbox of another key is not reached
// through the key.
func TestSandboxKeySandboxes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	plane, runner, _, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	key := issueKey(t, plane, KeyBody{Name: "ticket-1"})
	other := issueKey(t, plane, KeyBody{Name: "ticket-2"})
	first, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl", Metadata: map[string]string{"ticket": "t-1"}})
	if err != nil {
		t.Fatalf("create with the first key: %v", err)
	}
	second, _, err := plane.Create(ctx, other.Key, CreateBody{TemplateID: "off-tpl"})
	if err != nil {
		t.Fatalf("create with the second key: %v", err)
	}

	listed, err := plane.ListKeySandboxes(ctx, "ak-bob", key.ID, "", "", "", 0)
	if err != nil || len(listed.Sandboxes) != 1 || listed.Sandboxes[0].SandboxID != first.SandboxID ||
		listed.Sandboxes[0].Metadata["ticket"] != "t-1" {
		t.Fatalf("list the sandboxes of the key = %+v, %v", listed, err)
	}
	if none, err := plane.ListKeySandboxes(ctx, "ak-bob", key.ID, `ticket=t-2`, "", "", 0); err != nil || len(none.Sandboxes) != 0 {
		t.Fatalf("list with a metadata filter = %+v, %v", none, err)
	}
	for _, c := range []struct {
		name, apiKey, id, reason string
	}{
		{"another account", "ak-alice", key.ID, "key_not_found"},
		{"the sandbox key", key.Key, key.ID, "keys_not_allowed"},
		{"a record that is not a key", "ak-bob", grant.OwnerGrantName("u-2"), "key_not_found"},
		{"an unknown key", "ak-bob", "key-00000000000000000000", "key_not_found"},
	} {
		if _, err := plane.ListKeySandboxes(ctx, c.apiKey, c.id, "", "", "", 0); opReason(err) != c.reason {
			t.Fatalf("list by %s err = %v, want %s", c.name, err, c.reason)
		}
		if err := plane.KillKeySandbox(ctx, c.apiKey, c.id, first.SandboxID); opReason(err) != c.reason {
			t.Fatalf("kill by %s err = %v, want %s", c.name, err, c.reason)
		}
	}
	if err := plane.KillKeySandbox(ctx, "ak-bob", key.ID, second.SandboxID); opReason(err) != "sandbox_not_found" {
		t.Fatalf("kill a sandbox of another key through the key err = %v", err)
	}
	if len(runner.deleted) != 0 {
		t.Fatalf("refused kills deleted %v", runner.deleted)
	}

	if err := plane.KillKeySandbox(ctx, "ak-bob", key.ID, first.SandboxID); err != nil {
		t.Fatalf("kill a sandbox of the key: %v", err)
	}
	if !reflect.DeepEqual(runner.deleted, []string{first.SandboxID}) {
		t.Fatalf("deleted = %v", runner.deleted)
	}
	if listed, err := plane.ListKeySandboxes(ctx, "ak-bob", key.ID, "", "", "", 0); err != nil || len(listed.Sandboxes) != 0 {
		t.Fatalf("list after the kill = %+v, %v", listed, err)
	}
	if _, err := plane.Get(ctx, key.Key, first.SandboxID); opReason(err) != "sandbox_not_found" {
		t.Fatalf("get of the killed sandbox with the key err = %v", err)
	}
	if _, err := plane.Get(ctx, other.Key, second.SandboxID); err != nil {
		t.Fatalf("get of the sandbox of the other key: %v", err)
	}
	keys, _ := plane.ListKeys(ctx, "ak-bob")
	for _, k := range keys {
		if want := map[string]int32{key.ID: 0, other.ID: 1}[k.ID]; len(keys) != 2 || k.State != runtimev1alpha1.GrantStateActive || k.Sandboxes != want {
			t.Fatalf("keys after the kill = %+v", keys)
		}
	}

	// The account ends a sandbox of its key with the standard kill, and does
	// not read or connect to it; another account and another key do not end it.
	third, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	if err != nil {
		t.Fatalf("create a third sandbox: %v", err)
	}
	if _, err := plane.Get(ctx, "ak-bob", third.SandboxID); opReason(err) != "sandbox_not_found" {
		t.Fatalf("get of a sandbox of the key by the account err = %v", err)
	}
	if _, err := plane.Connect(ctx, "ak-bob", third.SandboxID); opReason(err) != "sandbox_not_found" {
		t.Fatalf("connect to a sandbox of the key by the account err = %v", err)
	}
	for _, apiKey := range []string{"ak-alice", other.Key} {
		if err := plane.Kill(ctx, apiKey, third.SandboxID); opReason(err) != "sandbox_not_found" {
			t.Fatalf("kill with %s err = %v", apiKey, err)
		}
	}
	if err := plane.Kill(ctx, "ak-bob", third.SandboxID); err != nil {
		t.Fatalf("kill of a sandbox of the key by the account: %v", err)
	}
	if !reflect.DeepEqual(runner.deleted, []string{first.SandboxID, third.SandboxID}) {
		t.Fatalf("deleted = %v", runner.deleted)
	}
	if _, err := plane.Get(ctx, key.Key, third.SandboxID); opReason(err) != "sandbox_not_found" {
		t.Fatalf("get of the killed sandbox with the key err = %v", err)
	}

	r := gin.New()
	NewHandler(plane).Mount(r)
	do := func(method, path, apiKey string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, nil)
		req.Header.Set("X-API-KEY", apiKey)
		r.ServeHTTP(w, req)
		return w
	}
	w := do(http.MethodGet, "/ext/v1/keys/"+other.ID+"/sandboxes", "ak-bob")
	var page []SandboxDetail
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil || w.Code != http.StatusOK || len(page) != 1 || page[0].SandboxID != second.SandboxID {
		t.Fatalf("list route = %d %s (%v)", w.Code, w.Body.String(), err)
	}
	if w := do(http.MethodGet, "/ext/v1/keys/"+other.ID+"/sandboxes", other.Key); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "keys_not_allowed") {
		t.Fatalf("list route with a sandbox key = %d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodDelete, "/ext/v1/keys/"+other.ID+"/sandboxes/"+second.SandboxID, "ak-alice"); w.Code != http.StatusNotFound {
		t.Fatalf("kill route by another account = %d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodDelete, "/ext/v1/keys/"+other.ID+"/sandboxes/"+second.SandboxID, "ak-bob"); w.Code != http.StatusNoContent {
		t.Fatalf("kill route = %d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodDelete, "/ext/v1/keys/"+other.ID+"/sandboxes/"+second.SandboxID, "ak-bob"); w.Code != http.StatusNotFound {
		t.Fatalf("kill route of an ended sandbox = %d %s", w.Code, w.Body.String())
	}
}

// TestSandboxKeyCreateLimits checks that a sandbox key mounts only the
// directories it holds, each up to its mode, runs only a user template of its
// account with workspaceStorage off and without hostPath volumes in its
// workspace, and never a privileged sandbox.
func TestSandboxKeyCreateLimits(t *testing.T) {
	plane, runner, cl, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	putStorageTemplate(t, cl, "on-tpl", "lab", "u-2", "")
	putStorageTemplate(t, cl, "ro-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageReadOnly)
	putStorageTemplate(t, cl, "prod-tpl", "prod", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	putStorageTemplate(t, cl, "alice-tpl", "lab", "u-1", runtimev1alpha1.WorkspaceStorageOff)
	hostPath := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "hostpath-tpl", Namespace: "agent-sandbox-system",
			Labels: map[string]string{grant.TemplateWorkspaceLabel: "lab", grant.TemplateUserLabel: "u-2"}},
		Spec: runtimev1alpha1.CodeInterpreterSpec{Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{
			WorkspaceStorage: runtimev1alpha1.WorkspaceStorageOff,
			Volumes: []corev1.Volume{{Name: "cache", VolumeSource: corev1.VolumeSource{
				HostPath: &corev1.HostPathVolumeSource{Path: "/shared/team/cache"}}}},
			VolumeMounts: []runtimev1alpha1.CodeInterpreterVolumeMount{{Name: "cache", MountPath: "/shared/team/cache"}},
		}},
	}
	if err := cl.Create(ctx, hostPath); err != nil {
		t.Fatal(err)
	}
	key := issueKey(t, plane, KeyBody{})

	for _, c := range []struct {
		name   string
		body   CreateBody
		status int
		reason string
	}{
		{"a directory below a mount of the key", CreateBody{TemplateID: "off-tpl", Mounts: []CreateMount{{Path: "/shared/tickets/t-1/sub", Mode: "rw"}}}, http.StatusForbidden, "mounts_not_allowed"},
		{"a directory that contains a mount of the key", CreateBody{TemplateID: "off-tpl", Mounts: []CreateMount{{Path: "/shared/tickets"}}}, http.StatusForbidden, "mounts_not_allowed"},
		{"the directory of another ticket", CreateBody{TemplateID: "off-tpl", Mounts: []CreateMount{{Path: "/shared/tickets/t-2"}}}, http.StatusForbidden, "mounts_not_allowed"},
		{"read-write on a read-only mount", CreateBody{TemplateID: "off-tpl", Mounts: []CreateMount{{Path: "/shared/models", Mode: "rw"}}}, http.StatusForbidden, "mounts_not_allowed"},
		{"the metadata key", CreateBody{TemplateID: "off-tpl", Metadata: map[string]string{mountsMetadata: "/shared/tickets/t-2:rw"}}, http.StatusForbidden, "mounts_not_allowed"},
		{"workspace storage on", CreateBody{TemplateID: "on-tpl"}, http.StatusForbidden, "template_not_allowed"},
		{"workspace storage read-only", CreateBody{TemplateID: "ro-tpl"}, http.StatusForbidden, "template_not_allowed"},
		{"a hostPath template", CreateBody{TemplateID: "hostpath-tpl"}, http.StatusForbidden, "template_not_allowed"},
		{"a policy template", CreateBody{TemplateID: "runner"}, http.StatusNotFound, "template_not_found"},
		{"a registered policy template", CreateBody{TemplateID: "e2b-runner-g1"}, http.StatusNotFound, "template_not_found"},
		{"a template of another account", CreateBody{TemplateID: "alice-tpl"}, http.StatusNotFound, "template_not_found"},
		{"a template of another workspace", CreateBody{TemplateID: "prod-tpl"}, http.StatusForbidden, "workspace_not_allowed"},
		{"another workspace", CreateBody{TemplateID: "off-tpl", Metadata: map[string]string{workspaceMetadata: "prod"}}, http.StatusBadRequest, "workspace_mismatch"},
		{"no template", CreateBody{}, http.StatusBadRequest, "invalid_sandbox"},
		{"an env var the template does not accept", CreateBody{TemplateID: "off-tpl", EnvVars: map[string]string{"FOO": "1"}}, http.StatusForbidden, "env_not_allowed"},
		{"privileged", CreateBody{TemplateID: "off-tpl", Privileged: true}, http.StatusForbidden, "privileged_not_allowed"},
		{"privileged metadata", CreateBody{TemplateID: "off-tpl", Metadata: map[string]string{privilegedMetadata: "true"}}, http.StatusForbidden, "privileged_not_allowed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			_, _, err := plane.Create(ctx, key.Key, c.body)
			wantOp(t, err, c.status, c.reason)
		})
	}
	if len(runner.created) != 0 {
		t.Fatalf("refused creates started %d sandboxes", len(runner.created))
	}
	for _, body := range []CreateBody{
		{TemplateID: "off-tpl"},
		{TemplateID: "off-tpl", Mounts: []CreateMount{{Path: "/shared/tickets/t-1"}}},
		{TemplateID: "off-tpl", Metadata: map[string]string{workspaceMetadata: "lab", mountsMetadata: "/shared/models,/shared/tickets/t-1:rw"}},
	} {
		resp, _, err := plane.Create(ctx, key.Key, body)
		if err != nil {
			t.Fatalf("%+v: %v", body, err)
		}
		if err := plane.Kill(ctx, key.Key, resp.SandboxID); err != nil {
			t.Fatalf("kill: %v", err)
		}
	}
}

// TestSandboxKeyTemplates checks that a sandbox key issued with templates creates from these only: another template the
// account may use is refused, as is one after the field was dropped from the spec of the record. A template that no
// create with the key could use is refused at the issue, with the answer of such a create, and a key without the field
// creates from every template of the account.
func TestSandboxKeyTemplates(t *testing.T) {
	plane, runner, cl, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	putStorageTemplate(t, cl, "eval-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	putStorageTemplate(t, cl, "on-tpl", "lab", "u-2", "")
	putStorageTemplate(t, cl, "prod-tpl", "prod", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	putStorageTemplate(t, cl, "alice-tpl", "lab", "u-1", runtimev1alpha1.WorkspaceStorageOff)
	for name, change := range map[string]func(*runtimev1alpha1.CodeInterpreterSpec){
		"no-image-tpl": func(spec *runtimev1alpha1.CodeInterpreterSpec) { spec.Template.FromImage = "" },
		"no-cpu-tpl": func(spec *runtimev1alpha1.CodeInterpreterSpec) {
			delete(spec.Template.Resources.Limits, corev1.ResourceCPU)
		},
		"no-memory-tpl": func(spec *runtimev1alpha1.CodeInterpreterSpec) {
			delete(spec.Template.Resources.Limits, corev1.ResourceMemory)
		},
		"sized-by-create-tpl": func(spec *runtimev1alpha1.CodeInterpreterSpec) {
			spec.Overrides = &runtimev1alpha1.TemplateOverrides{Resources: &runtimev1alpha1.ResourceOverride{Max: spec.Template.Resources.Limits}}
			spec.Template.Resources = corev1.ResourceRequirements{}
		},
	} {
		putStorageTemplate(t, cl, name, "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
		var ci runtimev1alpha1.CodeInterpreter
		if err := cl.Get(ctx, types.NamespacedName{Namespace: "agent-sandbox-system", Name: name}, &ci); err != nil {
			t.Fatal(err)
		}
		change(&ci.Spec)
		if err := cl.Update(ctx, &ci); err != nil {
			t.Fatal(err)
		}
	}

	many := make([]string, maxKeyTemplates+1)
	for i := range many {
		many[i] = fmt.Sprintf("tpl-%d", i)
	}
	for _, c := range []struct {
		name      string
		templates []string
		egress    string
		status    int
		reason    string
	}{
		{"an unknown template", []string{"eval-tpl", "gone-tpl"}, "", http.StatusNotFound, "template_not_found"},
		{"a template of another account", []string{"alice-tpl"}, "", http.StatusNotFound, "template_not_found"},
		{"a template of another workspace", []string{"prod-tpl"}, "", http.StatusForbidden, "workspace_not_allowed"},
		{"workspace storage on", []string{"on-tpl"}, "", http.StatusForbidden, "template_not_allowed"},
		{"no image", []string{"no-image-tpl"}, "", http.StatusForbidden, "template_not_allowed"},
		{"no cpu", []string{"no-cpu-tpl"}, "", http.StatusForbidden, "template_not_allowed"},
		{"no memory", []string{"eval-tpl", "no-memory-tpl"}, "", http.StatusForbidden, "template_not_allowed"},
		{"no egress control for a key with an egress policy", []string{"eval-tpl"}, "llm-only", http.StatusForbidden, "template_not_allowed"},
		{"a template named twice", []string{"eval-tpl", "eval-tpl"}, "", http.StatusBadRequest, "invalid_key_request"},
		{"an empty id", []string{""}, "", http.StatusBadRequest, "invalid_key_request"},
		{"too many", many, "", http.StatusBadRequest, "invalid_key_request"},
	} {
		_, err := plane.CreateKey(ctx, "ak-bob", KeyBody{Workspace: "lab", Templates: c.templates, EgressPolicy: c.egress})
		if op := (*grant.OpError)(nil); !errors.As(err, &op) || op.Status != c.status || op.Reason != c.reason {
			t.Errorf("%s: %v, want %d %s", c.name, err, c.status, c.reason)
		}
	}
	if _, err := plane.CreateKey(ctx, "ak-bob", KeyBody{Templates: []string{"eval-tpl"}}); err == nil || !strings.Contains(err.Error(), "workspace is required") {
		t.Errorf("no workspace: %v", err)
	}
	if keys, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(keys) != 0 {
		t.Fatalf("refused requests left keys: %+v, %v", keys, err)
	}

	sized := issueKey(t, plane, KeyBody{Templates: []string{"sized-by-create-tpl"}})
	if err := plane.DeleteKey(ctx, "ak-bob", sized.ID); err != nil {
		t.Fatal(err)
	}

	bound, free := issueKey(t, plane, KeyBody{Templates: []string{"eval-tpl"}}), issueKey(t, plane, KeyBody{})
	create := func(key, template string) error {
		resp, _, err := plane.Create(ctx, key, CreateBody{TemplateID: template})
		if err != nil {
			return err
		}
		return plane.Kill(ctx, key, resp.SandboxID)
	}
	refused := func() {
		t.Helper()
		started := len(runner.created)
		for _, template := range []string{"off-tpl", "gone-tpl", "alice-tpl"} {
			wantOp(t, create(bound.Key, template), http.StatusForbidden, "template_not_allowed")
		}
		if len(runner.created) != started {
			t.Fatalf("refused creates started %d sandboxes", len(runner.created)-started)
		}
		if err := create(bound.Key, "eval-tpl"); err != nil {
			t.Fatalf("the template of the key: %v", err)
		}
	}
	refused()
	for _, template := range []string{"off-tpl", "eval-tpl"} {
		if err := create(free.Key, template); err != nil {
			t.Errorf("a key without templates, %s: %v", template, err)
		}
	}
	keys, err := plane.ListKeys(ctx, "ak-bob")
	if err != nil || len(keys) != 2 {
		t.Fatalf("list: %+v, %v", keys, err)
	}
	for _, key := range keys {
		want := map[string]string{bound.ID: "eval-tpl", free.ID: ""}[key.ID]
		if strings.Join(key.Templates, ",") != want {
			t.Errorf("templates of %s in the list: %v, want %q", key.ID, key.Templates, want)
		}
	}

	// A CRD without the field, as of an earlier release, drops it from the record. The key stays bound.
	var record runtimev1alpha1.SandboxGrant
	at := types.NamespacedName{Namespace: "agent-sandbox-system", Name: bound.ID}
	if err := cl.Get(ctx, at, &record); err != nil {
		t.Fatal(err)
	}
	record.Spec.SandboxKey.Templates = nil
	if err := cl.Update(ctx, &record); err != nil {
		t.Fatal(err)
	}
	refused()
}

// TestSandboxKeyCreateWithOverrides checks that a sandbox key sets the image,
// resources and mounts of a create within the overrides of its user template,
// that the GPU count it chooses stays within the key's maxGpus and the quota
// of the account, and that such a create is never privileged.
func TestSandboxKeyCreateWithOverrides(t *testing.T) {
	plane, runner, cl, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	putBoundedTemplate(t, cl, "bounded", "lab", "u-2")
	two := int32(2)
	key := issueKey(t, plane, KeyBody{MaxGPUs: &two})
	const image = "harbor.example.com/team/img:1"

	for _, c := range []struct {
		name   string
		body   CreateBody
		status int
		reason string
	}{
		{"a GPU count above maxGpus of the key", CreateBody{Resources: &CreateResources{GPU: "4"}}, http.StatusTooManyRequests, "grant_quota_exceeded"},
		{"a GPU count above maxGpus of the key, in metadata", CreateBody{Metadata: map[string]string{resourcesMetadata: "gpu=4"}}, http.StatusTooManyRequests, "grant_quota_exceeded"},
		{"a GPU count that is not listed", CreateBody{Resources: &CreateResources{GPU: "2"}}, http.StatusForbidden, "override_not_allowed"},
		{"an image of another registry", CreateBody{Image: "docker.io/team/img:1"}, http.StatusForbidden, "override_not_allowed"},
		{"an image of another registry, in metadata", CreateBody{Metadata: map[string]string{imageMetadata: "docker.io/team/img:1"}}, http.StatusForbidden, "override_not_allowed"},
		{"cpu above the max", CreateBody{Resources: &CreateResources{CPU: "16"}}, http.StatusForbidden, "override_not_allowed"},
		{"memory above the max, in metadata", CreateBody{Metadata: map[string]string{resourcesMetadata: "memory=64Gi"}}, http.StatusForbidden, "override_not_allowed"},
		{"privileged", CreateBody{Image: image, Privileged: true}, http.StatusForbidden, "privileged_not_allowed"},
		{"privileged metadata", CreateBody{Metadata: map[string]string{imageMetadata: image, privilegedMetadata: "true"}}, http.StatusForbidden, "privileged_not_allowed"},
		{"a mount the key does not hold", CreateBody{Image: image, Mounts: []CreateMount{{Path: "/shared/tickets/t-2"}}}, http.StatusForbidden, "mounts_not_allowed"},
		{"an override on a template without overrides", CreateBody{TemplateID: "off-tpl", Image: image}, http.StatusForbidden, "override_not_allowed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			if c.body.TemplateID == "" {
				c.body.TemplateID = "bounded"
			}
			_, _, err := plane.Create(ctx, key.Key, c.body)
			wantOp(t, err, c.status, c.reason)
		})
	}
	if len(runner.created) != 0 {
		t.Fatalf("refused creates started %d sandboxes", len(runner.created))
	}

	resp, status, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "bounded", Image: image,
		Resources: &CreateResources{CPU: "4", Memory: "16Gi", GPU: "1", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"},
		Mounts:    ticketMounts})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("create within the overrides: %d %v", status, err)
	}
	req := runner.created[0]
	if req.TemplateID != "bounded" || req.Image != image || req.CPU != "4" || req.Memory != "16Gi" || req.EphemeralStorage != "10Gi" ||
		req.EphemeralStorageLimit != "20Gi" || req.GPUs == nil || *req.GPUs != 1 || req.Privileged || !req.OwnerKey || req.UserID != "u-2" ||
		!reflect.DeepEqual(req.Mounts, []Mount{{Path: "/shared/models"}, {Path: "/shared/tickets/t-1", ReadWrite: true}}) {
		t.Fatalf("create request = %+v", req)
	}
	ref, err := plane.grants.Sandbox(ctx, key.ID, "e2b", resp.SandboxID)
	if err != nil || ref.GPUs != 1 {
		t.Fatalf("charged GPUs = %d, err = %v", ref.GPUs, err)
	}

	// The key holds 1 of its 2 GPUs, and the account 1 of its 8.
	_, _, err = plane.Create(ctx, key.Key, CreateBody{TemplateID: "bounded", Metadata: map[string]string{resourcesMetadata: "gpu=4"}})
	wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
	if !strings.Contains(err.Error(), "e2b gpus") {
		t.Fatalf("quota detail of the key = %v", err)
	}
	other := issueKey(t, plane, KeyBody{})
	for _, body := range []CreateBody{
		{TemplateID: "bounded", Resources: &CreateResources{GPU: "8"}},
		{TemplateID: "bounded", Metadata: map[string]string{resourcesMetadata: "gpu=8"}},
	} {
		_, _, err := plane.Create(ctx, other.Key, body)
		wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
		if !strings.Contains(err.Error(), "account gpus") {
			t.Fatalf("quota detail of the account = %v", err)
		}
	}
	if len(runner.created) != 1 {
		t.Fatalf("creates over a GPU cap started %d sandboxes", len(runner.created)-1)
	}
	if _, _, err := plane.Create(ctx, other.Key, CreateBody{TemplateID: "bounded", Metadata: map[string]string{resourcesMetadata: "gpu=4"}}); err != nil {
		t.Fatalf("a create within the quota of the account: %v", err)
	}
}

// TestSandboxKeyLargeGPUCount checks that a create asking for more GPUs than
// grant.MaxClusterPodGPUs is 400 invalid_sandbox whatever the template lists,
// and that the cap of the key holds before and after it.
func TestSandboxKeyLargeGPUCount(t *testing.T) {
	plane, runner, cl, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	wide := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "wide", Namespace: "agent-sandbox-system", Labels: map[string]string{
			grant.TemplateWorkspaceLabel: "lab", grant.TemplateUserLabel: "u-1", grant.TemplatePublicLabel: "true"}},
		Spec: runtimev1alpha1.CodeInterpreterSpec{
			Template:  &runtimev1alpha1.CodeInterpreterSandboxTemplate{WorkspaceStorage: runtimev1alpha1.WorkspaceStorageOff},
			Overrides: &grant.TemplateOverrides{Resources: &grant.ResourceOverride{GPUCounts: []int32{1, 8, grant.MaxClusterPodGPUs + 1, math.MaxInt32}}},
		},
	}
	if err := cl.Create(ctx, wide); err != nil {
		t.Fatal(err)
	}
	two := int32(2)
	key := issueKey(t, plane, KeyBody{MaxGPUs: &two})
	create := func(gpu string) error {
		_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "wide", Resources: &CreateResources{GPU: gpu}})
		return err
	}
	wantOp(t, create("8"), http.StatusTooManyRequests, "grant_quota_exceeded")
	if err := create("1"); err != nil {
		t.Fatalf("create with one GPU: %v", err)
	}
	for _, gpu := range []string{"65", "2147483647"} {
		wantOp(t, create(gpu), http.StatusBadRequest, "invalid_sandbox")
	}
	wantOp(t, create("8"), http.StatusTooManyRequests, "grant_quota_exceeded")
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, types.NamespacedName{Name: key.ID, Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	if usage := g.Status.Usage["e2b"]; usage.Sandboxes != 1 || usage.GPUs != 1 || len(runner.created) != 1 {
		t.Fatalf("usage of the key = %+v, runner calls = %d", usage, len(runner.created))
	}
}

// TestSandboxKeyFollowsItsAccount checks that a create with a sandbox key is
// refused once the credential that issued the key is no longer active, and
// once its account may no longer use the workspace.
func TestSandboxKeyFollowsItsAccount(t *testing.T) {
	plane, runner, _, ids, az := keyPlane(t, nil)
	ctx := context.Background()
	key := issueKey(t, plane, KeyBody{})

	bob := ids.tokens["ak-bob"]
	delete(ids.tokens, "ak-bob")
	_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusForbidden, "platform_key_rejected")
	ids.tokens["ak-bob"] = identity.Token{Subject: "u-1"}
	_, _, err = plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusForbidden, "user_mismatch")
	ids.tokens["ak-bob"] = bob

	az.workspaces["u-2"] = []string{"prod"}
	_, _, err = plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusForbidden, "user_not_in_workspace")
	if len(runner.created) != 0 {
		t.Fatalf("refused creates started %d sandboxes", len(runner.created))
	}
	az.workspaces["u-2"] = []string{"lab", "prod"}
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); err != nil {
		t.Fatalf("create after the account is restored: %v", err)
	}
}

// TestSandboxKeyIssueRules checks who issues a sandbox key and what a request may ask for.
func TestSandboxKeyIssueRules(t *testing.T) {
	plane, _, _, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	key := issueKey(t, plane, KeyBody{})
	for _, grantKey := range []string{key.Key, "e2b_0000000000000000000000000000000000000000"} {
		_, err := plane.CreateKey(ctx, grantKey, KeyBody{Workspace: "lab"})
		wantOp(t, err, http.StatusForbidden, "keys_not_allowed")
		_, err = plane.ListKeys(ctx, grantKey)
		wantOp(t, err, http.StatusForbidden, "keys_not_allowed")
		wantOp(t, plane.DeleteKey(ctx, grantKey, key.ID), http.StatusForbidden, "keys_not_allowed")
	}
	_, err := plane.CreateKey(ctx, "ak-unknown", KeyBody{Workspace: "lab"})
	wantOp(t, err, http.StatusUnauthorized, "invalid_key")
	_, err = plane.CreateKey(ctx, "ak-alice", KeyBody{Workspace: "prod"})
	wantOp(t, err, http.StatusForbidden, "user_not_in_workspace")

	three, negative := int32(3), int32(-1)
	for name, body := range map[string]KeyBody{
		"no workspace":               {},
		"negative ttl":               {Workspace: "lab", TTLSeconds: -1},
		"ttl over the limit":         {Workspace: "lab", TTLSeconds: 31 * 24 * 3600},
		"ttl one second over":        {Workspace: "lab", TTLSeconds: 30*24*3600 + 1},
		"ttl that wraps to negative": {Workspace: "lab", TTLSeconds: 9223372037},
		"ttl that wraps to positive": {Workspace: "lab", TTLSeconds: 18446744074},
		"the largest ttl":            {Workspace: "lab", TTLSeconds: math.MaxInt64},
		"sandboxes over the quota":   {Workspace: "lab", MaxSandboxes: &three},
		"negative sandboxes":         {Workspace: "lab", MaxSandboxes: &negative},
		"gpus over the quota":        {Workspace: "lab", MaxGPUs: func() *int32 { v := int32(9); return &v }()},
		"a name with a space":        {Workspace: "lab", Name: "ticket 1"},
		"a system directory":         {Workspace: "lab", Mounts: []CreateMount{{Path: "/etc"}}},
		"a mount inside another":     {Workspace: "lab", Mounts: []CreateMount{{Path: "/shared/a"}, {Path: "/shared/a/b", Mode: "rw"}}},
		"a path that is not clean":   {Workspace: "lab", Mounts: []CreateMount{{Path: "/shared/../etc"}}},
		"a mode that is not a mode":  {Workspace: "lab", Mounts: []CreateMount{{Path: "/shared/a", Mode: "wo"}}},
		"the runtime's directory":    {Workspace: "lab", Mounts: []CreateMount{{Path: "/shared/bin"}}},
		"a directory above a system": {Workspace: "lab", Mounts: []CreateMount{{Path: "/var", Mode: "rw"}}},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := plane.CreateKey(ctx, "ak-bob", body)
			wantOp(t, err, http.StatusBadRequest, "invalid_key_request")
		})
	}
	if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 1 {
		t.Fatalf("refused requests left keys: %+v, %v", listed, err)
	}
	two := int32(2)
	if _, err := plane.CreateKey(ctx, "ak-bob", KeyBody{Workspace: "prod", TTLSeconds: 30 * 24 * 3600, MaxSandboxes: &two}); err != nil {
		t.Fatalf("a key at the limits: %v", err)
	}
}

// TestSandboxKeyDefaultTTL checks the expiry of a key issued without ttlSeconds:
// one day, or the max sandbox lifetime of the account in the workspace plus one
// hour when that is longer, at most 30 days. A given ttlSeconds is used as it is.
func TestSandboxKeyDefaultTTL(t *testing.T) {
	const hour = int64(3600)
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	plane, _, _, ids, az := keyPlane(t, func() time.Time { return now })
	ids.tokens["ak-admin"] = identity.Token{Subject: "u-8"}
	az.workspaces["u-8"] = []string{"*"}
	quota := func(seconds int64) grant.OwnerQuota {
		return grant.OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: seconds}
	}
	builtIn := samplePolicy()
	builtIn.Default, builtIn.Owners = nil, nil
	withOwner := func(seconds int64) grant.OwnerPolicy {
		p := samplePolicy()
		p.Owners["u-2"] = quota(seconds)
		return p
	}
	unlimited := samplePolicy()
	unlimited.Owners["u-8"] = quota(0)
	section := samplePolicy()
	section.Workspaces = map[string]grant.WorkspaceQuotas{"lab": {Owners: map[string]grant.OwnerQuota{"u-2": quota(48 * hour)}}}
	for name, tc := range map[string]struct {
		policy grant.OwnerPolicy
		apiKey string
		ttl    int64
		want   int64
	}{
		"a user with the built-in quota":          {builtIn, "ak-bob", 0, 24 * hour},
		"a system-admin with the built-in quota":  {builtIn, "ak-admin", 0, 73 * hour},
		"a system-admin with a given ttl":         {builtIn, "ak-admin", 60, 60},
		"a lifetime of 23 hours":                  {withOwner(23 * hour), "ak-bob", 0, 24 * hour},
		"a lifetime one second longer":            {withOwner(23*hour + 1), "ak-bob", 0, 24*hour + 1},
		"a lifetime past the limit of a key":      {withOwner(math.MaxInt64), "ak-bob", 0, 30 * 24 * hour},
		"a system-admin without a lifetime limit": {unlimited, "ak-admin", 0, 73 * hour},
		"a longer lifetime in the workspace only": {section, "ak-bob", 0, 49 * hour},
	} {
		t.Run(name, func(t *testing.T) {
			if err := plane.grants.SetOwnerPolicy(context.Background(), tc.policy); err != nil {
				t.Fatal(err)
			}
			key, err := plane.CreateKey(context.Background(), tc.apiKey, KeyBody{Workspace: "lab", TTLSeconds: tc.ttl})
			if err != nil {
				t.Fatal(err)
			}
			if want := now.Add(time.Duration(tc.want) * time.Second).Format(time.RFC3339); key.ExpiresAt != want {
				t.Fatalf("expiresAt = %s, want %s", key.ExpiresAt, want)
			}
		})
	}
}

// TestSandboxKeyAccountQuota checks that the sandboxes of an account and of
// its sandbox keys together stay within the quota of the account, and that a
// replay at the quota is still answered.
func TestSandboxKeyAccountQuota(t *testing.T) {
	plane, _, _, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	first, second := issueKey(t, plane, KeyBody{}), issueKey(t, plane, KeyBody{})
	idem := CreateBody{TemplateID: "off-tpl", Metadata: map[string]string{idempotencyMetadataKey: "k1"}}
	created, _, err := plane.Create(ctx, first.Key, idem)
	if err != nil {
		t.Fatalf("first key: %v", err)
	}
	held, _, err := plane.Create(ctx, second.Key, CreateBody{TemplateID: "off-tpl"})
	if err != nil {
		t.Fatalf("second key: %v", err)
	}
	for _, apiKey := range []string{first.Key, second.Key, "ak-bob"} {
		_, _, err := plane.Create(ctx, apiKey, CreateBody{TemplateID: "off-tpl"})
		wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
		if !strings.Contains(err.Error(), "account sandboxes") {
			t.Fatalf("quota detail = %v", err)
		}
	}
	if again, _, err := plane.Create(ctx, first.Key, idem); err != nil || again.SandboxID != created.SandboxID {
		t.Fatalf("replay at the quota: id=%s err=%v", again.SandboxID, err)
	}
	if err := plane.Kill(ctx, second.Key, held.SandboxID); err != nil {
		t.Fatalf("kill: %v", err)
	}
	if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl"}); err != nil {
		t.Fatalf("the account after a key released a sandbox: %v", err)
	}
}

// TestSandboxKeyExpires checks that a sandbox key stops working at its expiry
// and that the next reap ends its sandboxes and deletes its record.
func TestSandboxKeyExpires(t *testing.T) {
	now := time.Now()
	reclaimer := &keyReclaimer{}
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2", Username: "bob"}}}
	plane, _, cl := ownerPlaneOptions(t, ids, samplePolicy(), grant.Options{
		Authz: defaultAuthz(), ReviewOwner: true, Identity: ids, DataKey: []byte("0123456789abcdef0123456789abcdef"),
		Now: func() time.Time { return now }, Reclaimer: reclaimer,
	})
	putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	ctx := context.Background()
	key := issueKey(t, plane, KeyBody{TTLSeconds: 60})
	resp, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	if err != nil {
		t.Fatalf("create before the expiry: %v", err)
	}
	now = now.Add(61 * time.Second)
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); opReason(err) != "grant_expired" {
		t.Fatalf("create after the expiry err = %v", err)
	}
	if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 1 || listed[0].State != runtimev1alpha1.GrantStateExpired {
		t.Fatalf("list keys after the expiry = %+v, %v", listed, err)
	}

	// A sandbox that cannot be ended keeps the record, expired and without the sealed credential.
	reclaimer.fail = true
	plane.grants.ReapOnce(ctx)
	records := keyRecords(t, cl)
	if len(records) != 1 || records[0].Status.State != runtimev1alpha1.GrantStateExpired || records[0].Spec.PlatformKeyCiphertext != "" ||
		len(records[0].Status.Sandboxes) != 1 || records[0].Status.Sandboxes[0].State != runtimev1alpha1.SandboxRunning {
		t.Fatalf("records after a reap that ended nothing = %+v", records)
	}
	reclaimer.fail = false
	plane.grants.ReapOnce(ctx)
	if records := keyRecords(t, cl); len(records) != 0 || !reflect.DeepEqual(reclaimer.ids, []string{resp.SandboxID}) {
		t.Fatalf("records after the reap = %+v, reclaimed = %v", records, reclaimer.ids)
	}
	if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 0 {
		t.Fatalf("list keys after the reap = %+v, %v", listed, err)
	}
	_, _, err = plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusUnauthorized, "invalid_key")
	wantOp(t, plane.DeleteKey(ctx, "ak-bob", key.ID), http.StatusNotFound, "key_not_found")
}

// keyReclaimer records the sandboxes it reclaims and fails while fail is set.
type keyReclaimer struct {
	fail bool
	ids  []string
}

func (r *keyReclaimer) Reclaim(_ context.Context, ref grant.SandboxRef) error {
	if r.fail {
		return errors.New("workload delete failed")
	}
	r.ids = append(r.ids, ref.ID)
	return nil
}

// TestSandboxKeyRevokeWithSandboxesLeft checks that a revoke that could not
// end every sandbox of the key answers 500 sandbox_delete_failed and leaves
// the key revoked without its sealed credential, and that a repeat ends what
// is left, answers 204 and deletes the record.
func TestSandboxKeyRevokeWithSandboxesLeft(t *testing.T) {
	gin.SetMode(gin.TestMode)
	reclaimer := &keyReclaimer{fail: true}
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2", Username: "bob"}}}
	plane, _, cl := ownerPlaneOptions(t, ids, samplePolicy(), grant.Options{
		Authz: defaultAuthz(), ReviewOwner: true, Identity: ids, DataKey: []byte("0123456789abcdef0123456789abcdef"), Reclaimer: reclaimer,
	})
	putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	ctx := context.Background()
	key := issueKey(t, plane, KeyBody{})
	for i := 0; i < 2; i++ {
		if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); err != nil {
			t.Fatalf("create %d: %v", i, err)
		}
	}
	r := gin.New()
	NewHandler(plane).Mount(r)
	revoke := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodDelete, "/ext/v1/keys/"+key.ID, nil)
		req.Header.Set("X-API-KEY", "ak-bob")
		r.ServeHTTP(w, req)
		return w
	}

	if w := revoke(); w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "sandbox_delete_failed") {
		t.Fatalf("revoke with sandboxes left = %d %s", w.Code, w.Body.String())
	}
	records := keyRecords(t, cl)
	if len(records) != 1 || records[0].Status.State != runtimev1alpha1.GrantStateRevoked || records[0].Spec.PlatformKeyCiphertext != "" {
		t.Fatalf("records after the revoke = %+v", records)
	}
	if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 1 || listed[0].State != runtimev1alpha1.GrantStateRevoked || listed[0].Sandboxes != 2 {
		t.Fatalf("list keys after the revoke = %+v, %v", listed, err)
	}
	_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusUnauthorized, "grant_revoked")
	_, _, err = plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")

	reclaimer.fail = false
	if w := revoke(); w.Code != http.StatusNoContent {
		t.Fatalf("repeated revoke = %d %s", w.Code, w.Body.String())
	}
	if len(keyRecords(t, cl)) != 0 || len(reclaimer.ids) != 2 {
		t.Fatalf("records after the repeat = %+v, reclaimed = %v", keyRecords(t, cl), reclaimer.ids)
	}
	if w := revoke(); w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), "key_not_found") {
		t.Fatalf("revoke of a removed key = %d %s", w.Code, w.Body.String())
	}
	if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl"}); err != nil {
		t.Fatalf("the account after the revoke: %v", err)
	}
}

// keyPresence answers Exists for every sandbox with present and err.
type keyPresence struct {
	present bool
	err     error
}

func (p *keyPresence) Exists(context.Context, grant.SandboxRef) (bool, error) {
	return p.present, p.err
}

// TestSandboxKeyRecordWaitsForItsWorkloads checks that the record of a revoked
// key whose sandboxes are ended is kept, and the key listed as revoked, while
// a sandbox it ended within the last hour is present or cannot be looked up,
// that the reclaim deletes that sandbox again, and that the record is deleted
// once the sandbox is gone or ended more than an hour ago.
func TestSandboxKeyRecordWaitsForItsWorkloads(t *testing.T) {
	for name, tc := range map[string]struct {
		// lookupFails makes the lookup of the sandbox fail until settle.
		lookupFails bool
		settle      func(now *time.Time, presence *keyPresence)
	}{
		"the sandbox is gone":                {settle: func(_ *time.Time, presence *keyPresence) { presence.present = false }},
		"the sandbox ended over an hour ago": {settle: func(now *time.Time, _ *keyPresence) { *now = now.Add(time.Hour + time.Second) }},
		"the lookup fails, then finds the sandbox gone": {lookupFails: true, settle: func(_ *time.Time, presence *keyPresence) {
			presence.present, presence.err = false, nil
		}},
	} {
		t.Run(name, func(t *testing.T) {
			now := time.Now()
			reclaimer, presence := &keyReclaimer{}, &keyPresence{present: true}
			ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2", Username: "bob"}}}
			plane, _, cl := ownerPlaneOptions(t, ids, samplePolicy(), grant.Options{
				Authz: defaultAuthz(), ReviewOwner: true, Identity: ids, DataKey: []byte("0123456789abcdef0123456789abcdef"),
				Now: func() time.Time { return now }, Reclaimer: reclaimer, Exists: presence,
			})
			putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
			ctx := context.Background()
			key := issueKey(t, plane, KeyBody{})
			resp, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			if tc.lookupFails {
				presence.err = errors.New("workload lookup failed")
			}
			// kept checks that the record is there and the key listed as revoked with no sandbox.
			kept := func(when string) {
				t.Helper()
				listed, err := plane.ListKeys(ctx, "ak-bob")
				if err != nil || len(listed) != 1 || listed[0].State != runtimev1alpha1.GrantStateRevoked || listed[0].Sandboxes != 0 || len(keyRecords(t, cl)) != 1 {
					t.Fatalf("%s: keys = %+v (%v), %d records", when, listed, err, len(keyRecords(t, cl)))
				}
			}

			if err := plane.DeleteKey(ctx, "ak-bob", key.ID); err != nil {
				t.Fatalf("revoke: %v", err)
			}
			kept("after the revoke")
			if err := plane.DeleteKey(ctx, "ak-bob", key.ID); err != nil {
				t.Fatalf("repeated revoke: %v", err)
			}
			kept("after the repeated revoke")
			plane.grants.ReapOnce(ctx)
			kept("after a reclaim")
			want := []string{resp.SandboxID}
			if !tc.lookupFails {
				want = append(want, resp.SandboxID)
			}
			if !reflect.DeepEqual(reclaimer.ids, want) {
				t.Fatalf("reclaimed = %v, want %v", reclaimer.ids, want)
			}
			_, _, err = plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl"})
			if err != nil {
				t.Fatalf("the account while the record is kept: %v", err)
			}

			tc.settle(&now, presence)
			plane.grants.ReapOnce(ctx)
			if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 0 || len(keyRecords(t, cl)) != 0 {
				t.Fatalf("after the reclaim that found no sandbox left: keys = %+v (%v), %d records", listed, err, len(keyRecords(t, cl)))
			}
			wantOp(t, plane.DeleteKey(ctx, "ak-bob", key.ID), http.StatusNotFound, "key_not_found")
		})
	}
}

// TestSandboxKeyRevokeCancelsPlacements checks that a revoke cancels the
// placements in flight of the key, of a create that waits for its sandbox and
// of an async create, deletes their Workloads and leaves no record.
func TestSandboxKeyRevokeCancelsPlacements(t *testing.T) {
	for name, async := range map[string]bool{"a create that waits": false, "an async create": true} {
		t.Run(name, func(t *testing.T) {
			plane, runner, cl, _, _ := keyPlane(t, nil)
			ctx := context.Background()
			key := issueKey(t, plane, KeyBody{})
			runner.started = make(chan struct{})
			runner.hold = make(chan struct{})
			var cancelled atomic.Bool
			runner.onCancel = func() { cancelled.Store(true) }
			done := make(chan error, 1)
			if async {
				if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl", Metadata: map[string]string{asyncMetadata: "true"}}); err != nil {
					t.Fatalf("async create: %v", err)
				}
				<-runner.started
			} else {
				go func() {
					_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
					done <- err
				}()
				awaitStarted(t, runner.started, done)
			}
			if err := plane.DeleteKey(ctx, "ak-bob", key.ID); err != nil {
				t.Fatalf("revoke: %v", err)
			}
			if !cancelled.Load() {
				t.Fatal("the revoke returned while the placement was still running")
			}
			if !async {
				if err := <-done; err == nil {
					t.Fatal("the create succeeded after the revoke")
				}
			}
			if len(runner.deleted) != 1 || len(keyRecords(t, cl)) != 0 {
				t.Fatalf("deleted = %v, records = %d", runner.deleted, len(keyRecords(t, cl)))
			}
		})
	}
}

// TestSandboxKeyPlacementAfterTheSandboxEnded checks that a create with a
// sandbox key whose sandbox was charged and then ended, by a revoke of the key
// or by a kill, before its placement started places no Workload.
func TestSandboxKeyPlacementAfterTheSandboxEnded(t *testing.T) {
	for name, tc := range map[string]struct {
		// reclaimFails keeps the sandbox of the revoked key in flight.
		reclaimFails bool
		end          func(t *testing.T, plane *Service, key KeyResponse)
		status       int
		reason       string
	}{
		"the key is revoked and its record deleted": {
			end: func(t *testing.T, plane *Service, key KeyResponse) {
				if err := plane.DeleteKey(context.Background(), "ak-bob", key.ID); err != nil {
					t.Fatalf("revoke: %v", err)
				}
			},
			status: http.StatusNotFound, reason: "sandbox_not_found",
		},
		"the key is revoked and its sandbox not ended": {
			reclaimFails: true,
			end: func(t *testing.T, plane *Service, key KeyResponse) {
				wantOp(t, plane.DeleteKey(context.Background(), "ak-bob", key.ID), http.StatusInternalServerError, "sandbox_delete_failed")
			},
			status: http.StatusUnauthorized, reason: "grant_revoked",
		},
		"the sandbox is killed": {
			end: func(t *testing.T, plane *Service, key KeyResponse) {
				if err := plane.Kill(context.Background(), key.Key, "sbx-late"); err != nil {
					t.Fatalf("kill: %v", err)
				}
			},
			status: http.StatusNotFound, reason: "sandbox_not_found",
		},
	} {
		t.Run(name, func(t *testing.T) {
			ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2", Username: "bob"}}}
			plane, runner, cl := ownerPlaneOptions(t, ids, samplePolicy(), grant.Options{
				Authz: defaultAuthz(), ReviewOwner: true, Identity: ids, DataKey: []byte("0123456789abcdef0123456789abcdef"),
				Reclaimer: &keyReclaimer{fail: tc.reclaimFails},
			})
			putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
			ctx := context.Background()
			key := issueKey(t, plane, KeyBody{})
			begin := grant.BeginRequest{GrantID: key.ID, Role: "e2b", SandboxID: "sbx-late", TemplateID: "off-tpl", UserTemplate: true}
			if _, err := plane.grants.BeginSandbox(ctx, begin); err != nil {
				t.Fatalf("charge: %v", err)
			}
			tc.end(t, plane, key)
			req := CreateRequest{Namespace: "agent-sandbox-system", SandboxID: "sbx-late", TemplateID: "off-tpl", SandboxKey: true}
			_, err := plane.startWaited(ctx, key.ID, "sbx-late", time.Minute, req, "")
			wantOp(t, err, tc.status, tc.reason)
			if len(runner.created) != 0 {
				t.Fatalf("the runner placed %d Workloads", len(runner.created))
			}
			for _, record := range keyRecords(t, cl) {
				for _, ref := range record.Status.Sandboxes {
					if ref.State != runtimev1alpha1.SandboxEnded {
						t.Fatalf("sandbox %s is %s after the refused placement", ref.ID, ref.State)
					}
				}
			}
		})
	}
}

// TestSandboxKeyChurn checks that issuing and revoking more keys than an
// account may hold at once leaves no record and no key in the list.
func TestSandboxKeyChurn(t *testing.T) {
	plane, _, cl := quotaKeyPlane(t, grant.OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: 3600})
	ctx := context.Background()
	for i := 0; i < 264; i++ {
		key, err := plane.CreateKey(ctx, "ak-bob", KeyBody{Workspace: "lab"})
		if err != nil {
			t.Fatalf("issue %d: %v", i, err)
		}
		if err := plane.DeleteKey(ctx, "ak-bob", key.ID); err != nil {
			t.Fatalf("revoke %d: %v", i, err)
		}
	}
	listed, err := plane.ListKeys(ctx, "ak-bob")
	if err != nil || len(listed) != 0 || len(keyRecords(t, cl)) != 0 {
		t.Fatalf("after the churn: %d keys listed (%v), %d records", len(listed), err, len(keyRecords(t, cl)))
	}
}

// TestSandboxKeyLimit checks that an account holds at most 256 usable sandbox
// keys and that a revoke makes room for another key.
func TestSandboxKeyLimit(t *testing.T) {
	quota := grant.OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: 3600}
	ctx := context.Background()
	// hold stores the records of n usable keys of u-2.
	hold := func(cl client.Client, n int) {
		for i := 0; i < n; i++ {
			held := &runtimev1alpha1.SandboxGrant{
				ObjectMeta: metav1.ObjectMeta{Name: fmt.Sprintf("key-held-%03d", i), Namespace: "agent-sandbox-system"},
				Spec: runtimev1alpha1.SandboxGrantSpec{
					Owner:      runtimev1alpha1.GrantOwner{UserID: "u-2", Workspaces: []string{"lab"}},
					ExpiresAt:  metav1.NewTime(time.Now().Add(time.Hour)),
					SandboxKey: &runtimev1alpha1.GrantSandboxKey{},
				},
			}
			if err := cl.Create(ctx, held); err != nil {
				t.Fatal(err)
			}
		}
	}

	plane, _, cl := quotaKeyPlane(t, quota)
	hold(cl, 256)
	_, err := plane.CreateKey(ctx, "ak-bob", KeyBody{Workspace: "lab"})
	wantOp(t, err, http.StatusTooManyRequests, "key_limit_exceeded")
	listed, err := plane.ListKeys(ctx, "ak-bob")
	if err != nil || len(listed) != 256 {
		t.Fatalf("%d keys at the limit (%v)", len(listed), err)
	}
	if err := plane.DeleteKey(ctx, "ak-bob", listed[0].ID); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if _, err := plane.CreateKey(ctx, "ak-bob", KeyBody{Workspace: "lab"}); err != nil {
		t.Fatalf("issue after a revoke: %v", err)
	}
	_, err = plane.CreateKey(ctx, "ak-bob", KeyBody{Workspace: "lab"})
	wantOp(t, err, http.StatusTooManyRequests, "key_limit_exceeded")
}

// TestSandboxKeyAccountQuotaUnderConcurrentCreates checks that creates that
// run at the same moment with the SaFE API key and the sandbox keys of one
// account never hold more sandboxes together than the quota of the account,
// and that the creates refused that way leave nothing charged.
func TestSandboxKeyAccountQuotaUnderConcurrentCreates(t *testing.T) {
	const quota = 2
	plane, _, cl := quotaKeyPlane(t, grant.OwnerQuota{MaxSandboxes: quota, MaxGPUs: 8, MaxSandboxSeconds: 3600})
	ctx := context.Background()
	creds := []string{"ak-bob"}
	for i := 0; i < 8; i++ {
		key, err := plane.CreateKey(ctx, "ak-bob", KeyBody{Workspace: "lab"})
		if err != nil {
			t.Fatal(err)
		}
		creds = append(creds, key.Key)
	}
	held := func() int32 {
		var list runtimev1alpha1.SandboxGrantList
		if err := cl.List(ctx, &list); err != nil {
			t.Fatal(err)
		}
		var n int32
		for _, g := range list.Items {
			for _, usage := range g.Status.Usage {
				n += usage.Sandboxes
			}
		}
		return n
	}
	for round := 0; round < 10; round++ {
		ids := make([]string, len(creds))
		var wg sync.WaitGroup
		start := make(chan struct{})
		for i, cred := range creds {
			wg.Add(1)
			go func(i int, cred string) {
				defer wg.Done()
				<-start
				resp, _, err := plane.Create(ctx, cred, CreateBody{TemplateID: "off-tpl"})
				switch {
				case err == nil:
					ids[i] = resp.SandboxID
				case opReason(err) != "grant_quota_exceeded":
					t.Errorf("round %d: create: %v", round, err)
				}
			}(i, cred)
		}
		close(start)
		wg.Wait()
		created := 0
		for _, id := range ids {
			if id != "" {
				created++
			}
		}
		if n := held(); created > quota || int(n) != created {
			t.Fatalf("round %d: %d creates succeeded and the records hold %d sandboxes, quota %d", round, created, n, quota)
		}
		for i, id := range ids {
			if id == "" {
				continue
			}
			if err := plane.Kill(ctx, creds[i], id); err != nil {
				t.Fatalf("round %d: kill: %v", round, err)
			}
		}
	}
	for i := 0; i < quota; i++ {
		if _, _, err := plane.Create(ctx, creds[i+1], CreateBody{TemplateID: "off-tpl"}); err != nil {
			t.Fatalf("create %d after the rounds: %v", i, err)
		}
	}
	_, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl"})
	wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
}

// TestSandboxKeyAccountQuotaRecheck checks that a charge made on a total of the
// account read before another record was charged, which takes the account
// past its quota, is undone: the create is 429 grant_quota_exceeded, the
// record holds no sandbox, and its idempotency key then starts a first create.
func TestSandboxKeyAccountQuotaRecheck(t *testing.T) {
	plane, _, cl, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	first, second := issueKey(t, plane, KeyBody{}), issueKey(t, plane, KeyBody{})
	before, err := plane.grants.AccountUsage(ctx, "u-2", false, "lab", second.ID)
	if err != nil || before == nil || before.Sandboxes != 0 {
		t.Fatalf("usage of the account before any create = %+v, %v", before, err)
	}
	if _, _, err := plane.Create(ctx, first.Key, CreateBody{TemplateID: "off-tpl"}); err != nil {
		t.Fatalf("first key: %v", err)
	}
	own, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl"})
	if err != nil {
		t.Fatalf("the account: %v", err)
	}
	begin := grant.BeginRequest{GrantID: second.ID, Role: "e2b", SandboxID: "sbx-recheck", TemplateID: "off-tpl",
		UserTemplate: true, IdempotencyKey: "k-recheck", Account: before}
	_, err = plane.grants.BeginSandbox(ctx, begin)
	wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
	if !strings.Contains(err.Error(), "account sandboxes") {
		t.Fatalf("quota detail = %v", err)
	}
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, types.NamespacedName{Name: second.ID, Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	if len(g.Status.Sandboxes) != 0 || g.Status.Usage["e2b"] != (runtimev1alpha1.GrantRoleUsage{}) {
		t.Fatalf("record after the refused create: sandboxes = %+v, usage = %+v", g.Status.Sandboxes, g.Status.Usage)
	}
	if err := plane.Kill(ctx, "ak-bob", own.SandboxID); err != nil {
		t.Fatalf("kill: %v", err)
	}
	ref, err := plane.grants.BeginSandbox(ctx, begin)
	if err != nil || ref.ID != "sbx-recheck" || ref.State != runtimev1alpha1.SandboxPending {
		t.Fatalf("the idempotency key after the refused create: ref = %+v, err = %v", ref, err)
	}
}

// TestSandboxKeyAccountQuotaCounts checks what the quota of an account counts:
// the sandboxes of the account itself, nothing of another account, the GPUs
// of an account whose number of sandboxes is unlimited, and the default quota
// for an account the owner policy does not list.
func TestSandboxKeyAccountQuotaCounts(t *testing.T) {
	ctx := context.Background()
	t.Run("the sandboxes of the account itself", func(t *testing.T) {
		plane, _, _, _, _ := keyPlane(t, nil)
		key := issueKey(t, plane, KeyBody{})
		for i := 0; i < 2; i++ {
			if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl"}); err != nil {
				t.Fatalf("the account, create %d: %v", i, err)
			}
		}
		_, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
		wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
		if !strings.Contains(err.Error(), "account sandboxes") {
			t.Fatalf("quota detail = %v", err)
		}
	})
	t.Run("nothing of another account", func(t *testing.T) {
		plane, _, cl, _, _ := keyPlane(t, nil)
		putStorageTemplate(t, cl, "alice-tpl", "lab", "u-1", runtimev1alpha1.WorkspaceStorageOff)
		other, err := plane.CreateKey(ctx, "ak-alice", KeyBody{Workspace: "lab"})
		if err != nil {
			t.Fatalf("key of the other account: %v", err)
		}
		if _, _, err := plane.Create(ctx, other.Key, CreateBody{TemplateID: "alice-tpl"}); err != nil {
			t.Fatalf("create of the other account: %v", err)
		}
		key := issueKey(t, plane, KeyBody{})
		for i := 0; i < 2; i++ {
			if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); err != nil {
				t.Fatalf("create %d: %v", i, err)
			}
		}
	})
	t.Run("the GPUs of an account with unlimited sandboxes", func(t *testing.T) {
		plane, _, cl := quotaKeyPlane(t, grant.OwnerQuota{MaxSandboxes: -1, MaxGPUs: 4, MaxSandboxSeconds: 3600})
		putBoundedTemplate(t, cl, "bounded", "lab", "u-2")
		first, second := issueKey(t, plane, KeyBody{}), issueKey(t, plane, KeyBody{})
		if _, _, err := plane.Create(ctx, first.Key, CreateBody{TemplateID: "bounded", Resources: &CreateResources{GPU: "4"}}); err != nil {
			t.Fatalf("first key: %v", err)
		}
		_, _, err := plane.Create(ctx, second.Key, CreateBody{TemplateID: "bounded", Resources: &CreateResources{GPU: "1"}})
		wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
		if !strings.Contains(err.Error(), "account gpus") {
			t.Fatalf("quota detail = %v", err)
		}
		if _, _, err := plane.Create(ctx, second.Key, CreateBody{TemplateID: "bounded"}); err != nil {
			t.Fatalf("a create without GPUs: %v", err)
		}
	})
	t.Run("the default quota", func(t *testing.T) {
		plane, _, cl, _, _ := keyPlane(t, nil)
		putStorageTemplate(t, cl, "alice-tpl", "lab", "u-1", runtimev1alpha1.WorkspaceStorageOff)
		key, err := plane.CreateKey(ctx, "ak-alice", KeyBody{Workspace: "lab"})
		if err != nil {
			t.Fatalf("issue: %v", err)
		}
		if _, _, err := plane.Create(ctx, "ak-alice", CreateBody{TemplateID: "alice-tpl"}); err != nil {
			t.Fatalf("the account: %v", err)
		}
		_, _, err = plane.Create(ctx, key.Key, CreateBody{TemplateID: "alice-tpl"})
		wantOp(t, err, http.StatusTooManyRequests, "grant_quota_exceeded")
		if !strings.Contains(err.Error(), "account sandboxes") {
			t.Fatalf("quota detail = %v", err)
		}
	})
}

// TestSandboxKeyLifetimeCap checks that a create with a sandbox key and every
// extension of its sandboxes stay within the lifetime cap recorded on the key
// and within the cap the owner policy gives its account at that moment, and
// that an extension is refused once the credential that issued the key is no
// longer active.
func TestSandboxKeyLifetimeCap(t *testing.T) {
	plane, runner, _, ids, _ := keyPlane(t, nil)
	ctx := context.Background()
	ids.tokens["ak-admin"] = identity.Token{Subject: "u-8"}
	setCap := func(seconds int64) {
		t.Helper()
		policy := samplePolicy()
		policy.Owners["u-2"] = grant.OwnerQuota{MaxSandboxes: 2, MaxGPUs: 8, MaxSandboxSeconds: seconds}
		if err := plane.grants.SetOwnerPolicy(ctx, policy); err != nil {
			t.Fatal(err)
		}
	}
	key := issueKey(t, plane, KeyBody{})
	first, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl", Timeout: 3601})
	if err != nil || runner.created[0].Timeout != time.Hour {
		t.Fatalf("create above the cap of the key: %v, requests = %+v", err, runner.created)
	}
	if err := plane.Kill(ctx, key.Key, first.SandboxID); err != nil {
		t.Fatal(err)
	}

	setCap(120)
	second, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl", Timeout: 3000})
	if err != nil || runner.created[1].Timeout != 120*time.Second {
		t.Fatalf("create above the cap of the account: %v, requests = %+v", err, runner.created)
	}
	if err := plane.Kill(ctx, key.Key, second.SandboxID); err != nil {
		t.Fatal(err)
	}
	resp, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	if err != nil || len(runner.created) != 3 || runner.created[2].Timeout != 120*time.Second {
		t.Fatalf("create without a timeout: %v, requests = %+v", err, runner.created)
	}
	for _, apiKey := range []string{key.Key, "ak-admin"} {
		if err := plane.Timeout(ctx, apiKey, resp.SandboxID, 3000); err != nil {
			t.Fatalf("extension above the cap of the account with %s: %v", apiKey, err)
		}
		wantTimeoutNear(t, runner, 120*time.Second)
	}
	for _, apiKey := range []string{key.Key, "ak-admin"} {
		if err := plane.Timeout(ctx, apiKey, resp.SandboxID, 100); err != nil {
			t.Fatalf("extension within the cap of the account with %s: %v", apiKey, err)
		}
	}

	setCap(7200)
	if err := plane.Timeout(ctx, key.Key, resp.SandboxID, 3601); err != nil {
		t.Fatalf("extension above the cap of the key: %v", err)
	}
	wantTimeoutNear(t, runner, time.Hour)
	if err := plane.Timeout(ctx, key.Key, resp.SandboxID, 3000); err != nil {
		t.Fatalf("extension within the cap of the key: %v", err)
	}

	delete(ids.tokens, "ak-bob")
	for _, apiKey := range []string{key.Key, "ak-admin"} {
		wantOp(t, plane.Timeout(ctx, apiKey, resp.SandboxID, 100), http.StatusForbidden, "platform_key_rejected")
	}
}

// TestSandboxKeyKeepsItsRole checks that the account lists and ends the
// sandboxes of a sandbox key under the role recorded on the key, also after
// the owner policy names another role.
func TestSandboxKeyKeepsItsRole(t *testing.T) {
	plane, runner, _, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	key := issueKey(t, plane, KeyBody{})
	resp, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	policy := samplePolicy()
	policy.Role = "e2b-v2"
	if err := plane.grants.SetOwnerPolicy(ctx, policy); err != nil {
		t.Fatal(err)
	}
	listed, err := plane.ListKeySandboxes(ctx, "ak-bob", key.ID, "", "", "", 0)
	if err != nil || len(listed.Sandboxes) != 1 || listed.Sandboxes[0].SandboxID != resp.SandboxID {
		t.Fatalf("list the sandboxes of the key = %+v, %v", listed, err)
	}
	if err := plane.KillKeySandbox(ctx, "ak-bob", key.ID, resp.SandboxID); err != nil {
		t.Fatalf("kill a sandbox of the key: %v", err)
	}
	if !reflect.DeepEqual(runner.deleted, []string{resp.SandboxID}) {
		t.Fatalf("deleted = %v", runner.deleted)
	}
}

// TestSandboxKeyRoutesRefuseOwnerRecord checks that the owner record of an
// account is not a sandbox key: revoking it, listing its sandboxes and ending
// one of them through /ext/v1/keys are 404 key_not_found and change nothing.
func TestSandboxKeyRoutesRefuseOwnerRecord(t *testing.T) {
	plane, runner, cl, _, _ := keyPlane(t, nil)
	ctx := context.Background()
	resp, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl"})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	owner := grant.OwnerGrantName("u-2")
	wantOp(t, plane.DeleteKey(ctx, "ak-bob", owner), http.StatusNotFound, "key_not_found")
	_, err = plane.ListKeySandboxes(ctx, "ak-bob", owner, "", "", "", 0)
	wantOp(t, err, http.StatusNotFound, "key_not_found")
	wantOp(t, plane.KillKeySandbox(ctx, "ak-bob", owner, resp.SandboxID), http.StatusNotFound, "key_not_found")
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, types.NamespacedName{Name: owner, Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	if g.Status.State != runtimev1alpha1.GrantStateActive || len(g.Status.Sandboxes) != 1 ||
		g.Status.Sandboxes[0].State != runtimev1alpha1.SandboxRunning || len(runner.deleted) != 0 {
		t.Fatalf("owner record: state = %s, sandboxes = %+v, deleted = %v", g.Status.State, g.Status.Sandboxes, runner.deleted)
	}
}

// TestSandboxKeysOfAnAccountAreReadByLabel checks that a sandbox key record
// carries the label of its account, that the keys of an account are listed
// with that label once a reap has seen every key record labelled, and that a
// key record stored without the label is still found and is labelled by the reap.
func TestSandboxKeysOfAnAccountAreReadByLabel(t *testing.T) {
	scheme := runtime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	var all, selected atomic.Int32
	cl := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).
		WithInterceptorFuncs(interceptor.Funcs{List: func(ctx context.Context, c client.WithWatch, list client.ObjectList, opts ...client.ListOption) error {
			if _, ok := list.(*runtimev1alpha1.SandboxGrantList); ok {
				var lo client.ListOptions
				lo.ApplyOptions(opts)
				if lo.LabelSelector == nil || lo.LabelSelector.Empty() {
					all.Add(1)
				} else {
					selected.Add(1)
				}
			}
			return c.List(ctx, list, opts...)
		}}).Build()
	ids := staticTokens{"ak-alice": {Subject: "u-1"}, "ak-bob": {Subject: "u-2", Username: "bob"}}
	gs := grant.New(grant.Options{Client: cl, Namespace: "agent-sandbox-system", Authz: defaultAuthz(), ReviewOwner: true, Identity: ids,
		DataKey: []byte("0123456789abcdef0123456789abcdef")})
	if err := gs.SetOwnerPolicy(context.Background(), samplePolicy()); err != nil {
		t.Fatal(err)
	}
	plane := New(Options{Grants: gs, Runner: &lockedRunner{}, Namespace: "agent-sandbox-system", Identity: ids})
	ctx := context.Background()
	first, second := issueKey(t, plane, KeyBody{}), issueKey(t, plane, KeyBody{})
	if _, err := plane.CreateKey(ctx, "ak-alice", KeyBody{Workspace: "lab"}); err != nil {
		t.Fatalf("key of another account: %v", err)
	}

	// A record stored without the label, as one issued before the label was.
	var g runtimev1alpha1.SandboxGrant
	name := types.NamespacedName{Name: first.ID, Namespace: "agent-sandbox-system"}
	if err := cl.Get(ctx, name, &g); err != nil {
		t.Fatal(err)
	}
	label := g.Labels[grant.SandboxKeyAccountLabel]
	if label == "" || label == "u-2" {
		t.Fatalf("labels of a key record = %v", g.Labels)
	}
	g.Labels = nil
	if err := cl.Update(ctx, &g); err != nil {
		t.Fatal(err)
	}
	if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 2 {
		t.Fatalf("keys with a record without the label = %+v, %v", listed, err)
	}
	gs.ReapOnce(ctx)
	if err := cl.Get(ctx, name, &g); err != nil || g.Labels[grant.SandboxKeyAccountLabel] != label {
		t.Fatalf("labels after the reap = %v, %v", g.Labels, err)
	}

	all.Store(0)
	selected.Store(0)
	listed, err := plane.ListKeys(ctx, "ak-bob")
	if err != nil || len(listed) != 2 || !slices.ContainsFunc(listed, func(k KeyResponse) bool { return k.ID == first.ID }) ||
		!slices.ContainsFunc(listed, func(k KeyResponse) bool { return k.ID == second.ID }) {
		t.Fatalf("keys of the account = %+v, %v", listed, err)
	}
	if all.Load() != 0 || selected.Load() != 1 {
		t.Fatalf("listing the keys of an account read every record %d times and the records of the account %d times", all.Load(), selected.Load())
	}
}

// TestSandboxKeyRoutes checks the /ext/v1/keys routes: the secret is in the
// answer of the create only, the list is an array, and a revoke answers 204.
func TestSandboxKeyRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	plane, _, _, _, _ := keyPlane(t, nil)
	r := gin.New()
	NewHandler(plane).Mount(r)
	do := func(method, path, apiKey, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if apiKey != "" {
			req.Header.Set("X-API-KEY", apiKey)
		}
		r.ServeHTTP(w, req)
		return w
	}
	if w := do(http.MethodPost, "/ext/v1/keys", "", `{"workspace":"lab"}`); w.Code != http.StatusUnauthorized {
		t.Fatalf("create without a key = %d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPost, "/ext/v1/keys", "ak-bob", `{`); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid_key_request") {
		t.Fatalf("create with a malformed body = %d %s", w.Code, w.Body.String())
	}
	w := do(http.MethodPost, "/ext/v1/keys", "ak-bob",
		`{"name":"ticket-1","workspace":"lab","ttlSeconds":3600,"maxSandboxes":1,"maxGpus":0,"mounts":[{"path":"/shared/tickets/t-1","mode":"rw"}]}`)
	var issued KeyResponse
	if err := json.Unmarshal(w.Body.Bytes(), &issued); err != nil || w.Code != http.StatusCreated || !IsGrantKey(issued.Key) ||
		issued.MaxSandboxes != 1 || issued.MaxGPUs != 0 || issued.Name != "ticket-1" {
		t.Fatalf("create = %d %s (%v)", w.Code, w.Body.String(), err)
	}
	w = do(http.MethodGet, "/ext/v1/keys", "ak-bob", "")
	var listed []KeyResponse
	if err := json.Unmarshal(w.Body.Bytes(), &listed); err != nil || w.Code != http.StatusOK || len(listed) != 1 || listed[0].ID != issued.ID {
		t.Fatalf("list = %d %s (%v)", w.Code, w.Body.String(), err)
	}
	if strings.Contains(w.Body.String(), issued.Key) || strings.Contains(w.Body.String(), `"key"`) {
		t.Fatalf("list carries the secret: %s", w.Body.String())
	}
	if w := do(http.MethodGet, "/ext/v1/keys", issued.Key, ""); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "keys_not_allowed") {
		t.Fatalf("list with a sandbox key = %d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodDelete, "/ext/v1/keys/"+issued.ID, "ak-alice", ""); w.Code != http.StatusNotFound {
		t.Fatalf("delete by another account = %d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodDelete, "/ext/v1/keys/"+issued.ID, "ak-bob", ""); w.Code != http.StatusNoContent {
		t.Fatalf("delete = %d %s", w.Code, w.Body.String())
	}
}

// countedReader counts the bytes read from r.
type countedReader struct {
	r io.Reader
	n int
}

func (c *countedReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += n
	return n, err
}

// TestSandboxKeyRequestBody checks how POST /ext/v1/keys decodes its body: a
// field it does not know, a field set twice, a malformed value and data after
// the object are 400 invalid_key_request and issue no key, and a body past
// 1 MiB is 413 without being read to its end.
func TestSandboxKeyRequestBody(t *testing.T) {
	const limit = 1 << 20
	gin.SetMode(gin.TestMode)
	plane, _, _, _, _ := keyPlane(t, nil)
	r := gin.New()
	NewHandler(plane).Mount(r)
	post := func(body io.Reader) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/ext/v1/keys", body)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-API-KEY", "ak-bob")
		r.ServeHTTP(w, req)
		return w
	}
	for body, detail := range map[string]string{
		`{"workspace":"lab","max_sandboxes":0}`:                                            `field \"max_sandboxes\" is not a field`,
		`{"workspace":"lab","maxGPU":0}`:                                                   `field \"maxGPU\" is not a field`,
		`{"workspace":"lab","MaxSandboxes":0}`:                                             `field \"MaxSandboxes\" is not a field`,
		`{"workspace":"lab","ttl":60}`:                                                     `field \"ttl\" is not a field`,
		`{"workspace":"lab","mount":[{"path":"/shared/models"}]}`:                          `field \"mount\" is not a field`,
		`{"workspace":"lab","maxSandboxes":1,"maxSandboxes":2}`:                            `field \"maxSandboxes\" is set more than once`,
		`{"workspace":"prod","workspace":"lab"}`:                                           `field \"workspace\" is set more than once`,
		`{"workspace":"lab","mounts":[],"mounts":[{"path":"/shared/models"}]}`:             `field \"mounts\" is set more than once`,
		`{"workspace":"lab","mounts":[{"path":"/shared/models","readWrite":true}]}`:        `mount key \"readWrite\" is neither path nor mode`,
		`{"workspace":"lab","mounts":[{"path":"/shared/models","mode":"ro","mode":"rw"}]}`: `mount key \"mode\" is set more than once`,
		`{"workspace":"lab","mounts":"/shared/models"}`:                                    "field mounts has a malformed value",
		`{"workspace":"lab","ttlSeconds":"60"}`:                                            "field ttlSeconds has a malformed value",
		`{"workspace":"lab","maxGpus":1.5}`:                                                "field maxGpus has a malformed value",
		`{"workspace":"lab","templates":[]}`:                                               "templates must name at least one template when specified",
		`{"workspace":"lab","templates":null}`:                                             "templates must name at least one template when specified",
		`{"workspace":"lab","templates":"off-tpl"}`:                                        "field templates has a malformed value",
		`{"workspace":"lab","templates":["off-tpl"],"templates":["on-tpl"]}`:               `field \"templates\" is set more than once`,
		`{"workspace":"lab","egressPolicy":null}`:                                          "egressPolicy must be llm-only when specified",
		`{"workspace":"lab","egressPolicy":""}`:                                            "egressPolicy must be llm-only when specified",
		`{"workspace":"lab","egressPolicy":"default"}`:                                     "egressPolicy must be llm-only when specified",
		`{"workspace":"lab","egressPolicy":true}`:                                          "field egressPolicy has a malformed value",
		`{"workspace":"lab","egressPolicy":"llm-only","egressPolicy":"llm-only"}`:          `field \"egressPolicy\" is set more than once`,
		`{"workspace":"lab"} {"workspace":"lab"}`:                                          "request body has data after the JSON object",
		`{"workspace":"lab"}]`:                                                             "request body has data after the JSON object",
		`{"workspace":"lab"`:                                                               "request body is not valid JSON",
		`[{"workspace":"lab"}]`:                                                            "request body is not a JSON object",
		`null`:                                                                             "request body is not a JSON object",
		``:                                                                                 "request body is not a JSON object",
	} {
		w := post(strings.NewReader(body))
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"reason":"invalid_key_request"`) || !strings.Contains(w.Body.String(), detail) {
			t.Fatalf("%s: %d %s, want 400 invalid_key_request with %s", body, w.Code, w.Body.String(), detail)
		}
	}
	large := &countedReader{r: io.MultiReader(strings.NewReader(`{"workspace":"lab","name":"`), strings.NewReader(strings.Repeat("a", 8<<20)), strings.NewReader(`"}`))}
	if w := post(large); w.Code != http.StatusRequestEntityTooLarge || !strings.Contains(w.Body.String(), `"reason":"invalid_key_request"`) {
		t.Fatalf("a body past the limit = %d %s", w.Code, w.Body.String())
	}
	if large.n > limit+1 {
		t.Fatalf("a body past the limit was read for %d bytes, limit %d", large.n, limit)
	}
	if keys, err := plane.ListKeys(context.Background(), "ak-bob"); err != nil || len(keys) != 0 {
		t.Fatalf("refused requests left keys: %+v, %v", keys, err)
	}
	padded := `{"workspace":"lab",` + strings.Repeat(" ", limit-len(`{"workspace":"lab","maxSandboxes":null,"mounts":null}`)) + `"maxSandboxes":null,"mounts":null}`
	w := post(strings.NewReader(padded))
	var issued KeyResponse
	if err := json.Unmarshal(w.Body.Bytes(), &issued); err != nil || w.Code != http.StatusCreated || issued.MaxSandboxes != 2 || issued.MaxGPUs != 8 || len(issued.Mounts) != 0 {
		t.Fatalf("a body of the largest size = %d %s (%v)", w.Code, w.Body.String(), err)
	}
}

// replicaOn builds another replica of the control plane over the cluster
// client cl. It applies policy when policy is set.
func replicaOn(t *testing.T, cl client.Client, ids Introspector, policy *grant.OwnerPolicy, opts grant.Options) (*Service, *fakeRunner) {
	t.Helper()
	opts.Client, opts.Namespace, opts.Identity = cl, "agent-sandbox-system", ids
	gs := grant.New(opts)
	if policy != nil {
		if err := gs.ApplyOwnerPolicy(context.Background(), *policy, false); err != nil {
			t.Fatal(err)
		}
	}
	runner := &fakeRunner{}
	return New(Options{Grants: gs, Runner: runner, Namespace: "agent-sandbox-system", Identity: ids}), runner
}

// keyReplicaOptions are the grant options of a replica that serves sandbox keys.
func keyReplicaOptions(reclaimer grant.Reclaimer) grant.Options {
	return grant.Options{Authz: defaultAuthz(), ReviewOwner: true, DataKey: []byte("0123456789abcdef0123456789abcdef"), Reclaimer: reclaimer}
}

// TestSandboxKeyTimeoutNeedsTheOwnerPolicy checks that a sandbox key sets the
// lifetime of no sandbox on a replica that has no owner policy applied, and
// that the replica with the policy sets it.
func TestSandboxKeyTimeoutNeedsTheOwnerPolicy(t *testing.T) {
	for name, tc := range map[string]struct {
		rejected bool
		status   int
		reason   string
	}{
		"no policy is applied":    {status: http.StatusServiceUnavailable, reason: "owner_policy_not_applied"},
		"the policy was rejected": {rejected: true, status: http.StatusInternalServerError, reason: "owner_policy_invalid"},
	} {
		t.Run(name, func(t *testing.T) {
			plane, _, cl, ids, _ := keyPlane(t, nil)
			ctx := context.Background()
			key := issueKey(t, plane, KeyBody{})
			resp, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl", Timeout: 600})
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			restarted, _ := replicaOn(t, cl, ids, nil, keyReplicaOptions(nil))
			if tc.rejected {
				restarted.grants.SetOwnerPolicyFault(errors.New("rejected"))
			}
			wantOp(t, restarted.Timeout(ctx, key.Key, resp.SandboxID, 1200), tc.status, tc.reason)
			if got := keyRecords(t, cl)[0].Status.Sandboxes[0].TimeoutSec; got != 600 {
				t.Fatalf("lifetime after the refused request = %d, want 600", got)
			}
			if err := plane.Timeout(ctx, key.Key, resp.SandboxID, 1200); err != nil {
				t.Fatalf("timeout on the replica with the policy: %v", err)
			}
			if got := keyRecords(t, cl)[0].Status.Sandboxes[0].TimeoutSec; got != 1200 {
				t.Fatalf("lifetime = %d, want 1200", got)
			}
		})
	}
}

// keyReplicas builds two replicas of the control plane over one cluster. The
// first ends sandboxes through reclaimer; the second places sandboxes on the
// returned runner and reaches the cluster through wrap when wrap is set.
func keyReplicas(t *testing.T, reclaimer grant.Reclaimer, wrap func(client.WithWatch) client.Client) (first, second *Service, runner *fakeRunner, cl client.Client) {
	t.Helper()
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2", Username: "bob"}}}
	opts := keyReplicaOptions(reclaimer)
	opts.Identity = ids
	first, _, cl = ownerPlaneOptions(t, ids, samplePolicy(), opts)
	putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	policy := samplePolicy()
	reached := cl
	if wrap != nil {
		reached = wrap(cl.(client.WithWatch))
	}
	second, runner = replicaOn(t, reached, ids, &policy, keyReplicaOptions(nil))
	return first, second, runner, cl
}

// heldCreate starts a create with key on plane, whose runner holds it, and
// returns once the runner started. The channel receives the answer of the create.
func heldCreate(t *testing.T, plane *Service, runner *fakeRunner, key string) <-chan error {
	t.Helper()
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, _, err := plane.Create(context.Background(), key, CreateBody{TemplateID: "off-tpl"})
		done <- err
	}()
	awaitStarted(t, runner.started, done)
	return done
}

// keySandbox returns the only sandbox of the only sandbox key record in cl.
func keySandbox(t *testing.T, cl client.Client) runtimev1alpha1.GrantSandboxRef {
	t.Helper()
	records := keyRecords(t, cl)
	if len(records) != 1 || len(records[0].Status.Sandboxes) != 1 {
		t.Fatalf("%d sandbox key records, want one with one sandbox", len(records))
	}
	return records[0].Status.Sandboxes[0]
}

// answer returns the answer of a held create, and fails the test when none arrives.
func answer(t *testing.T, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(30 * time.Second):
		t.Fatal("the create did not return")
		return nil
	}
}

// TestSandboxKeyPlacementThatReturnsAfterARevoke checks that a create whose
// placement another replica runs does not start its sandbox once the key is
// revoked, when the revoke could not end that sandbox: the create is refused,
// its Workload is deleted, its sandbox is ended and its hold released.
func TestSandboxKeyPlacementThatReturnsAfterARevoke(t *testing.T) {
	revoking, placing, runner, cl := keyReplicas(t, &keyReclaimer{fail: true}, nil)
	key := issueKey(t, revoking, KeyBody{})
	done := heldCreate(t, placing, runner, key.Key)
	wantOp(t, revoking.DeleteKey(context.Background(), "ak-bob", key.ID), http.StatusInternalServerError, "sandbox_delete_failed")
	close(runner.hold)
	wantOp(t, answer(t, done), http.StatusUnauthorized, "grant_revoked")
	if len(runner.created) != 1 || !reflect.DeepEqual(runner.deleted, []string{runner.created[0].SandboxID}) {
		t.Fatalf("created = %d, deleted = %v", len(runner.created), runner.deleted)
	}
	if ref := keySandbox(t, cl); ref.State != runtimev1alpha1.SandboxEnded || !ref.PlacingUntil.IsZero() {
		t.Fatalf("sandbox %s is %s and held until %v after the refused create", ref.ID, ref.State, ref.PlacingUntil)
	}
}

// TestSandboxKeyRevokeWaitsForThePlacementOfAnotherReplica checks that a
// revoke served by one replica answers only after the replica that places a
// sandbox of the key cancelled its placement and deleted its Workload, that
// the create is refused as one of a revoked key, and that no record is left.
func TestSandboxKeyRevokeWaitsForThePlacementOfAnotherReplica(t *testing.T) {
	revoking, placing, runner, cl := keyReplicas(t, &keyReclaimer{}, nil)
	placing.placementRenew = 20 * time.Millisecond
	key := issueKey(t, revoking, KeyBody{})
	var cancelled, deleted atomic.Bool
	runner.onCancel = func() { cancelled.Store(true) }
	runner.onDelete = func(string) { deleted.Store(true) }
	done := heldCreate(t, placing, runner, key.Key)
	if ref := keySandbox(t, cl); ref.PlacingUntil.IsZero() {
		t.Fatal("the placement does not hold its sandbox")
	}
	if err := revoking.DeleteKey(context.Background(), "ak-bob", key.ID); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	if !cancelled.Load() || !deleted.Load() {
		t.Fatalf("the revoke returned while another replica was placing: cancelled = %t, Workload deleted = %t", cancelled.Load(), deleted.Load())
	}
	wantOp(t, answer(t, done), http.StatusUnauthorized, "grant_revoked")
	if !reflect.DeepEqual(runner.deleted, []string{runner.created[0].SandboxID}) || len(keyRecords(t, cl)) != 0 {
		t.Fatalf("deleted = %v, records = %d", runner.deleted, len(keyRecords(t, cl)))
	}
}

// TestSandboxKeyRevokeWhileAPlacementHoldsASandbox checks that a revoke
// answers 500 sandbox_delete_failed and keeps the record of the revoked key
// while a placement that does not return holds a sandbox of it, through a
// reclaim as well, and that a repeat answers 204 and deletes the record once
// the hold has lapsed.
func TestSandboxKeyRevokeWhileAPlacementHoldsASandbox(t *testing.T) {
	base, offset := time.Now(), &atomic.Int64{}
	plane, _, cl, _, _ := keyPlane(t, func() time.Time { return base.Add(time.Duration(offset.Load())) })
	ctx := context.Background()
	key := issueKey(t, plane, KeyBody{})
	begin := grant.BeginRequest{GrantID: key.ID, Role: "e2b", SandboxID: "sbx-held", TemplateID: "off-tpl", UserTemplate: true}
	if _, err := plane.grants.BeginSandbox(ctx, begin); err != nil {
		t.Fatalf("charge: %v", err)
	}
	if err := plane.grants.HoldPlacement(ctx, key.ID, "sbx-held", defaultPlacementLease); err != nil {
		t.Fatalf("hold: %v", err)
	}
	bounded, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	wantOp(t, plane.DeleteKey(bounded, "ak-bob", key.ID), http.StatusInternalServerError, "sandbox_delete_failed")
	plane.grants.ReapOnce(ctx)
	listed, err := plane.ListKeys(ctx, "ak-bob")
	if err != nil || len(listed) != 1 || listed[0].State != runtimev1alpha1.GrantStateRevoked || listed[0].Sandboxes != 0 {
		t.Fatalf("keys while the sandbox is held = %+v (%v)", listed, err)
	}
	if ref := keySandbox(t, cl); ref.State != runtimev1alpha1.SandboxEnded {
		t.Fatalf("the held sandbox is %s", ref.State)
	}
	offset.Store(int64(defaultPlacementLease + time.Second))
	if err := plane.DeleteKey(ctx, "ak-bob", key.ID); err != nil {
		t.Fatalf("revoke after the hold lapsed: %v", err)
	}
	if records := keyRecords(t, cl); len(records) != 0 {
		t.Fatalf("%d records after the hold lapsed", len(records))
	}
}

// TestSandboxKeyPlacementOfASandboxKilledOnAnotherReplica checks that the
// replica that places a sandbox of a sandbox key cancels its placement and
// deletes its Workload once another replica killed the sandbox.
func TestSandboxKeyPlacementOfASandboxKilledOnAnotherReplica(t *testing.T) {
	killing, placing, runner, cl := keyReplicas(t, nil, nil)
	placing.placementRenew = 20 * time.Millisecond
	key := issueKey(t, killing, KeyBody{})
	done := heldCreate(t, placing, runner, key.Key)
	sandboxID := runner.created[0].SandboxID
	if err := killing.Kill(context.Background(), key.Key, sandboxID); err != nil {
		t.Fatalf("kill: %v", err)
	}
	wantOp(t, answer(t, done), http.StatusNotFound, "sandbox_not_found")
	ref := keySandbox(t, cl)
	if !reflect.DeepEqual(runner.deleted, []string{sandboxID}) || ref.State != runtimev1alpha1.SandboxEnded || ref.EndReason != "killed" || !ref.PlacingUntil.IsZero() {
		t.Fatalf("deleted = %v, sandbox is %s (%s), held until %v", runner.deleted, ref.State, ref.EndReason, ref.PlacingUntil)
	}
}

// deafRunner is a fakeRunner whose create returns only when released, with the
// error of its context.
type deafRunner struct {
	*fakeRunner
	entered, release chan struct{}
}

func (r *deafRunner) Create(ctx context.Context, _ CreateRequest) (CreateResult, error) {
	close(r.entered)
	<-r.release
	return CreateResult{}, ctx.Err()
}

// TestSandboxKeyPlacementCancelledBeforeItsPendingDeadline checks that a
// placement that was cancelled for a sandbox killed on another replica, and
// whose runner returns past the pending deadline, answers as a create that
// timed out, deletes its Workload and releases its hold.
func TestSandboxKeyPlacementCancelledBeforeItsPendingDeadline(t *testing.T) {
	killing, placing, runner, cl := keyReplicas(t, nil, nil)
	placing.placementRenew = 20 * time.Millisecond
	deaf := &deafRunner{fakeRunner: runner, entered: make(chan struct{}), release: make(chan struct{})}
	placing.runner = deaf
	ctx := context.Background()
	key := issueKey(t, killing, KeyBody{})
	begin := grant.BeginRequest{GrantID: key.ID, Role: "e2b", SandboxID: "sbx-slow", TemplateID: "off-tpl", UserTemplate: true}
	if _, err := placing.grants.BeginSandbox(ctx, begin); err != nil {
		t.Fatalf("charge: %v", err)
	}
	const pending = 500 * time.Millisecond
	done := make(chan error, 1)
	go func() {
		req := CreateRequest{Namespace: "agent-sandbox-system", SandboxID: "sbx-slow", TemplateID: "off-tpl", SandboxKey: true}
		_, err := placing.startWaited(ctx, key.ID, "sbx-slow", pending, req, "")
		done <- err
	}()
	<-deaf.entered
	if err := killing.Kill(ctx, key.Key, "sbx-slow"); err != nil {
		t.Fatalf("kill: %v", err)
	}
	select {
	case err := <-done:
		t.Fatalf("the placement returned before its runner: %v", err)
	case <-time.After(pending + 200*time.Millisecond):
	}
	close(deaf.release)
	wantOp(t, answer(t, done), http.StatusServiceUnavailable, "pending_timeout")
	if ref := keySandbox(t, cl); !reflect.DeepEqual(runner.deleted, []string{"sbx-slow"}) || ref.EndReason != "killed" || !ref.PlacingUntil.IsZero() {
		t.Fatalf("deleted = %v, sandbox ended as %s, held until %v", runner.deleted, ref.EndReason, ref.PlacingUntil)
	}
}

// TestSandboxKeyPlacementWhoseHoldIsNotRenewed checks that a placement whose
// renewals fail goes on while its hold lasts and starts its sandbox when a
// renewal succeeds again, and that it is cancelled, its Workload deleted and
// its sandbox ended when the renewals fail until the hold is about to lapse.
func TestSandboxKeyPlacementWhoseHoldIsNotRenewed(t *testing.T) {
	for name, recovers := range map[string]bool{"a renewal succeeds again": true, "the hold is about to lapse": false} {
		t.Run(name, func(t *testing.T) {
			var failing atomic.Bool
			var failed atomic.Int32
			_, placing, runner, cl := keyReplicas(t, nil, func(cl client.WithWatch) client.Client {
				return interceptor.NewClient(cl, interceptor.Funcs{
					SubResourceUpdate: func(ctx context.Context, c client.Client, sub string, obj client.Object, opts ...client.SubResourceUpdateOption) error {
						if failing.Load() {
							failed.Add(1)
							return errors.New("status update failed")
						}
						return c.SubResource(sub).Update(ctx, obj, opts...)
					},
				})
			})
			placing.placementRenew, placing.placementLease = 20*time.Millisecond, 200*time.Millisecond
			if recovers {
				placing.placementLease = time.Second
			}
			key := issueKey(t, placing, KeyBody{})
			runner.onCancel = func() { failing.Store(false) }
			done := heldCreate(t, placing, runner, key.Key)
			if recovers {
				// The renewals succeed for longer than one hold lasts before they fail.
				select {
				case err := <-done:
					t.Fatalf("the create returned while its hold was renewed: %v", err)
				case <-time.After(placing.placementLease + 100*time.Millisecond):
				}
			}
			failing.Store(true)
			if !recovers {
				wantOp(t, answer(t, done), http.StatusInternalServerError, "grant_status_failed")
				ref := keySandbox(t, cl)
				if !reflect.DeepEqual(runner.deleted, []string{ref.ID}) || ref.State != runtimev1alpha1.SandboxEnded || !ref.PlacingUntil.IsZero() {
					t.Fatalf("deleted = %v, sandbox is %s, held until %v", runner.deleted, ref.State, ref.PlacingUntil)
				}
				return
			}
			for failed.Load() < 3 {
				select {
				case err := <-done:
					t.Fatalf("the create returned after %d failed renewals: %v", failed.Load(), err)
				case <-time.After(5 * time.Millisecond):
				}
			}
			failing.Store(false)
			close(runner.hold)
			if err := answer(t, done); err != nil {
				t.Fatalf("create: %v", err)
			}
			if ref := keySandbox(t, cl); len(runner.deleted) != 0 || ref.State != runtimev1alpha1.SandboxRunning || !ref.PlacingUntil.IsZero() {
				t.Fatalf("deleted = %v, sandbox is %s, held until %v", runner.deleted, ref.State, ref.PlacingUntil)
			}
		})
	}
}

// TestSandboxKeyPlacementWhoseFirstHoldIsNotAnswered checks that a create
// whose first hold is written but not answered within one renewal interval
// fails, starts no Workload and leaves its sandbox ended and not held.
func TestSandboxKeyPlacementWhoseFirstHoldIsNotAnswered(t *testing.T) {
	release := make(chan struct{})
	_, placing, runner, cl := keyReplicas(t, nil, func(cl client.WithWatch) client.Client {
		return interceptor.NewClient(cl, interceptor.Funcs{
			SubResourceUpdate: func(ctx context.Context, c client.Client, sub string, obj client.Object, opts ...client.SubResourceUpdateOption) error {
				err := c.SubResource(sub).Update(ctx, obj, opts...)
				g, ok := obj.(*runtimev1alpha1.SandboxGrant)
				if err != nil || !ok {
					return err
				}
				for _, ref := range g.Status.Sandboxes {
					if ref.State == runtimev1alpha1.SandboxEnded || ref.PlacingUntil.IsZero() {
						continue
					}
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-release:
					}
				}
				return nil
			},
		})
	})
	placing.placementRenew = 20 * time.Millisecond
	key := issueKey(t, placing, KeyBody{})
	done := make(chan error, 1)
	go func() {
		_, _, err := placing.Create(context.Background(), key.Key, CreateBody{TemplateID: "off-tpl"})
		done <- err
	}()
	var err error
	select {
	case err = <-done:
	case <-time.After(2 * time.Second):
		close(release)
		t.Fatalf("the create waited for its first hold: %v", answer(t, done))
	}
	wantOp(t, err, http.StatusInternalServerError, "grant_status_failed")
	if ref := keySandbox(t, cl); len(runner.created) != 0 || ref.State != runtimev1alpha1.SandboxEnded || ref.EndReason != "create_failed" || !ref.PlacingUntil.IsZero() {
		t.Fatalf("created = %d, sandbox is %s (%s), held until %v", len(runner.created), ref.State, ref.EndReason, ref.PlacingUntil)
	}
}

// TestSandboxKeyPlacementReleasesItsHold checks that a placement that
// returned, with a running sandbox or with a failure of the runner, holds its
// sandbox no longer and deletes no Workload, and that a revoke then answers
// without a wait.
func TestSandboxKeyPlacementReleasesItsHold(t *testing.T) {
	for name, fail := range map[string]error{"the sandbox runs": nil, "the runner fails": errors.New("no capacity")} {
		t.Run(name, func(t *testing.T) {
			plane, runner, cl, _, _ := keyPlane(t, nil)
			key := issueKey(t, plane, KeyBody{})
			runner.fail = fail
			_, _, err := plane.Create(context.Background(), key.Key, CreateBody{TemplateID: "off-tpl"})
			if (err != nil) != (fail != nil) {
				t.Fatalf("create: %v", err)
			}
			if ref := keySandbox(t, cl); !ref.PlacingUntil.IsZero() || len(runner.deleted) != 0 {
				t.Fatalf("sandbox %s is held until %v, deleted = %v", ref.State, ref.PlacingUntil, runner.deleted)
			}
			bounded, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := plane.DeleteKey(bounded, "ak-bob", key.ID); err != nil {
				t.Fatalf("revoke: %v", err)
			}
		})
	}
}

// TestSandboxKeyRevokeWhileAPlacementOfThisReplicaStops checks that a revoke
// whose request ends before a placement of the replica that serves it has
// returned answers 500 sandbox_delete_failed, and that a repeat answers 204
// once the placement returned.
func TestSandboxKeyRevokeWhileAPlacementOfThisReplicaStops(t *testing.T) {
	plane, runner, _, _, _ := keyPlane(t, nil)
	deaf := &deafRunner{fakeRunner: runner, entered: make(chan struct{}), release: make(chan struct{})}
	plane.runner = deaf
	key := issueKey(t, plane, KeyBody{})
	done := make(chan error, 1)
	go func() {
		_, _, err := plane.Create(context.Background(), key.Key, CreateBody{TemplateID: "off-tpl"})
		done <- err
	}()
	awaitStarted(t, deaf.entered, done)
	bounded, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	wantOp(t, plane.DeleteKey(bounded, "ak-bob", key.ID), http.StatusInternalServerError, "sandbox_delete_failed")
	close(deaf.release)
	if err := answer(t, done); err == nil {
		t.Fatal("the create of the revoked key returned a sandbox")
	}
	if err := plane.DeleteKey(context.Background(), "ak-bob", key.ID); err != nil {
		t.Fatalf("repeated revoke: %v", err)
	}
}

// TestSandboxKeyCreateRefusesDockerInPod checks that a create with a sandbox
// key that requests a Docker endpoint, in the body or in metadata, is 403
// docker_in_pod_not_allowed and starts nothing.
func TestSandboxKeyCreateRefusesDockerInPod(t *testing.T) {
	plane, runner, _, _, _ := keyPlane(t, nil)
	key := issueKey(t, plane, KeyBody{})
	for name, body := range map[string]CreateBody{
		"body":     {TemplateID: "off-tpl", DockerInPod: true},
		"metadata": {TemplateID: "off-tpl", Metadata: map[string]string{dockerInPodMetadata: "true"}},
	} {
		t.Run(name, func(t *testing.T) {
			_, _, err := plane.Create(context.Background(), key.Key, body)
			wantOp(t, err, http.StatusForbidden, "docker_in_pod_not_allowed")
		})
	}
	if len(runner.created) != 0 {
		t.Fatalf("the refused creates started %d sandboxes", len(runner.created))
	}
	if _, _, err := plane.Create(context.Background(), key.Key, CreateBody{TemplateID: "off-tpl"}); err != nil {
		t.Fatalf("a create without Docker in Pod: %v", err)
	}
}

// keyWorkload is the Workload of one sandbox as a replica reads it: present
// while the object exists and live while it is not being deleted. A reclaim
// starts its deletion unless stuck is set.
type keyWorkload struct {
	mu            sync.Mutex
	present, live bool
	stuck         bool
	err           error
	reclaims      int
}

func (w *keyWorkload) Exists(context.Context, grant.SandboxRef) (bool, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.present, w.err
}

func (w *keyWorkload) Live(context.Context, grant.SandboxRef) (bool, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.live, w.err
}

func (w *keyWorkload) Reclaim(context.Context, grant.SandboxRef) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.reclaims++
	if !w.stuck {
		w.live = false
	}
	return nil
}

// set replaces what the replica reads of the Workload.
func (w *keyWorkload) set(present, live, stuck bool, err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.present, w.live, w.stuck, w.err = present, live, stuck, err
}

// read returns whether the Workload is live and how often it was reclaimed.
func (w *keyWorkload) read() (bool, int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.live, w.reclaims
}

// TestSandboxKeyRevokeConfirmsItsWorkloadsAreBeingDeleted checks that a revoke
// deletes again the Workload of a sandbox it ended that is not being deleted,
// answers 500 sandbox_delete_failed while that Workload is still not being
// deleted or cannot be looked up, and answers 204 once the Workload is being
// deleted, with the record kept until the Workload is gone.
func TestSandboxKeyRevokeConfirmsItsWorkloadsAreBeingDeleted(t *testing.T) {
	workload := &keyWorkload{}
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2", Username: "bob"}}}
	opts := keyReplicaOptions(workload)
	opts.Identity, opts.Exists = ids, workload
	plane, _, cl := ownerPlaneOptions(t, ids, samplePolicy(), opts)
	putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	ctx := context.Background()
	key := issueKey(t, plane, KeyBody{})
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); err != nil {
		t.Fatalf("create: %v", err)
	}

	workload.set(true, true, true, nil)
	wantOp(t, plane.DeleteKey(ctx, "ak-bob", key.ID), http.StatusInternalServerError, "sandbox_delete_failed")
	if live, reclaims := workload.read(); !live || reclaims != 2 {
		t.Fatalf("live = %t after %d deletes, want the Workload deleted by the revoke and once more", live, reclaims)
	}
	workload.set(true, true, false, errors.New("workload lookup failed"))
	wantOp(t, plane.DeleteKey(ctx, "ak-bob", key.ID), http.StatusInternalServerError, "sandbox_delete_failed")

	workload.set(true, true, false, nil)
	if err := plane.DeleteKey(ctx, "ak-bob", key.ID); err != nil {
		t.Fatalf("revoke once the Workload is being deleted: %v", err)
	}
	if live, reclaims := workload.read(); live || reclaims != 3 {
		t.Fatalf("live = %t after %d deletes, want the Workload deleted a third time", live, reclaims)
	}
	if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 1 || listed[0].State != runtimev1alpha1.GrantStateRevoked {
		t.Fatalf("keys while the Workload is being deleted = %+v (%v)", listed, err)
	}
	workload.set(false, false, false, nil)
	if err := plane.DeleteKey(ctx, "ak-bob", key.ID); err != nil || len(keyRecords(t, cl)) != 0 {
		t.Fatalf("revoke once the Workload is gone: %v, %d records", err, len(keyRecords(t, cl)))
	}
}

// TestSandboxKeyRevokeAfterAPlacementCouldNotDeleteItsWorkload checks a revoke
// served by one replica while another places a sandbox of the key and fails
// to delete the Workload it submitted: the revoke deletes that Workload
// itself before it answers 204, and answers 500 sandbox_delete_failed while
// the Workload is not being deleted.
func TestSandboxKeyRevokeAfterAPlacementCouldNotDeleteItsWorkload(t *testing.T) {
	for name, stuck := range map[string]bool{"the revoke deletes the Workload": false, "the Workload is not deleted": true} {
		t.Run(name, func(t *testing.T) {
			workload := &keyWorkload{}
			ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2", Username: "bob"}}}
			opts := keyReplicaOptions(workload)
			opts.Identity, opts.Exists = ids, workload
			revoking, _, cl := ownerPlaneOptions(t, ids, samplePolicy(), opts)
			putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
			policy := samplePolicy()
			placing, runner := replicaOn(t, cl, ids, &policy, keyReplicaOptions(nil))
			placing.placementRenew = 20 * time.Millisecond
			key := issueKey(t, revoking, KeyBody{})
			// The placement submits its Workload as it is cancelled and fails to delete it.
			// submitted is the number of deletes by the revoking replica before that.
			var submitted atomic.Int32
			runner.deleteFail = 1
			runner.onCancel = func() {
				_, before := workload.read()
				submitted.Store(int32(before))
				workload.set(true, true, stuck, nil)
			}
			done := heldCreate(t, placing, runner, key.Key)

			err := revoking.DeleteKey(context.Background(), "ak-bob", key.ID)
			live, reclaims := workload.read()
			if stuck {
				wantOp(t, err, http.StatusInternalServerError, "sandbox_delete_failed")
			} else if err != nil {
				t.Fatalf("revoke: %v", err)
			}
			if before := int(submitted.Load()); live != stuck || reclaims <= before {
				t.Fatalf("live = %t after %d deletes by the revoking replica, %d of them before the Workload was submitted, want %t and a delete after it",
					live, reclaims, before, stuck)
			}
			wantOp(t, answer(t, done), http.StatusUnauthorized, "grant_revoked")
		})
	}
}

// TestSandboxKeyEndsItsSandboxesOnTime checks the deadline of a sandbox whose
// timeout ends after its key expires: the Workload is given the time the key has
// left once it runs, and the sandbox reports the expiry of the key as its end. A
// timeout within the key is kept, and so is a longer one the Workload cannot be
// given.
func TestSandboxKeyEndsItsSandboxesOnTime(t *testing.T) {
	for name, tc := range map[string]struct {
		timeout int64
		fail    error
		shorten bool
	}{
		"ends after the key":                 {timeout: 3600, shorten: true},
		"ends with the key":                  {timeout: 600},
		"ends after the key, not shortened":  {timeout: 3600, fail: errors.New("update refused")},
		"no timeout, the max lifetime of 1h": {shorten: true},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			plane, runner, _, _, _ := keyPlane(t, nil)
			key := issueKey(t, plane, KeyBody{TTLSeconds: 1200})
			expires, err := time.Parse(time.RFC3339, key.ExpiresAt)
			if err != nil {
				t.Fatal(err)
			}
			asked := time.Duration(tc.timeout) * time.Second
			if tc.timeout == 0 {
				asked = time.Hour
			}
			runner.observed, runner.timeoutFail = WorkloadRunning, tc.fail
			runner.startedAt = time.Now().UTC().Truncate(time.Second)
			runner.timeoutAt = runner.startedAt.Add(asked)
			want := runner.timeoutAt
			body := CreateBody{TemplateID: "off-tpl", Timeout: tc.timeout, Metadata: map[string]string{idempotencyMetadataKey: "k1"}}
			created, _, err := plane.Create(ctx, key.Key, body)
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			if tc.shorten {
				want = expires
			}
			if tc.shorten != (len(runner.capped) == 1 && runner.capped[0].Equal(expires)) || len(runner.timeouts) != 0 {
				t.Fatalf("capped = %v, timeouts = %v, want shortened %v", runner.capped, runner.timeouts, tc.shorten)
			}
			detail, err := plane.Detail(ctx, key.Key, created.SandboxID)
			if err != nil {
				t.Fatal(err)
			}
			end, err := time.Parse(time.RFC3339, detail.EndAt)
			if err != nil || end.Sub(want).Abs() > 2*time.Second {
				t.Fatalf("endAt = %s, %v, want %s", detail.EndAt, err, want)
			}
			if again, _, err := plane.Create(ctx, key.Key, body); err != nil || again.SandboxID != created.SandboxID {
				t.Fatalf("replay = %s, %v, want %s", again.SandboxID, err, created.SandboxID)
			}
		})
	}
}

// TestSandboxKeyKeepsATimeoutShortenedMeanwhile checks that a timeout a caller
// shortens after the deadline of the Workload was read, and before it is held to
// the expiry of the key, is kept on the Workload and on the sandbox.
func TestSandboxKeyKeepsATimeoutShortenedMeanwhile(t *testing.T) {
	ctx := context.Background()
	plane, runner, cl, _, _ := keyPlane(t, nil)
	key := issueKey(t, plane, KeyBody{TTLSeconds: 1200})
	runner.observed, runner.startedAt = WorkloadRunning, time.Now().UTC().Truncate(time.Second)
	runner.timeoutAt = runner.startedAt.Add(time.Hour)
	short := runner.startedAt.Add(time.Minute)
	runner.onCap = func() { runner.timeoutAt = short }
	runner.onTimeout = func(timeout time.Duration) { runner.timeoutAt = time.Now().UTC().Add(timeout) }
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl", Timeout: 3600}); err != nil {
		t.Fatal(err)
	}
	if got := keySandbox(t, cl).TimeoutAt; !runner.timeoutAt.Equal(short) || !got.Time.Equal(short) {
		t.Fatalf("Workload ends at %s, sandbox at %s, want %s", runner.timeoutAt, got, short)
	}
}

// TestSandboxKeyExtensionEndsWithTheKey checks that an extension of a sandbox of
// a sandbox key, by the key and by a system-admin, ends when the key expires at
// the latest, and that the sandbox of an account is not held to it.
func TestSandboxKeyExtensionEndsWithTheKey(t *testing.T) {
	ctx := context.Background()
	plane, runner, _, ids, _ := keyPlane(t, nil)
	ids.tokens["ak-admin"] = identity.Token{Subject: "u-8"}
	key := issueKey(t, plane, KeyBody{TTLSeconds: 1200})
	created, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl", Timeout: 60})
	if err != nil {
		t.Fatal(err)
	}
	for _, apiKey := range []string{key.Key, "ak-admin"} {
		if err := plane.Timeout(ctx, apiKey, created.SandboxID, 3000); err != nil {
			t.Fatalf("extension with %s: %v", apiKey, err)
		}
		wantTimeoutNear(t, runner, 20*time.Minute)
		if err := plane.Timeout(ctx, apiKey, created.SandboxID, 300); err != nil {
			t.Fatalf("extension within the key with %s: %v", apiKey, err)
		}
		if got := runner.timeouts[len(runner.timeouts)-1]; got != 300*time.Second {
			t.Fatalf("extension within the key with %s = %s, want 300s", apiKey, got)
		}
	}
	own, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Timeout: 60})
	if err != nil {
		t.Fatal(err)
	}
	if err := plane.Timeout(ctx, "ak-bob", own.SandboxID, 3000); err != nil {
		t.Fatal(err)
	}
	wantTimeoutNear(t, runner, 50*time.Minute)
}

// TestAdoptedSandboxEndsWithItsKey checks that a sandbox adopted after a
// control-plane restart is given the time its key has left.
func TestAdoptedSandboxEndsWithItsKey(t *testing.T) {
	ctx := context.Background()
	plane, runner, cl, _, _ := keyPlane(t, nil)
	key := issueKey(t, plane, KeyBody{TTLSeconds: 1200})
	done := heldCreate(t, plane, runner, key.Key)
	defer func() { close(runner.hold); <-done }()
	observed := &fakeRunner{observed: WorkloadRunning, startedAt: time.Now().UTC(), timeoutAt: time.Now().UTC().Add(time.Hour)}
	other := New(Options{Grants: plane.grants, Runner: observed, Namespace: "agent-sandbox-system"})
	if err := other.PromotePending(ctx, key.ID, keySandbox(t, cl)); err != nil {
		t.Fatal(err)
	}
	ref := keySandbox(t, cl)
	if got := ref.TimeoutAt.UTC().Format(time.RFC3339); ref.State != runtimev1alpha1.SandboxRunning || got != key.ExpiresAt {
		t.Fatalf("state = %q, timeoutAt = %s, want running until %s", ref.State, got, key.ExpiresAt)
	}
}
