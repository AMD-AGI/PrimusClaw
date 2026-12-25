// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

const (
	// EnvEgressLLMHosts lists, comma separated, the hosts a sandbox reaches
	// under llm-only. Empty refuses llm-only.
	EnvEgressLLMHosts = "SANDBOX_EGRESS_LLM_HOSTS"

	envdEgressPath     = "/egress"
	ctxHopEgress       = "hopEgress"
	egressCacheTTL     = 5 * time.Second
	egressCacheLimit   = 4096
	egressQueryTimeout = 15 * time.Second
)

// EgressStore reads and records the egress policy of a Workload session. A
// session that is not a live Workload is store.ErrNotFound.
type EgressStore interface {
	EgressPolicy(ctx context.Context, sessionID string) (mode string, version int64, err error)
	SetEgressMode(ctx context.Context, sessionID, mode string) (version int64, err error)
}

type cachedEgress struct {
	policy  e2b.EgressPolicy
	expires time.Time
}

// ParseEgressHosts splits an EnvEgressLLMHosts value into hosts.
func ParseEgressHosts(raw string) []string {
	var hosts []string
	for _, host := range strings.Split(raw, ",") {
		if host = strings.ToLower(strings.TrimSpace(host)); host != "" {
			hosts = append(hosts, host)
		}
	}
	return hosts
}

// WithEgress lets envd tokens carry the egress policy st records, with hosts
// as the LLM hosts of llm-only.
func (s *Server) WithEgress(st EgressStore, hosts []string) *Server {
	s.egressStore = st
	s.egressHosts = append([]string(nil), hosts...)
	return s
}

// egressPolicy returns the egress policy recorded for sessionID. A session
// with none, or a failed read, is the zero policy.
func (s *Server) egressPolicy(ctx context.Context, sessionID string) e2b.EgressPolicy {
	if s.egressStore == nil {
		return e2b.EgressPolicy{}
	}
	now := time.Now()
	s.egressMu.Lock()
	entry, ok := s.egressCache[sessionID]
	s.egressMu.Unlock()
	if ok && now.Before(entry.expires) {
		return entry.policy
	}
	mode, version, err := s.egressStore.EgressPolicy(ctx, sessionID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		log.Warn("egress: failed to read the egress policy", "session_id", sessionID, "error", err)
		return e2b.EgressPolicy{}
	}
	var policy e2b.EgressPolicy
	if err == nil && version > 0 {
		policy = e2b.EgressPolicy{Mode: mode, Hosts: s.egressHosts, Version: version}
	}
	s.egressMu.Lock()
	defer s.egressMu.Unlock()
	if s.egressCache == nil || len(s.egressCache) >= egressCacheLimit {
		s.egressCache = map[string]cachedEgress{}
	}
	s.egressCache[sessionID] = cachedEgress{policy: policy, expires: now.Add(egressCacheTTL)}
	return policy
}

// dropEgress forgets the cached egress policy of sessionID.
func (s *Server) dropEgress(sessionID string) {
	s.egressMu.Lock()
	defer s.egressMu.Unlock()
	delete(s.egressCache, sessionID)
}

// dataPlaneEgress is the egress policy for an envd token on the data plane:
// the one a verified hop carries, else the one recorded for the sandbox.
func (s *Server) dataPlaneEgress(c *gin.Context, sandboxID string) e2b.EgressPolicy {
	if v, ok := c.Get(ctxHopEgress); ok {
		policy, _ := v.(e2b.EgressPolicy)
		return policy
	}
	return s.egressPolicy(c.Request.Context(), sandboxID)
}

// SwitchesTo reports whether the Router can switch a sandbox to mode: llm-only needs LLM hosts.
func (s *Server) SwitchesTo(mode string) bool {
	return s.egressStore != nil && (mode != e2b.EgressLLMOnly || len(s.egressHosts) > 0)
}

// QueryEgress returns the egress state envd reports for a Workload session, and whether it is
// the policy recorded for the session.
func (s *Server) QueryEgress(ctx context.Context, sessionID string) (e2b.EgressState, error) {
	cluster, namespace, err := s.locateEgress(ctx, sessionID)
	if err != nil {
		return e2b.EgressState{}, err
	}
	recorded := s.egressPolicy(ctx, sessionID)
	state, err := s.envdEgress(ctx, sessionID, cluster, namespace, recorded)
	if err != nil {
		return e2b.EgressState{}, fmt.Errorf("%w: %v", e2b.ErrEgressUnavailable, err)
	}
	state.Applied = recorded.Version > 0 && state.Policy == recorded.Mode && state.Version >= recorded.Version
	return state, nil
}

// SetEgress records mode for a Workload session and returns once its envd
// reports the new policy applied. A sandbox whose envd cannot restrict egress
// is refused before anything is recorded.
func (s *Server) SetEgress(ctx context.Context, sessionID, mode string) (e2b.EgressState, error) {
	if !s.SwitchesTo(mode) {
		return e2b.EgressState{}, fmt.Errorf("%w: no LLM hosts are configured", e2b.ErrEgressUnsupported)
	}
	cluster, namespace, err := s.locateEgress(ctx, sessionID)
	if err != nil {
		return e2b.EgressState{}, err
	}
	state, err := s.envdEgress(ctx, sessionID, cluster, namespace, s.egressPolicy(ctx, sessionID))
	if err != nil {
		return e2b.EgressState{}, fmt.Errorf("%w: %v", e2b.ErrEgressUnavailable, err)
	}
	if !state.Supported {
		return e2b.EgressState{}, e2b.ErrEgressUnsupported
	}
	version, err := s.egressStore.SetEgressMode(ctx, sessionID, mode)
	if err != nil {
		return e2b.EgressState{}, err
	}
	s.dropEgress(sessionID)
	want := e2b.EgressPolicy{Mode: mode, Hosts: s.egressHosts, Version: version}
	state, err = s.confirmEnvdEgress(ctx, sessionID, cluster, namespace, want)
	if err != nil {
		return e2b.EgressState{}, err
	}
	log.Info("egress: policy applied", "session_id", sessionID, "policy", mode, "version", version, "cluster", cluster)
	return state, nil
}

