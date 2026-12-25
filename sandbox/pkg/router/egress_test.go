// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

const egressSession = "sbx-egress1"

var llmPolicy = e2b.EgressPolicy{Mode: e2b.EgressLLMOnly, Hosts: []string{"llm.example.com"}, Version: 3}

// TestEgressClaimsTravelInEveryToken checks the envd, data-plane hop and
// invoke tokens carry the egress policy and the receivers read it back.
func TestEgressClaimsTravelInEveryToken(t *testing.T) {
	jm := mustJWT(t)

	raw, err := jm.GenerateScopedToken(egressSession, e2b.RequestPolicy{Egress: llmPolicy})
	if err != nil {
		t.Fatal(err)
	}
	claims := unverifiedClaims(t, raw)
	if claims["egress"] != "llm-only" || claims["egress_version"] != float64(3) || !reflect.DeepEqual(claims["egress_hosts"], []any{"llm.example.com"}) {
		t.Fatalf("envd claims=%v", claims)
	}
	if raw, _ := jm.GenerateScopedToken(egressSession, e2b.RequestPolicy{}); unverifiedClaims(t, raw)["egress"] != nil {
		t.Fatal("envd token without a policy carries egress claims")
	}

	hop, err := jm.generateHopToken(egressSession, "cluster-a", "ws-a", false, nil, nil, llmPolicy)
	if err != nil {
		t.Fatal(err)
	}
	_, got, err := verifyHopToken(jm.PublicKey(), hop, egressSession, "cluster-a")
	if err != nil || !reflect.DeepEqual(got, llmPolicy) {
		t.Fatalf("hop egress=%+v err=%v", got, err)
	}

	inv, err := jm.generateInvokeToken(egressSession, "cluster-a", "ws-a", "u1", "u1", "user", invokePolicy{Egress: llmPolicy})
	if err != nil {
		t.Fatal(err)
	}
	h, err := verifyInvokeToken(jm.PublicKey(), inv, "cluster-a")
	if err != nil || h.Policy == nil || !reflect.DeepEqual(h.Policy.Egress, llmPolicy) {
		t.Fatalf("invoke hop=%+v err=%v", h, err)
	}
}

// TestSealedHopReachesEgressStatus checks a sealed sandbox still answers the
// egress status read and nothing else outside its file roots.
func TestSealedHopReachesEgressStatus(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		method string
		want   bool
	}{{http.MethodGet, true}, {http.MethodPost, false}} {
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		c.Request = httptest.NewRequest(tc.method, "/egress", nil)
		ref := runtimev1alpha1.GrantSandboxRef{Sealed: true, Inputs: []string{"/in"}, Outputs: []string{"/out"}}
		if got := hopSealedAllows(c, "/egress", ref); got != tc.want {
			t.Errorf("%s /egress allowed=%v want %v", tc.method, got, tc.want)
		}
	}
}

// fakeEgressStore records egress modes in memory.
type fakeEgressStore struct {
	mu      sync.Mutex
	mode    string
	version int64
	reads   int
}

func (f *fakeEgressStore) EgressPolicy(_ context.Context, id string) (string, int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reads++
	if id != egressSession {
		return "", 0, store.ErrNotFound
	}
	return f.mode, f.version, nil
}

func (f *fakeEgressStore) SetEgressMode(_ context.Context, id, mode string) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if id != egressSession {
		return 0, store.ErrNotFound
	}
	f.mode, f.version = mode, f.version+1
	return f.version, nil
}

// fakeEnvd answers GET /egress the way envd does: it applies a newer policy
// carried by the token when it supports egress control.
type fakeEnvd struct {
	mu             sync.Mutex
	supported      bool
	refuse         bool
	dropAfterApply int // apply the newer policy, then abort the connection this many times
	mode           string
	version        int64
	hosts          []any
	hits           int
}

