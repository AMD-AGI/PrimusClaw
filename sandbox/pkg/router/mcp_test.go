// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/authz"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

const (
	sandboxMCPInitBody = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}`
	sandboxMCPToken    = "Bearer ak-admin"
)

// wantSandboxMCPTools lists the 29 tool names of the Agent Sandbox MCP server, sorted.
var wantSandboxMCPTools = []string{
	"admin_default_quota_get", "admin_default_quota_put", "admin_owner_policy_delete",
	"admin_owner_policy_get", "admin_owner_policy_list", "admin_owner_policy_put",
	"admin_user_quota_delete", "admin_user_quota_get", "admin_user_quota_put",
	"sandbox_create", "sandbox_get", "sandbox_get_network", "sandbox_gpu_status",
	"sandbox_health", "sandbox_jobs_status", "sandbox_key_create", "sandbox_key_kill_sandbox",
	"sandbox_key_list", "sandbox_key_list_sandboxes", "sandbox_key_revoke", "sandbox_kill",
	"sandbox_list", "sandbox_set_network", "sandbox_set_timeout", "template_create",
	"template_delete", "template_get", "template_list", "template_update",
}

// sandboxMCPRouter returns a fully routed Server with auth on, whose identity answers for a system admin and whose Workload Manager is wm.
func sandboxMCPRouter(t *testing.T, wm http.HandlerFunc) *Server {
	t.Helper()
	gin.SetMode(gin.TestMode)

	idServer := httptest.NewServer(introspectAnswer("admin-1", "admin@example.com", "primus:system-admin"))
	t.Cleanup(idServer.Close)
	wmServer := httptest.NewServer(wm)
	t.Cleanup(wmServer.Close)

	cfg := DefaultConfig()
	cfg.EnableAuth = true
	cfg.Identity = identity.NewClient(idServer.URL, "agent-sandbox", "secret", "")
	cfg.Authz = authz.NewClient(adminGroupReviewer{}, "primus:")
	cfg.WorkloadManagerURL = wmServer.URL
	s := &Server{cfg: cfg, store: store.NewMemoryStore()}
	s.setupRoutes()
	return s
}

// sandboxMCPPost sends one JSON-RPC body to /sandbox/mcp through the full route table.
func sandboxMCPPost(t *testing.T, s *Server, body string, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/sandbox/mcp", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	s.engine.ServeHTTP(rec, req)
	return rec
}

// TestSandboxMCPRefusedWithoutRouterAuth checks that the endpoint is refused when the Router does not authenticate callers.
func TestSandboxMCPRefusedWithoutRouterAuth(t *testing.T) {
	gin.SetMode(gin.TestMode)
	cfg := DefaultConfig()
	cfg.EnableAuth = false
	s := &Server{cfg: cfg, store: store.NewMemoryStore()}
	s.setupRoutes()

	rec := sandboxMCPPost(t, s, sandboxMCPInitBody, nil)
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.Contains(t, rec.Body.String(), "sandbox_mcp_unavailable")
}

// TestSandboxMCPRequiresCredential checks that a request without a credential is refused.
func TestSandboxMCPRequiresCredential(t *testing.T) {
	s := sandboxMCPRouter(t, nil)

	rec := sandboxMCPPost(t, s, sandboxMCPInitBody, nil)
	assert.Equal(t, http.StatusUnauthorized, rec.Code)
}

// TestSandboxMCPListsItsTools checks the initialize and tools/list answers.
func TestSandboxMCPListsItsTools(t *testing.T) {
	s := sandboxMCPRouter(t, nil)
	auth := map[string]string{"Authorization": sandboxMCPToken}

	rec := sandboxMCPPost(t, s, sandboxMCPInitBody, auth)
	require.Equal(t, http.StatusOK, rec.Code)
	var init struct {
		Result struct {
			ProtocolVersion string `json:"protocolVersion"`
			ServerInfo      struct {
				Name string `json:"name"`
			} `json:"serverInfo"`
		} `json:"result"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &init))
	assert.Equal(t, "2025-06-18", init.Result.ProtocolVersion)
	assert.Equal(t, "agent-sandbox", init.Result.ServerInfo.Name)

	rec = sandboxMCPPost(t, s, `{"jsonrpc":"2.0","id":2,"method":"tools/list"}`, auth)
	require.Equal(t, http.StatusOK, rec.Code)
	var list struct {
		Result struct {
			Tools []struct {
				Name        string          `json:"name"`
				InputSchema json.RawMessage `json:"inputSchema"`
				Annotations map[string]bool `json:"annotations"`
			} `json:"tools"`
		} `json:"result"`
	}
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &list))

	names := make([]string, 0, len(list.Result.Tools))
	for _, tool := range list.Result.Tools {
		names = append(names, tool.Name)
		assert.NotEmpty(t, tool.InputSchema, tool.Name)
		if tool.Name == "sandbox_list" {
			assert.True(t, tool.Annotations["readOnlyHint"], "sandbox_list is read-only")
		}
	}
	sort.Strings(names)
	assert.Equal(t, wantSandboxMCPTools, names)
}

