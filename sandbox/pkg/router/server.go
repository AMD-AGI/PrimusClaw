// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

// Package router implements the API Gateway / data-plane server for agent-sandbox.
package router

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
	"k8s.io/client-go/kubernetes"
	"sigs.k8s.io/agent-sandbox/pkg/authz"
	"sigs.k8s.io/agent-sandbox/pkg/cmdlog"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/nsadmission"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// Config holds Router configuration.
type Config struct {
	Port                  int
	MaxConcurrentRequests int
	EnableAuth            bool
	// Identity validates caller credentials on /v1 when EnableAuth is set.
	Identity *identity.Client
	// Authz resolves the caller's platform role. nil reads the role from the token.
	Authz              authz.RoleSource
	WorkloadManagerURL string
	Namespace          string
	// Namespaces decides which namespaces /v1/namespaces/:namespace serves.
	// nil admits every namespace.
	Namespaces *nsadmission.Admitter

	// ShutdownDelay is how long the Router keeps accepting new requests after
	// Run's context ends, while /health/ready already answers 503 -- the
	// in-process counterpart of kube-apiserver's --shutdown-delay-duration. It
	// covers the time the Service endpoints and the gateway in front of them
	// need to stop sending this replica new requests. A preStop sleep does the
	// same before the signal arrives; this is the part that still works where
	// preStop is unavailable.
	ShutdownDelay time.Duration
	// ShutdownTimeout bounds how long in-flight requests (proxied sandbox
	// calls, SSE streams) may run after the listener closes. When it expires
	// the remaining connections are closed. Zero means DefaultShutdownTimeout.
	// terminationGracePeriodSeconds must cover preStop + ShutdownDelay + this.
	ShutdownTimeout time.Duration
}

// DefaultShutdownTimeout is used when Config.ShutdownTimeout is zero.
const DefaultShutdownTimeout = 30 * time.Second

// DefaultConfig returns sensible defaults.
func DefaultConfig() Config {
	return Config{
		Port:                  8080,
		MaxConcurrentRequests: 1000,
		EnableAuth:            true,
		Namespace:             "default",
	}
}

// Server is the Router HTTP server.
type Server struct {
	cfg            Config
	store          store.Store
	sessionManager SessionManager
	engine         *gin.Engine
	jwt            *JWTManager
	grants         *grant.Service
	// dp is the cross-cluster data-plane hop. Empty routes keep every sandbox local.
	dp dataPlane
	// locator finds the cluster of a Workload session; nil keeps every invocation local.
	locator WorkloadLocator
	// envdPods lists every envd Pod of a sandbox Workload in this cluster; nil
	// reads the one Pod localSandbox resolves.
	envdPods EnvDPodsFunc

	// policies caches the sealed allow-list of grant sandboxes by sandbox id.
	policyMu sync.Mutex
	policies map[string]cachedPolicy
	// egressStore records the egress policy of Workload sessions; nil when
	// envd tokens carry none. egressCache holds it briefly by session id.
	egressStore EgressStore
	egressHosts []string
	egressMu    sync.Mutex
	egressCache map[string]cachedEgress
	// tickets caches verified data-plane tickets by sandbox id and access token hash.
	ticketMu sync.Mutex
	tickets  map[string]cachedTicket

	// Readiness edge tracking, so the log records transitions rather than every
	// probe. Guarded because readiness is served concurrently.
	readyMu        sync.Mutex
	wasReady       bool
	notReadySince  time.Time
	lastUnreadyLog time.Time

	// draining is set once Run's context ends: from then on /health/ready
	// answers 503 so the replica leaves every endpoint list, while requests
	// already in flight are allowed to finish.
	draining atomic.Bool
	// shutdownDelayHook, when set, replaces time.After for the shutdown delay.
	shutdownDelayHook func(time.Duration) <-chan time.Time
}

// New creates a new Router server.
//
// Returns an error rather than a degraded server when the JWT identity cannot
// be reconciled: see EnsureJWTIdentity for why signing with an unverifiable
// key is worse than not starting at all.
func New(
	ctx context.Context,
	cfg Config,
	st store.Store,
	clientset kubernetes.Interface,
) (*Server, error) {
	s := &Server{
		cfg:   cfg,
		store: st,
	}
	s.sessionManager = NewSessionManager(st)

	// Initialize JWT manager — reconcile the RSA key pair with the Router
	// identity Secret that Workload Manager injects into sandbox Pods.
	mgr, err := NewJWTManager(clientset)
	if err != nil {
		return nil, fmt.Errorf("JWT: generate key pair: %w", err)
	}
	if err := mgr.EnsureJWTIdentity(ctx); err != nil {
		return nil, fmt.Errorf("JWT: identity not reconciled with secret %s/%s: %w",
			IdentityNamespace, IdentitySecretName, err)
	}
	s.jwt = mgr
	log.Info("JWT: RSA key pair ready")

	s.setupRoutes()
	return s, nil
}