func (f *fakeEnvd) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hits++
	claims := map[string]any{}
	if raw := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "); raw != "" {
		claims = decodeClaims(raw)
	}
	if v, _ := claims["egress_version"].(float64); int64(v) > f.version {
		mode, _ := claims["egress"].(string)
		if f.refuse || (mode == e2b.EgressLLMOnly && !f.supported) {
			http.Error(w, "egress policy could not be applied", http.StatusServiceUnavailable)
			return
		}
		f.mode, f.version = mode, int64(v)
		f.hosts, _ = claims["egress_hosts"].([]any)
		if f.dropAfterApply > 0 {
			f.dropAfterApply--
			hj, ok := w.(http.Hijacker)
			if !ok {
				return
			}
			conn, _, err := hj.Hijack()
			if err != nil {
				return
			}
			_ = conn.Close()
			return
		}
	}
	if r.URL.Path != "/egress" {
		http.NotFound(w, r)
		return
	}
	mode := f.mode
	if mode == "" {
		mode = e2b.EgressDefault
	}
	_ = json.NewEncoder(w).Encode(map[string]any{"supported": f.supported, "mode": mode, "version": f.version})
}

// noRetryClient returns an HTTP client that does not reuse connections and does
// not transparently retry a GET after the peer aborts.
func noRetryClient() *http.Client {
	return &http.Client{Transport: noRetryTransport{}}
}

type noRetryTransport struct{}

func (noRetryTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	addr := req.URL.Host
	if !strings.Contains(addr, ":") {
		if req.URL.Scheme == "https" {
			addr += ":443"
		} else {
			addr += ":80"
		}
	}
	conn, err := net.Dial("tcp", addr)
	if err != nil {
		return nil, err
	}
	if err := req.Write(conn); err != nil {
		_ = conn.Close()
		return nil, err
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), req)
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	resp.Body = &connBody{body: resp.Body, conn: conn}
	return resp, nil
}

type connBody struct {
	body io.ReadCloser
	conn net.Conn
}

func (b *connBody) Read(p []byte) (int, error) { return b.body.Read(p) }

func (b *connBody) Close() error {
	err := b.body.Close()
	_ = b.conn.Close()
	return err
}

// egressRouter builds a Router that finds egressSession on envd in its own cluster.
func egressRouter(t *testing.T, envd *httptest.Server, st *fakeEgressStore) *Server {
	t.Helper()
	s := &Server{store: store.NewMemoryStore(), jwt: mustJWT(t)}
	if err := s.ConfigureDataPlane("", "", "", func(context.Context, string, string) (string, int, error) {
		return envdHost(t, envd), envdPort(t, envd), nil
	}); err != nil {
		t.Fatal(err)
	}
	s.WithWorkloadLocator(func(_ context.Context, name string) (string, string, string, error) {
		if name != egressSession {
			return "", "", "", store.ErrNotFound
		}
		return "", "ws-a", "u1", nil
	})
	s.WithEgress(st, []string{"llm.example.com"})
	return s
}

// TestSetEgressConfirmsAfterApplyCutsTheHop checks a confirm whose first hop
// dies after envd has applied the policy still succeeds on the next request.
func TestSetEgressConfirmsAfterApplyCutsTheHop(t *testing.T) {
	prev := envdHTTPClient
	envdHTTPClient = noRetryClient()
	t.Cleanup(func() { envdHTTPClient = prev })

	envd := &fakeEnvd{supported: true, dropAfterApply: 1}
	srv := httptest.NewServer(envd)
	t.Cleanup(srv.Close)
	st := &fakeEgressStore{}
	s := egressRouter(t, srv, st)

	got, err := s.SetEgress(context.Background(), egressSession, e2b.EgressLLMOnly)
	if err != nil {
		t.Fatal(err)
	}
	if got != (e2b.EgressState{Policy: e2b.EgressLLMOnly, Version: 1, Supported: true}) {
		t.Fatalf("state=%+v", got)
	}
	if envd.hits < 3 {
		t.Fatalf("hits=%d, want a query, a dropped confirm and a retry", envd.hits)
	}
}

