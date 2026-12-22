// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/authz"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// serveAs sends a template request as userID with role.
func (r *wmRig) serveAs(userID, role, method, path, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(UserIDHeader, userID)
	req.Header.Set(UserRoleHeader, role)
	r.s.router.ServeHTTP(w, req)
	return w
}

// TestTemplateWritesByOwner checks that a default-role caller manages its own
// private templates, and that public templates and other users' templates
// need system-admin.
func TestTemplateWritesByOwner(t *testing.T) {
	rig := newWMRig(t, wmAdmitter(t, true), true)
	body := `{"name":"mine","namespace":"admitted","public":true,` + templateSpec + `}`
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", body); w.Code != http.StatusCreated {
		t.Fatalf("owner create = %d, want 201: %s", w.Code, w.Body.String())
	}
	var ci runtimev1alpha1.CodeInterpreter
	if err := rig.k8s.Get(context.Background(), ctrlclient.ObjectKey{Namespace: "admitted", Name: "mine"}, &ci); err != nil {
		t.Fatal(err)
	}
	if ci.Labels[templatePublicLabelKey] == "true" {
		t.Fatal("default-role create made a public template")
	}

	path := "/v1/templates/admitted/mine"
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPut, path, `{"public":true,`+templateSpec+`}`); w.Code != http.StatusForbidden {
		t.Fatalf("owner publish = %d, want 403: %s", w.Code, w.Body.String())
	}
	if w := rig.serveAs("user-2", RoleDefault, http.MethodPut, path, `{`+templateSpec+`}`); w.Code != http.StatusForbidden {
		t.Fatalf("other user update = %d, want 403: %s", w.Code, w.Body.String())
	}
	if w := rig.serveAs("user-2", RoleDefault, http.MethodDelete, path, ""); w.Code != http.StatusForbidden {
		t.Fatalf("other user delete = %d, want 403: %s", w.Code, w.Body.String())
	}
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPut, path, `{`+templateSpec+`}`); w.Code != http.StatusOK {
		t.Fatalf("owner update = %d, want 200: %s", w.Code, w.Body.String())
	}
	if w := rig.serveAs("user-1", RoleDefault, http.MethodDelete, path, ""); w.Code >= 300 {
		t.Fatalf("owner delete = %d, want success: %s", w.Code, w.Body.String())
	}
	if rig.templateExists(t, "admitted", "mine") {
		t.Fatal("template still exists after owner delete")
	}
}

// TestTemplateEgressControlByOwner checks a default-role owner turns egress
// control on when creating a template and off and on again when updating it.
func TestTemplateEgressControlByOwner(t *testing.T) {
	rig := newWMRig(t, wmAdmitter(t, true), true)
	stored := func() bool {
		t.Helper()
		var ci runtimev1alpha1.CodeInterpreter
		if err := rig.k8s.Get(context.Background(), ctrlclient.ObjectKey{Namespace: "admitted", Name: "egress"}, &ci); err != nil {
			t.Fatal(err)
		}
		return ci.Spec.Template.EgressControl
	}
	body := `{"name":"egress","namespace":"admitted",` + fieldSpec("", `,"egressControl":true`) + `}`
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", body); w.Code != http.StatusCreated {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	if !stored() {
		t.Fatal("create did not store egressControl")
	}
	path := "/v1/templates/admitted/egress"
	for _, on := range []bool{false, true} {
		extra := ""
		if on {
			extra = `,"egressControl":true`
		}
		if w := rig.serveAs("user-1", RoleDefault, http.MethodPut, path, `{`+fieldSpec("", extra)+`}`); w.Code != http.StatusOK {
			t.Fatalf("update egressControl=%v = %d: %s", on, w.Code, w.Body.String())
		}
		if got := stored(); got != on {
			t.Fatalf("update egressControl=%v stored %v", on, got)
		}
	}
}

// workspaceMembership admits each user to the listed workspaces. Like the
// SaFE User authorizer, an empty request picks the only listed workspace.
type workspaceMembership map[string][]string

