// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

const forwardSession = "claw-brain-1"

// forwardPair is a managing Router in front of one cluster Router and its sandbox.
type forwardPair struct {
	front      *httptest.Server
	cluster    *httptest.Server
	exec       *Server
	global     *Server
	envdHits   *atomic.Int32
	envdPath   *atomic.Value
	envdAPIKey *atomic.Value
	execIDHit  *atomic.Int32
	clusterHit *atomic.Int32
}

// newForwardPair builds a global Router that locates forwardSession on cluster cluster-a
// and a cluster-a Router in upstream-only mode that serves it.
func newForwardPair(t *testing.T, caller string) *forwardPair {
	t.Helper()
	return newForwardPairFor(t, caller, forwardSession)
}

// newForwardPairFor is newForwardPair for the sandbox session.
func newForwardPairFor(t *testing.T, caller, session string) *forwardPair {
	t.Helper()
	gin.SetMode(gin.TestMode)
	p := &forwardPair{envdHits: &atomic.Int32{}, envdPath: &atomic.Value{}, envdAPIKey: &atomic.Value{}, execIDHit: &atomic.Int32{}, clusterHit: &atomic.Int32{}}

	envd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.envdHits.Add(1)
		p.envdPath.Store(r.URL.Path)
		p.envdAPIKey.Store(r.Header.Get("X-API-KEY"))
		_, _ = w.Write([]byte("from-envd"))
	}))
	t.Cleanup(envd.Close)

	globalJWT := mustJWT(t)
	execID := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.execIDHit.Add(1)
		introspectAnswer("u1", "u1@example.com")(w, r)
	}))
	t.Cleanup(execID.Close)
	execStore := store.NewMemoryStore()
	if err := execStore.StoreSandbox(context.Background(), &store.SandboxInfo{
		SessionID: session, Namespace: "ws-a", UserID: "u1",
		PodIP: envdHost(t, envd), PodPort: envdPort(t, envd),
	}); err != nil {
		t.Fatal(err)
	}
	sm := NewSessionManager(execStore)
	p.exec = &Server{
		cfg:            Config{EnableAuth: true, Identity: identity.NewClient(execID.URL, "agent-sandbox", "secret", "")},
		store:          execStore,
		sessionManager: sm,
		jwt:            mustJWT(t),
	}
	p.exec.setupRoutes()
	if err := p.exec.ConfigureDataPlane("cluster-a", "", string(mustPEM(t, globalJWT)), nil); err != nil {
		t.Fatal(err)
	}
	if err := p.exec.SetUpstreamOnly(true); err != nil {
		t.Fatal(err)
	}
	p.cluster = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.clusterHit.Add(1)
		p.exec.engine.ServeHTTP(w, r)
	}))
	t.Cleanup(p.cluster.Close)

	globalID := httptest.NewServer(introspectAnswer(caller, caller+"@example.com"))
	t.Cleanup(globalID.Close)
	p.global = &Server{
		cfg:   Config{EnableAuth: true, Identity: identity.NewClient(globalID.URL, "agent-sandbox", "secret", "")},
		store: store.NewMemoryStore(),
		jwt:   globalJWT,
	}
	p.global.setupRoutes()
	if err := p.global.ConfigureDataPlane("global", "cluster-a="+p.cluster.URL, "", nil); err != nil {
		t.Fatal(err)
	}
	p.global.WithWorkloadLocator(func(_ context.Context, name string) (string, string, string, error) {
		if name != session {
			return "", "", "", store.ErrNotFound
		}
		return "cluster-a", "ws-a", "u1", nil
	})
	p.front = httptest.NewServer(p.global.engine)
	t.Cleanup(p.front.Close)
	return p
}

// grantsWith returns a grant service whose one grant records refs.
func grantsWith(t *testing.T, refs ...runtimev1alpha1.GrantSandboxRef) *grant.Service {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).Build()
	g := &runtimev1alpha1.SandboxGrant{ObjectMeta: metav1.ObjectMeta{Name: "gr-owner", Namespace: "ns"}}
	if err := cl.Create(context.Background(), g); err != nil {
		t.Fatal(err)
	}
	g.Status.Sandboxes = refs
	if err := cl.Status().Update(context.Background(), g); err != nil {
		t.Fatal(err)
	}
	return grant.New(grant.Options{Client: cl, Namespace: "ns", Now: time.Now})
}

