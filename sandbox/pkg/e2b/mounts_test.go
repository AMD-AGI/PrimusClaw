// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// putStorageTemplate stores a private user template of userID for workspace with the given workspaceStorage mode.
func putStorageTemplate(t *testing.T, cl client.Client, name, workspace, userID string, mode runtimev1alpha1.WorkspaceStorageMode) {
	t.Helper()
	ci := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "agent-sandbox-system",
			Labels: map[string]string{grant.TemplateWorkspaceLabel: workspace, grant.TemplateUserLabel: userID}},
		Spec: runtimev1alpha1.CodeInterpreterSpec{Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{
			FromImage:        "docker.io/library/python:3.12",
			WorkspaceStorage: mode,
			Resources: corev1.ResourceRequirements{Limits: corev1.ResourceList{
				corev1.ResourceCPU: resource.MustParse("1"), corev1.ResourceMemory: resource.MustParse("1Gi"),
			}},
		}},
	}
	if err := cl.Create(context.Background(), ci); err != nil {
		t.Fatal(err)
	}
}

// mountsPolicy is samplePolicy with a quota of 16 sandboxes for u-2.
func mountsPolicy() grant.OwnerPolicy {
	policy := samplePolicy()
	policy.Owners["u-2"] = grant.OwnerQuota{MaxSandboxes: 16, MaxGPUs: 8, MaxSandboxSeconds: 3600}
	return policy
}