// ChooseWorkspace returns requested when listed for the subject, else its only workspace.
func (m workspaceMembership) ChooseWorkspace(_ context.Context, tok identity.Token, requested string) (string, error) {
	ws, ok := m[tok.Subject]
	switch {
	case requested != "":
		if slices.Contains(ws, requested) {
			return requested, nil
		}
		return "", authz.ErrNotInWorkspace
	case !ok || len(ws) == 0:
		return "", authz.ErrNotInWorkspace
	case len(ws) > 1:
		return "", authz.ErrWorkspaceRequired
	}
	return ws[0], nil
}

// workspaceRig serves templates with caller auth from control-plane namespace
// "admitted"; user-1 belongs to lab, multi to lab and prod, none to nothing.
func workspaceRig(t *testing.T) *wmRig {
	t.Helper()
	rig := newWMRig(t, wmAdmitter(t, true), true)
	rig.s.cfg.EnableAuth = true
	rig.s.cfg.Namespace = "admitted"
	rig.s.WithTemplateMembership(workspaceMembership{
		"user-1": {"lab"},
		"multi":  {"lab", "prod"},
		"none":   {},
	})
	return rig
}

// templateWorkspace returns the workspace label of a template in "admitted", or "" when absent.
func (r *wmRig) templateWorkspace(t *testing.T, name string) string {
	t.Helper()
	var ci runtimev1alpha1.CodeInterpreter
	if err := r.k8s.Get(context.Background(), ctrlclient.ObjectKey{Namespace: "admitted", Name: name}, &ci); err != nil {
		t.Fatalf("template %s: %v", name, err)
	}
	return ci.Labels[grant.TemplateWorkspaceLabel]
}

// TestWorkspaceTemplateCreate checks that with caller auth a non-admin template
// is stored in the control-plane namespace for one of the caller's workspaces.
func TestWorkspaceTemplateCreate(t *testing.T) {
	rig := workspaceRig(t)
	create := func(user, role, path, body string) *httptest.ResponseRecorder {
		return rig.serveAs(user, role, http.MethodPost, path, body)
	}
	tpl := func(name, extra string) string { return `{"name":"` + name + `",` + extra + templateSpec + `}` }

	if w := create("user-1", RoleDefault, "/v1/templates", tpl("t1", `"workspace":"lab",`)); w.Code != http.StatusCreated {
		t.Fatalf("create in own workspace = %d: %s", w.Code, w.Body.String())
	}
	if got := rig.templateWorkspace(t, "t1"); got != "lab" {
		t.Fatalf("workspace label = %q, want lab", got)
	}
	if w := create("user-1", RoleDefault, "/v1/templates", tpl("t2", "")); w.Code != http.StatusCreated || rig.templateWorkspace(t, "t2") != "lab" {
		t.Fatalf("create without workspace = %d, want 201 in the only workspace: %s", w.Code, w.Body.String())
	}
	for _, path := range []string{"/v1/templates", "/v1/templates/stream"} {
		if w := create("user-1", RoleDefault, path, tpl("t3", `"workspace":"prod",`)); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "user_not_in_workspace") {
			t.Fatalf("POST %s outside own workspaces = %d: %s", path, w.Code, w.Body.String())
		}
	}
	if w := create("multi", RoleDefault, "/v1/templates", tpl("t4", "")); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "workspace_required") {
		t.Fatalf("several workspaces without workspace = %d: %s", w.Code, w.Body.String())
	}
	for _, user := range []string{"none", "unknown"} {
		if w := create(user, RoleDefault, "/v1/templates", tpl("t5", "")); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "user_not_in_workspace") {
			t.Fatalf("create by %s = %d: %s", user, w.Code, w.Body.String())
		}
	}
	if w := create("user-1", RoleDefault, "/v1/templates", tpl("t6", `"namespace":"other",`)); w.Code != http.StatusBadRequest {
		t.Fatalf("non-admin namespace = %d, want 400: %s", w.Code, w.Body.String())
	}
	if w := create("user-1", RoleDefault, "/v1/templates", tpl("e2b-mine", `"workspace":"lab",`)); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "template_name_reserved") {
		t.Fatalf("reserved prefix = %d: %s", w.Code, w.Body.String())
	}
	if w := create("admin", RoleSystemAdmin, "/v1/templates", tpl("a1", `"workspace":"any-ws",`)); w.Code != http.StatusCreated || rig.templateWorkspace(t, "a1") != "any-ws" {
		t.Fatalf("admin workspace template = %d: %s", w.Code, w.Body.String())
	}
	if w := create("admin", RoleSystemAdmin, "/v1/templates", tpl("a2", `"namespace":"admitted",`)); w.Code != http.StatusCreated || rig.templateWorkspace(t, "a2") != "" {
		t.Fatalf("admin namespace template = %d: %s", w.Code, w.Body.String())
	}

	w := rig.serveAs("user-1", RoleDefault, http.MethodGet, "/v1/templates?workspace=lab", "")
	var list TemplateListResponse
	if err := json.Unmarshal(w.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if list.TotalCount != 2 {
		t.Fatalf("workspace filter listed %d templates, want t1 and t2", list.TotalCount)
	}
}

