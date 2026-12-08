// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

func TestParseClusterRoutes(t *testing.T) {
	routes, err := ParseClusterRoutes(" cluster-b=https://example/cluster-b/agent-sandbox ")
	if err != nil || routes["cluster-b"] != "https://example/cluster-b/agent-sandbox" {
		t.Fatalf("routes=%v err=%v", routes, err)
	}
	if _, err := ParseClusterRoutes("cluster-b=not-a-url"); err == nil {
		t.Fatal("expected an invalid URL to be rejected")
	}
	empty, err := ParseClusterRoutes("")
	if err != nil || len(empty) != 0 {
		t.Fatalf("empty routes=%v err=%v", empty, err)
	}
}

func TestRemoteClusterIDsSkipsOwnCluster(t *testing.T) {
	s := &Server{}
	if err := s.ConfigureDataPlane(" cluster-a ", "cluster-a=https://g.example,cluster-b=https://c.example", "", nil); err != nil {
		t.Fatal(err)
	}
	ids := s.RemoteClusterIDs()
	if len(ids) != 1 || ids[0] != "cluster-b" {
		t.Fatalf("ids=%v", ids)
	}
}

func TestDataPlaneHopForwardsToClusterRouter(t *testing.T) {
	gin.SetMode(gin.TestMode)
	token := "sat-hop"
	globalJWT := mustJWT(t)
	remoteJWT := mustJWT(t)

	var gotPath, gotAuth, gotAPIKey, gotAccess string
	envd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotAPIKey = r.Header.Get("X-API-KEY")
		gotAccess = r.Header.Get("X-Access-Token")
		_, _ = w.Write([]byte("from-envd"))
	}))
	defer envd.Close()

	remoteStore := store.NewMemoryStore()
	if err := remoteStore.StoreSandbox(context.Background(), &store.SandboxInfo{
		SessionID: "sbx-1", PodIP: envdHost(t, envd), PodPort: envdPort(t, envd),
	}); err != nil {
		t.Fatal(err)
	}
	remote := &Server{store: remoteStore, jwt: remoteJWT}
	remote.engine = gin.New()
	remote.engine.Any("/internal/v1/dataplane/:sandboxID/*proxyPath", remote.handleDataPlaneHop)
	if err := remote.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, globalJWT)), nil); err != nil {
		t.Fatal(err)
	}
	cluster := httptest.NewServer(remote.engine)
	defer cluster.Close()

	global := grantServer(t, token, "cluster-b", false)
	global.jwt = globalJWT
	if err := global.ConfigureDataPlane("cluster-a", "cluster-b="+cluster.URL, "", nil); err != nil {
		t.Fatal(err)
	}
	global.engine = gin.New()
	global.engine.Use(global.e2bAccessGate)

	front := httptest.NewServer(global.engine)
	defer front.Close()
	req, err := http.NewRequest(http.MethodPost, front.URL+"/api/execute?x=1", strings.NewReader("body"))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("E2b-Sandbox-Id", "sbx-1")
	req.Header.Set("X-Access-Token", token)
	req.Header.Set("X-API-KEY", "role-key")
	resp, err := front.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(body) != "from-envd" {
		t.Fatalf("status=%d body=%s", resp.StatusCode, body)
	}
	if gotPath != "/api/execute" || gotAPIKey != "" || gotAccess != "" {
		t.Fatalf("path=%s api=%q access=%q", gotPath, gotAPIKey, gotAccess)
	}
	parsed, err := jwt.Parse(strings.TrimPrefix(gotAuth, "Bearer "), func(token *jwt.Token) (interface{}, error) {
		return remoteJWT.PublicKey(), nil
	}, jwt.WithValidMethods([]string{"RS256"}), jwt.WithAudience(jwtAudience))
	if err != nil || !parsed.Valid {
		t.Fatalf("envd token: %v", err)
	}
	claims := parsed.Claims.(jwt.MapClaims)
	if claims["session_id"] != "sbx-1" {
		t.Fatalf("session_id=%v", claims["session_id"])
	}
}

