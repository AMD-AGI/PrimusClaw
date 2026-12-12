// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

const (
	// EnvIdentityIntrospectURL is the identity introspection endpoint. Its
	// origin is the managing URL of an upstream-only Router without EnvManagingURL.
	EnvIdentityIntrospectURL = "IDENTITY_INTROSPECT_URL"
	// EnvManagingURL is the managing Router base URL, set on a cluster Router
	// that serves the E2B data plane of its own sandboxes. The cluster Router
	// sends each access token there and receives a data-plane ticket.
	// It requires EnvClusterID and EnvUpstreamPublicKey.
	EnvManagingURL = "SANDBOX_MANAGING_URL"

	// dataPlaneTicketRoute is the managing Router route that signs a ticket.
	// The sandbox id travels in the body, so the request URL is constant.
	dataPlaneTicketRoute = "/ext/v1/sandboxes/dataplane-token"

	// ticketCacheTTL is how long a cluster Router serves a sandbox and access
	// token pair from one ticket. It is shorter than the ticket validity.
	ticketCacheTTL       = 30 * time.Second
	ticketCacheLimit     = 4096
	ticketRequestTimeout = 10 * time.Second
	ticketResponseLimit  = 64 << 10
	ticketRequestLimit   = 4 << 10
)

// ticketRequest is the body of a ticket request.
type ticketRequest struct {
	SandboxID string `json:"sandboxID"`
}

var ticketHTTPClient = &http.Client{Timeout: ticketRequestTimeout}

// cachedTicket is the verified content of a data-plane ticket.
type cachedTicket struct {
	ref     runtimev1alpha1.GrantSandboxRef
	egress  e2b.EgressPolicy
	expires time.Time
}

// ticketError is a refusal answered in the E2B gate format.
type ticketError struct {
	status int
	reason string
	detail string
}

// ConfigureManagingURL applies the EnvManagingURL value. Empty is off. A URL
// requires the cluster id and the upstream public key that verifies tickets.
func (s *Server) ConfigureManagingURL(raw string) error {
	base := strings.TrimRight(strings.TrimSpace(raw), "/")
	if base == "" {
		s.dp.managing = ""
		return nil
	}
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return errors.New(EnvManagingURL + " must be an http or https URL")
	}
	if s.dp.upstream == nil || s.dp.clusterID == "" {
		return errors.New(EnvManagingURL + " requires " + EnvClusterID + " and " + EnvUpstreamPublicKey)
	}
	s.dp.managing = base
	log.Info("dataplane local E2B access enabled", "managing_url", base, "cluster_id", s.dp.clusterID)
	return nil
}