// confirmEnvdEgress asks envd for want and, when the first answer fails or is
// short of want, asks once more on a new request. Applying llm-only can cut the
// hop that is confirming it; the policy is then already on the sandbox and the
// next request still sees it. A concurrent switch that recorded a newer version
// skips the retry so a superseded want is not replayed onto envd.
func (s *Server) confirmEnvdEgress(ctx context.Context, sessionID, cluster, namespace string, want e2b.EgressPolicy) (e2b.EgressState, error) {
	state, err := s.envdEgress(ctx, sessionID, cluster, namespace, want)
	if err == nil && state.Version >= want.Version && state.Policy == want.Mode {
		return state, nil
	}
	if _, version, storeErr := s.egressStore.EgressPolicy(ctx, sessionID); storeErr == nil && version > want.Version {
		return confirmEnvdErr(err, state)
	}
	retry, retryErr := s.envdEgress(ctx, sessionID, cluster, namespace, want)
	if retryErr == nil && retry.Version >= want.Version && retry.Policy == want.Mode {
		return retry, nil
	}
	return confirmEnvdErr(retryErr, retry)
}

// confirmEnvdErr wraps a failed confirm attempt for the caller.
func confirmEnvdErr(err error, state e2b.EgressState) (e2b.EgressState, error) {
	if err != nil {
		return e2b.EgressState{}, fmt.Errorf("%w: %v", e2b.ErrEgressUnavailable, err)
	}
	return e2b.EgressState{}, fmt.Errorf("%w: envd reports %s version %d", e2b.ErrEgressUnavailable, state.Policy, state.Version)
}

// locateEgress returns the cluster and namespace of a live Workload session.
func (s *Server) locateEgress(ctx context.Context, sessionID string) (cluster, namespace string, err error) {
	if s.locator == nil {
		return "", "", store.ErrNotFound
	}
	cluster, namespace, _, err = s.locator(ctx, sessionID)
	return cluster, namespace, err
}

// envdEgress reads GET /egress from the session's envd with a token carrying
// policy. An envd without the endpoint reports egress control unsupported.
func (s *Server) envdEgress(ctx context.Context, sessionID, cluster, namespace string, policy e2b.EgressPolicy) (e2b.EgressState, error) {
	ctx, cancel := context.WithTimeout(ctx, egressQueryTimeout)
	defer cancel()
	resp, err := s.envdGet(ctx, sessionID, cluster, namespace, e2b.RequestPolicy{Egress: policy}, envdEgressPath, "")
	if err != nil {
		return e2b.EgressState{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return e2b.EgressState{Policy: e2b.EgressDefault}, nil
	}
	if resp.StatusCode != http.StatusOK {
		return e2b.EgressState{}, fmt.Errorf("envd answered %d", resp.StatusCode)
	}
	var body struct {
		Supported bool   `json:"supported"`
		Mode      string `json:"mode"`
		Version   int64  `json:"version"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return e2b.EgressState{}, err
	}
	return e2b.EgressState{Policy: body.Mode, Version: body.Version, Supported: body.Supported}, nil
}

// envdGet sends GET path?rawQuery to the session's envd with a token carrying
// policy, directly in this cluster or through the data-plane hop. The caller
// closes the response body.
func (s *Server) envdGet(ctx context.Context, sessionID, cluster, namespace string, policy e2b.RequestPolicy, path, rawQuery string) (*http.Response, error) {
	if s.jwt == nil {
		return nil, errors.New("sandbox authentication unavailable")
	}
	var target, token string
	if base, ok := s.forwardTarget(cluster); ok {
		u, err := hopURL(base, sessionID, path, rawQuery)
		if err != nil {
			return nil, err
		}
		if token, err = s.jwt.generateHopToken(sessionID, cluster, namespace, policy.Sealed, policy.Inputs, policy.Outputs, policy.Egress); err != nil {
			return nil, err
		}
		target = u.String()
	} else {
		info, err := s.localSandbox(ctx, namespace, sessionID)
		if err != nil || info == nil || info.PodIP == "" {
			return nil, fmt.Errorf("sandbox address unavailable: %v", err)
		}
		port := info.PodPort
		if port == 0 {
			port = 8080
		}
		if token, err = s.jwt.GenerateScopedToken(sessionID, policy); err != nil {
			return nil, err
		}
		target = "http://" + net.JoinHostPort(info.PodIP, strconv.Itoa(port)) + path
		if rawQuery != "" {
			target += "?" + rawQuery
		}
	}
	return envdDo(ctx, target, token, sessionID)
}

// envdHTTPClient is the client envdDo uses. Tests replace it to disable
// keep-alives and transparent GET retries.
var envdHTTPClient = http.DefaultClient

// envdDo sends GET target with an envd token for sessionID.
func envdDo(ctx context.Context, target, token, sessionID string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("E2b-Sandbox-Id", sessionID)
	return envdHTTPClient.Do(req)
}