func TestDataPlaneHopUsesPodFinderWhenStoreMisses(t *testing.T) {
	gin.SetMode(gin.TestMode)
	globalJWT := mustJWT(t)
	remoteJWT := mustJWT(t)
	envd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	defer envd.Close()
	remote := &Server{store: store.NewMemoryStore(), jwt: remoteJWT}
	remote.engine = gin.New()
	remote.engine.Any("/internal/v1/dataplane/:sandboxID/*proxyPath", remote.handleDataPlaneHop)
	if err := remote.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, globalJWT)), func(ctx context.Context, namespace, sandboxID string) (string, int, error) {
		if sandboxID != "sbx-1" {
			t.Fatalf("sandbox=%s", sandboxID)
		}
		return envdHost(t, envd), envdPort(t, envd), nil
	}); err != nil {
		t.Fatal(err)
	}
	token, err := globalJWT.GenerateHopToken("sbx-1", "cluster-b")
	if err != nil {
		t.Fatal(err)
	}
	front := httptest.NewServer(remote.engine)
	defer front.Close()
	req, err := http.NewRequest(http.MethodGet, front.URL+"/internal/v1/dataplane/sbx-1/health", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := front.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		t.Fatalf("status=%d", resp.StatusCode)
	}
}

func TestDataPlaneHopRejectsStoreSandboxInOtherNamespace(t *testing.T) {
	gin.SetMode(gin.TestMode)
	globalJWT := mustJWT(t)
	hits := 0
	envd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.WriteHeader(http.StatusNoContent)
	}))
	defer envd.Close()
	remoteStore := store.NewMemoryStore()
	if err := remoteStore.StoreSandbox(context.Background(), &store.SandboxInfo{
		SessionID: "sbx-1", Namespace: "other", PodIP: envdHost(t, envd), PodPort: envdPort(t, envd),
	}); err != nil {
		t.Fatal(err)
	}
	remote := &Server{store: remoteStore, jwt: mustJWT(t)}
	remote.engine = gin.New()
	remote.engine.Any("/internal/v1/dataplane/:sandboxID/*proxyPath", remote.handleDataPlaneHop)
	if err := remote.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, globalJWT)), nil); err != nil {
		t.Fatal(err)
	}
	token, err := globalJWT.generateHopToken("sbx-1", "cluster-b", "pool-gpu-2", false, nil, nil, e2b.EgressPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/internal/v1/dataplane/sbx-1/health", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	remote.engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadGateway || hits != 0 {
		t.Fatalf("status=%d hits=%d", rec.Code, hits)
	}
}

func TestDataPlaneHopRejectsOtherCluster(t *testing.T) {
	gin.SetMode(gin.TestMode)
	globalJWT := mustJWT(t)
	remote := &Server{jwt: mustJWT(t)}
	remote.engine = gin.New()
	remote.engine.Any("/internal/v1/dataplane/:sandboxID/*proxyPath", remote.handleDataPlaneHop)
	if err := remote.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, globalJWT)), nil); err != nil {
		t.Fatal(err)
	}
	token, err := globalJWT.GenerateHopToken("sbx-1", "other")
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/internal/v1/dataplane/sbx-1/health", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	remote.engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status=%d", rec.Code)
	}
}

func TestSealedDenyDoesNotForward(t *testing.T) {
	gin.SetMode(gin.TestMode)
	token := "sat-sealed"
	hits := 0
	cluster := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		w.WriteHeader(http.StatusOK)
	}))
	defer cluster.Close()
	global := grantServer(t, token, "cluster-b", true)
	global.jwt = mustJWT(t)
	if err := global.ConfigureDataPlane("cluster-a", "cluster-b="+cluster.URL, "", nil); err != nil {
		t.Fatal(err)
	}
	global.engine = gin.New()
	global.engine.Use(global.e2bAccessGate)
	front := httptest.NewServer(global.engine)
	defer front.Close()
	req, err := http.NewRequest(http.MethodPost, front.URL+"/api/execute", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("E2b-Sandbox-Id", "sbx-1")
	req.Header.Set("X-Access-Token", token)
	resp, err := front.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || hits != 0 {
		t.Fatalf("status=%d hits=%d", resp.StatusCode, hits)
	}
}

