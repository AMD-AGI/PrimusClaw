// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestProxyToWMPreservesEscapedUserID verifies that the user id of a quota
// route reaches the Workload Manager as one encoded path segment.
func TestProxyToWMPreservesEscapedUserID(t *testing.T) {
	var gotPath, gotQuery string
	wm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotQuery = r.URL.EscapedPath(), r.URL.RawQuery
		w.WriteHeader(http.StatusOK)
	}))
	defer wm.Close()

	srv := &Server{cfg: Config{WorkloadManagerURL: wm.URL}}
	srv.setupRoutes()

	for _, id := range []string{"alice", "alice%3Fworkspace%3Dws", "alice%2Fteam"} {
		path := "/v1/admin/owner-policy/owners/" + id
		req := httptest.NewRequest(http.MethodPut, path+"?workspace=real", strings.NewReader(`{"maxSandboxes":2}`))
		rec := httptest.NewRecorder()
		srv.engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || gotPath != path || gotQuery != "workspace=real" {
			t.Fatalf("PUT %s = %d, upstream %q ? %q", path, rec.Code, gotPath, gotQuery)
		}
	}
}