// registerTemplateRoutes adds the template CRUD routes to g.
func registerTemplateRoutes(g *gin.RouterGroup, h gin.HandlerFunc) {
	g.POST("", h)
	g.POST("/stream", h) // SSE streaming template creation
	g.GET("", h)
	g.GET("/:namespace/:name", h)
	g.PUT("/:namespace/:name", h)
	g.DELETE("/:namespace/:name", h)
}

// proxyExtTemplatesToWM forwards an /ext/v1/templates request to the Workload
// Manager /v1/templates route of the same method and suffix.
func (s *Server) proxyExtTemplatesToWM(c *gin.Context) {
	u := c.Request.URL
	u.Path = "/v1" + strings.TrimPrefix(u.Path, "/ext/v1")
	if u.RawPath != "" {
		u.RawPath = "/v1" + strings.TrimPrefix(u.RawPath, "/ext/v1")
	}
	s.proxyToWM(c)
}

// setupRoutes configures HTTP routes.
// Router serves as the **unified API gateway**: all external traffic enters here.
// - Data-plane routes (invocations) are handled locally (session routing + reverse proxy to Pod).
// - Control-plane routes (session list, templates, policy) are reverse-proxied to Workload Manager.
func (s *Server) setupRoutes() {
	s.engine = gin.New()
	// Recovers panics, and lets an aborted response abort the client's too.
	s.engine.Use(routerRecovery(gin.DefaultErrorWriter))
	s.engine.Use(metricsMiddleware())
	// E2B data plane. Runs before other routes and only when both headers are set.
	s.engine.Use(s.e2bAccessGate)

	// Health check endpoints (no concurrency limit)
	s.engine.GET("/health/live", s.handleHealthLive)
	s.engine.GET("/health/ready", s.handleHealthReady)
	s.engine.GET("/health", s.handleHealthLive)
	s.engine.GET("/metrics", metricsHandler(s.refreshMetrics))

	// Agent Sandbox MCP server; its tools call the routes below with the caller's credential.
	s.registerSandboxMCPRoute()

	// API v1 routes with concurrency limiting
	v1 := s.engine.Group("/v1")
	v1.Use(s.concurrencyLimitMiddleware())

	// Caller authentication (default on). --enable-auth=false registers no
	// middleware. Otherwise every /v1 request must carry a credential the
	// identity provider accepts; a missing identity client fails closed.
	if s.cfg.EnableAuth {
		// Strip caller-asserted identity only when it is replaced by a verified
		// identity. In explicitly unauthenticated deployments, retain the legacy
		// upstream-provided identity headers.
		v1.Use(stripUntrustedIdentityHeaders())
	}
	// An invocation forwarded by the managing Router carries its verified caller.
	v1.Use(s.invokeHopMiddleware())
	if s.cfg.EnableAuth {
		v1.Use(s.callerAuthMiddleware())
		log.Info("caller auth middleware enabled on /v1/ routes")
	}

	// ── Data plane: invocation routes (handled locally) ──────────────────
	// CodeInterpreter invocations (support all standard HTTP methods)
	// GET: file download, directory listing, health check, session output, terminal screen
	// POST: execute commands, upload files, create sessions
	// DELETE: delete files, destroy sessions
	// PUT/PATCH: reserved for future use
	//
	// Namespace admission (403 namespace_not_admitted, see package
	// nsadmission): a request without a session ID is judged by the URL
	// namespace in this middleware; a request with one
	// is judged in handleInvoke by the namespace its sandbox lives in, before
	// any invocation, port proxy or tunnel.
	namespaced := v1.Group("/namespaces/:namespace", s.namespaceAdmissionMiddleware())
	namespaced.GET("/code-interpreters/:name/invocations/*path", s.handleCodeInterpreterInvoke)
	namespaced.POST("/code-interpreters/:name/invocations/*path", s.handleCodeInterpreterInvoke)
	namespaced.DELETE("/code-interpreters/:name/invocations/*path", s.handleCodeInterpreterInvoke)
	namespaced.PUT("/code-interpreters/:name/invocations/*path", s.handleCodeInterpreterInvoke)
	namespaced.PATCH("/code-interpreters/:name/invocations/*path", s.handleCodeInterpreterInvoke)

	// ── Control plane: proxied to Workload Manager ───────────────────────
	// Sandbox session list
	v1.GET("/code-interpreter/sessions", s.proxyToWM)

	// Template management (CRUD). /ext/v1/templates serves the same routes
	// with the same caller authentication.
	registerTemplateRoutes(v1.Group("/templates"), s.proxyToWM)
	ext := s.engine.Group("/ext/v1/templates")
	ext.Use(s.concurrencyLimitMiddleware())
	if s.cfg.EnableAuth {
		ext.Use(stripUntrustedIdentityHeaders(), s.callerAuthMiddleware())
	}
	registerTemplateRoutes(ext, s.proxyExtTemplatesToWM)

	// Sandbox policy management (proxied to WM).
	// Dual-read: one segment is a legacy or percent-encoded session id.
	v1.GET("/sandbox/sessions/:namespace/policy", s.proxyToWM)
	v1.PATCH("/sandbox/sessions/:namespace/policy", s.proxyToWM)
	v1.GET("/sandbox/sessions/:namespace/logs", s.proxyToWM)
	v1.GET("/sandbox/sessions/:namespace/:name/policy", s.proxyToWM)
	v1.PATCH("/sandbox/sessions/:namespace/:name/policy", s.proxyToWM)
	v1.GET("/sandbox/sessions/:namespace/:name/logs", s.proxyToWM)

	// Owner policy templates (system-admin only, checked by WM).
	v1.GET("/admin/owner-policy/templates", s.proxyToWM)
	v1.GET("/admin/owner-policy/templates/:name", s.proxyToWM)
	v1.PUT("/admin/owner-policy/templates/:name", s.proxyToWM)
	v1.DELETE("/admin/owner-policy/templates/:name", s.proxyToWM)
	// Owner policy quotas (system-admin only, checked by WM). A user id may
	// hold an encoded slash, which the decoded path shows as one.
	v1.GET("/admin/owner-policy/owners/*userId", s.proxyToWM)
	v1.PUT("/admin/owner-policy/owners/*userId", s.proxyToWM)
	v1.DELETE("/admin/owner-policy/owners/*userId", s.proxyToWM)
	v1.GET("/admin/owner-policy/default", s.proxyToWM)
	v1.PUT("/admin/owner-policy/default", s.proxyToWM)

	// WM health (proxied for unified /v1/health)
	v1.GET("/health", s.proxyToWM)

	// Grant admin API. Outside /v1 so --enable-auth does not replace the
	// caller service-account token. Workload Manager checks that token.
	grants := s.engine.Group("/internal/v1/grants")
	grants.POST("", s.proxyToWM)
	grants.GET("/:grantId", s.proxyToWM)
	grants.DELETE("/:grantId", s.proxyToWM)
	grants.PATCH("/:grantId", s.proxyToWM)

	// Data-plane hop from the managing cluster. The caller is another Router,
	// authenticated by a hop token, not by an E2B access token.
	s.engine.Any("/internal/v1/dataplane/:sandboxID/*proxyPath", s.handleDataPlaneHop)
	// The same hop, when the path that arrives is already the envd path.
	// A prefix strip in front of this Router otherwise ends in gin's 404 page.
	for _, path := range []string{
		"/files", "/files/*path",
		"/process.Process/*path",
		"/filesystem.Filesystem/*path",
		"/api/files", "/api/files/*path",
		"/api/execute", "/api/execute/*path",
	} {
		s.engine.Any(path, s.handleLocalEnvD)
	}

	// E2B control plane. Outside /v1 so SaFE auth does not replace X-API-KEY.
	// Workload Manager resolves the key. A missing key is rejected here.
	// An upstream-only Router refuses these routes.
	// SDK 2.51+ uses POST /v2/sandboxes and POST /v2/sandboxes/{id}/connect.
	// /ext/v1/sandboxes holds the extension routes and /ext/v1/keys the sandbox keys.
	s.engine.POST("/sandboxes", s.proxyE2B)
	s.engine.GET("/sandboxes", s.proxyE2B)
	s.engine.GET("/sandboxes/:sandboxID", s.proxyE2B)
	s.engine.DELETE("/sandboxes/:sandboxID", s.proxyE2B)
	s.engine.POST("/sandboxes/:sandboxID/connect", s.proxyE2B)
	s.engine.POST("/sandboxes/:sandboxID/timeout", s.proxyE2B)
	s.engine.GET("/sandboxes/metrics", s.proxyE2B)
	s.engine.GET("/sandboxes/:sandboxID/metrics", s.proxyE2B)
	s.engine.GET("/sandboxes/:sandboxID/logs", s.proxyE2B)
	s.engine.POST("/v2/sandboxes", s.proxyE2B)
	s.engine.GET("/v2/sandboxes", s.proxyE2B)
	s.engine.POST("/v2/sandboxes/:sandboxID/connect", s.proxyE2B)
	s.engine.GET("/v2/sandboxes/:sandboxID/logs", s.proxyE2B)
	// Compatibility aliases, each forwarded as its standard E2B route.
	s.engine.PATCH("/sandboxes/:sandboxID", s.proxyE2BAs(http.MethodPost, "/timeout"))
	s.engine.PATCH("/v2/sandboxes/:sandboxID", s.proxyE2BAs(http.MethodPost, "/timeout"))
	s.engine.GET("/v2/sandboxes/:sandboxID", s.proxyE2BAs(http.MethodGet, ""))
	s.engine.DELETE("/v2/sandboxes/:sandboxID", s.proxyE2BAs(http.MethodDelete, ""))
	s.engine.POST("/v2/sandboxes/:sandboxID/timeout", s.proxyE2BAs(http.MethodPost, "/timeout"))
	s.engine.GET("/v2/sandboxes/:sandboxID/metrics", s.proxyE2BAs(http.MethodGet, "/metrics"))
	s.engine.GET("/ext/v1/sandboxes", s.proxyE2B)
	s.engine.GET("/ext/v1/sandboxes/:sandboxID", s.proxyE2B)
	s.engine.GET("/ext/v1/sandboxes/:sandboxID/network", s.proxyE2B)
	s.engine.PUT("/ext/v1/sandboxes/:sandboxID/network", s.proxyE2B)
	s.engine.POST("/ext/v1/keys", s.proxyE2B)
	s.engine.GET("/ext/v1/keys", s.proxyE2B)
	s.engine.DELETE("/ext/v1/keys/:keyID", s.proxyE2B)
	s.engine.GET("/ext/v1/keys/:keyID/sandboxes", s.proxyE2B)
	s.engine.DELETE("/ext/v1/keys/:keyID/sandboxes/:sandboxID", s.proxyE2B)
	// Data-plane ticket for the cluster Router of a sandbox. The caller holds
	// the sandbox access token, not an API key.
	s.engine.POST(dataPlaneTicketRoute, s.handleDataPlaneTicket)
}