// TestSandboxMCPCallReachesRouteWithCallerCredential checks that a tool call reaches its route with the caller credential.
func TestSandboxMCPCallReachesRouteWithCallerCredential(t *testing.T) {
	type seen struct{ auth, path, query string }
	calls := make(chan seen, 1)
	s := sandboxMCPRouter(t, func(w http.ResponseWriter, r *http.Request) {
		calls <- seen{r.Header.Get("Authorization"), r.URL.Path, r.URL.RawQuery}
		_, _ = w.Write([]byte(`{"maxSandboxes":4}`))
	})

	body := `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"admin_default_quota_get","arguments":{"workspace":"ws1"}}}`
	rec := sandboxMCPPost(t, s, body, map[string]string{"Authorization": sandboxMCPToken})
	require.Equal(t, http.StatusOK, rec.Code)

	got := <-calls
	assert.Equal(t, sandboxMCPToken, got.auth)
	assert.Equal(t, "/v1/admin/owner-policy/default", got.path)
	assert.Equal(t, "workspace=ws1", got.query)
	assert.Contains(t, rec.Body.String(), `\"maxSandboxes\": 4`)
	assert.NotContains(t, rec.Body.String(), `"isError":true`)
}

// TestSandboxMCPRejectsUnknownToolAndBadArguments checks that unknown tools and invalid arguments answer invalid params.
func TestSandboxMCPRejectsUnknownToolAndBadArguments(t *testing.T) {
	s := sandboxMCPRouter(t, nil)
	auth := map[string]string{"Authorization": sandboxMCPToken}

	unknown := `{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"no_such_tool","arguments":{}}}`
	rec := sandboxMCPPost(t, s, unknown, auth)
	assert.Contains(t, rec.Body.String(), `"code":-32602`)

	missing := `{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"sandbox_get","arguments":{}}}`
	rec = sandboxMCPPost(t, s, missing, auth)
	assert.Contains(t, rec.Body.String(), `"code":-32602`)

	wrongType := `{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"sandbox_set_timeout","arguments":{"sandboxID":"sb-1","timeout":"soon"}}}`
	rec = sandboxMCPPost(t, s, wrongType, auth)
	assert.Contains(t, rec.Body.String(), `"code":-32602`)
}

// TestSandboxMCPCreateAnswerOmitsCredentials checks that a create answer hides credentials and names them.
func TestSandboxMCPCreateAnswerOmitsCredentials(t *testing.T) {
	got, ok := createResult(map[string]any{
		"id":              "sb-1",
		"envdAccessToken": "tok",
		"sshPrivateKey":   "key",
	}, "key-1").(map[string]any)
	require.True(t, ok)
	assert.NotContains(t, got, "envdAccessToken")
	assert.NotContains(t, got, "sshPrivateKey")
	assert.Equal(t, "sb-1", got["id"])
	assert.Equal(t, "key-1", got["idempotencyKey"])
	assert.Equal(t, []string{"envdAccessToken", "sshPrivateKey"}, got["omittedCredentials"])
}

// TestSandboxMCPCreateRejectsBadIdempotencyKey checks that an invalid idempotency key is refused before any request.
func TestSandboxMCPCreateRejectsBadIdempotencyKey(t *testing.T) {
	s := sandboxMCPRouter(t, func(http.ResponseWriter, *http.Request) {
		t.Fatal("an invalid create must not reach the Workload Manager")
	})

	body := `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"sandbox_create","arguments":{"templateID":"t1","idempotencyKey":"Bad Key"}}}`
	rec := sandboxMCPPost(t, s, body, map[string]string{"Authorization": sandboxMCPToken})
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), `"isError":true`)
	assert.Contains(t, rec.Body.String(), "idempotency key")
}