// TestWorkspaceTemplateUpdate checks that a caller who left the template
// workspace can no longer update the template but can still delete it.
func TestWorkspaceTemplateUpdate(t *testing.T) {
	rig := workspaceRig(t)
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", `{"name":"t1",`+templateSpec+`}`); w.Code != http.StatusCreated {
		t.Fatalf("create = %d: %s", w.Code, w.Body.String())
	}
	path := "/v1/templates/admitted/t1"
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPut, path, `{`+templateSpec+`}`); w.Code != http.StatusOK {
		t.Fatalf("member update = %d: %s", w.Code, w.Body.String())
	}
	rig.s.WithTemplateMembership(workspaceMembership{"user-1": {}})
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPut, path, `{`+templateSpec+`}`); w.Code != http.StatusForbidden {
		t.Fatalf("update after leaving the workspace = %d, want 403: %s", w.Code, w.Body.String())
	}
	if w := rig.serveAs("user-1", RoleDefault, http.MethodDelete, path, ""); w.Code >= 300 {
		t.Fatalf("delete after leaving the workspace = %d: %s", w.Code, w.Body.String())
	}
	rig.s.WithTemplateMembership(nil)
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", `{"name":"t2","workspace":"lab",`+templateSpec+`}`); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("create without a membership checker = %d, want 503: %s", w.Code, w.Body.String())
	}
}

// TestWorkspaceTemplateWithoutAuth checks that without caller auth a workspace
// template is stored unchecked and a template without one keeps its namespace.
func TestWorkspaceTemplateWithoutAuth(t *testing.T) {
	rig := workspaceRig(t)
	rig.s.cfg.EnableAuth = false
	rig.s.WithTemplateMembership(workspaceMembership{})
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", `{"name":"ws","workspace":"lab",`+templateSpec+`}`); w.Code != http.StatusCreated || rig.templateWorkspace(t, "ws") != "lab" {
		t.Fatalf("workspace template without auth = %d: %s", w.Code, w.Body.String())
	}
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", `{"name":"brain","namespace":"admitted",`+templateSpec+`}`); w.Code != http.StatusCreated || rig.templateWorkspace(t, "brain") != "" {
		t.Fatalf("namespace template without auth = %d: %s", w.Code, w.Body.String())
	}
}

// fieldSpec returns a template spec body with extra spec and template fields.
func fieldSpec(specExtra, tmplExtra string) string {
	return `"spec":{` + specExtra + `"template":{"fromImage":"example.invalid/sandbox:1"` + tmplExtra + `}}`
}