// namespaceAdmissionMiddleware rejects a request without a session ID whose
// URL namespace the configured selector does not admit; such a request would
// create a sandbox in that namespace. A request with a session ID passes: the
// URL namespace says nothing about where its sandbox lives (clients put a
// default namespace there), so handleInvoke judges the session's own
// namespace instead. See package nsadmission for the status codes.
func (s *Server) namespaceAdmissionMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.GetHeader("x-session-id") == "" && !s.cfg.Namespaces.Gate(c, c.Param("namespace")) {
			return
		}
		c.Next()
	}
}

// Run starts the HTTP server and, when ctx ends, drains it.
func (s *Server) Run(ctx context.Context) error {
	ln, err := net.Listen("tcp", fmt.Sprintf(":%d", s.cfg.Port))
	if err != nil {
		return err
	}
	return s.Serve(ctx, ln)
}

// Serve serves on ln until ctx ends, then drains the way a Kubernetes Pod is
// expected to: readiness fails at once, new requests are still accepted for
// ShutdownDelay, then the listener closes and in-flight requests get up to
// ShutdownTimeout to finish. Only connections still open after that are cut.
// Cutting them is returned as ErrDrainIncomplete so the process exits non-zero
// and says which component failed to drain.
//
// Before this, Run called Shutdown the moment the signal arrived and main
// returned without waiting for it, so a rollout cut every proxied request in
// flight (two Hands MCP calls, and ~1 s of 503 at the gateway).
//
// Hijacked connections (WebSocket tunnels, upgraded port-proxy streams) are not
// tracked by http.Server.Shutdown and end when the process exits.
func (s *Server) Serve(ctx context.Context, ln net.Listener) error {
	srv := &http.Server{Handler: s.engine}
	errCh := make(chan error, 1)
	go func() {
		log.Info("router listening", "addr", ln.Addr().String())
		errCh <- srv.Serve(ln)
	}()
	select {
	case <-ctx.Done():
	case err := <-errCh:
		return err
	}

	s.draining.Store(true)
	log.Info("router.drain.started", "shutdownDelay", s.cfg.ShutdownDelay.String(),
		"shutdownTimeout", s.shutdownTimeout().String())
	if s.cfg.ShutdownDelay > 0 {
		<-s.delayAfter(s.cfg.ShutdownDelay)
	}

	shutCtx, cancel := context.WithTimeout(context.Background(), s.shutdownTimeout())
	defer cancel()
	start := time.Now()
	if err := srv.Shutdown(shutCtx); err != nil {
		log.Warn("router.drain.timeout: closing connections still in flight",
			"waitedSeconds", time.Since(start).Seconds(), "error", err)
		_ = srv.Close()
		return fmt.Errorf("%w after %s: %w", ErrDrainIncomplete, s.shutdownTimeout(), err)
	}
	log.Info("router.drain.complete", "waitedSeconds", time.Since(start).Seconds())
	return nil
}

