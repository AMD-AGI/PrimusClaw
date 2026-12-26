// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

const (
	quotaOwnersPath  = "/v1/admin/owner-policy/owners"
	quotaDefaultPath = "/v1/admin/owner-policy/default"
)

func TestOwnerQuotaAPIOnlySystemAdmin(t *testing.T) {
	t.Parallel()
	s := newOwnerPolicyServer(t, true)
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, quotaOwnersPath + "/u1", ""},
		{http.MethodPut, quotaOwnersPath + "/u1", `{"maxGpus":1}`},
		{http.MethodDelete, quotaOwnersPath + "/u1", ""},
		{http.MethodGet, quotaDefaultPath, ""},
		{http.MethodPut, quotaDefaultPath, `{"maxGpus":1}`},
	} {
		for token, want := range map[string]int{"": http.StatusUnauthorized, "user": http.StatusForbidden, "readonly": http.StatusForbidden} {
			if w := serveOwnerPolicy(s, tc.method, tc.path, token, tc.body, nil); w.Code != want {
				t.Fatalf("%s %s as %q = %d, want %d: %s", tc.method, tc.path, token, w.Code, want, w.Body.String())
			}
		}
	}
}

func TestOwnerQuotaAPILifecycle(t *testing.T) {
	t.Parallel()
	s := newOwnerPolicyServer(t, true)
	for _, tc := range []struct {
		method, path, body string
		want               int
		contains           string
	}{
		{http.MethodDelete, quotaOwnersPath + "/u1", "", http.StatusNotFound, "quota_not_found"},
		{http.MethodGet, quotaOwnersPath + "/u1", "", http.StatusOK, `"quota":null`},
		{http.MethodPut, quotaOwnersPath + "/u1", `{"maxGpus":16}`, http.StatusOK, `"quota":{"maxGpus":16}`},
		{http.MethodPut, quotaOwnersPath + "/u1?workspace=ws", `{"maxGpus":64}`, http.StatusOK, `"workspace":"ws"`},
		{http.MethodGet, quotaOwnersPath + "/u1?workspace=ws", "", http.StatusOK, `"quota":{"maxGpus":64}`},
		{http.MethodPut, quotaDefaultPath, `{"maxSandboxes":3}`, http.StatusOK, `"maxSandboxes":3`},
		{http.MethodGet, quotaDefaultPath, "", http.StatusOK, `"quota":{"maxSandboxes":3}`},
		{http.MethodDelete, quotaOwnersPath + "/u1", "", http.StatusNoContent, ""},
		{http.MethodGet, quotaOwnersPath + "/u1", "", http.StatusOK, `"quota":null`},
		{http.MethodPut, quotaOwnersPath + "/u1", `{"maxGpu":16}`, http.StatusBadRequest, "invalid_quota"},
		{http.MethodPut, quotaOwnersPath + "/u1", `{}`, http.StatusBadRequest, "invalid_quota"},
		{http.MethodPut, quotaOwnersPath + "/u1", `{"maxGpus":-2}`, http.StatusBadRequest, "invalid_quota"},
		{http.MethodPut, quotaOwnersPath + "/u1", `nope`, http.StatusBadRequest, "invalid_quota"},
	} {
		w := serveOwnerPolicy(s, tc.method, tc.path, "admin", tc.body, nil)
		if w.Code != tc.want || !strings.Contains(w.Body.String(), tc.contains) {
			t.Fatalf("%s %s %s = %d %s, want %d with %s", tc.method, tc.path, tc.body, w.Code, w.Body.String(), tc.want, tc.contains)
		}
	}
	w := serveOwnerPolicy(s, http.MethodGet, quotaOwnersPath+"/u1?workspace=ws", "admin", "", nil)
	var got struct {
		Effective struct {
			User struct {
				MaxSandboxes int32 `json:"maxSandboxes"`
				MaxGPUs      int32 `json:"maxGpus"`
			} `json:"user"`
		} `json:"effective"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Effective.User.MaxSandboxes != 3 || got.Effective.User.MaxGPUs != 64 {
		t.Fatalf("effective = %+v, want 3 sandboxes and 64 gpus", got.Effective.User)
	}
}

// A user id with an encoded slash or question mark names one user.
func TestOwnerQuotaAPIEncodedUserID(t *testing.T) {
	t.Parallel()
	s := newOwnerPolicyServer(t, true)
	for path, want := range map[string]string{"/alice%2Fteam": "alice/team", "/alice%3Fworkspace%3Dws": "alice?workspace=ws", "/a%252Fb": "a%2Fb"} {
		w := serveOwnerPolicy(s, http.MethodPut, quotaOwnersPath+path, "admin", `{"maxGpus":5}`, nil)
		var got struct {
			UserID    string `json:"userId"`
			Workspace string `json:"workspace"`
		}
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.UserID != want || got.Workspace != "" {
			t.Fatalf("PUT %s = %d %s, want user %q", path, w.Code, w.Body.String(), want)
		}
	}
	if w := serveOwnerPolicy(s, http.MethodGet, quotaOwnersPath+"/", "admin", "", nil); w.Code != http.StatusBadRequest {
		t.Fatalf("GET without a user = %d, want 400", w.Code)
	}
}