func TestDataPlaneEnvDPathReachesEnvD(t *testing.T) {
	gin.SetMode(gin.TestMode)
	globalJWT := mustJWT(t)
	var gotPath, gotAuth, gotSealedHeader string
	envd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		gotSealedHeader = r.Header.Get("X-Sandbox-Sealed")
		w.WriteHeader(http.StatusNoContent)
	}))
	defer envd.Close()
	remote := &Server{store: store.NewMemoryStore(), jwt: mustJWT(t)}
	remote.engine = gin.New()
	remote.engine.Any("/files", remote.handleLocalEnvD)
	remote.engine.Any("/process.Process/*path", remote.handleLocalEnvD)
	remote.engine.Any("/filesystem.Filesystem/ListDir", remote.handleLocalEnvD)
	remote.engine.Any("/filesystem.Filesystem/Move", remote.handleLocalEnvD)
	remote.engine.Any("/internal/v1/dataplane/:sandboxID/*proxyPath", remote.handleDataPlaneHop)
	if err := remote.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, globalJWT)), func(ctx context.Context, namespace, sandboxID string) (string, int, error) {
		return envdHost(t, envd), envdPort(t, envd), nil
	}); err != nil {
		t.Fatal(err)
	}
	sealedToken, err := globalJWT.generateHopToken("sbx-1", "cluster-b", "pool-gpu-2", true, []string{"/in"}, []string{"/out"}, e2b.EgressPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	openToken, err := globalJWT.generateHopToken("sbx-1", "cluster-b", "pool-gpu-2", false, nil, nil, e2b.EgressPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	front := httptest.NewServer(remote.engine)
	defer front.Close()
	send := func(path, token string, want int) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, front.URL+path, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := front.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != want || strings.Contains(string(body), "page not found") {
			t.Fatalf("%s status=%d body=%s", path, resp.StatusCode, body)
		}
	}
	send("/process.Process/Start", openToken, http.StatusNoContent)
	if gotPath != "/process.Process/Start" {
		t.Fatalf("path=%s", gotPath)
	}
	gotPath = ""
	send("/process.Process/Start", sealedToken, http.StatusForbidden)
	if gotPath != "" {
		t.Fatalf("sealed process call reached envd: %s", gotPath)
	}
	send("/files?path=/out/a", sealedToken, http.StatusForbidden)
	send("/files?path=/in/a", sealedToken, http.StatusNoContent)
	if gotPath != "/files" || gotSealedHeader != "" {
		t.Fatalf("path=%s sealedHeader=%s", gotPath, gotSealedHeader)
	}
	gotPath = ""
	sendBody(t, front.URL+"/filesystem.Filesystem/ListDir", sealedToken, `{"path":"/in"}`, http.StatusForbidden)
	if gotPath != "" {
		t.Fatalf("sealed list reached envd: %s", gotPath)
	}
	sendBody(t, front.URL+"/filesystem.Filesystem/ListDir", sealedToken, `{"path":"/out"}`, http.StatusNoContent)
	if gotPath != "/filesystem.Filesystem/ListDir" {
		t.Fatalf("path=%s", gotPath)
	}
	gotPath = ""
	forged := `{"source":"/in/a","destination":"/out/result.json"}`
	sendBody(t, front.URL+"/filesystem.Filesystem/Move", sealedToken, forged, http.StatusForbidden)
	sendBody(t, front.URL+"/internal/v1/dataplane/sbx-1/filesystem.Filesystem/Move", sealedToken, forged, http.StatusForbidden)
	if gotPath != "" {
		t.Fatalf("sealed move reached envd: %s", gotPath)
	}
	sendBody(t, front.URL+"/internal/v1/dataplane/sbx-1/filesystem.Filesystem/Move", sealedToken, `{"source":"/in/a","destination":"/in/b"}`, http.StatusNoContent)
	if gotPath != "/filesystem.Filesystem/Move" {
		t.Fatalf("path=%s", gotPath)
	}
	parsed, err := jwt.Parse(strings.TrimPrefix(gotAuth, "Bearer "), func(token *jwt.Token) (any, error) {
		return remote.jwt.publicKey, nil
	}, jwt.WithValidMethods([]string{"RS256"}))
	if err != nil || !parsed.Valid {
		t.Fatalf("envd token: %v", err)
	}
	claims, _ := parsed.Claims.(jwt.MapClaims)
	if claims["sealed"] != true || fmtClaim(claims["inputs"]) != "/in" || fmtClaim(claims["outputs"]) != "/out" {
		t.Fatalf("claims=%v", claims)
	}
}

