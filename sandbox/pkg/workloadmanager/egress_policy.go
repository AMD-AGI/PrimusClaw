// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// WithEgress lets the policy API read and switch the egress policy of
// Workload sessions. locate reports the cluster, namespace, and owner of a
// live Workload, and store.ErrNotFound for any other name.
func (s *Server) WithEgress(sw e2b.EgressSwitcher, locate func(ctx context.Context, name string) (string, string, string, error)) *Server {
	s.egress = sw
	s.locateWorkload = locate
	return s
}

// egressWorkload returns the session id and owner of the Workload session the
// route names, or ok false when the route does not name one. A sandbox of a
// sandbox key is store.ErrNotFound to any caller but a system-admin.
func (s *Server) egressWorkload(c *gin.Context) (sessionID, ownerID string, ok bool, err error) {
	if s.egress == nil || s.locateWorkload == nil || c.Param("name") != "" {
		return "", "", false, nil
	}
	sessionID, found := pathSessionID(c)
	if !found {
		return "", "", false, nil
	}
	_, _, ownerID, err = s.locateWorkload(c.Request.Context(), sessionID)
	if errors.Is(err, store.ErrNotFound) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	if s.grants != nil && !canWriteAll(c) {
		sb, _, err := s.grants.SandboxByID(c.Request.Context(), sessionID)
		if err != nil {
			return "", "", false, err
		}
		if sb.SandboxKey {
			return "", "", false, store.ErrNotFound
		}
	}
	return sessionID, ownerID, true, nil
}

// serveEgressPolicy answers GET policy for a Workload session and reports
// whether the route named one.
func (s *Server) serveEgressPolicy(c *gin.Context) bool {
	sessionID, ownerID, ok, err := s.egressWorkload(c)
	if errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusNotFound, gin.H{"error": "sandbox not found"})
		return true
	}
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to query session"})
		return true
	}
	if !ok {
		return false
	}
	if !canViewAll(c) && !canMutateSandbox(c, ownerID) {
		c.JSON(http.StatusForbidden, gin.H{"error": "you can only view your own sandbox policy"})
		return true
	}
	state, err := s.egress.QueryEgress(c.Request.Context(), sessionID)
	if err != nil {
		writeEgressErr(c, err)
		return true
	}
	c.JSON(http.StatusOK, egressPolicyBody(sessionID, state))
	return true
}

// updateEgressPolicy switches the egress policy of the Workload session the
// route names. Only the owner or a system-admin may switch it.
func (s *Server) updateEgressPolicy(c *gin.Context, req UpdatePolicyRequest) {
	if req.AllowedEgressHosts != nil || req.AllowedInternalHosts != nil || req.PolicyMode != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "runtimePolicy must be the only field"})
		return
	}
	if !e2b.ValidEgressMode(*req.RuntimePolicy) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "runtimePolicy must be 'llm-only' or 'default'"})
		return
	}
	sessionID, ownerID, ok, err := s.egressWorkload(c)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to query session"})
		return
	}
	if !ok {
		c.JSON(http.StatusNotFound, gin.H{"error": "sandbox not found"})
		return
	}
	if !canMutateSandbox(c, ownerID) {
		c.JSON(http.StatusForbidden, gin.H{"error": "you can only update your own sandbox policy"})
		return
	}
	state, err := s.egress.SetEgress(c.Request.Context(), sessionID, *req.RuntimePolicy)
	if err != nil {
		writeEgressErr(c, err)
		return
	}
	log.Info("sandbox egress policy changed", "sessionId", sessionID, "policy", state.Policy,
		"version", state.Version, "userId", currentUserID(c), "role", resolveRole(c))
	c.JSON(http.StatusOK, egressPolicyBody(sessionID, state))
}

// egressPolicyBody is the policy API answer for a Workload session.
func egressPolicyBody(sessionID string, state e2b.EgressState) gin.H {
	return gin.H{
		"sessionId":       sessionID,
		"runtimePolicy":   state.Policy,
		"policyVersion":   state.Version,
		"egressSupported": state.Supported,
	}
}

// writeEgressErr answers an egress switch error.
func writeEgressErr(c *gin.Context, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		c.JSON(http.StatusNotFound, gin.H{"error": "sandbox not found"})
	case errors.Is(err, e2b.ErrEgressUnsupported):
		c.JSON(http.StatusConflict, gin.H{"error": err.Error()})
	case errors.Is(err, e2b.ErrEgressUnavailable):
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": err.Error()})
	default:
		c.JSON(http.StatusInternalServerError, gin.H{"error": "failed to switch egress policy"})
	}
}