// TestSandboxMCPReportsTruncatedUpstreamAsFailure checks that a cut upstream body is a failed call, with and without progress.
func TestSandboxMCPReportsTruncatedUpstreamAsFailure(t *testing.T) {
	s := sandboxMCPRouter(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"maxSandboxes":`))
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	})

	for name, meta := range map[string]string{"plain": "", "progress": `,"_meta":{"progressToken":"p-1"}`} {
		t.Run(name, func(t *testing.T) {
			body := `{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{"name":"admin_default_quota_get","arguments":{}` + meta + `}}`
			rec := sandboxMCPPost(t, s, body, map[string]string{"Authorization": sandboxMCPToken})
			require.Equal(t, http.StatusOK, rec.Code)
			assert.Contains(t, rec.Body.String(), `"isError":true`)
			assert.Contains(t, rec.Body.String(), "the upstream ended before the answer was complete")
		})
	}
}

// TestProxyRequestAbortsOnTruncatedUpstream checks that a cut sandbox body aborts the response.
func TestProxyRequestAbortsOnTruncatedUpstream(t *testing.T) {
	gin.SetMode(gin.TestMode)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":`))
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	}))
	defer upstream.Close()

	mgr, err := NewJWTManager(nil)
	require.NoError(t, err)
	s := &Server{jwt: mgr, store: store.NewMemoryStore()}
	engine := gin.New()
	engine.GET("/proxy", func(c *gin.Context) { s.proxyRequest(c, upstream.URL, "session-1") })

	assert.PanicsWithValue(t, http.ErrAbortHandler, func() {
		engine.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/proxy", nil))
	})
}

// TestSandboxMCPForwardsOnlyTheCheckedCredential checks that a tool call carries the authenticated credential alone.
func TestSandboxMCPForwardsOnlyTheCheckedCredential(t *testing.T) {
	type seen struct{ auth, apiKey string }
	calls := make(chan seen, 1)
	s := sandboxMCPRouter(t, func(w http.ResponseWriter, r *http.Request) {
		calls <- seen{r.Header.Get("Authorization"), r.Header.Get(identity.APIKeyHeader)}
		_, _ = w.Write([]byte(`[]`))
	})
	body := `{"jsonrpc":"2.0","id":11,"method":"tools/call","params":{"name":"sandbox_list","arguments":{}}}`

	for name, headers := range map[string]map[string]string{
		"both headers": {"Authorization": sandboxMCPToken, identity.APIKeyHeader: "ak-other"},
		"api key only": {identity.APIKeyHeader: "ak-admin"},
	} {
		t.Run(name, func(t *testing.T) {
			rec := sandboxMCPPost(t, s, body, headers)
			require.Equal(t, http.StatusOK, rec.Code)
			require.NotContains(t, rec.Body.String(), `"isError":true`)
			assert.Equal(t, seen{auth: sandboxMCPToken}, <-calls)
		})
	}
}

// sandboxMCPGrants returns a grant service holding one active key and one revoked key.
func sandboxMCPGrants(t *testing.T, activeKey, revokedKey string) *grant.Service {
	t.Helper()
	scheme := runtime.NewScheme()
	require.NoError(t, runtimev1alpha1.AddToScheme(scheme))
	cl := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).Build()
	for name, g := range map[string]struct{ key, state string }{
		"gr-active":  {activeKey, runtimev1alpha1.GrantStateActive},
		"gr-revoked": {revokedKey, runtimev1alpha1.GrantStateRevoked},
	} {
		obj := &runtimev1alpha1.SandboxGrant{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "ns"}}
		require.NoError(t, cl.Create(context.Background(), obj))
		obj.Status.State = g.state
		obj.Status.KeyHashes = map[string]string{"measurement": grant.HashKey(g.key)}
		require.NoError(t, cl.Status().Update(context.Background(), obj))
	}
	return grant.New(grant.Options{Client: cl, Namespace: "ns", Now: time.Now})
}

