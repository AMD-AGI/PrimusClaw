// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// ticketFixture is a managing Router, a cluster Router that asks it for
// tickets, and the envd of sandbox sbx-1 on the cluster Router's cluster.
type ticketFixture struct {
	front      *httptest.Server
	clusterJWT *JWTManager
	tickets    atomic.Int32
	hops       atomic.Int32
	envdHits   atomic.Int32
	envdPath   string
	envdAuth   string
}

// newTicketFixture builds the fixture. The sandbox is recorded on
// sandboxCluster; the cluster Router that receives the client is cluster-b.
func newTicketFixture(t *testing.T, token, sandboxCluster string, sealed bool) *ticketFixture {
	t.Helper()
	gin.SetMode(gin.TestMode)
	f := &ticketFixture{clusterJWT: mustJWT(t)}

	envd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.envdHits.Add(1)
		f.envdPath = r.URL.Path
		f.envdAuth = r.Header.Get("Authorization")
		_, _ = w.Write([]byte("from-envd"))
	}))
	t.Cleanup(envd.Close)

	hop := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.hops.Add(1)
	}))
	t.Cleanup(hop.Close)

	managing := grantServer(t, token, sandboxCluster, sealed)
	managing.jwt = mustJWT(t)
	if err := managing.ConfigureDataPlane("cluster-a", "cluster-b="+hop.URL+",cluster-c="+hop.URL, "", nil); err != nil {
		t.Fatal(err)
	}
	managing.engine = gin.New()
	managing.engine.Use(func(c *gin.Context) {
		if c.Request.Method == http.MethodPost && strings.HasSuffix(c.Request.URL.Path, "/dataplane-token") {
			f.tickets.Add(1)
		}
	})
	managing.engine.Use(managing.e2bAccessGate)
	managing.engine.POST(dataPlaneTicketRoute, managing.handleDataPlaneTicket)
	managingFront := httptest.NewServer(managing.engine)
	t.Cleanup(managingFront.Close)

	st := store.NewMemoryStore()
	if err := st.StoreSandbox(context.Background(), &store.SandboxInfo{
		SessionID: "sbx-1", PodIP: envdHost(t, envd), PodPort: envdPort(t, envd),
	}); err != nil {
		t.Fatal(err)
	}
	cluster := &Server{store: st, jwt: f.clusterJWT}
	if err := cluster.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, managing.jwt)), nil); err != nil {
		t.Fatal(err)
	}
	if err := cluster.ConfigureManagingURL(managingFront.URL + "/"); err != nil {
		t.Fatal(err)
	}
	cluster.engine = gin.New()
	cluster.engine.Use(cluster.e2bAccessGate)
	f.front = httptest.NewServer(cluster.engine)
	t.Cleanup(f.front.Close)
	return f
}

