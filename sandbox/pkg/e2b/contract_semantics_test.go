// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

// wantOp fails unless err is a grant operation error with status and reason.
func wantOp(t *testing.T, err error, status int, reason string) {
	t.Helper()
	var oe *grant.OpError
	if !errors.As(err, &oe) || oe.Status != status || oe.Reason != reason {
		t.Fatalf("err = %v, want %d %s", err, status, reason)
	}
	if !strings.HasPrefix(err.Error(), reason) {
		t.Fatalf("message %q does not start with %s", err.Error(), reason)
	}
}

// A create that writes a key only the platform writes is refused and creates nothing.
func TestCreateWithPlatformMetadataKeyIsRefused(t *testing.T) {
	for name := range reservedMetadataKeys {
		t.Run(name, func(t *testing.T) {
			svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
			_, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{
				TemplateID: "runner",
				Metadata:   map[string]string{metadataPrefix + name: "forged", "team": "a"},
			})
			wantOp(t, err, http.StatusForbidden, "metadata_reserved")
			if len(runner.created) != 0 {
				t.Fatalf("created=%d", len(runner.created))
			}
		})
	}
}

// A platform key name without the agent-sandbox.io/ prefix is an ordinary caller key.
func TestUnprefixedPlatformKeyNameIsCallerMetadata(t *testing.T) {
	svc, _, keys := testPlane(t, 600, []int32{1}, 1)
	resp, status, err := svc.Create(context.Background(), keys["measurement"], CreateBody{
		TemplateID: "runner",
		Metadata:   map[string]string{"node-name": "mine", "signing-public-key": "mine"},
	})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("status=%d err=%v", status, err)
	}
	got, err := svc.Get(context.Background(), keys["measurement"], resp.SandboxID)
	if err != nil || got.Metadata["node-name"] != "mine" || got.Metadata["signing-public-key"] != "mine" {
		t.Fatalf("metadata=%v err=%v", got.Metadata, err)
	}
}

// A grant key may only use the templates of its grant: a create of a name the
// grant does not hold is 403 template_not_allowed and creates nothing.
func TestGrantKeyCreateOfUnknownTemplateIsNotAllowed(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
	_, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "no-such-template"})
	wantOp(t, err, http.StatusForbidden, "template_not_allowed")
	if len(runner.created) != 0 {
		t.Fatalf("created=%d", len(runner.created))
	}
}

// A template the grant holds for another role is 403 template_not_allowed;
// resolving a name the grant does not hold at all is template_not_found.
func TestTemplateOfAnotherRoleIsNotAllowed(t *testing.T) {
	snap := grant.Snapshot{
		AppRunID: "ar-01ja",
		Roles: map[string]runtimev1alpha1.GrantRole{
			"measurement": {Templates: []string{"ar-01ja-sealed-g1"}},
			"dev":         {Templates: []string{"ar-01ja-dev"}},
		},
		Templates: []runtimev1alpha1.GrantTemplate{
			{Name: "sealed", PerGPUCount: []int32{1}, Spec: `{"sealed":true}`},
			{Name: "dev", Spec: `{}`},
		},
	}
	for _, requested := range []string{"sealed", "ar-01ja-sealed-g1"} {
		_, err := resolveTemplate(snap, "dev", requested)
		wantOp(t, err, http.StatusForbidden, "template_not_allowed")
	}
	if _, err := resolveTemplate(snap, "dev", "missing"); !grant.IsReason(err, "template_not_found") {
		t.Fatalf("missing template err=%v", err)
	}
	if got, err := resolveTemplate(snap, "dev", "dev"); err != nil || got.ID != "ar-01ja-dev" {
		t.Fatalf("own template=%+v err=%v", got, err)
	}
}

// The SSH private key of a cluster sandbox is in the create and replay bodies
// only: never in get, detail, list or connect, and never in the process log.
func TestSSHPrivateKeyOnlyInCreateAndReplay(t *testing.T) {
	var logs bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	defer slog.SetDefault(prev)

	svc, _, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, clusterSpec)
	key := keys["measurement"]
	gin.SetMode(gin.TestMode)
	r := gin.New()
	NewHandler(svc).Mount(r)
	call := func(method, path, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("X-API-Key", key)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		r.ServeHTTP(w, req)
		return w
	}
	create := `{"templateID":"ar-01ja-runner-g1","metadata":{"agent-sandbox.io/idempotency-key":"k1"}}`
	first := call(http.MethodPost, "/sandboxes", create)
	var created SandboxResponse
	if err := json.Unmarshal(first.Body.Bytes(), &created); err != nil || first.Code != http.StatusCreated {
		t.Fatalf("create %d %s", first.Code, first.Body.String())
	}
	if !strings.Contains(created.SSHPrivateKey, "PRIVATE KEY") {
		t.Fatal("create response has no ssh private key")
	}
	if replay := call(http.MethodPost, "/sandboxes", create); !strings.Contains(replay.Body.String(), "PRIVATE KEY") {
		t.Fatalf("replay %d has no ssh private key", replay.Code)
	}
	id := created.SandboxID
	for _, c := range []struct{ method, path, body string }{
		{http.MethodGet, "/sandboxes/" + id, ""},
		{http.MethodGet, "/v2/sandboxes/" + id, ""},
		{http.MethodGet, "/sandboxes", ""},
		{http.MethodGet, "/ext/v1/sandboxes/" + id, ""},
		{http.MethodGet, "/ext/v1/sandboxes", ""},
		{http.MethodPost, "/sandboxes/" + id + "/connect", `{"timeout":60}`},
		{http.MethodPost, "/sandboxes", `{"templateID":"ar-01ja-runner-g1","metadata":{"agent-sandbox.io/idempotency-key":"k1","agent-sandbox.io/node-name":"x"}}`},
	} {
		w := call(c.method, c.path, c.body)
		if strings.Contains(w.Body.String(), "PRIVATE KEY") || strings.Contains(w.Body.String(), "sshPrivateKey") {
			t.Fatalf("%s %s %d carries the ssh key: %s", c.method, c.path, w.Code, w.Body.String())
		}
	}
	if strings.Contains(logs.String(), "PRIVATE KEY") {
		t.Fatalf("process log carries the ssh key")
	}
}