// TestSetEgressAppliesAndConfirms checks a switch records the next version,
// envd applies it with the LLM hosts, and later tokens carry it.
func TestSetEgressAppliesAndConfirms(t *testing.T) {
	envd := &fakeEnvd{supported: true}
	srv := httptest.NewServer(envd)
	t.Cleanup(srv.Close)
	st := &fakeEgressStore{}
	s := egressRouter(t, srv, st)
	ctx := context.Background()

	if p := s.egressPolicy(ctx, egressSession); p.Version != 0 {
		t.Fatalf("before switch=%+v", p)
	}
	if q, err := s.QueryEgress(ctx, egressSession); err != nil || q.Applied {
		t.Fatalf("query without a recorded policy=%+v err=%v", q, err)
	}
	got, err := s.SetEgress(ctx, egressSession, e2b.EgressLLMOnly)
	if err != nil {
		t.Fatal(err)
	}
	if got != (e2b.EgressState{Policy: e2b.EgressLLMOnly, Version: 1, Supported: true}) {
		t.Fatalf("state=%+v", got)
	}
	if !reflect.DeepEqual(envd.hosts, []any{"llm.example.com"}) {
		t.Fatalf("envd hosts=%v", envd.hosts)
	}
	if p := s.egressPolicy(ctx, egressSession); p.Mode != e2b.EgressLLMOnly || p.Version != 1 {
		t.Fatalf("after switch=%+v", p)
	}
	if got, err := s.SetEgress(ctx, egressSession, e2b.EgressDefault); err != nil || got.Policy != e2b.EgressDefault || got.Version != 2 {
		t.Fatalf("restore=%+v err=%v", got, err)
	}
	if q, err := s.QueryEgress(ctx, egressSession); err != nil || q.Policy != e2b.EgressDefault || q.Version != 2 || !q.Applied {
		t.Fatalf("query=%+v err=%v", q, err)
	}
}

// TestSetEgressRefusals checks an unsupported sandbox is refused before any
// write, an envd that cannot apply is unavailable, and an unknown sandbox is
// not found.
func TestSetEgressRefusals(t *testing.T) {
	ctx := context.Background()

	unsupported := httptest.NewServer(&fakeEnvd{})
	t.Cleanup(unsupported.Close)
	st := &fakeEgressStore{}
	if _, err := egressRouter(t, unsupported, st).SetEgress(ctx, egressSession, e2b.EgressLLMOnly); !errors.Is(err, e2b.ErrEgressUnsupported) || st.version != 0 {
		t.Fatalf("unsupported: err=%v version=%d", err, st.version)
	}

	refusing := httptest.NewServer(&fakeEnvd{supported: true, refuse: true})
	t.Cleanup(refusing.Close)
	if _, err := egressRouter(t, refusing, &fakeEgressStore{}).SetEgress(ctx, egressSession, e2b.EgressLLMOnly); !errors.Is(err, e2b.ErrEgressUnavailable) {
		t.Fatalf("refusing: err=%v", err)
	}

	if _, err := egressRouter(t, unsupported, &fakeEgressStore{}).SetEgress(ctx, "sbx-other", e2b.EgressLLMOnly); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("unknown: err=%v", err)
	}
}