// sandboxKeyGrantsWith returns a grant service whose one record is the record of
// a sandbox key that holds refs.
func sandboxKeyGrantsWith(t *testing.T, refs ...runtimev1alpha1.GrantSandboxRef) *grant.Service {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).Build()
	g := &runtimev1alpha1.SandboxGrant{
		ObjectMeta: metav1.ObjectMeta{Name: "key-0123456789abcdef0123", Namespace: "ns"},
		Spec:       runtimev1alpha1.SandboxGrantSpec{SandboxKey: &runtimev1alpha1.GrantSandboxKey{}},
	}
	if err := cl.Create(context.Background(), g); err != nil {
		t.Fatal(err)
	}
	g.Status.Sandboxes = refs
	if err := cl.Status().Update(context.Background(), g); err != nil {
		t.Fatal(err)
	}
	return grant.New(grant.Options{Client: cl, Namespace: "ns", Now: time.Now})
}

// invoke posts an execute call for session to base with the given bearer credential.
func invoke(t *testing.T, base, session, credential string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost,
		base+"/v1/namespaces/ws-a/code-interpreters/"+forwardSession+"/invocations/api/execute",
		strings.NewReader(`{"command":["true"]}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("x-session-id", session)
	req.Header.Set("Authorization", "Bearer "+credential)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

// errorCode returns the "code" field of a JSON error body.
func errorCode(body string) string {
	var out struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal([]byte(body), &out)
	return out.Code
}

func TestForwardRemoteInvocationReachesClusterSandbox(t *testing.T) {
	p := newForwardPair(t, "u1")
	status, body := invoke(t, p.front.URL, forwardSession, "ak-owner")
	if status != http.StatusOK || body != "from-envd" {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if got, _ := p.envdPath.Load().(string); got != "/api/execute" {
		t.Fatalf("envd path=%q", got)
	}
	if p.execIDHit.Load() != 0 {
		t.Fatal("cluster Router introspected a forwarded invocation")
	}
}

func TestAPIKeyIsNotForwardedIntoTheSandbox(t *testing.T) {
	p := newForwardPair(t, "u1")
	req, err := http.NewRequest(http.MethodPost,
		p.front.URL+"/v1/namespaces/ws-a/code-interpreters/"+forwardSession+"/invocations/api/execute",
		strings.NewReader(`{"command":["true"]}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("x-session-id", forwardSession)
	req.Header.Set("X-API-KEY", "ak-owner")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(body) != "from-envd" {
		t.Fatalf("status=%d body=%s", resp.StatusCode, body)
	}
	if got, _ := p.envdAPIKey.Load().(string); got != "" {
		t.Fatalf("API key reached envd: %q", got)
	}
}

func TestProxyToClusterDropsAPIKey(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var gotKey, gotAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotKey = r.Header.Get("X-API-KEY")
		gotAuth = r.Header.Get("Authorization")
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()

	s := &Server{}
	engine := gin.New()
	engine.POST("/forward", func(c *gin.Context) {
		c.Request.Header.Set("X-API-KEY", "ak-caller")
		c.Request.Header.Set("Authorization", "Bearer caller")
		s.proxyToCluster(c, upstream.URL, "cluster-a", "hop-token")
	})
	front := httptest.NewServer(engine)
	defer front.Close()
	resp, err := http.Post(front.URL+"/forward", "text/plain", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("status=%d body=%s", resp.StatusCode, body)
	}
	if gotKey != "" {
		t.Fatalf("API key reached cluster router: %q", gotKey)
	}
	if gotAuth != "Bearer hop-token" {
		t.Fatalf("hop token=%q", gotAuth)
	}
}

func TestForwardedMissDoesNotSendHopTokenToWM(t *testing.T) {
	p := newForwardPair(t, "u1")
	var wmAuth atomic.Value
	wm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wmAuth.Store(r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(wm.Close)
	emptyStore := store.NewMemoryStore()
	sm := NewSessionManager(emptyStore)
	p.exec.store = emptyStore
	p.exec.sessionManager = sm

	status, body := invoke(t, p.front.URL, forwardSession, "ak-owner")
	if status != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if auth, _ := wmAuth.Load().(string); auth != "" {
		t.Fatalf("hop credential reached WM: %q", auth)
	}
}

func TestForwardRemoteInvocationDeniesNonOwner(t *testing.T) {
	p := newForwardPair(t, "intruder")
	status, body := invoke(t, p.front.URL, forwardSession, "ak-other")
	if status != http.StatusForbidden || errorCode(body) != "caller_not_session_owner" {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if p.envdHits.Load() != 0 {
		t.Fatal("sandbox reached for a non-owner")
	}
}

func TestUpstreamOnlyRejectsDirectCaller(t *testing.T) {
	p := newForwardPair(t, "u1")
	status, body := invoke(t, p.cluster.URL, forwardSession, "ak-owner")
	if status != http.StatusUnauthorized || errorCode(body) != "upstream_hop_required" {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if p.envdHits.Load() != 0 || p.execIDHit.Load() != 0 {
		t.Fatal("direct caller reached the sandbox or identity")
	}
}

func TestInvokeTokenIsBoundToItsSession(t *testing.T) {
	p := newForwardPair(t, "u1")
	token, err := p.global.jwt.generateInvokeToken("claw-other", "cluster-a", "ws-a", "u1", "", "default", invokePolicy{})
	if err != nil {
		t.Fatal(err)
	}
	status, body := invoke(t, p.cluster.URL, forwardSession, token)
	if status != http.StatusForbidden || errorCode(body) != "invoke_hop_mismatch" {
		t.Fatalf("status=%d body=%s", status, body)
	}
}

func TestInvokeTokenForAnotherClusterIsRejected(t *testing.T) {
	p := newForwardPair(t, "u1")
	token, err := p.global.jwt.generateInvokeToken(forwardSession, "other", "ws-a", "u1", "", "default", invokePolicy{})
	if err != nil {
		t.Fatal(err)
	}
	status, body := invoke(t, p.cluster.URL, forwardSession, token)
	if status != http.StatusUnauthorized || errorCode(body) != "upstream_hop_required" {
		t.Fatalf("status=%d body=%s", status, body)
	}
}

func TestDataPlaneHopTokenIsNotAnInvokeToken(t *testing.T) {
	p := newForwardPair(t, "u1")
	token, err := p.global.jwt.GenerateHopToken(forwardSession, "cluster-a")
	if err != nil {
		t.Fatal(err)
	}
	status, body := invoke(t, p.cluster.URL, forwardSession, token)
	if status != http.StatusUnauthorized || errorCode(body) != "upstream_hop_required" {
		t.Fatalf("status=%d body=%s", status, body)
	}
}

func TestLocalSessionIsNotForwarded(t *testing.T) {
	p := newForwardPair(t, "u1")
	located := false
	p.global.WithWorkloadLocator(func(context.Context, string) (string, string, string, error) {
		located = true
		return "cluster-a", "ws-a", "u1", nil
	})
	if err := p.global.store.StoreSandbox(context.Background(), &store.SandboxInfo{
		SessionID: forwardSession, Namespace: "ws-a", UserID: "u1",
	}); err != nil {
		t.Fatal(err)
	}
	invoke(t, p.front.URL, forwardSession, "ak-owner")
	if located || p.envdHits.Load() != 0 {
		t.Fatalf("local session located=%v envdHits=%d", located, p.envdHits.Load())
	}
}

// countingSessionManager records how often the Router asks it for a session.
type countingSessionManager struct{ calls atomic.Int32 }

// GetSandboxBySession counts the call and reports the session as missing.
func (m *countingSessionManager) GetSandboxBySession(context.Context, string, string, string, string) (*store.SandboxInfo, error) {
	m.calls.Add(1)
	return nil, store.ErrNotFound
}

func TestLocalSessionIsResolvedOnce(t *testing.T) {
	p := newForwardPair(t, "u1")
	sm := &countingSessionManager{}
	p.global.sessionManager = sm
	if err := p.global.store.StoreSandbox(context.Background(), &store.SandboxInfo{
		SessionID: forwardSession, Namespace: "ws-a", UserID: "u1",
	}); err != nil {
		t.Fatal(err)
	}
	invoke(t, p.front.URL, forwardSession, "ak-owner")
	if n := sm.calls.Load(); n != 0 {
		t.Fatalf("session manager asked %d times for a session the store already returned", n)
	}
}

func TestUpstreamOnlyRejectsDirectE2B(t *testing.T) {
	p := newForwardPair(t, "u1")
	wmHits := &atomic.Int32{}
	wm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wmHits.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	t.Cleanup(wm.Close)
	p.exec.cfg.WorkloadManagerURL = wm.URL

	for _, path := range []string{"/sandboxes", "/v2/sandboxes", "/v2/sandboxes/" + forwardSession + "/connect"} {
		req, err := http.NewRequest(http.MethodPost, p.cluster.URL+path, strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-API-KEY", "e2b-key")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized || errorCode(string(body)) != "upstream_hop_required" {
			t.Fatalf("%s status=%d body=%s", path, resp.StatusCode, body)
		}
	}
	if wmHits.Load() != 0 {
		t.Fatal("direct E2B call reached the workload manager")
	}
}

func TestProxyE2BCredentialGate(t *testing.T) {
	p := newForwardPair(t, "u1")
	hits := &atomic.Int32{}
	wm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	t.Cleanup(wm.Close)
	p.global.cfg.WorkloadManagerURL = wm.URL

	for _, tc := range []struct {
		name, authorization string
		want                int
	}{
		{name: "bearer only", authorization: "Bearer ak-owner", want: http.StatusCreated},
		{name: "no credential", want: http.StatusUnauthorized},
	} {
		req, err := http.NewRequest(http.MethodPost, p.front.URL+"/sandboxes", strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		if tc.authorization != "" {
			req.Header.Set("Authorization", tc.authorization)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != tc.want {
			t.Fatalf("%s status=%d want %d", tc.name, resp.StatusCode, tc.want)
		}
	}
	if hits.Load() != 1 {
		t.Fatalf("workload manager hits=%d, want 1", hits.Load())
	}
}

func TestManagingRouterServesE2BLocally(t *testing.T) {
	p := newForwardPair(t, "u1")
	clusterWM := &atomic.Int32{}
	cwm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clusterWM.Add(1)
		w.WriteHeader(http.StatusCreated)
	}))
	t.Cleanup(cwm.Close)
	p.exec.cfg.WorkloadManagerURL = cwm.URL
	var gotPath atomic.Value
	gwm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath.Store(r.URL.Path)
		w.WriteHeader(http.StatusCreated)
	}))
	t.Cleanup(gwm.Close)
	p.global.cfg.WorkloadManagerURL = gwm.URL

	for _, path := range []string{"/sandboxes", "/v2/sandboxes/" + forwardSession + "/connect"} {
		req, err := http.NewRequest(http.MethodPost, p.front.URL+path, strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-API-KEY", "e2b-key")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != http.StatusCreated || gotPath.Load() != path {
			t.Fatalf("%s status=%d path=%v body=%s", path, resp.StatusCode, gotPath.Load(), body)
		}
	}
	if clusterWM.Load() != 0 {
		t.Fatal("E2B control-plane call left the managing Router")
	}
}