// TestCreateMounts checks the body field and the metadata key give the same
// mounts, an empty mode is read-only, a malformed list is 400 invalid_sandbox,
// and the limits on the number of mounts and on the length of a path.
func TestCreateMounts(t *testing.T) {
	want := []Mount{{Path: "/shared/models"}, {Path: "/shared/tickets/t-1", ReadWrite: true}}
	for _, body := range []CreateBody{
		{Mounts: []CreateMount{{Path: "/shared/models"}, {Path: "/shared/tickets/t-1", Mode: "rw"}}},
		{Mounts: []CreateMount{{Path: "/shared/models", Mode: "ro"}, {Path: "/shared/tickets/t-1", Mode: "rw"}}},
		{Metadata: map[string]string{mountsMetadata: "/shared/models,/shared/tickets/t-1:rw"}},
		{Metadata: map[string]string{mountsMetadata: "/shared/models:ro, /shared/tickets/t-1:rw"}},
	} {
		got, err := createMounts(body)
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("%+v: mounts = %+v, err = %v", body, got, err)
		}
		if formatMounts(got) != "/shared/models:ro,/shared/tickets/t-1:rw" {
			t.Fatalf("formatMounts = %q", formatMounts(got))
		}
	}
	if got, err := createMounts(CreateBody{Metadata: map[string]string{"other": "x"}}); err != nil || got != nil {
		t.Fatalf("no mounts = %+v, %v", got, err)
	}

	var many []CreateMount
	var manyPaths []string
	for _, name := range []string{"a", "b", "c", "d", "e", "f", "g", "h", "i"} {
		many = append(many, CreateMount{Path: "/shared/" + name})
		manyPaths = append(manyPaths, "/shared/"+name)
	}
	if len(many) != maxCreateMounts+1 || maxCreateMounts != 8 {
		t.Fatalf("maxCreateMounts = %d, the list has %d", maxCreateMounts, len(many))
	}
	// longest is a path of 4095 bytes, the most a mount path has, whose segments but the last
	// have maxMountSegmentBytes.
	longest := strings.Repeat("/"+strings.Repeat("a", maxMountSegmentBytes), 15) + "/" + strings.Repeat("a", maxMountSegmentBytes-1)
	if len(longest) != 4095 || maxMountPathBytes != 4095 {
		t.Fatalf("longest path has %d bytes, maxMountPathBytes = %d", len(longest), maxMountPathBytes)
	}
	for _, body := range []CreateBody{
		{Mounts: []CreateMount{{Path: "/shared/a"}}, Metadata: map[string]string{mountsMetadata: "/shared/b"}},
		{Mounts: []CreateMount{{Path: "shared/a"}}},
		{Mounts: []CreateMount{{Path: "/"}}},
		{Mounts: []CreateMount{{Path: ""}}},
		{Mounts: []CreateMount{{Path: "/shared/a/"}}},
		{Mounts: []CreateMount{{Path: "/shared/../etc"}}},
		{Mounts: []CreateMount{{Path: "/shared/./a"}}},
		{Mounts: []CreateMount{{Path: "/shared//a"}}},
		{Mounts: []CreateMount{{Path: "/shared/a b"}}},
		{Mounts: []CreateMount{{Path: "/shared/a:rw"}}},
		{Mounts: []CreateMount{{Path: "/shared/a", Mode: "RW"}}},
		{Mounts: []CreateMount{{Path: "/shared/a", Mode: "wo"}}},
		{Mounts: []CreateMount{{Path: "/shared/a"}, {Path: "/shared/a", Mode: "rw"}}},
		{Mounts: []CreateMount{{Path: "/shared/a"}, {Path: "/shared/a/b", Mode: "rw"}}},
		{Mounts: []CreateMount{{Path: "/shared/a/b", Mode: "rw"}, {Path: "/shared/a"}}},
		{Mounts: []CreateMount{{Path: "/shared/a"}, {Path: "/shared/a"}}},
		{Mounts: []CreateMount{{Path: "/shared/a"}, {Path: "/shared/a/b"}}},
		{Mounts: []CreateMount{{Path: "/shared/\u00e9"}}},
		{Mounts: []CreateMount{{Path: "/shared/a+b"}}},
		{Mounts: []CreateMount{{Path: "/shared/a@b"}}},
		{Mounts: []CreateMount{{Path: "/shared/a~"}}},
		{Mounts: []CreateMount{{Path: "/shared/a=b"}}},
		{Mounts: []CreateMount{{Path: "/shared/" + strings.Repeat("a", maxMountSegmentBytes+1)}}},
		{Mounts: []CreateMount{{Path: longest + "/b"}}},
		{Mounts: []CreateMount{{Path: longest + "a"}}},
		{Mounts: many},
		{Mounts: []CreateMount{{Path: "/shared/bin"}}},
		{Mounts: []CreateMount{{Path: "/shared/bin/tools", Mode: "rw"}}},
		{Mounts: []CreateMount{{Path: "/shared"}}},
		{Mounts: []CreateMount{{Path: "/etc"}}},
		{Mounts: []CreateMount{{Path: "/etc/ssl"}}},
		{Mounts: []CreateMount{{Path: "/var", Mode: "rw"}}},
		{Mounts: []CreateMount{{Path: "/var/lib/kubelet"}}},
		{Mounts: []CreateMount{{Path: "/root/x", Mode: "rw"}}},
		{Mounts: []CreateMount{{Path: "/app"}}},
		{Mounts: []CreateMount{{Path: "/app/work", Mode: "rw"}}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a,/tmp/t:rw"}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a:rw:ro"}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a,,/shared/b"}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a;/shared/b"}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a:"}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a,"}},
		{Metadata: map[string]string{mountsMetadata: " "}},
		{Metadata: map[string]string{mountsMetadata: ""}},
		{Mounts: CreateMounts{}, Metadata: map[string]string{mountsMetadata: "/shared/b"}},
		{Mounts: CreateMounts{}, Metadata: map[string]string{mountsMetadata: ""}},
		{Metadata: map[string]string{mountsMetadata: strings.Join(manyPaths, ",")}},
	} {
		_, err := createMounts(body)
		wantOp(t, err, http.StatusBadRequest, "invalid_sandbox")
	}
	// maxCreateMounts directories are mounted, in the body and in metadata, and
	// so is a path of maxMountPathBytes with segments of maxMountSegmentBytes.
	for _, c := range []struct {
		body CreateBody
		want int
	}{
		{CreateBody{Mounts: many[:maxCreateMounts]}, maxCreateMounts},
		{CreateBody{Metadata: map[string]string{mountsMetadata: strings.Join(manyPaths[:maxCreateMounts], ",")}}, maxCreateMounts},
		{CreateBody{Mounts: []CreateMount{{Path: longest, Mode: "rw"}}}, 1},
		{CreateBody{Mounts: CreateMounts{}}, 0},
	} {
		if got, err := createMounts(c.body); err != nil || len(got) != c.want {
			t.Fatalf("mounts at the limit = %d, want %d, err = %v", len(got), c.want, err)
		}
	}
	// An empty entry is named before the number of entries.
	_, err := createMounts(CreateBody{Metadata: map[string]string{mountsMetadata: strings.Join(manyPaths[:maxCreateMounts], ",") + ","}})
	if wantOp(t, err, http.StatusBadRequest, "invalid_sandbox"); !strings.Contains(err.Error(), "empty entry") {
		t.Fatalf("trailing comma: %v", err)
	}
	// A sibling of the runtime's directory is mounted, and so is a directory whose name starts
	// with a system directory's.
	for _, dir := range []string{"/shared/binaries", "/shared_nfs", "/etcd", "/variable/lib", "/application"} {
		if _, err := createMounts(CreateBody{Mounts: []CreateMount{{Path: dir}}}); err != nil {
			t.Fatalf("%s: %v", dir, err)
		}
	}
	// A sibling whose name starts with another path is not under it.
	if _, err := createMounts(CreateBody{Mounts: []CreateMount{{Path: "/shared/a"}, {Path: "/shared/a-b", Mode: "rw"}}}); err != nil {
		t.Fatalf("siblings: %v", err)
	}
	// The mounts are ordered by path, whatever the order of the request.
	for _, body := range []CreateBody{
		{Mounts: []CreateMount{{Path: "/shared/tickets/t-1", Mode: "rw"}, {Path: "/shared/models"}}},
		{Metadata: map[string]string{mountsMetadata: "/shared/tickets/t-1:rw,/shared/models"}},
	} {
		if got, err := createMounts(body); err != nil || !reflect.DeepEqual(got, want) {
			t.Fatalf("%+v: mounts = %+v, err = %v", body, got, err)
		}
	}
}