// DefaultManagingURL returns the managing Router base URL of an upstream-only
// cluster Router: the origin of the identity introspection endpoint, which the
// managing cluster serves. It is empty for any other Router or endpoint.
func (s *Server) DefaultManagingURL(introspectURL string) string {
	if !s.dp.upstreamOnly || s.dp.upstream == nil || s.dp.clusterID == "" {
		return ""
	}
	u, err := url.Parse(strings.TrimSpace(introspectURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// handleDataPlaneTicket checks an E2B access token on the managing Router and
// signs a ticket for the cluster Router the sandbox runs on.
func (s *Server) handleDataPlaneTicket(c *gin.Context) {
	if s.dp.upstreamOnly {
		s.rejectDirectCaller(c)
		return
	}
	if s.grants == nil || s.jwt == nil {
		writeGate(c, http.StatusServiceUnavailable, "sandbox_unavailable", "grant service is not configured")
		return
	}
	var in ticketRequest
	if err := json.NewDecoder(io.LimitReader(c.Request.Body, ticketRequestLimit)).Decode(&in); err != nil || in.SandboxID == "" {
		writeGate(c, http.StatusBadRequest, "invalid_request", "sandboxID is required")
		return
	}
	sandboxID := in.SandboxID
	ref, err := s.grants.LookupAccess(c.Request.Context(), sandboxID, c.GetHeader("X-Access-Token"))
	if err != nil {
		writeGateErr(c, err)
		return
	}
	if ref.State == runtimev1alpha1.SandboxEnded {
		writeGate(c, http.StatusBadGateway, "sandbox_ended", sandboxID)
		return
	}
	if _, ok := s.forwardTarget(ref.Cluster); !ok {
		writeGate(c, http.StatusConflict, "sandbox_not_remote", "the sandbox does not run on a remote cluster")
		return
	}
	egress := s.egressPolicy(c.Request.Context(), sandboxID)
	token, err := s.jwt.generateTicket(sandboxID, ref.Cluster, ref.Namespace, ref.Sealed, ref.Inputs, ref.Outputs, egress)
	if err != nil {
		log.Error("dataplane: failed to sign ticket", "error", err, "sandbox", sandboxID, "cluster", ref.Cluster)
		writeGate(c, http.StatusServiceUnavailable, "sandbox_unavailable", "sandbox authentication unavailable")
		return
	}
	c.JSON(http.StatusOK, gin.H{"token": token, "cluster": ref.Cluster})
}

// serveTicketAccess serves an E2B data-plane request on the cluster Router of
// the sandbox. The managing Router checks the access token; the request and
// the response stay in this cluster.
func (s *Server) serveTicketAccess(c *gin.Context, sandboxID, token string) {
	ticket, terr := s.dataPlaneTicket(c.Request.Context(), sandboxID, token)
	if terr != nil {
		writeGate(c, terr.status, terr.reason, terr.detail)
		return
	}
	c.Set(ctxHopEgress, ticket.egress)
	if !sealedAllows(c, c.Request.URL.Path, ticket.ref) {
		return
	}
	s.serveLocalSandbox(c, sandboxID, c.Request.URL.Path, ticket.ref)
}

// dataPlaneTicket returns the verified ticket of a sandbox and access token
// pair, from the cache or from the managing Router.
func (s *Server) dataPlaneTicket(ctx context.Context, sandboxID, token string) (cachedTicket, *ticketError) {
	key := sandboxID + "\x00" + grant.HashKey(token)
	now := time.Now()
	s.ticketMu.Lock()
	entry, ok := s.tickets[key]
	s.ticketMu.Unlock()
	if ok && now.Before(entry.expires) {
		return entry, nil
	}
	raw, cluster, terr := s.requestTicket(ctx, sandboxID, token)
	if terr != nil {
		return cachedTicket{}, terr
	}
	if cluster != s.dp.clusterID {
		return cachedTicket{}, &ticketError{http.StatusMisdirectedRequest, "wrong_cluster", "the sandbox runs on cluster " + cluster}
	}
	ref, egress, err := verifySandboxToken(s.dp.upstream, raw, ticketAudience, sandboxID, s.dp.clusterID)
	if err != nil {
		log.Warn("dataplane: ticket rejected", "sandbox", sandboxID, "error", err)
		return cachedTicket{}, &ticketError{http.StatusBadGateway, "sandbox_unavailable", "the managing Router returned an invalid ticket"}
	}
	entry = cachedTicket{ref: ref, egress: egress, expires: now.Add(ticketCacheTTL)}
	s.ticketMu.Lock()
	defer s.ticketMu.Unlock()
	if s.tickets == nil || len(s.tickets) >= ticketCacheLimit {
		s.tickets = map[string]cachedTicket{}
	}
	s.tickets[key] = entry
	return entry, nil
}

// requestTicket asks the managing Router for a ticket. A refusal of the
// managing Router is returned with its status, reason and message.
func (s *Server) requestTicket(ctx context.Context, sandboxID, token string) (raw, cluster string, terr *ticketError) {
	unreachable := &ticketError{http.StatusBadGateway, "sandbox_unavailable", "managing router unreachable"}
	payload, err := json.Marshal(ticketRequest{SandboxID: sandboxID})
	if err != nil {
		return "", "", unreachable
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.dp.managing+dataPlaneTicketRoute, bytes.NewReader(payload))
	if err != nil {
		return "", "", unreachable
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Access-Token", token)
	resp, err := ticketHTTPClient.Do(req)
	if err != nil {
		log.Error("dataplane: ticket request failed", "sandbox", sandboxID, "error", err)
		return "", "", unreachable
	}
	defer resp.Body.Close()
	var body struct {
		Token   string `json:"token"`
		Cluster string `json:"cluster"`
		Reason  string `json:"reason"`
		Message string `json:"message"`
	}
	decodeErr := json.NewDecoder(io.LimitReader(resp.Body, ticketResponseLimit)).Decode(&body)
	if resp.StatusCode != http.StatusOK {
		if decodeErr != nil || body.Reason == "" {
			log.Warn("dataplane: ticket request refused", "sandbox", sandboxID, "status", resp.StatusCode)
			return "", "", &ticketError{http.StatusBadGateway, "sandbox_unavailable", "managing router answered " + strconv.Itoa(resp.StatusCode)}
		}
		return "", "", &ticketError{resp.StatusCode, body.Reason, body.Message}
	}
	if decodeErr != nil || body.Token == "" {
		return "", "", unreachable
	}
	return body.Token, body.Cluster, nil
}