func TestConfigureUpstreamOnlyIsOptIn(t *testing.T) {
	upstreamPEM := string(mustPEM(t, mustJWT(t)))
	cases := []struct {
		name     string
		upstream string
		raw      string
		want     bool
		wantErr  bool
	}{
		{name: "single cluster unset", raw: "", want: false},
		{name: "single cluster blank", raw: "  ", want: false},
		{name: "single cluster false", raw: "false", want: false},
		{name: "single cluster explicit on", raw: "true", wantErr: true},
		{name: "cluster Router unset", upstream: upstreamPEM, raw: "", want: false},
		{name: "cluster Router true", upstream: upstreamPEM, raw: "true", want: true},
		{name: "cluster Router false", upstream: upstreamPEM, raw: " false ", want: false},
		{name: "cluster Router invalid", upstream: upstreamPEM, raw: "yes", wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := &Server{}
			if err := s.ConfigureDataPlane("cluster-a", "", tc.upstream, nil); err != nil {
				t.Fatal(err)
			}
			err := s.ConfigureUpstreamOnly(tc.raw)
			if tc.wantErr {
				if err == nil {
					t.Fatal("invalid upstream-only configuration accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if s.dp.upstreamOnly != tc.want {
				t.Fatalf("upstreamOnly = %v, want %v", s.dp.upstreamOnly, tc.want)
			}
		})
	}
}

func TestSingleClusterAcceptsDirectCaller(t *testing.T) {
	s := &Server{store: store.NewMemoryStore()}
	s.setupRoutes()
	if err := s.ConfigureDataPlane("cluster-a", "", "", nil); err != nil {
		t.Fatal(err)
	}
	if err := s.ConfigureUpstreamOnly(""); err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/v2/sandboxes", nil)
	s.engine.ServeHTTP(rec, req)
	if strings.Contains(rec.Body.String(), "upstream_hop_required") {
		t.Fatalf("single-cluster Router rejected a direct caller: %d %s", rec.Code, rec.Body.String())
	}
}

func TestSetUpstreamOnlyRequiresUpstreamKey(t *testing.T) {
	s := &Server{}
	if err := s.SetUpstreamOnly(true); err == nil {
		t.Fatal("upstream-only accepted without an upstream key")
	}
	if err := s.SetUpstreamOnly(false); err != nil {
		t.Fatal(err)
	}
}

// TestE2BMetricsLogsAndExtensionRoutesReachTheGate checks the Router serves the
// E2B metrics and logs routes, the /ext/v1 sandbox routes and every
// /ext/v1/keys route through the E2B key gate.
func TestE2BMetricsLogsAndExtensionRoutesReachTheGate(t *testing.T) {
	s := &Server{store: store.NewMemoryStore()}
	s.setupRoutes()
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/sandboxes/sbx-1/metrics"}, {http.MethodGet, "/v2/sandboxes/sbx-1/metrics"},
		{http.MethodGet, "/sandboxes/sbx-1/logs"}, {http.MethodGet, "/v2/sandboxes/sbx-1/logs"},
		{http.MethodGet, "/ext/v1/sandboxes"}, {http.MethodGet, "/ext/v1/sandboxes/sbx-1"},
		{http.MethodGet, "/ext/v1/keys"}, {http.MethodGet, "/ext/v1/keys/key-1/sandboxes"},
		{http.MethodPost, "/ext/v1/keys"}, {http.MethodDelete, "/ext/v1/keys/key-1"},
		{http.MethodDelete, "/ext/v1/keys/key-1/sandboxes/sbx-1"},
	} {
		rec := httptest.NewRecorder()
		s.engine.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusUnauthorized || !strings.Contains(rec.Body.String(), "invalid_key") {
			t.Fatalf("%s %s=%d %s", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

// TestE2BAliasesReachWMAsStandardRoutes checks each compatibility alias is
// forwarded to the Workload Manager as its standard E2B route with the body.
func TestE2BAliasesReachWMAsStandardRoutes(t *testing.T) {
	var got []string
	wm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got = append(got, r.Method+" "+r.URL.Path+" "+string(body))
		w.WriteHeader(http.StatusNoContent)
	}))
	defer wm.Close()
	s := &Server{store: store.NewMemoryStore(), cfg: Config{WorkloadManagerURL: wm.URL}}
	s.setupRoutes()
	for _, tc := range []struct{ method, path, want string }{
		{http.MethodPatch, "/sandboxes/sbx-1", "POST /sandboxes/sbx-1/timeout"},
		{http.MethodPatch, "/v2/sandboxes/sbx-1", "POST /sandboxes/sbx-1/timeout"},
		{http.MethodPost, "/v2/sandboxes/sbx-1/timeout", "POST /sandboxes/sbx-1/timeout"},
		{http.MethodGet, "/v2/sandboxes/sbx-1", "GET /sandboxes/sbx-1"},
		{http.MethodDelete, "/v2/sandboxes/sbx-1", "DELETE /sandboxes/sbx-1"},
		{http.MethodGet, "/v2/sandboxes/sbx-1/metrics", "GET /sandboxes/sbx-1/metrics"},
		{http.MethodPost, "/v2/sandboxes/sbx-1/connect", "POST /v2/sandboxes/sbx-1/connect"},
	} {
		got = nil
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(`{"timeout":60}`))
		req.Header.Set("X-API-Key", "e2b_k")
		rec := httptest.NewRecorder()
		s.engine.ServeHTTP(rec, req)
		if rec.Code != http.StatusNoContent || len(got) != 1 || got[0] != tc.want+` {"timeout":60}` {
			t.Fatalf("%s %s: code=%d forwarded=%q", tc.method, tc.path, rec.Code, got)
		}
	}
}