// TestPathsOverlap checks equal paths and a path under another overlap, the
// root contains every path, and siblings do not overlap.
func TestPathsOverlap(t *testing.T) {
	for _, c := range []struct {
		a, b string
		want bool
	}{
		{"/a", "/a", true},
		{"/a", "/a/b", true},
		{"/", "/a", true},
		{"/", "/a/b", true},
		{"/", "/", true},
		{"/a", "/b", false},
		{"/a", "/a-b", false},
		{"/a/b", "/a/c", false},
	} {
		if pathsOverlap(c.a, c.b) != c.want || pathsOverlap(c.b, c.a) != c.want {
			t.Fatalf("pathsOverlap(%q, %q) != %v", c.a, c.b, c.want)
		}
	}
}

// TestIdentityKeyCreateWithMounts checks that an identity key mounts
// directories on its user template with workspaceStorage off, that the mounts
// reach the runner and the recorded metadata, and that any other template, a
// malformed list and a replay with other mounts are refused.
func TestIdentityKeyCreateWithMounts(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
	plane, runner, cl := ownerPlane(t, ids, mountsPolicy())
	ctx := context.Background()
	putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	putStorageTemplate(t, cl, "on-tpl", "lab", "u-2", "")
	putStorageTemplate(t, cl, "ro-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageReadOnly)
	mounts := []CreateMount{{Path: "/shared/models"}, {Path: "/shared/tickets/t-1", Mode: "rw"}}

	for _, id := range []string{"on-tpl", "ro-tpl", "runner"} {
		_, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: id, Mounts: mounts, Metadata: map[string]string{workspaceMetadata: "lab"}})
		wantOp(t, err, http.StatusForbidden, "mounts_not_allowed")
	}
	_, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Mounts: []CreateMount{{Path: "/shared/../etc", Mode: "rw"}}})
	wantOp(t, err, http.StatusBadRequest, "invalid_sandbox")
	if len(runner.created) != 0 {
		t.Fatalf("refused creates started %d sandboxes", len(runner.created))
	}

	md := map[string]string{idempotencyMetadataKey: "m1"}
	first, status, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Mounts: mounts, Metadata: md})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("create with mounts: %d %v", status, err)
	}
	want := []Mount{{Path: "/shared/models"}, {Path: "/shared/tickets/t-1", ReadWrite: true}}
	if got := runner.created[len(runner.created)-1].Mounts; !reflect.DeepEqual(got, want) {
		t.Fatalf("runner mounts = %+v", got)
	}
	detail, err := plane.Get(ctx, "ak-bob", first.SandboxID)
	if err != nil || detail.Metadata[mountsMetadata] != "/shared/models:ro,/shared/tickets/t-1:rw" {
		t.Fatalf("recorded mounts = %q, err = %v", detail.Metadata[mountsMetadata], err)
	}

	again, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Mounts: mounts, Metadata: md})
	if err != nil || again.SandboxID != first.SandboxID {
		t.Fatalf("replay with the same mounts: id=%s err=%v", again.SandboxID, err)
	}
	reordered := []CreateMount{mounts[1], mounts[0]}
	again, _, err = plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Mounts: reordered, Metadata: md})
	if err != nil || again.SandboxID != first.SandboxID {
		t.Fatalf("replay with the same mounts in another order: id=%s err=%v", again.SandboxID, err)
	}
	for _, other := range []CreateBody{
		{TemplateID: "off-tpl", Metadata: md},
		{TemplateID: "off-tpl", Metadata: md, Mounts: []CreateMount{{Path: "/shared/models", Mode: "rw"}, {Path: "/shared/tickets/t-1", Mode: "rw"}}},
		{TemplateID: "off-tpl", Metadata: md, Mounts: mounts[:1]},
	} {
		if _, _, err := plane.Create(ctx, "ak-bob", other); !grant.IsReason(err, "idempotency_request_mismatch") {
			t.Fatalf("replay with other mounts %+v: err=%v", other.Mounts, err)
		}
	}

	viaMetadata := CreateBody{TemplateID: "off-tpl", Metadata: map[string]string{mountsMetadata: "/shared/models,/shared/tickets/t-1:rw"}}
	if _, _, err := plane.Create(ctx, "ak-bob", viaMetadata); err != nil {
		t.Fatalf("create with the metadata key: %v", err)
	}
	if got := runner.created[len(runner.created)-1].Mounts; !reflect.DeepEqual(got, want) {
		t.Fatalf("runner mounts from metadata = %+v", got)
	}

	// The metadata form is recorded as the body form is, and each replays the other.
	md2 := map[string]string{idempotencyMetadataKey: "m2", mountsMetadata: " /shared/tickets/t-1:rw , /shared/models "}
	second, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Metadata: md2})
	if err != nil {
		t.Fatalf("create with the metadata key and an idempotency key: %v", err)
	}
	detail, err = plane.Get(ctx, "ak-bob", second.SandboxID)
	if err != nil || detail.Metadata[mountsMetadata] != "/shared/models:ro,/shared/tickets/t-1:rw" {
		t.Fatalf("recorded mounts of the metadata form = %q, err = %v", detail.Metadata[mountsMetadata], err)
	}
	for _, same := range []CreateBody{
		{TemplateID: "off-tpl", Metadata: map[string]string{idempotencyMetadataKey: "m2", mountsMetadata: "/shared/models,/shared/tickets/t-1:rw"}},
		{TemplateID: "off-tpl", Metadata: map[string]string{idempotencyMetadataKey: "m2"}, Mounts: mounts},
	} {
		if again, _, err := plane.Create(ctx, "ak-bob", same); err != nil || again.SandboxID != second.SandboxID {
			t.Fatalf("replay of the metadata form with %+v: id=%s err=%v", same, again.SandboxID, err)
		}
	}
	again, _, err = plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Metadata: map[string]string{idempotencyMetadataKey: "m1", mountsMetadata: "/shared/tickets/t-1:rw,/shared/models"}})
	if err != nil || again.SandboxID != first.SandboxID {
		t.Fatalf("replay of the body form in the metadata form: id=%s err=%v", again.SandboxID, err)
	}
	for _, other := range []map[string]string{
		{idempotencyMetadataKey: "m2", mountsMetadata: "/shared/models:rw,/shared/tickets/t-1:rw"},
		{idempotencyMetadataKey: "m2", mountsMetadata: "/shared/models"},
		{idempotencyMetadataKey: "m2"},
	} {
		if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Metadata: other}); !grant.IsReason(err, "idempotency_request_mismatch") {
			t.Fatalf("replay of the metadata form with %v: err=%v", other, err)
		}
	}

	// A sandbox that ended reports no mounts.
	if err := plane.Kill(ctx, "ak-bob", first.SandboxID); err != nil {
		t.Fatal(err)
	}
	if ended, err := plane.Detail(ctx, "ak-bob", first.SandboxID); err != nil || ended.State != "ended" || ended.Metadata[mountsMetadata] != "" {
		t.Fatalf("ended sandbox: state=%s mounts=%q err=%v", ended.State, ended.Metadata[mountsMetadata], err)
	}
}

