// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package identity

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"testing"
)

// TestIntrospectScopedKeys checks that introspection asks for scoped keys and
// that an API key limited to scopes is active here only with the sandbox scope.
func TestIntrospectScopedKeys(t *testing.T) {
	answers := map[string]map[string]any{
		"ak-sandbox": {"active": true, "sub": "u-1", "token_type": "api_key", "scope": "sandbox.api"},
		"ak-both":    {"active": true, "sub": "u-1", "token_type": "api_key", "scope": "safe.read sandbox.api"},
		"ak-safe":    {"active": true, "sub": "u-1", "token_type": "api_key", "scope": "safe.api"},
		"ak-plain":   {"active": true, "sub": "u-1", "token_type": "api_key"},
		"jwt-user":   {"active": true, "sub": "u-1", "token_type": "access_token", "aud": "agent-sandbox", "scope": "safe.api"},
	}
	var mu sync.Mutex
	asked := map[string]string{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		token := r.PostForm.Get("token")
		mu.Lock()
		asked[token] = r.PostForm.Get("scoped_keys")
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(answers[token])
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "svc-1", testSecret, "")
	tests := []struct {
		key    string
		scopes []string
		err    error
	}{
		{key: "ak-sandbox", scopes: []string{"sandbox.api"}},
		{key: "ak-both", scopes: []string{"safe.read", "sandbox.api"}},
		{key: "ak-safe", err: ErrInactive},
		{key: "ak-plain"},
		{key: "jwt-user", scopes: []string{"safe.api"}},
	}
	for _, tc := range tests {
		tok, err := c.Introspect(context.Background(), tc.key)
		if !errors.Is(err, tc.err) {
			t.Fatalf("%s: err = %v, want %v", tc.key, err, tc.err)
		}
		if tc.err == nil && (tok.Subject != "u-1" || !reflect.DeepEqual(append([]string(nil), tok.Scopes...), tc.scopes)) {
			t.Fatalf("%s: token = %+v, want scopes %v", tc.key, tok, tc.scopes)
		}
		if asked[tc.key] != "true" {
			t.Fatalf("%s: scoped_keys = %q, want true", tc.key, asked[tc.key])
		}
	}
}

// TestAttestAsksForScopedKeys checks that the assertion exchange asks for scoped keys.
func TestAttestAsksForScopedKeys(t *testing.T) {
	var scoped string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		scoped = r.PostForm.Get("scoped_keys")
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "eyJ.signed", "issued_token_type": tokenTypeJWT})
	}))
	defer srv.Close()
	if _, err := NewAttester(srv.URL, "svc-1", "secret", "a", "d").Attest(context.Background(), "ak-caller", "lab", "Sandbox", "sbx-1", 0); err != nil {
		t.Fatal(err)
	}
	if scoped != "true" {
		t.Fatalf("scoped_keys = %q, want true", scoped)
	}
}