const grantSession = "sbx-remote"

// newGrantForwardPair is a forward pair for grantSession whose managing Router
// records refs and whose cluster Router records no grant sandbox.
func newGrantForwardPair(t *testing.T, refs ...runtimev1alpha1.GrantSandboxRef) *forwardPair {
	t.Helper()
	p := newForwardPairFor(t, "u1", grantSession)
	p.global.grants = grantsWith(t, refs...)
	p.exec.grants = grantsWith(t)
	return p
}

func TestForwardedGrantSandboxNeedsNoClusterGrantRecord(t *testing.T) {
	p := newGrantForwardPair(t, runtimev1alpha1.GrantSandboxRef{ID: grantSession, State: runtimev1alpha1.SandboxRunning})
	status, body := invoke(t, p.front.URL, grantSession, "ak-owner")
	if status != http.StatusOK || body != "from-envd" {
		t.Fatalf("status=%d body=%s", status, body)
	}
}

func TestForwardRefusesSealedGrantSandboxAtManagingRouter(t *testing.T) {
	p := newGrantForwardPair(t, runtimev1alpha1.GrantSandboxRef{ID: grantSession, State: runtimev1alpha1.SandboxRunning, Sealed: true})
	status, body := invoke(t, p.front.URL, grantSession, "ak-owner")
	if status != http.StatusForbidden || errorCode(body) != "sealed_denied" {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if p.clusterHit.Load() != 0 || p.envdHits.Load() != 0 {
		t.Fatalf("sealed sandbox forwarded: cluster=%d envd=%d", p.clusterHit.Load(), p.envdHits.Load())
	}
}

// TestForwardHidesSandboxKeySandboxAtManagingRouter checks that the managing
// Router answers 404 to the account that issued a sandbox key for a sandbox
// the key holds in another cluster, and forwards nothing.
func TestForwardHidesSandboxKeySandboxAtManagingRouter(t *testing.T) {
	p := newGrantForwardPair(t)
	p.global.grants = sandboxKeyGrantsWith(t, runtimev1alpha1.GrantSandboxRef{ID: grantSession, State: runtimev1alpha1.SandboxRunning})
	status, body := invoke(t, p.front.URL, grantSession, "ak-owner")
	if status != http.StatusNotFound || !strings.Contains(body, "not found") {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if p.clusterHit.Load() != 0 || p.envdHits.Load() != 0 {
		t.Fatalf("sandbox of a sandbox key forwarded: cluster=%d envd=%d", p.clusterHit.Load(), p.envdHits.Load())
	}
}

func TestForwardRefusesGrantSandboxWithoutRecordAtManagingRouter(t *testing.T) {
	p := newGrantForwardPair(t)
	status, body := invoke(t, p.front.URL, grantSession, "ak-owner")
	if status != http.StatusForbidden || errorCode(body) != "sandbox_grant_missing" {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if p.clusterHit.Load() != 0 {
		t.Fatalf("sandbox without a grant record forwarded %d times", p.clusterHit.Load())
	}
}

func TestClusterRouterRefusesSealedInvokeToken(t *testing.T) {
	p := newGrantForwardPair(t)
	token, err := p.global.jwt.generateInvokeToken(grantSession, "cluster-a", "ws-a", "u1", "", "default", invokePolicy{Sealed: true})
	if err != nil {
		t.Fatal(err)
	}
	status, body := invoke(t, p.cluster.URL, grantSession, token)
	if status != http.StatusForbidden || errorCode(body) != "sealed_denied" || p.envdHits.Load() != 0 {
		t.Fatalf("status=%d body=%s envd=%d", status, body, p.envdHits.Load())
	}
}
