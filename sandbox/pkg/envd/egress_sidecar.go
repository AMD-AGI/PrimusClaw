// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/envd/egress"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/policy"
)

const (
	egressSidecarArg = "--egress-sidecar"
	// EgressSidecarEnvVar holds the address of the Pod's egress sidecar. envd
	// offers egress control only when it is set.
	EgressSidecarEnvVar  = "AGENT_SANDBOX_EGRESS_SIDECAR"
	egressSidecarAddr    = "127.0.0.1:18081"
	egressSidecarTimeout = 30 * time.Second
	// egressReapplyAfter is how long envd skips forwarding a policy version the
	// sidecar already applied, so a restarted sidecar gets it back.
	egressReapplyAfter = 10 * time.Second
)

// egressControl applies the egress policy of a verified Router token and
// reports the applied state.
type egressControl interface {
	applyToken(p e2b.EgressPolicy, token string) error
	report() (egressStatus, error)
}

// applyToken applies p; the token is already verified.
func (w *egressSwitch) applyToken(p e2b.EgressPolicy, _ string) error {
	return w.apply(p)
}

// report returns the applied state.
func (w *egressSwitch) report() (egressStatus, error) {
	return w.status(), nil
}

// MaybeRunEgressSidecar runs the egress sidecar when this process was started
// as "envd --egress-sidecar", then returns true so the caller does not start
// the HTTP server.
func MaybeRunEgressSidecar() bool {
	if len(os.Args) < 2 || os.Args[1] != egressSidecarArg {
		return false
	}
	if err := runEgressSidecar(egressSidecarAddr); err != nil {
		log.Error("egress sidecar exited", "error", err)
		os.Exit(1)
	}
	return true
}

// runEgressSidecar runs the transparent proxy and the DNS filter, and serves
// the egress API on addr. Rules a previous run installed stay in place, with every destination
// denied, until a Router policy is applied.
func runEgressSidecar(addr string) error {
	am := newAuthManager()
	if err := am.loadFromEnv(); err != nil {
		return err
	}
	if am.publicKey == nil {
		return fmt.Errorf("%s is required", PublicKeyEnvVar)
	}
	if err := egress.ProbeEgressControl(); err != nil {
		return err
	}
	restricted, err := egress.EgressRestricted()
	if err != nil {
		return err
	}
	engine := policy.New(defaultEgressConfig())
	names := egress.NewPolicyEngineAdapter(engine)
	resolver, err := egress.NewNameResolver(names, egress.ProxyMark)
	if err != nil {
		return err
	}
	sw := newEgressSwitch(&engineRules{engine: engine, resolver: resolver})
	if restricted {
		engine.UpdateConfig(&policy.PolicyConfig{RuntimePolicy: policy.PresetLLMOnly, Mode: "enforce"})
		sw.mode = e2b.EgressLLMOnly
		log.Warn("egress sidecar: kept the restriction of a previous run; all egress is denied until a policy is applied")
	}

	proxyCfg := egress.DefaultProxyConfig()
	proxyCfg.Mark = egress.ProxyMark
	proxyCfg.Resolver = resolver
	if extra := os.Getenv("EGRESS_EXTRA_BLOCKED_CIDRS"); extra != "" {
		proxyCfg.ExtraBlockCIDRs = strings.Split(extra, ",")
	}
	proxy, err := egress.NewTransparentProxy(proxyCfg, names)
	if err != nil {
		return err
	}
	dns, err := egress.NewDNSFilter(egress.DNSFilterAddr(), names, resolver)
	if err != nil {
		return err
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	errCh := make(chan error, 3)
	go func() { errCh <- proxy.Run(context.Background()) }()
	go func() { errCh <- dns.Run(context.Background()) }()
	srv := &http.Server{Handler: (&egressSidecar{auth: am, sw: sw}).handler(), ReadHeaderTimeout: 10 * time.Second}
	go func() { errCh <- srv.Serve(ln) }()
	log.Info("egress sidecar listening", "addr", addr, "restricted", restricted)
	return <-errCh
}

// engineRules applies commands to the sidecar's policy engine and iptables.
type engineRules struct {
	engine   *policy.Engine
	resolver *egress.NameResolver
}

// Restrict points the proxy at hosts, then installs the restrict rules.
func (r *engineRules) Restrict(hosts []string) error {
	r.resolver.WhilePaused(func() {
		r.engine.UpdateConfig(&policy.PolicyConfig{
			RuntimePolicy: policy.PresetLLMOnly, Mode: "enforce", AllowedEgressHosts: hosts,
		})
	})
	return egress.RestrictEgress()
}

// Open removes the restrict rules, then resets the proxy policy.
func (r *engineRules) Open() error {
	if err := egress.OpenEgress(); err != nil {
		return err
	}
	r.engine.UpdateConfig(defaultEgressConfig())
	return nil
}

// egressSidecar serves the egress API. It trusts no caller: a policy is
// applied only from a Router token it verifies itself.
type egressSidecar struct {
	auth *authManager
	sw   *egressSwitch
}

// handler serves POST /apply and GET /status.
func (e *egressSidecar) handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/apply", e.handleApply)
	mux.HandleFunc("/status", e.handleStatus)
	return mux
}