// TestNonAdminTemplateFields checks that with caller auth a non-admin cannot
// create or update a template with host-level fields, while system-admin and
// unauthenticated callers can.
func TestNonAdminTemplateFields(t *testing.T) {
	denied := map[string]string{
		"hostPath volume":      fieldSpec("", `,"volumes":[{"name":"h","hostPath":{"path":"/"}}]`),
		"secret volume":        fieldSpec("", `,"volumes":[{"name":"s","secret":{"secretName":"x"}}]`),
		"env valueFrom":        fieldSpec("", `,"environment":[{"name":"K","valueFrom":{"secretKeyRef":{"name":"x","key":"k"}}}]`),
		"sidecars":             fieldSpec("", `,"sidecars":[{"name":"p","image":"x"}]`),
		"imagePullSecrets":     fieldSpec("", `,"imagePullSecrets":[{"name":"x"}]`),
		"runtimeClassName":     fieldSpec("", `,"runtimeClassName":"runc"`),
		"labels":               fieldSpec("", `,"labels":{"a":"b"}`),
		"annotations":          fieldSpec("", `,"annotations":{"a":"b"}`),
		"authMode":             fieldSpec(`"authMode":"none",`, ""),
		"runtimePolicy":        fieldSpec(`"runtimePolicy":"open",`, ""),
		"allowedInternalHosts": fieldSpec(`"allowedInternalHosts":["10.0.0.0/8"],`, ""),
		"warmPoolSize":         fieldSpec(`"warmPoolSize":1,`, ""),
	}
	allowed := fieldSpec(`"authMode":"envd","runtimePolicy":"agent-default",`,
		`,"volumes":[{"name":"w","emptyDir":{}}],"environment":[{"name":"K","value":"v"}]`)

	rig := workspaceRig(t)
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", `{"name":"ok",`+allowed+`}`); w.Code != http.StatusCreated {
		t.Fatalf("allowed fields = %d: %s", w.Code, w.Body.String())
	}
	for name, spec := range denied {
		for _, path := range []string{"/v1/templates", "/v1/templates/stream"} {
			w := rig.serveAs("user-1", RoleDefault, http.MethodPost, path, `{"name":"bad",`+spec+`}`)
			if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "template_field_not_allowed") {
				t.Fatalf("POST %s with %s = %d: %s", path, name, w.Code, w.Body.String())
			}
		}
		w := rig.serveAs("user-1", RoleDefault, http.MethodPut, "/v1/templates/admitted/ok", `{`+spec+`}`)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "template_field_not_allowed") {
			t.Fatalf("PUT with %s = %d: %s", name, w.Code, w.Body.String())
		}
	}
	for _, path := range []string{"/v1/templates", "/v1/templates/stream"} {
		w := rig.serveAs("user-1", RoleDefault, http.MethodPost, path, `{"name":"bad","dockerfile":"FROM scratch",`+templateSpec+`}`)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "template_field_not_allowed") {
			t.Fatalf("POST %s with dockerfile = %d: %s", path, w.Code, w.Body.String())
		}
	}
	if rig.templateExists(t, "admitted", "bad") {
		t.Fatal("a denied template was stored")
	}

	legacy := &runtimev1alpha1.CodeInterpreter{ObjectMeta: metav1.ObjectMeta{Name: "legacy", Namespace: "admitted", Labels: map[string]string{grant.TemplateUserLabel: "user-1"}}}
	if err := rig.k8s.Create(context.Background(), legacy); err != nil {
		t.Fatal(err)
	}
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPut, "/v1/templates/admitted/legacy", `{`+denied["warmPoolSize"]+`}`); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "template_field_not_allowed") {
		t.Fatalf("warm pool on a control-plane template without workspace = %d: %s", w.Code, w.Body.String())
	}

	host := denied["hostPath volume"]
	if w := rig.serveAs("admin", RoleSystemAdmin, http.MethodPost, "/v1/templates", `{"name":"adm","workspace":"lab",`+host+`}`); w.Code != http.StatusCreated {
		t.Fatalf("admin hostPath = %d: %s", w.Code, w.Body.String())
	}
	rig.s.cfg.EnableAuth = false
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", `{"name":"brain","namespace":"admitted",`+host+`}`); w.Code != http.StatusCreated {
		t.Fatalf("hostPath without auth = %d: %s", w.Code, w.Body.String())
	}
}

