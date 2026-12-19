// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"net/http"
	"reflect"
	"testing"

	corev1 "k8s.io/api/core/v1"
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
		Spec: runtimev1alpha1.CodeInterpreterSpec{Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{WorkspaceStorage: mode}},
	}
	if err := cl.Create(context.Background(), ci); err != nil {
		t.Fatal(err)
	}
}

// TestCreateMounts checks the body field and the metadata key give the same
// mounts, an empty mode is read-only, and a malformed list is 400 invalid_sandbox.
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
	for _, name := range []string{"a", "b", "c", "d", "e", "f", "g", "h", "i"} {
		many = append(many, CreateMount{Path: "/shared/" + name})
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
		{Mounts: many},
		{Mounts: []CreateMount{{Path: "/shared/bin"}}},
		{Mounts: []CreateMount{{Path: "/shared/bin/tools", Mode: "rw"}}},
		{Mounts: []CreateMount{{Path: "/shared"}}},
		{Mounts: []CreateMount{{Path: "/etc"}}},
		{Mounts: []CreateMount{{Path: "/etc/ssl"}}},
		{Mounts: []CreateMount{{Path: "/var", Mode: "rw"}}},
		{Mounts: []CreateMount{{Path: "/var/lib/kubelet"}}},
		{Mounts: []CreateMount{{Path: "/root/x", Mode: "rw"}}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a,/tmp/t:rw"}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a:rw:ro"}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a,,/shared/b"}},
		{Metadata: map[string]string{mountsMetadata: "/shared/a;/shared/b"}},
	} {
		_, err := createMounts(body)
		wantOp(t, err, http.StatusBadRequest, "invalid_sandbox")
	}
	// A sibling of the runtime's directory is mounted, and so is a directory whose name starts
	// with a system directory's.
	for _, dir := range []string{"/shared/binaries", "/shared_nfs", "/etcd", "/variable/lib"} {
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
	plane, runner, cl := ownerPlane(t, ids, samplePolicy())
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
}

// TestMountsAgainstTheTemplate checks that a create with mounts is refused
// before it starts on a user template with hostPath volumes (403
// mounts_not_allowed), and for a mount that overlaps a layer or a volume mount
// of its template (400 invalid_sandbox).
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
		Volumes: []corev1.Volume{{Name: "cache", VolumeSource: corev1.VolumeSource{
			HostPath: &corev1.HostPathVolumeSource{Path: "/shared/team/cache"}}}},
		VolumeMounts: []runtimev1alpha1.CodeInterpreterVolumeMount{{Name: "cache", MountPath: "/shared/team/cache"}},
	})
	put("layer-tpl", runtimev1alpha1.CodeInterpreterSandboxTemplate{
		Volumes:      []corev1.Volume{{Name: "scratch", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}},
		VolumeMounts: []runtimev1alpha1.CodeInterpreterVolumeMount{{Name: "scratch", MountPath: "/data/scratch"}},
		Layers:       []runtimev1alpha1.SandboxLayer{{Image: "example@sha256:0", From: "/opt/tools", Mount: "/data/tools"}},
	})

	_, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "hostpath-tpl", Mounts: []CreateMount{{Path: "/shared/models"}}})
	wantOp(t, err, http.StatusForbidden, "mounts_not_allowed")
	for _, dir := range []string{"/data/tools", "/data/tools/bin", "/data", "/data/scratch"} {
		_, _, err := plane.Create(ctx, "ak-bob", CreateBody{TemplateID: "layer-tpl", Mounts: []CreateMount{{Path: dir, Mode: "rw"}}})
		wantOp(t, err, http.StatusBadRequest, "invalid_sandbox")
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