// ErrDrainIncomplete is returned by Serve when requests were still in flight
// at ShutdownTimeout and their connections had to be closed.
var ErrDrainIncomplete = errors.New("router drain incomplete: in-flight connections closed")

// delayAfter waits out ShutdownDelay; tests replace it to control the window.
func (s *Server) delayAfter(d time.Duration) <-chan time.Time {
	if s.shutdownDelayHook != nil {
		return s.shutdownDelayHook(d)
	}
	return time.After(d)
}

func (s *Server) shutdownTimeout() time.Duration {
	if s.cfg.ShutdownTimeout > 0 {
		return s.cfg.ShutdownTimeout
	}
	return DefaultShutdownTimeout
}

// ─── Handlers ────────────────────────────────────────────────────────────────

func (s *Server) handleHealthLive(c *gin.Context) {
	c.JSON(http.StatusOK, gin.H{"status": "alive"})
}

// wmHealthTimeout bounds the Workload Manager probe.
//
// It is shorter than the readiness probe's own timeoutSeconds=1 so the in-process
// request cannot outlive the probe that started it. The previous code called
// http.Get, which uses http.DefaultClient and has NO timeout: once the Workload
// Manager stopped answering, every 10s probe left a request hanging with no
// deadline, and the 72-minute outage would have accumulated a few
// hundred of them.
const wmHealthTimeout = 900 * time.Millisecond