// TestCreateBodyMounts checks the mounts of a create body are an array of
// objects with the keys path and mode, each set once, and that any other
// form is 400 invalid_sandbox and starts nothing.
func TestCreateBodyMounts(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
	plane, runner, cl := ownerPlane(t, ids, mountsPolicy())
	putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	r := gin.New()
	NewHandler(plane).Mount(r)
	post := func(fields string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/sandboxes", strings.NewReader(`{"templateID":"off-tpl",`+fields+`}`))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer ak-bob")
		r.ServeHTTP(w, req)
		return w
	}
	for _, fields := range []string{
		`"mounts":[{"path":"/shared/a","mode":"ro","mode":"rw"}]`,
		`"mounts":[{"path":"/shared/a","mode":"ro","Mode":"rw"}]`,
		`"mounts":[{"path":"/shared/a","path":"/shared/b"}]`,
		`"mounts":[{"path":"/shared/a","readWrite":true}]`,
		`"mounts":[{"path":"/shared/a","mode":true}]`,
		`"mounts":[{"path":1}]`,
		`"mounts":[null]`,
		`"mounts":["/shared/a"]`,
		`"mounts":"/shared/a"`,
		`"mounts":{"path":"/shared/a"}`,
		`"mounts":[{"path":"/shared/a"}],"mounts":[{"path":"/shared/b","mode":"rw"}]`,
		`"mounts":[{"path":"/shared/a"}],"Mounts":[{"path":"/shared/b","mode":"rw"}]`,
		`"mounts":[],"mounts":[{"path":"/shared/b","mode":"rw"}]`,
		`"mounts":null,"MOUNTS":[{"path":"/shared/b","mode":"rw"}]`,
		`"mounts":[],"metadata":{"agent-sandbox.io/mounts":"/shared/b"}`,
		`"mounts":null,"metadata":{"agent-sandbox.io/mounts":"/shared/b"}`,
		`"metadata":{"agent-sandbox.io/mounts":""}`,
	} {
		w := post(fields)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"reason":"invalid_sandbox"`) || !strings.Contains(w.Body.String(), "mount") {
			t.Fatalf("%s: %d %s", fields, w.Code, w.Body.String())
		}
	}
	if len(runner.created) != 0 {
		t.Fatalf("refused bodies started %d sandboxes", len(runner.created))
	}
	for fields, want := range map[string][]Mount{
		`"mounts":null`: nil,
		`"mounts":[]`:   nil,
		`"mounts":[{"path":"/shared/a","mode":null}]`:                      {{Path: "/shared/a"}},
		`"mounts":[{"mode":"rw","path":"/shared/a"}]`:                      {{Path: "/shared/a", ReadWrite: true}},
		`"timeout":30,"mounts":[{"path":"/shared/a"}]`:                     {{Path: "/shared/a"}},
		`"mounts":[{"path":"/shared/b","mode":"rw"},{"path":"/shared/a"}]`: {{Path: "/shared/a"}, {Path: "/shared/b", ReadWrite: true}},
	} {
		w := post(fields)
		if w.Code != http.StatusCreated {
			t.Fatalf("%s: %d %s", fields, w.Code, w.Body.String())
		}
		if got := runner.created[len(runner.created)-1].Mounts; !reflect.DeepEqual(got, want) {
			t.Fatalf("%s: runner mounts = %+v", fields, got)
		}
	}
	if w := post(`"mounts":[{"path":"/shared/a"}`); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "request body is not valid JSON") {
		t.Fatalf("truncated body: %d %s", w.Code, w.Body.String())
	}
}

// TestMountsWithPrivileged checks a create with mounts that is privileged, or
// asks for Docker in Pod, reaches the runner with its mounts and that request.
func TestMountsWithPrivileged(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
	az := &privilegedAuthz{fakeAuthz: defaultAuthz(), everyone: true}
	plane, runner, cl := ownerPlaneOptions(t, ids, samplePolicy(), grant.Options{Authz: az, ReviewOwner: true})
	ctx := context.Background()
	putStorageTemplate(t, cl, "off-tpl", "lab", "u-2", runtimev1alpha1.WorkspaceStorageOff)
	want := []Mount{{Path: "/shared/models"}}

	if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", Privileged: true, Mounts: []CreateMount{{Path: "/shared/models"}}}); err != nil {
		t.Fatalf("privileged create with mounts: %v", err)
	}
	if got := runner.created[len(runner.created)-1]; !got.Privileged || !reflect.DeepEqual(got.Mounts, want) {
		t.Fatalf("privileged create: privileged=%v mounts=%+v", got.Privileged, got.Mounts)
	}
	if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "off-tpl", DockerInPod: true, Mounts: []CreateMount{{Path: "/shared/models"}}}); err != nil {
		t.Fatalf("Docker in Pod create with mounts: %v", err)
	}
	if got := runner.created[len(runner.created)-1]; !got.DockerInPod || !got.DockerDaemonAllowed || !reflect.DeepEqual(got.Mounts, want) {
		t.Fatalf("Docker in Pod create: docker=%v daemon=%v mounts=%+v", got.DockerInPod, got.DockerDaemonAllowed, got.Mounts)
	}
}

// TestMountsAgainstTheTemplate checks that a create with mounts is refused
// before it starts on a user template with hostPath volumes (403
// mounts_not_allowed), and for a mount, read-only or read-write, that overlaps
// a layer or a volume mount of its template (400 invalid_sandbox).
func TestMountsAgainstTheTemplate(t *testing.T) {
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-bob": {Subject: "u-2"}}}
	plane, runner, cl := ownerPlane(t, ids, samplePolicy())
	ctx := context.Background()
	put := func(name string, tmpl runtimev1alpha1.CodeInterpreterSandboxTemplate) {
		t.Helper()
		tmpl.WorkspaceStorage = runtimev1alpha1.WorkspaceStorageOff
		ci := &runtimev1alpha1.CodeInterpreter{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "agent-sandbox-system",
				Labels: map[string]string{grant.TemplateWorkspaceLabel: "lab", grant.TemplateUserLabel: "u-2"}},
			Spec: runtimev1alpha1.CodeInterpreterSpec{Template: &tmpl},
		}
		if err := cl.Create(ctx, ci); err != nil {
			t.Fatal(err)
		}
	}
	put("hostpath-tpl", runtimev1alpha1.CodeInterpreterSandboxTemplate{
		Volumes: []corev1.Volume{
			{Name: "cache", VolumeSource: corev1.VolumeSource{HostPath: &corev1.HostPathVolumeSource{Path: "/shared/team/cache"}}},
			{Name: "scratch", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}},
		},
		VolumeMounts: []runtimev1alpha1.CodeInterpreterVolumeMount{{Name: "cache", MountPath: "/shared/team/cache"}},
	})
	put("layer-tpl", runtimev1alpha1.CodeInterpreterSandboxTemplate{
		Volumes: []corev1.Volume{{Name: "scratch", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}},
		VolumeMounts: []runtimev1alpha1.CodeInterpreterVolumeMount{
			{Name: "scratch", MountPath: "/data/scratch"},
			{Name: "scratch", MountPath: "/data/cache/"},
			{Name: "scratch", MountPath: "data/relative"},
		},
		Layers: []runtimev1alpha1.SandboxLayer{{Image: "example@sha256:" + strings.Repeat("0", 64), From: "/opt/tools", Mount: "/data/tools"}},
	})

	_, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "hostpath-tpl", Mounts: []CreateMount{{Path: "/shared/models"}}})
	wantOp(t, err, http.StatusForbidden, "mounts_not_allowed")
	for _, dir := range []string{"/data/tools", "/data/tools/bin", "/data", "/data/scratch", "/data/cache", "/data/relative", "/data/relative/x"} {
		for _, mode := range []string{"rw", "ro"} {
			_, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "layer-tpl", Mounts: []CreateMount{{Path: dir, Mode: mode}}})
			wantOp(t, err, http.StatusBadRequest, "invalid_sandbox")
		}
	}
	if len(runner.created) != 0 {
		t.Fatalf("refused creates started %d sandboxes", len(runner.created))
	}
	if _, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "layer-tpl", Mounts: []CreateMount{{Path: "/data/tools-2"}}}); err != nil {
		t.Fatalf("a mount beside the template's: %v", err)
	}
}

// TestGrantKeyCreateWithMounts checks a grant key may not request mounts.
func TestGrantKeyCreateWithMounts(t *testing.T) {
	svc, runner, keys, _ := testPlaneWithClient(t, 600, []int32{1}, 4, `{}`, []string{"pool-gpu-2"})
	for _, body := range []CreateBody{
		{TemplateID: "ar-01ja-runner-g1", Mounts: []CreateMount{{Path: "/shared/a", Mode: "rw"}}},
		{TemplateID: "ar-01ja-runner-g1", Metadata: map[string]string{mountsMetadata: "/shared/a"}},
	} {
		_, _, err := svc.Create(context.Background(), keys["measurement"], body)
		wantOp(t, err, http.StatusForbidden, "mounts_not_allowed")
	}
	if len(runner.created) != 0 {
		t.Fatalf("grant key started %d sandboxes with mounts", len(runner.created))
	}
}
