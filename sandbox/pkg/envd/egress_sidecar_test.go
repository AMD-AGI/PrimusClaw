// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
)

// egressSigner signs Router tokens for the Pod session "session-a".
type egressSigner struct {
	t   *testing.T
	key *rsa.PrivateKey
}

// newEgressSigner writes the Pod session identity and returns a signer.
func newEgressSigner(t *testing.T) *egressSigner {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	sessionFile := filepath.Join(t.TempDir(), "session-id")
	if err := os.WriteFile(sessionFile, []byte("session-a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(SessionIDFileEnvVar, sessionFile)
	return &egressSigner{t: t, key: key}
}

// sign returns a token for session carrying the egress policy p, signed by key.
func (s *egressSigner) sign(key *rsa.PrivateKey, session string, p e2b.EgressPolicy) string {
	s.t.Helper()
	claims := jwt.MapClaims{
		"iss": jwtIssuer, "aud": jwtAudience, "session_id": session,
		"iat": time.Now().Unix(), "exp": time.Now().Add(time.Minute).Unix(),
		"egress": p.Mode, "egress_hosts": p.Hosts, "egress_version": p.Version,
	}
	token, err := jwt.NewWithClaims(jwt.SigningMethodRS256, claims).SignedString(key)
	if err != nil {
		s.t.Fatal(err)
	}
	return token
}

// TestEgressSidecarAppliesOnlyVerifiedTokens checks the sidecar applies a
// policy only from a Router token for this Pod, and only a newer version.
func TestEgressSidecarAppliesOnlyVerifiedTokens(t *testing.T) {
	signer := newEgressSigner(t)
	other, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rules := &fakeCommander{}
	srv := httptest.NewServer((&egressSidecar{
		auth: &authManager{publicKey: &signer.key.PublicKey},
		sw:   newEgressSwitch(rules),
	}).handler())
	defer srv.Close()

	apply := func(token string) (int, egressStatus) {
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/apply", nil)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var st egressStatus
		_ = json.NewDecoder(resp.Body).Decode(&st)
		return resp.StatusCode, st
	}
	restrict := llmOnly(2)
	for name, tc := range map[string]struct {
		token string
		want  int
	}{
		"no token":      {"", http.StatusUnauthorized},
		"forged":        {signer.sign(other, "session-a", restrict), http.StatusUnauthorized},
		"other sandbox": {signer.sign(signer.key, "session-b", restrict), http.StatusForbidden},
	} {
		if code, _ := apply(tc.token); code != tc.want {
			t.Fatalf("%s: status=%d want %d", name, code, tc.want)
		}
	}
	if len(rules.ops) != 0 {
		t.Fatalf("rules changed by an unverified token: %v", rules.ops)
	}

	if code, st := apply(signer.sign(signer.key, "session-a", restrict)); code != http.StatusOK || st != (egressStatus{Supported: true, Mode: e2b.EgressLLMOnly, Version: 2}) {
		t.Fatalf("status=%d state=%+v", code, st)
	}
	stale := e2b.EgressPolicy{Mode: e2b.EgressDefault, Version: 1}
	if code, st := apply(signer.sign(signer.key, "session-a", stale)); code != http.StatusOK || st.Mode != e2b.EgressLLMOnly {
		t.Fatalf("stale token: status=%d state=%+v", code, st)
	}
	rules.fail = errors.New("xtables lock")
	if code, _ := apply(signer.sign(signer.key, "session-a", e2b.EgressPolicy{Mode: e2b.EgressDefault, Version: 3})); code != http.StatusServiceUnavailable {
		t.Fatalf("failing rules: status=%d", code)
	}
	if !reflect.DeepEqual(rules.ops, []string{egressOpRestrict, egressOpOpen}) || !reflect.DeepEqual(rules.hosts, restrict.Hosts) {
		t.Fatalf("ops=%v hosts=%v", rules.ops, rules.hosts)
	}
}

// TestEgressSidecarClientForwardsNewerVersions checks envd forwards a newer
// version, forwards the applied version again only after egressReapplyAfter,
// and keeps its state when the sidecar fails.
func TestEgressSidecarClientForwardsNewerVersions(t *testing.T) {
	var calls atomic.Int32
	var fail atomic.Bool
	var applied atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apply" {
			calls.Add(1)
			if fail.Load() {
				http.Error(w, `{"error":"egress policy could not be applied"}`, http.StatusServiceUnavailable)
				return
			}
			if !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer tok-") {
				t.Errorf("authorization=%q", r.Header.Get("Authorization"))
			}
			applied.Store(int64(len(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer tok-"))))
		}
		_ = json.NewEncoder(w).Encode(egressStatus{Supported: true, Mode: e2b.EgressLLMOnly, Version: applied.Load()})
	}))
	defer srv.Close()

	now := time.Unix(1000, 0)
	c := newEgressSidecarClient(strings.TrimPrefix(srv.URL, "http://"))
	c.now = func() time.Time { return now }
	apply := func(version int64) error {
		return c.applyToken(e2b.EgressPolicy{Mode: e2b.EgressLLMOnly, Version: version}, "tok-"+strings.Repeat("x", int(version)))
	}

	for _, step := range []struct {
		version int64
		advance time.Duration
		calls   int32
	}{
		{version: 0, calls: 0},
		{version: 2, calls: 1},
		{version: 2, advance: time.Second, calls: 1},
		{version: 1, calls: 1},
		{version: 2, advance: egressReapplyAfter, calls: 2},
		{version: 3, calls: 3},
	} {
		now = now.Add(step.advance)
		if err := apply(step.version); err != nil {
			t.Fatal(err)
		}
		if got := calls.Load(); got != step.calls {
			t.Fatalf("version %d: calls=%d want %d", step.version, got, step.calls)
		}
	}

	fail.Store(true)
	if err := apply(4); err == nil {
		t.Fatal("sidecar failure not reported")
	}
	if err := apply(4); err == nil || calls.Load() != 5 {
		t.Fatalf("failed version not retried: calls=%d err=%v", calls.Load(), err)
	}
	if st, err := c.report(); err != nil || st.Version != 3 {
		t.Fatalf("report=%+v err=%v", st, err)
	}
}

// TestEgressMiddlewareRefusesWhenSidecarFails checks envd refuses a request
// whose policy the sidecar cannot apply, and /egress reports a sidecar it
// cannot reach as unavailable.
func TestEgressMiddlewareRefusesWhenSidecarFails(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "down", http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	s := &Server{egress: newEgressSidecarClient(strings.TrimPrefix(srv.URL, "http://"))}
	handler := s.egressMiddleware(http.HandlerFunc(s.handleEgress))

	req := httptest.NewRequest(http.MethodGet, "/egress", nil)
	req = req.WithContext(e2b.WithRequestPolicy(req.Context(), e2b.RequestPolicy{Egress: llmOnly(1)}))
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status=%d", w.Code)
	}
	w = httptest.NewRecorder()
	handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/egress", nil))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("unreachable state: status=%d", w.Code)
	}
}