var wmHealthClient = &http.Client{Timeout: wmHealthTimeout}

// classifyProbeErr maps a transport error onto a small closed set.
//
// Never the raw error: it carries the dialled address, and as a metric label
// that mints a series per address.
func classifyProbeErr(err error) string {
	switch {
	case err == nil:
		return "status"
	case errors.Is(err, context.DeadlineExceeded), os.IsTimeout(err):
		return "timeout"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "refused"
	case errors.Is(err, context.Canceled):
		return "canceled"
	default:
		return "error"
	}
}

// noteReadiness records the readiness result and logs only the edges.
//
// Logging every probe would add six lines a minute to a container log that
// already rotates within the hour, which is precisely how the logs of that outage
// were lost. Logging only transitions would leave a single line that rotates away
// just as easily, so a sustained outage also gets a heartbeat -- enough to still
// be visible in a truncated log, few enough to read.
func (s *Server) noteReadiness(ready bool, check, reason, detail string) {
	if ready {
		routerReady.Set(1)
	} else {
		routerReady.Set(0)
		readinessFailures.WithLabelValues(check, reason).Inc()
	}

	s.readyMu.Lock()
	defer s.readyMu.Unlock()

	now := time.Now()
	if ready {
		if !s.wasReady && !s.notReadySince.IsZero() {
			log.Info("router.ready.recovered",
				"downSeconds", now.Sub(s.notReadySince).Seconds())
		}
		s.wasReady, s.notReadySince, s.lastUnreadyLog = true, time.Time{}, time.Time{}
		return
	}

	if s.wasReady || s.notReadySince.IsZero() {
		s.notReadySince, s.lastUnreadyLog = now, now
		s.wasReady = false
		log.Warn("router.ready.lost", "check", check, "reason", reason, "detail", detail)
		return
	}
	if now.Sub(s.lastUnreadyLog) >= unreadyHeartbeat {
		s.lastUnreadyLog = now
		log.Warn("router.ready.still_failing", "check", check, "reason", reason,
			"detail", detail, "downSeconds", now.Sub(s.notReadySince).Seconds())
	}
}

// unreadyHeartbeat is how often a sustained not-ready state repeats itself in
// the log. Five minutes turns a 72-minute outage into ~14 lines.
const unreadyHeartbeat = 5 * time.Minute

