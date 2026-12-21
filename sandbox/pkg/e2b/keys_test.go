// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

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

// TestSandboxKeyLifecycle checks that a sandbox key is issued once with its
// secret, creates a sandbox as the account that issued it with the mounts it
// holds, sees only its own sandboxes, and stops working once it is revoked.
func TestSandboxKeyLifecycle(t *testing.T) {
	plane, runner, _, _, _ := keyPlane(t, nil)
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

	resp, status, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl", Mounts: []CreateMount{
		{Path: "/shared/tickets/t-1", Mode: "rw"}, {Path: "/shared/models"}}})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("create with the key: %d %v", status, err)
	}
	req := runner.created[0]
	if req.Workspace != "lab" || req.UserID != "u-2" || req.UserName != "bob" || req.GrantID != key.ID || req.SessionID != key.ID ||
		!req.OwnerKey || req.SubjectKey != "ak-bob" || req.Attestation != "" || req.Privileged ||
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
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); opReason(err) != "grant_revoked" {
		t.Fatalf("create with a revoked key err = %v", err)
	}
	if _, err := plane.Get(ctx, key.Key, resp.SandboxID); opReason(err) != "grant_revoked" {
		t.Fatalf("get with a revoked key err = %v", err)
	}
	listed, _ = plane.ListKeys(ctx, "ak-bob")
	if len(listed) != 1 || listed[0].State != runtimev1alpha1.GrantStateRevoked || listed[0].Sandboxes != 0 {
		t.Fatalf("list keys after the revoke = %+v", listed)
	}
	if len(runner.created) != 1 {
		t.Fatalf("runner calls = %d", len(runner.created))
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
// and that its sandboxes are ended by the next reap.
func TestSandboxKeyExpires(t *testing.T) {
	now := time.Now()
	plane, _, cl, _, _ := keyPlane(t, func() time.Time { return now })
	ctx := context.Background()
	key := issueKey(t, plane, KeyBody{TTLSeconds: 60})
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); err != nil {
		t.Fatalf("create before the expiry: %v", err)
	}
	now = now.Add(61 * time.Second)
	if _, _, err := plane.Create(ctx, key.Key, CreateBody{TemplateID: "off-tpl"}); opReason(err) != "grant_expired" {
		t.Fatalf("create after the expiry err = %v", err)
	}
	if listed, err := plane.ListKeys(ctx, "ak-bob"); err != nil || len(listed) != 1 || listed[0].State != runtimev1alpha1.GrantStateExpired {
		t.Fatalf("list keys after the expiry = %+v, %v", listed, err)
	}
	plane.grants.ReapOnce(ctx)
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, types.NamespacedName{Name: key.ID, Namespace: "agent-sandbox-system"}, &g); err != nil {
		t.Fatal(err)
	}
	if g.Status.State != runtimev1alpha1.GrantStateExpired || g.Spec.PlatformKeyCiphertext != "" ||
		len(g.Status.Sandboxes) != 1 || g.Status.Sandboxes[0].State != runtimev1alpha1.SandboxEnded {
		t.Fatalf("record after the reap: state=%s sealed=%t sandboxes=%+v", g.Status.State, g.Spec.PlatformKeyCiphertext != "", g.Status.Sandboxes)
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