func sendBody(t *testing.T, rawURL, token, payload string, want int) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, rawURL, strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != want {
		t.Fatalf("%s status=%d body=%s", rawURL, resp.StatusCode, body)
	}
}

func fmtClaim(v any) string {
	switch item := v.(type) {
	case string:
		return item
	case []any:
		parts := make([]string, 0, len(item))
		for _, one := range item {
			parts = append(parts, fmt.Sprint(one))
		}
		return strings.Join(parts, ",")
	default:
		return ""
	}
}

func grantServer(t *testing.T, token, cluster string, sealed bool) *Server {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).Build()
	g := &runtimev1alpha1.SandboxGrant{ObjectMeta: metav1.ObjectMeta{Name: "gr-1", Namespace: "ns"}}
	if err := cl.Create(context.Background(), g); err != nil {
		t.Fatal(err)
	}
	g.Status.Sandboxes = []runtimev1alpha1.GrantSandboxRef{{
		ID: "sbx-1", Role: "measurement", State: runtimev1alpha1.SandboxRunning,
		AccessTokenHash: grant.HashKey(token), Cluster: cluster, Sealed: sealed,
		Inputs: []string{"/in"}, Outputs: []string{"/out"},
	}}
	if err := cl.Status().Update(context.Background(), g); err != nil {
		t.Fatal(err)
	}
	return &Server{grants: grant.New(grant.Options{Client: cl, Namespace: "ns", Now: time.Now})}
}

func mustJWT(t *testing.T) *JWTManager {
	t.Helper()
	mgr, err := NewJWTManager(nil)
	if err != nil {
		t.Fatal(err)
	}
	return mgr
}

func mustPEM(t *testing.T, mgr *JWTManager) []byte {
	t.Helper()
	pem, err := mgr.GetPublicKeyPEM()
	if err != nil {
		t.Fatal(err)
	}
	return pem
}

func envdHost(t *testing.T, srv *httptest.Server) string {
	t.Helper()
	return strings.Split(strings.TrimPrefix(srv.URL, "http://"), ":")[0]
}

func envdPort(t *testing.T, srv *httptest.Server) int {
	t.Helper()
	var port int
	if _, err := fmtSscanf(strings.Split(strings.TrimPrefix(srv.URL, "http://"), ":")[1], &port); err != nil {
		t.Fatal(err)
	}
	return port
}

func fmtSscanf(raw string, port *int) (int, error) {
	n := 0
	for _, c := range raw {
		if c < '0' || c > '9' {
			return 0, errNotPort
		}
		n = n*10 + int(c-'0')
	}
	*port = n
	return 1, nil
}

var errNotPort = errString("not a port")

type errString string

func (e errString) Error() string { return string(e) }