func (s *Server) handleHealthReady(c *gin.Context) {
	ctx := c.Request.Context()

	// Checked first: a draining replica must leave the endpoints even though
	// every dependency below is still healthy.
	if s.draining.Load() {
		s.noteReadiness(false, "shutdown", "draining", "router is draining")
		c.JSON(http.StatusServiceUnavailable, gin.H{"status": "not ready", "reason": "draining"})
		return
	}

	if err := s.store.Ping(ctx); err != nil {
		s.noteReadiness(false, "store", "error", err.Error())
		c.JSON(http.StatusServiceUnavailable, gin.H{"status": "not ready", "reason": "store: " + err.Error()})
		return
	}

	// Bound by the caller's context as well as the client timeout: when kubelet
	// gives up at timeoutSeconds it cancels the request, and this makes that
	// cancellation reach the outbound call instead of orphaning it.
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.cfg.WorkloadManagerURL+"/health", nil)
	if err != nil {
		s.noteReadiness(false, "workload_manager", "error", err.Error())
		c.JSON(http.StatusServiceUnavailable, gin.H{"status": "not ready", "reason": "workload-manager: " + err.Error()})
		return
	}
	resp, err := wmHealthClient.Do(req)
	if err != nil {
		s.noteReadiness(false, "workload_manager", classifyProbeErr(err), err.Error())
		c.JSON(http.StatusServiceUnavailable, gin.H{"status": "not ready", "reason": "workload-manager: " + err.Error()})
		return
	}
	// Drain and close on every path. The previous code closed the body only on
	// the 200 path, so a Workload Manager answering non-200 leaked a connection
	// per probe.
	defer func() {
		io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK {
		detail := "status " + strconv.Itoa(resp.StatusCode)
		s.noteReadiness(false, "workload_manager", "status", detail)
		c.JSON(http.StatusServiceUnavailable, gin.H{"status": "not ready", "reason": "workload-manager: " + detail})
		return
	}

	// A replica whose namespace cache is cold would answer every namespaced
	// request with 503; keep it out of the Service until it can answer.
	if !s.cfg.Namespaces.Ready() {
		s.noteReadiness(false, "namespace_admission", "not_synced", "namespace informer not synced")
		c.JSON(http.StatusServiceUnavailable, gin.H{"status": "not ready", "reason": "namespace admission: cache not synced"})
		return
	}

	s.noteReadiness(true, "", "", "")
	c.JSON(http.StatusOK, gin.H{"status": "ready"})
}

func (s *Server) refreshMetrics() {
	if s.store == nil {
		return
	}
	sandboxes, err := s.store.ListAllSandboxes(context.Background(), 100000)
	if err != nil {
		return
	}
	activeSessions.Set(float64(len(sandboxes)))
}

// handleCodeInterpreterInvoke handles CodeInterpreter invocation requests.
func (s *Server) handleCodeInterpreterInvoke(c *gin.Context) {
	s.handleInvoke(c, store.CodeInterpreterKind)
}

// checkInvokePolicy reads the grant policy of an invocation session and answers
// a refused request. A sandbox a sandbox key record holds is served only by
// the E2B routes with that key: with caller authentication this route answers
// 404, as for a session that does not exist, to every caller that passed the
// session owner check but a system-admin. A sealed grant sandbox is served
// only by the E2B data plane, which applies the sealed allow-list. Exec,
// terminal, files, port proxy and tunnel on this route do not. ok is false
// when the request has been answered.
func (s *Server) checkInvokePolicy(c *gin.Context, sessionID string) (invokePolicy, bool) {
	var policy invokePolicy
	read, err := s.requestPolicy(c, sessionID)
	if errors.Is(err, errGrantRecordMissing) {
		c.JSON(http.StatusForbidden, gin.H{"error": "sandbox grant record is missing", "code": "sandbox_grant_missing"})
		return policy, false
	}
	if err != nil {
		log.Error("invoke: failed to read sealed policy", "error", err, "session_id", sessionID)
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "sandbox authentication unavailable"})
		return policy, false
	}
	if s.cfg.EnableAuth && read.SandboxKey && c.GetString("userRole") != "system-admin" {
		c.JSON(http.StatusNotFound, gin.H{"error": fmt.Sprintf("session %q not found", sessionID)})
		return policy, false
	}
	policy.Sealed = read.Sealed
	policy.Egress = read.Egress
	if policy.Sealed {
		c.JSON(http.StatusForbidden, gin.H{"error": "sealed sandbox is served only by the E2B data plane", "code": "sealed_denied"})
		return policy, false
	}
	return policy, true
}

