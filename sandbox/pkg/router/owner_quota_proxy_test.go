// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestProxyToWMPreservesEscapedUserID verifies that encoded characters in a
// quota owner userId (such as %3F) are forwarded as part of the path rather
// than being decoded into a query string.
func TestProxyToWMPreservesEscapedUserID(t *testing.T) {
	var gotEscapedPath, gotRawQuery string
	wm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotEscapedPath = r.URL.EscapedPath()
		gotRawQuery = r.URL.RawQuery
		w.WriteHeader(http.StatusOK)
	}))
	defer wm.Close()

	srv := &Server{cfg: Config{WorkloadManagerURL: wm.URL}}
	srv.setupRoutes()

	req := httptest.NewRequest(
		http.MethodPut,
		"/v1/admin/owner-policy/owners/alice%3Fworkspace%3Dws?workspace=real",
		strings.NewReader(`{"maxSandboxes":2}`),
	)
	rec := httptest.NewRecorder()
	srv.engine.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	wantPath := "/v1/admin/owner-policy/owners/alice%3Fworkspace%3Dws"
	if gotEscapedPath != wantPath {
		t.Fatalf("upstream EscapedPath = %q, want %q", gotEscapedPath, wantPath)
	}
	if gotRawQuery != "workspace=real" {
		t.Fatalf("upstream RawQuery = %q, want %q", gotRawQuery, "workspace=real")
	}
}