// TestSetEgressOnRemoteCluster checks a switch of a sandbox in another cluster
// reaches its envd through the data-plane hop with the policy in the token.
func TestSetEgressOnRemoteCluster(t *testing.T) {
	gin.SetMode(gin.TestMode)
	envd := &fakeEnvd{supported: true}
	envdSrv := httptest.NewServer(envd)
	t.Cleanup(envdSrv.Close)
	globalJWT := mustJWT(t)

	exec := &Server{store: store.NewMemoryStore(), jwt: mustJWT(t)}
	exec.setupRoutes()
	if err := exec.ConfigureDataPlane("cluster-a", "", string(mustPEM(t, globalJWT)), func(context.Context, string, string) (string, int, error) {
		return envdHost(t, envdSrv), envdPort(t, envdSrv), nil
	}); err != nil {
		t.Fatal(err)
	}
	cluster := httptest.NewServer(exec.engine)
	t.Cleanup(cluster.Close)

	st := &fakeEgressStore{}
	global := &Server{store: store.NewMemoryStore(), jwt: globalJWT}
	if err := global.ConfigureDataPlane("global", "cluster-a="+cluster.URL, "", nil); err != nil {
		t.Fatal(err)
	}
	global.WithWorkloadLocator(func(context.Context, string) (string, string, string, error) {
		return "cluster-a", "ws-a", "u1", nil
	})
	global.WithEgress(st, []string{"llm.example.com"})

	got, err := global.SetEgress(context.Background(), egressSession, e2b.EgressLLMOnly)
	if err != nil || got.Policy != e2b.EgressLLMOnly || got.Version != 1 {
		t.Fatalf("state=%+v err=%v", got, err)
	}
	if envd.mode != e2b.EgressLLMOnly || !reflect.DeepEqual(envd.hosts, []any{"llm.example.com"}) {
		t.Fatalf("envd mode=%q hosts=%v", envd.mode, envd.hosts)
	}
}

// unverifiedClaims decodes a token's claims without checking it.
func unverifiedClaims(t *testing.T, raw string) jwt.MapClaims {
	t.Helper()
	claims := jwt.MapClaims{}
	if _, _, err := jwt.NewParser().ParseUnverified(raw, claims); err != nil {
		t.Fatal(err)
	}
	return claims
}

// decodeClaims decodes the payload of a JWT without checking it.
func decodeClaims(raw string) map[string]any {
	parts := strings.Split(raw, ".")
	out := map[string]any{}
	if len(parts) != 3 {
		return out
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err == nil {
		_ = json.Unmarshal(payload, &out)
	}
	return out
}

// TestQueryEgressReportsOnlyTheRecordedPolicyAsApplied checks that a policy an
// envd reports without a record, and an older version of a recorded one, are not
// reported as applied.
func TestQueryEgressReportsOnlyTheRecordedPolicyAsApplied(t *testing.T) {
	for name, tc := range map[string]struct {
		st      *fakeEgressStore
		applied bool
	}{
		"no record":        {&fakeEgressStore{}, false},
		"another mode":     {&fakeEgressStore{mode: e2b.EgressDefault, version: 5}, false},
		"a later version":  {&fakeEgressStore{mode: e2b.EgressLLMOnly, version: 6}, false},
		"the same version": {&fakeEgressStore{mode: e2b.EgressLLMOnly, version: 5}, true},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			_ = json.NewEncoder(w).Encode(map[string]any{"supported": true, "mode": e2b.EgressLLMOnly, "version": 5})
		}))
		q, err := egressRouter(t, srv, tc.st).QueryEgress(context.Background(), egressSession)
		srv.Close()
		if err != nil || q.Policy != e2b.EgressLLMOnly || q.Applied != tc.applied {
			t.Errorf("%s: state=%+v err=%v, want applied %v", name, q, err, tc.applied)
		}
	}
}

// TestSwitchesToNeedsHosts checks llm-only needs LLM hosts and default does not.
func TestSwitchesToNeedsHosts(t *testing.T) {
	s := &Server{}
	if s.SwitchesTo(e2b.EgressDefault) {
		t.Fatal("a Router without an egress store switches")
	}
	s.WithEgress(&fakeEgressStore{}, nil)
	if s.SwitchesTo(e2b.EgressLLMOnly) || !s.SwitchesTo(e2b.EgressDefault) {
		t.Fatal("a Router without LLM hosts must switch to default only")
	}
	s.WithEgress(&fakeEgressStore{}, []string{"llm.example.com"})
	if !s.SwitchesTo(e2b.EgressLLMOnly) {
		t.Fatal("a Router with LLM hosts does not switch to llm-only")
	}
}