// handleInvoke is the shared invocation handler.
func (s *Server) handleInvoke(c *gin.Context, kind string) {
	namespace := c.Param("namespace")
	name := c.Param("name")
	path := c.Param("path") // Gin includes leading "/"

	// Extract session ID from request header
	sessionID := c.GetHeader("x-session-id")

	// Every invocation targets an existing sandbox.
	if sessionID == "" {
		c.JSON(http.StatusBadRequest, gin.H{
			"error": "x-session-id header is required. " +
				"Create a sandbox first via POST /sandboxes to get a session id.",
		})
		return
	}

	info, ok := s.resolveInvokeSandbox(c, sessionID, namespace, name, kind)
	if !ok {
		return
	}
	sessionID = info.SessionID

	if _, ok := s.checkInvokePolicy(c, sessionID); !ok {
		return
	}

	// Inject session-id in response header
	c.Header("x-session-id", sessionID)

	// Port proxy: direct HTTP reverse-proxy to user service on sandbox pod
	if strings.HasPrefix(path, "/proxy/") {
		port, subPath, err := parsePortProxyPath(path)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		s.handlePortProxy(c, info, port, subPath)
		return
	}

	// WebSocket tunnel: bidirectional TCP forwarding via WebSocket
	if strings.HasPrefix(path, "/tunnel/") {
		port, err := parsePortTunnelPath(path)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		s.handleTunnel(c, info, port)
		return
	}

	// Determine upstream URL via EntryPoints path-prefix matching
	if path == "" {
		path = "/"
	}
	targetURL := determineUpstreamURL(info, path)
	if c.Request.URL.RawQuery != "" {
		targetURL += "?" + c.Request.URL.RawQuery
	}

	if c.Request.Method == http.MethodPost && strings.HasPrefix(path, "/api/execute") {
		logRouterExecute(c, sessionID, namespace, name, path)
	}

	s.proxyRequest(c, targetURL, sessionID)
}

// resolveInvokeSandbox finds the sandbox an invocation targets and authorizes the
// caller for it: a Workload in another cluster is forwarded to that cluster's
// Router, a local session is looked up, admitted by its namespace and
// checked against its owner or the forwarded invocation. ok is false when the
// request has been answered.
func (s *Server) resolveInvokeSandbox(c *gin.Context, sessionID, namespace, name, kind string) (info *store.SandboxInfo, ok bool) {
	hop, forwarded := invokeHopFrom(c)
	if forwarded && sessionID != hop.SessionID {
		c.JSON(http.StatusForbidden, gin.H{
			"error": "forwarded invocation does not match its session",
			"code":  "invoke_hop_mismatch",
		})
		return nil, false
	}
	handled, local := s.forwardRemoteInvocation(c, sessionID)
	if handled {
		return nil, false
	}

	if local == nil && s.sessionManager == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "session manager not available"})
		return nil, false
	}

	info, err := local, error(nil)
	if info == nil {
		info, err = s.sessionManager.GetSandboxBySession(c.Request.Context(), sessionID, namespace, name, kind)
	}
	if err != nil {
		log.Error("GetSandboxBySession failed",
			"kind", kind, "name", name, "sessionId", sessionID, "error", err)
		writeSessionLookupError(c, err, kind, name, namespace)
		return nil, false
	}
	// Admission is judged on the namespace the sandbox actually lives in, not
	// the one the URL names: a session ID resolves to its sandbox wherever it
	// is, so judging the URL would let a session from a non-admitted namespace
	// through any admitted one (and unlabelling a namespace would not cut off
	// its live sessions), while refusing a URL that merely differs would break
	// clients that name a default namespace for every session.
	if !s.cfg.Namespaces.Gate(c, info.Namespace) {
		return nil, false
	}

	// A forwarded invocation was authorized by the managing Router for this
	// session; it is bound to the namespace that Router resolved.
	if forwarded {
		if hop.Namespace != "" && info.Namespace != hop.Namespace {
			c.JSON(http.StatusForbidden, gin.H{
				"error": "forwarded invocation does not match its session",
				"code":  "invoke_hop_mismatch",
			})
			return nil, false
		}
	} else if s.cfg.EnableAuth && !s.authorizeSessionOwner(c, info.UserID) {
		return nil, false
	}
	return info, true
}