// TestTemplateOverrides checks that a non-admin creates and updates a workspace
// template with overrides, which are stored in its spec, and that overrides
// that break a rule of grant.CheckTemplateOverrides are 400.
func TestTemplateOverrides(t *testing.T) {
	rig := workspaceRig(t)
	stored := func() *runtimev1alpha1.TemplateOverrides {
		t.Helper()
		var ci runtimev1alpha1.CodeInterpreter
		if err := rig.k8s.Get(context.Background(), ctrlclient.ObjectKey{Namespace: "admitted", Name: "bounded"}, &ci); err != nil {
			t.Fatal(err)
		}
		return ci.Spec.Overrides
	}
	valid := fieldSpec(`"overrides":{"image":{"allowed":true,"registries":["harbor.example.com/team"]},`+
		`"resources":{"max":{"cpu":"8","memory":"32Gi","ephemeral-storage":"100Gi"},"gpuCounts":[0,1,4,8]}},`, `,"workspaceStorage":"off"`)
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", `{"name":"bounded",`+valid+`}`); w.Code != http.StatusCreated {
		t.Fatalf("create with overrides = %d: %s", w.Code, w.Body.String())
	}
	got := stored()
	if got == nil || got.Image == nil || !got.Image.Allowed || !slices.Equal(got.Image.Registries, []string{"harbor.example.com/team"}) ||
		got.Resources == nil || !slices.Equal(got.Resources.GPUCounts, []int32{0, 1, 4, 8}) || len(got.Resources.Max) != 3 {
		t.Fatalf("stored overrides = %+v", got)
	}
	for name, want := range map[corev1.ResourceName]string{corev1.ResourceCPU: "8", corev1.ResourceMemory: "32Gi", corev1.ResourceEphemeralStorage: "100Gi"} {
		if q := got.Resources.Max[name]; q.Cmp(resource.MustParse(want)) != 0 {
			t.Fatalf("stored max %s = %s, want %s", name, q.String(), want)
		}
	}

	path := "/v1/templates/admitted/bounded"
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPut, path, `{`+fieldSpec(`"overrides":{"resources":{"gpuCounts":[1]}},`, "")+`}`); w.Code != http.StatusOK {
		t.Fatalf("update with overrides = %d: %s", w.Code, w.Body.String())
	}
	if got := stored(); got == nil || got.Image != nil || got.Resources == nil || !slices.Equal(got.Resources.GPUCounts, []int32{1}) || len(got.Resources.Max) != 0 {
		t.Fatalf("overrides after the update = %+v", got)
	}
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPut, path, `{`+templateSpec+`}`); w.Code != http.StatusOK || stored() != nil {
		t.Fatalf("update without overrides = %d, stored %+v: %s", w.Code, stored(), w.Body.String())
	}

	for name, overrides := range map[string]string{
		"an empty registry":          `{"image":{"allowed":true,"registries":[""]}}`,
		"a registry with a blank":    `{"image":{"allowed":true,"registries":["harbor.example.com/a b"]}}`,
		"a max of another resource":  `{"resources":{"max":{"amd.com/gpu":"8"}}}`,
		"a max of zero":              `{"resources":{"max":{"cpu":"0"}}}`,
		"a negative max":             `{"resources":{"max":{"memory":"-1Gi"}}}`,
		"a max that is no quantity":  `{"resources":{"max":{"cpu":"lots"}}}`,
		"a negative GPU count":       `{"resources":{"gpuCounts":[1,-1]}}`,
		"a GPU count that is a word": `{"resources":{"gpuCounts":["one"]}}`,
		"a GPU count above 64":       `{"resources":{"gpuCounts":[1,65]}}`,
	} {
		spec := fieldSpec(`"overrides":`+overrides+`,`, "")
		for _, path := range []string{"/v1/templates", "/v1/templates/stream"} {
			w := rig.serveAs("user-1", RoleDefault, http.MethodPost, path, `{"name":"bad",`+spec+`}`)
			if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid request") {
				t.Fatalf("POST %s with %s = %d: %s", path, name, w.Code, w.Body.String())
			}
		}
		w := rig.serveAs("user-1", RoleDefault, http.MethodPut, path, `{`+spec+`}`)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid request") {
			t.Fatalf("PUT with %s = %d: %s", name, w.Code, w.Body.String())
		}
	}
	if rig.templateExists(t, "admitted", "bad") || stored() != nil {
		t.Fatal("refused overrides were stored")
	}
}