// TestSandboxMCPAcceptsSandboxKeys checks that a live sandbox key connects and that each route still authorizes it.
func TestSandboxMCPAcceptsSandboxKeys(t *testing.T) {
	calls := make(chan string, 1)
	s := sandboxMCPRouter(t, func(w http.ResponseWriter, r *http.Request) {
		calls <- r.Header.Get("Authorization")
		_, _ = w.Write([]byte(`[]`))
	})
	s.WithGrants(sandboxMCPGrants(t, "e2b_live", "e2b_gone"))

	for _, headers := range []map[string]string{
		{"Authorization": "Bearer e2b_live"},
		{identity.APIKeyHeader: "e2b_live"},
	} {
		rec := sandboxMCPPost(t, s, sandboxMCPInitBody, headers)
		require.Equal(t, http.StatusOK, rec.Code, headers)
	}
	for _, key := range []string{"e2b_unknown", "e2b_gone"} {
		rec := sandboxMCPPost(t, s, sandboxMCPInitBody, map[string]string{identity.APIKeyHeader: key})
		assert.Equal(t, http.StatusUnauthorized, rec.Code, key)
	}

	list := `{"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"sandbox_list","arguments":{}}}`
	rec := sandboxMCPPost(t, s, list, map[string]string{identity.APIKeyHeader: "e2b_live"})
	require.NotContains(t, rec.Body.String(), `"isError":true`)
	assert.Equal(t, "Bearer e2b_live", <-calls)

	admin := `{"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"admin_default_quota_get","arguments":{}}}`
	rec = sandboxMCPPost(t, s, admin, map[string]string{identity.APIKeyHeader: "e2b_live"})
	assert.Contains(t, rec.Body.String(), `"isError":true`)
	assert.Contains(t, rec.Body.String(), `\"status\": 401`)
}

// TestSandboxMCPRejectsMalformedMetadataFilter checks that an unreadable filter fails instead of listing everything.
func TestSandboxMCPRejectsMalformedMetadataFilter(t *testing.T) {
	s := sandboxMCPRouter(t, func(http.ResponseWriter, *http.Request) {
		t.Error("a malformed filter must not reach the Workload Manager")
	})

	body := `{"jsonrpc":"2.0","id":14,"method":"tools/call","params":{"name":"sandbox_list","arguments":{"metadata":"team=%ZZ"}}}`
	rec := sandboxMCPPost(t, s, body, map[string]string{"Authorization": sandboxMCPToken})
	assert.Contains(t, rec.Body.String(), `"isError":true`)
	assert.Contains(t, rec.Body.String(), "invalid_metadata_query")
}

// TestSandboxMCPBoundsTheBodyRead checks that a stalled body is cut off while a long call with a full body completes.
func TestSandboxMCPBoundsTheBodyRead(t *testing.T) {
	prev := sandboxMCPBodyTimeout
	sandboxMCPBodyTimeout = 100 * time.Millisecond
	t.Cleanup(func() { sandboxMCPBodyTimeout = prev })

	s := sandboxMCPRouter(t, func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(300 * time.Millisecond)
		_, _ = w.Write([]byte(`{"maxSandboxes":4}`))
	})
	front := httptest.NewServer(s.engine)
	t.Cleanup(front.Close)

	conn, err := net.Dial("tcp", front.Listener.Addr().String())
	require.NoError(t, err)
	defer conn.Close()
	_, err = io.WriteString(conn, "POST /sandbox/mcp HTTP/1.1\r\nHost: router\r\nAuthorization: "+sandboxMCPToken+
		"\r\nContent-Length: 100\r\n\r\n{")
	require.NoError(t, err)
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(5*time.Second)))
	status, err := bufio.NewReader(conn).ReadString('\n')
	require.NoError(t, err)
	assert.Contains(t, status, "400")

	body := `{"jsonrpc":"2.0","id":15,"method":"tools/call","params":{"name":"admin_default_quota_get","arguments":{}}}`
	req, err := http.NewRequest(http.MethodPost, front.URL+"/sandbox/mcp", strings.NewReader(body))
	require.NoError(t, err)
	req.Header.Set("Authorization", sandboxMCPToken)
	resp, err := front.Client().Do(req)
	require.NoError(t, err)
	defer resp.Body.Close()
	got, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	assert.Contains(t, string(got), `\"maxSandboxes\": 4`)
}

// TestSandboxMCPStreamsProgressWhileACallRuns checks that progress is streamed while a call runs.
func TestSandboxMCPStreamsProgressWhileACallRuns(t *testing.T) {
	prev := sandboxMCPProgressInterval
	sandboxMCPProgressInterval = 5 * time.Millisecond
	t.Cleanup(func() { sandboxMCPProgressInterval = prev })

	s := sandboxMCPRouter(t, func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(80 * time.Millisecond)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	body := `{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"admin_default_quota_get","arguments":{},"_meta":{"progressToken":"p-1"}}}`
	rec := sandboxMCPPost(t, s, body, map[string]string{"Authorization": sandboxMCPToken})
	require.Equal(t, http.StatusOK, rec.Code)
	assert.Equal(t, "text/event-stream", rec.Header().Get("Content-Type"))
	assert.GreaterOrEqual(t, strings.Count(rec.Body.String(), "notifications/progress"), 2)
	assert.Contains(t, rec.Body.String(), `"id":9`)
}