// writeSessionLookupError answers a failed session lookup: a missing session or
// template is 404, a store outage is 503 and anything else is 502.
func writeSessionLookupError(c *gin.Context, err error, kind, name, namespace string) {
	errMsg := err.Error()

	// Session not found (expired or deleted)
	if strings.Contains(errMsg, "session") && strings.Contains(errMsg, "not found") {
		c.JSON(http.StatusNotFound, gin.H{"error": errMsg})
		return
	}
	// CodeInterpreter template not found in K8s
	if strings.Contains(errMsg, "not found") {
		c.JSON(http.StatusNotFound, gin.H{
			"error": fmt.Sprintf("%s %q not found in namespace %q", kind, name, namespace),
		})
		return
	}
	// Store connection error
	if strings.Contains(errMsg, "store lookup failed") {
		c.JSON(http.StatusServiceUnavailable, gin.H{
			"error":  "session store temporarily unavailable, please retry",
			"detail": errMsg,
		})
		return
	}
	c.JSON(http.StatusBadGateway, gin.H{"error": errMsg})
}

// authorizeSessionOwner admits the session owner or a full system-admin and answers
// every other caller.
//
// A session ID is a routing handle, not an authorization credential. A read-only
// admin is denied because even GET/proxy/tunnel requests can trigger arbitrary
// user-service side effects. Legacy mappings without an owner are recoverable
// only by a full admin.
func (s *Server) authorizeSessionOwner(c *gin.Context, ownerID string) bool {
	callerID := c.GetString("userId")
	callerRole := c.GetString("userRole")
	if callerID == "" {
		recordCallerAuthRejection(c, http.StatusUnauthorized)
		c.JSON(http.StatusUnauthorized, gin.H{
			"error": "verified user identity is missing",
			"code":  "caller_identity_missing",
		})
		return false
	}
	// Labelled like the 401s above: EnvD returns 403 too, for a session-id
	// binding it cannot match, and that one is an infrastructure fault
	// rather than an ownership decision made here.
	if callerRole != "system-admin" && (ownerID == "" || ownerID != callerID) {
		recordCallerAuthRejection(c, http.StatusForbidden)
		c.JSON(http.StatusForbidden, gin.H{
			"error": "sandbox access denied",
			"code":  "caller_not_session_owner",
		})
		return false
	}
	return true
}

// logRouterExecute peeks the execute POST body, restores it, and logs every invocation.
func logRouterExecute(c *gin.Context, sessionID, namespace, workloadID, invokePath string) {
	if c.Request.Body == nil {
		return
	}
	body, err := io.ReadAll(c.Request.Body)
	if err != nil {
		return
	}
	c.Request.Body = io.NopCloser(bytes.NewReader(body))

	var payload struct {
		Command []string `json:"command"`
		Timeout string   `json:"timeout"`
	}
	if json.Unmarshal(body, &payload) != nil {
		return
	}
	log.Info("router.execute",
		"sessionId", sessionID,
		"namespace", namespace,
		"workloadId", workloadID,
		"path", invokePath,
		"timeout", payload.Timeout,
		"command", cmdlog.Preview(payload.Command, 0),
	)
}

// concurrencyLimitMiddleware limits concurrent requests.
func (s *Server) concurrencyLimitMiddleware() gin.HandlerFunc {
	cap := s.cfg.MaxConcurrentRequests
	if cap <= 0 {
		cap = 1 << 20
	}
	concurrency := make(chan struct{}, cap)
	return func(c *gin.Context) {
		select {
		case concurrency <- struct{}{}:
			defer func() { <-concurrency }()
			c.Next()
		default:
			c.JSON(http.StatusTooManyRequests, gin.H{"error": "server overloaded, please try again later"})
			c.Abort()
		}
	}
}

// determineUpstreamURL builds the upstream URL using EntryPoints path-prefix matching.
func determineUpstreamURL(info *store.SandboxInfo, path string) string {
	if len(info.EntryPoints) > 0 {
		// Find longest matching path prefix
		bestPrefix := ""
		bestEndpoint := ""
		for prefix, endpoint := range info.EntryPoints {
			if strings.HasPrefix(path, prefix) && len(prefix) > len(bestPrefix) {
				bestPrefix = prefix
				bestEndpoint = endpoint
			}
		}
		if bestEndpoint != "" {
			return fmt.Sprintf("http://%s%s", bestEndpoint, path)
		}
	}
	// Fallback: direct PodIP:PodPort
	port := info.PodPort
	if port == 0 {
		port = 8080
	}
	return fmt.Sprintf("http://%s:%d%s", info.PodIP, port, path)
}