// TestTemplateGPUCount checks that the template API stores a spec.gpu.count
// from 0 to grant.MaxClusterPodGPUs and answers 400 for a larger and for a
// negative one.
func TestTemplateGPUCount(t *testing.T) {
	rig := workspaceRig(t)
	gpu := func(count int) string { return fieldSpec(fmt.Sprintf(`"gpu":{"count":%d},`, count), "") }
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", `{"name":"gpus",`+gpu(grant.MaxClusterPodGPUs)+`}`); w.Code != http.StatusCreated {
		t.Fatalf("create with %d GPUs = %d: %s", grant.MaxClusterPodGPUs, w.Code, w.Body.String())
	}
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", `{"name":"no-gpu",`+gpu(0)+`}`); w.Code != http.StatusCreated {
		t.Fatalf("create with 0 GPUs = %d: %s", w.Code, w.Body.String())
	}
	for _, count := range []int{grant.MaxClusterPodGPUs + 1, math.MaxInt32, -1, math.MinInt32} {
		for _, path := range []string{"/v1/templates", "/v1/templates/stream"} {
			w := rig.serveAs("user-1", RoleDefault, http.MethodPost, path, `{"name":"bad",`+gpu(count)+`}`)
			if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid request") {
				t.Fatalf("POST %s with %d GPUs = %d: %s", path, count, w.Code, w.Body.String())
			}
		}
		w := rig.serveAs("user-1", RoleDefault, http.MethodPut, "/v1/templates/admitted/gpus", `{`+gpu(count)+`}`)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid request") {
			t.Fatalf("PUT with %d GPUs = %d: %s", count, w.Code, w.Body.String())
		}
	}
	var ci runtimev1alpha1.CodeInterpreter
	if err := rig.k8s.Get(context.Background(), ctrlclient.ObjectKey{Namespace: "admitted", Name: "gpus"}, &ci); err != nil {
		t.Fatal(err)
	}
	if rig.templateExists(t, "admitted", "bad") || ci.Spec.GPU == nil || ci.Spec.GPU.Count != grant.MaxClusterPodGPUs {
		t.Fatalf("stored gpu = %+v", ci.Spec.GPU)
	}
}

// TestPublicTemplateWritesNeedSystemAdmin checks that once a template is public
// its owner can no longer update or delete it, and system-admin still can.
func TestPublicTemplateWritesNeedSystemAdmin(t *testing.T) {
	rig := newWMRig(t, wmAdmitter(t, true), true)
	body := `{"name":"shared","namespace":"admitted",` + templateSpec + `}`
	if w := rig.serveAs("user-1", RoleDefault, http.MethodPost, "/v1/templates", body); w.Code != http.StatusCreated {
		t.Fatalf("owner create = %d, want 201: %s", w.Code, w.Body.String())
	}
	path := "/v1/templates/admitted/shared"
	if w := rig.serveAs("admin", RoleSystemAdmin, http.MethodPut, path, `{"public":true,`+templateSpec+`}`); w.Code != http.StatusOK {
		t.Fatalf("admin publish = %d, want 200: %s", w.Code, w.Body.String())
	}

	if w := rig.serveAs("user-1", RoleDefault, http.MethodPut, path, `{`+templateSpec+`}`); w.Code != http.StatusForbidden {
		t.Fatalf("owner update of a public template = %d, want 403: %s", w.Code, w.Body.String())
	}
	if w := rig.serveAs("user-1", RoleDefault, http.MethodDelete, path, ""); w.Code != http.StatusForbidden {
		t.Fatalf("owner delete of a public template = %d, want 403: %s", w.Code, w.Body.String())
	}
	if w := rig.serveAs("admin", RoleSystemAdmin, http.MethodPut, path, `{`+templateSpec+`}`); w.Code != http.StatusOK {
		t.Fatalf("admin update of a public template = %d, want 200: %s", w.Code, w.Body.String())
	}
	if w := rig.serveAs("admin", RoleSystemAdmin, http.MethodDelete, path, ""); w.Code >= 300 {
		t.Fatalf("admin delete of a public template = %d, want success: %s", w.Code, w.Body.String())
	}
}