// send sends one E2B data-plane request to the cluster Router.
func (f *ticketFixture) send(t *testing.T, method, path, token string) (int, string) {
	t.Helper()
	req, err := http.NewRequest(method, f.front.URL+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("E2b-Sandbox-Id", "sbx-1")
	req.Header.Set("X-Access-Token", token)
	resp, err := f.front.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(body)
}

func TestTicketAccessServesSandboxOnItsCluster(t *testing.T) {
	f := newTicketFixture(t, "sat-local", "cluster-b", false)
	for i := 0; i < 2; i++ {
		status, body := f.send(t, http.MethodGet, "/files?path=/a", "sat-local")
		if status != http.StatusOK || body != "from-envd" {
			t.Fatalf("status=%d body=%s", status, body)
		}
	}
	if f.envdPath != "/files" || f.envdHits.Load() != 2 {
		t.Fatalf("path=%s hits=%d", f.envdPath, f.envdHits.Load())
	}
	if f.tickets.Load() != 1 || f.hops.Load() != 0 {
		t.Fatalf("tickets=%d hops=%d", f.tickets.Load(), f.hops.Load())
	}
	parsed, err := jwt.Parse(strings.TrimPrefix(f.envdAuth, "Bearer "), func(*jwt.Token) (any, error) {
		return f.clusterJWT.PublicKey(), nil
	}, jwt.WithValidMethods([]string{"RS256"}), jwt.WithAudience(jwtAudience))
	if err != nil || !parsed.Valid {
		t.Fatalf("envd token: %v", err)
	}
	if claims := parsed.Claims.(jwt.MapClaims); claims["session_id"] != "sbx-1" {
		t.Fatalf("session_id=%v", claims["session_id"])
	}
}

func TestTicketAccessServesFilesUnderExt(t *testing.T) {
	f := newTicketFixture(t, "sat-local", "cluster-b", false)
	if status, body := f.send(t, http.MethodGet, "/ext/v1/files/a.txt", "sat-local"); status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if f.envdPath != "/api/files/a.txt" {
		t.Fatalf("path=%s", f.envdPath)
	}
}

func TestTicketAccessRejectsWrongToken(t *testing.T) {
	f := newTicketFixture(t, "sat-local", "cluster-b", false)
	status, body := f.send(t, http.MethodGet, "/files?path=/a", "sat-other")
	if status != http.StatusUnauthorized || !strings.Contains(body, "invalid_token") {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if f.envdHits.Load() != 0 {
		t.Fatalf("envd hits=%d", f.envdHits.Load())
	}
}

func TestTicketAccessAppliesSealedPolicy(t *testing.T) {
	f := newTicketFixture(t, "sat-sealed", "cluster-b", true)
	if status, body := f.send(t, http.MethodPost, "/process.Process/Start", "sat-sealed"); status != http.StatusForbidden {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if status, body := f.send(t, http.MethodPost, "/files?path=/out/a", "sat-sealed"); status != http.StatusForbidden {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if f.envdHits.Load() != 0 {
		t.Fatalf("sealed call reached envd: %s", f.envdPath)
	}
	if status, body := f.send(t, http.MethodPost, "/files?path=/in/a", "sat-sealed"); status != http.StatusOK {
		t.Fatalf("status=%d body=%s", status, body)
	}
	parsed, err := jwt.Parse(strings.TrimPrefix(f.envdAuth, "Bearer "), func(*jwt.Token) (any, error) {
		return f.clusterJWT.PublicKey(), nil
	}, jwt.WithValidMethods([]string{"RS256"}))
	if err != nil || !parsed.Valid {
		t.Fatalf("envd token: %v", err)
	}
	claims, _ := parsed.Claims.(jwt.MapClaims)
	if claims["sealed"] != true || fmtClaim(claims["inputs"]) != "/in" || fmtClaim(claims["outputs"]) != "/out" {
		t.Fatalf("claims=%v", claims)
	}
}

func TestTicketAccessRejectsSandboxOfOtherCluster(t *testing.T) {
	f := newTicketFixture(t, "sat-local", "cluster-c", false)
	status, body := f.send(t, http.MethodGet, "/files?path=/a", "sat-local")
	if status != http.StatusMisdirectedRequest || !strings.Contains(body, "wrong_cluster") {
		t.Fatalf("status=%d body=%s", status, body)
	}
	if f.envdHits.Load() != 0 {
		t.Fatalf("envd hits=%d", f.envdHits.Load())
	}
}

func TestTicketAccessReportsManagingRouterOutage(t *testing.T) {
	gin.SetMode(gin.TestMode)
	managingJWT := mustJWT(t)
	down := httptest.NewServer(http.NotFoundHandler())
	down.Close()
	cluster := &Server{store: store.NewMemoryStore(), jwt: mustJWT(t)}
	if err := cluster.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, managingJWT)), nil); err != nil {
		t.Fatal(err)
	}
	if err := cluster.ConfigureManagingURL(down.URL); err != nil {
		t.Fatal(err)
	}
	cluster.engine = gin.New()
	cluster.engine.Use(cluster.e2bAccessGate)
	req := httptest.NewRequest(http.MethodGet, "/files?path=/a", nil)
	req.Header.Set("E2b-Sandbox-Id", "sbx-1")
	req.Header.Set("X-Access-Token", "sat-local")
	rec := httptest.NewRecorder()
	cluster.engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadGateway || !strings.Contains(rec.Body.String(), "sandbox_unavailable") {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestDataPlaneTicketRefusesSandboxOfManagingCluster(t *testing.T) {
	gin.SetMode(gin.TestMode)
	managing := grantServer(t, "sat-local", "", false)
	managing.jwt = mustJWT(t)
	if err := managing.ConfigureDataPlane("cluster-a", "cluster-b=https://c.example", "", nil); err != nil {
		t.Fatal(err)
	}
	managing.engine = gin.New()
	managing.engine.POST(dataPlaneTicketRoute, managing.handleDataPlaneTicket)
	req := httptest.NewRequest(http.MethodPost, dataPlaneTicketRoute, strings.NewReader(`{"sandboxID":"sbx-1"}`))
	req.Header.Set("X-Access-Token", "sat-local")
	rec := httptest.NewRecorder()
	managing.engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "sandbox_not_remote") {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestTicketRequestURLIgnoresSandboxID(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var gotPath, gotBody string
	managing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		body, _ := io.ReadAll(r.Body)
		gotBody = string(body)
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"code":404,"reason":"sandbox_not_found","message":"sandbox_not_found: x"}`))
	}))
	defer managing.Close()
	cluster := &Server{store: store.NewMemoryStore(), jwt: mustJWT(t)}
	if err := cluster.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, mustJWT(t))), nil); err != nil {
		t.Fatal(err)
	}
	if err := cluster.ConfigureManagingURL(managing.URL); err != nil {
		t.Fatal(err)
	}
	cluster.engine = gin.New()
	cluster.engine.Use(cluster.e2bAccessGate)
	req := httptest.NewRequest(http.MethodGet, "/files?path=/a", nil)
	req.Header.Set("E2b-Sandbox-Id", "../../v1/health?x=")
	req.Header.Set("X-Access-Token", "sat-local")
	rec := httptest.NewRecorder()
	cluster.engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "sandbox_not_found") {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if gotPath != dataPlaneTicketRoute || !strings.Contains(gotBody, `"sandboxID":"../../v1/health?x="`) {
		t.Fatalf("path=%s body=%s", gotPath, gotBody)
	}
}

func TestTicketAndHopTokenAreNotInterchangeable(t *testing.T) {
	gin.SetMode(gin.TestMode)
	managingJWT := mustJWT(t)
	ticket, err := managingJWT.generateTicket("sbx-1", "cluster-b", "ns", false, nil, nil, e2b.EgressPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	hop, err := managingJWT.GenerateHopToken("sbx-1", "cluster-b")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := verifySandboxToken(managingJWT.PublicKey(), hop, ticketAudience, "sbx-1", "cluster-b"); err == nil {
		t.Fatal("a hop token was accepted as a ticket")
	}
	if _, _, err := verifySandboxToken(managingJWT.PublicKey(), ticket, ticketAudience, "sbx-1", "cluster-b"); err != nil {
		t.Fatalf("ticket: %v", err)
	}
	remote := &Server{jwt: mustJWT(t)}
	remote.engine = gin.New()
	remote.engine.Any("/internal/v1/dataplane/:sandboxID/*proxyPath", remote.handleDataPlaneHop)
	if err := remote.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, managingJWT)), nil); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/internal/v1/dataplane/sbx-1/health", nil)
	req.Header.Set("Authorization", "Bearer "+ticket)
	rec := httptest.NewRecorder()
	remote.engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("a ticket was accepted as a hop token: status=%d", rec.Code)
	}
}

func TestConfigureManagingURL(t *testing.T) {
	s := &Server{}
	if err := s.ConfigureManagingURL(""); err != nil || s.dp.managing != "" {
		t.Fatalf("managing=%q err=%v", s.dp.managing, err)
	}
	if err := s.ConfigureManagingURL("https://g.example"); err == nil {
		t.Fatal("expected a managing URL without the cluster id and upstream key to be refused")
	}
	if err := s.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, mustJWT(t))), nil); err != nil {
		t.Fatal(err)
	}
	if err := s.ConfigureManagingURL("g.example"); err == nil {
		t.Fatal("expected a URL without a scheme to be refused")
	}
	if err := s.ConfigureManagingURL(" https://g.example/ "); err != nil || s.dp.managing != "https://g.example" {
		t.Fatalf("managing=%q err=%v", s.dp.managing, err)
	}
}

func TestDefaultManagingURL(t *testing.T) {
	const introspect = "https://g.example/oauth/introspect"
	s := &Server{}
	if got := s.DefaultManagingURL(introspect); got != "" {
		t.Fatalf("a Router without the cluster id and upstream key got %q", got)
	}
	if err := s.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, mustJWT(t))), nil); err != nil {
		t.Fatal(err)
	}
	if got := s.DefaultManagingURL(introspect); got != "" {
		t.Fatalf("a Router that is not upstream-only got %q", got)
	}
	if err := s.ConfigureUpstreamOnly("true"); err != nil {
		t.Fatal(err)
	}
	for raw, want := range map[string]string{
		introspect: "https://g.example",
		" http://g.example:8080/oauth/introspect ": "http://g.example:8080",
		"":                                 "",
		"g.example/oauth/introspect":       "",
		"ftp://g.example/oauth/introspect": "",
	} {
		if got := s.DefaultManagingURL(raw); got != want {
			t.Fatalf("DefaultManagingURL(%q)=%q, want %q", raw, got, want)
		}
	}
	if err := s.ConfigureManagingURL(s.DefaultManagingURL(introspect)); err != nil || s.dp.managing != "https://g.example" {
		t.Fatalf("managing=%q err=%v", s.dp.managing, err)
	}
}
