// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// fakeSwitcher records egress switches and answers with a fixed error.
type fakeSwitcher struct {
	sets []string
	err  error
}

func (f *fakeSwitcher) QueryEgress(_ context.Context, id string) (EgressState, error) {
	return EgressState{Policy: EgressDefault, Version: 1, Supported: true}, f.err
}

func (f *fakeSwitcher) SetEgress(_ context.Context, id, mode string) (EgressState, error) {
	f.sets = append(f.sets, id+"="+mode)
	return EgressState{Policy: mode, Version: 2, Supported: true}, f.err
}

// networkRig serves the E2B routes with one running sandbox owned by the
// measurement role.
func networkRig(t *testing.T, sw EgressSwitcher) (do func(method, key, body string) *httptest.ResponseRecorder, keys map[string]string, sandboxID string) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	svc, _, keys := testPlane(t, 600, []int32{1}, 2)
	svc.egress = sw
	r := gin.New()
	NewHandler(svc).Mount(r)
	send := func(method, path, key, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-API-KEY", key)
		r.ServeHTTP(w, req)
		return w
	}
	w := send(http.MethodPost, "/v2/sandboxes", keys["measurement"], `{"templateID":"ar-01ja-runner-g1","timeout":30}`)
	var created struct {
		SandboxID string `json:"sandboxID"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil || created.SandboxID == "" {
		t.Fatalf("create=%d %s", w.Code, w.Body.String())
	}
	return func(method, key, body string) *httptest.ResponseRecorder {
		return send(method, "/ext/v1/sandboxes/"+created.SandboxID+"/network", key, body)
	}, keys, created.SandboxID
}

// TestNetworkSwitchIsLimitedToTheOwningRole checks the owning role reads and
// switches egress, and another role of the grant cannot see the sandbox.
func TestNetworkSwitchIsLimitedToTheOwningRole(t *testing.T) {
	sw := &fakeSwitcher{}
	do, keys, id := networkRig(t, sw)

	if w := do(http.MethodGet, keys["measurement"], ""); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"policy":"default"`) {
		t.Fatalf("get=%d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPut, keys["measurement"], `{"policy":"llm-only"}`); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"policy":"llm-only"`) {
		t.Fatalf("put=%d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPut, keys["dev"], `{"policy":"default"}`); w.Code != http.StatusNotFound {
		t.Fatalf("other role put=%d %s", w.Code, w.Body.String())
	}
	if w := do(http.MethodPut, keys["measurement"], `{"policy":"open-all"}`); w.Code != http.StatusBadRequest {
		t.Fatalf("bad policy=%d %s", w.Code, w.Body.String())
	}
	if len(sw.sets) != 1 || sw.sets[0] != id+"=llm-only" {
		t.Fatalf("sets=%v", sw.sets)
	}
}

// TestNetworkSwitchErrors checks an unsupported sandbox is 409, an
// unconfirmed switch is 503, and a plane without a switcher is 501.
func TestNetworkSwitchErrors(t *testing.T) {
	for _, tc := range []struct {
		sw   EgressSwitcher
		want int
	}{
		{&fakeSwitcher{err: ErrEgressUnsupported}, http.StatusConflict},
		{&fakeSwitcher{err: ErrEgressUnavailable}, http.StatusServiceUnavailable},
		{nil, http.StatusNotImplemented},
	} {
		do, keys, _ := networkRig(t, tc.sw)
		if w := do(http.MethodPut, keys["measurement"], `{"policy":"llm-only"}`); w.Code != tc.want {
			t.Errorf("switcher %T: status=%d want %d %s", tc.sw, w.Code, tc.want, w.Body.String())
		}
	}
}