// handleApply applies the egress policy of the bearer token when its version
// is newer than the applied one, and answers the applied state.
func (e *egressSidecar) handleApply(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}
	token, terr := bearerToken(r)
	if terr == nil {
		var claims map[string]any
		if claims, terr = e.auth.verifyToken(token); terr == nil {
			if err := e.sw.apply(policyFromClaims(claims).Egress); err != nil {
				log.Warn("egress sidecar: policy not applied", "error", err)
				http.Error(w, `{"error":"egress policy could not be applied"}`, http.StatusServiceUnavailable)
				return
			}
		}
	}
	if terr != nil {
		http.Error(w, terr.body, terr.status)
		return
	}
	e.handleStatus(w, r)
}

// handleStatus answers the applied state.
func (e *egressSidecar) handleStatus(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(e.sw.status())
}

// egressSidecarClient is envd's egress control through the Pod's sidecar.
type egressSidecarClient struct {
	base   string
	client *http.Client
	now    func() time.Time

	mu      sync.Mutex
	version int64
	at      time.Time
}

// newEgressSidecarClient returns a client of the sidecar at addr.
func newEgressSidecarClient(addr string) *egressSidecarClient {
	return &egressSidecarClient{
		base:   "http://" + addr,
		client: &http.Client{Timeout: egressSidecarTimeout},
		now:    time.Now,
	}
}

// applyToken forwards the token to the sidecar unless p is older than what
// the sidecar applied, or the same version and applied within
// egressReapplyAfter.
func (c *egressSidecarClient) applyToken(p e2b.EgressPolicy, token string) error {
	if p.Version <= 0 {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if p.Version < c.version || (p.Version == c.version && c.now().Sub(c.at) < egressReapplyAfter) {
		return nil
	}
	req, err := http.NewRequest(http.MethodPost, c.base+"/apply", nil)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	st, err := c.do(req)
	if err != nil {
		return err
	}
	c.version, c.at = st.Version, c.now()
	return nil
}

// report returns the state the sidecar applied.
func (c *egressSidecarClient) report() (egressStatus, error) {
	req, err := http.NewRequest(http.MethodGet, c.base+"/status", nil)
	if err != nil {
		return egressStatus{}, err
	}
	return c.do(req)
}

// do sends req and decodes the sidecar's state.
func (c *egressSidecarClient) do(req *http.Request) (egressStatus, error) {
	resp, err := c.client.Do(req)
	if err != nil {
		return egressStatus{}, fmt.Errorf("egress sidecar: %w", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		return egressStatus{}, fmt.Errorf("egress sidecar: status %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var st egressStatus
	if err := json.Unmarshal(body, &st); err != nil {
		return egressStatus{}, fmt.Errorf("egress sidecar: %w", err)
	}
	return st, nil
}
