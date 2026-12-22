// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"net/http"

	"github.com/gin-gonic/gin"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// NetworkBody is the body of PUT /ext/v1/sandboxes/{id}/network.
type NetworkBody struct {
	Policy string `json:"policy"`
}

// Network returns the egress state of a running sandbox the key may operate on.
func (s *Service) Network(ctx context.Context, apiKey, sandboxID string) (EgressState, error) {
	if _, err := s.networkTarget(ctx, apiKey, sandboxID); err != nil {
		return EgressState{}, err
	}
	state, err := s.egress.QueryEgress(ctx, sandboxID)
	return state, egressOpError(err, sandboxID)
}

// SetNetwork switches the egress policy of a running sandbox the key may
// operate on: the owning role, or a system-admin identity key.
func (s *Service) SetNetwork(ctx context.Context, apiKey, sandboxID, policy string) (EgressState, error) {
	if !ValidEgressMode(policy) {
		return EgressState{}, grant.Op(http.StatusBadRequest, "invalid_policy", "policy must be llm-only or default")
	}
	who, err := s.networkTarget(ctx, apiKey, sandboxID)
	if err != nil {
		return EgressState{}, err
	}
	if who.key != nil && who.key.EgressPolicy != "" && policy != who.key.EgressPolicy {
		return EgressState{}, grant.Op(http.StatusForbidden, "egress_policy_not_allowed",
			"the sandbox key may only set egress to "+who.key.EgressPolicy)
	}
	state, err := s.egress.SetEgress(ctx, sandboxID, policy)
	if err != nil {
		return EgressState{}, egressOpError(err, sandboxID)
	}
	log.Info("sandbox egress policy changed", "sandboxId", sandboxID, "policy", state.Policy,
		"version", state.Version, "grantId", who.grantID, "userId", who.userID, "admin", who.owner && who.admin)
	return state, nil
}

// networkTarget authorizes the key for a running sandbox and returns the caller.
func (s *Service) networkTarget(ctx context.Context, apiKey, sandboxID string) (caller, error) {
	if s.egress == nil {
		return caller{}, grant.Op(http.StatusNotImplemented, "egress_unavailable", "egress control is not configured")
	}
	who, err := s.lookup(ctx, apiKey, false)
	if err != nil {
		return caller{}, err
	}
	_, ref, err := s.target(ctx, who, sandboxID)
	if err != nil {
		return caller{}, err
	}
	if ref.State != runtimev1alpha1.SandboxRunning {
		return caller{}, grant.Op(http.StatusNotFound, "sandbox_not_found", sandboxID)
	}
	return who, nil
}

// egressOpError maps an egress switcher error to the E2B error it answers.
func egressOpError(err error, sandboxID string) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, store.ErrNotFound):
		return grant.Op(http.StatusNotFound, "sandbox_not_found", sandboxID)
	case errors.Is(err, ErrEgressUnsupported):
		return grant.Op(http.StatusConflict, "egress_unsupported", err.Error())
	case errors.Is(err, ErrEgressUnavailable):
		return grant.Op(http.StatusServiceUnavailable, "sandbox_unavailable", err.Error())
	}
	return err
}

func (h *Handler) network(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	resp, err := h.svc.Network(c.Request.Context(), key, c.Param("sandboxID"))
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (h *Handler) setNetwork(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	var body NetworkBody
	if err := c.ShouldBindJSON(&body); err != nil {
		writeErr(c, grant.Op(http.StatusBadRequest, "invalid_policy", "request body is not valid JSON"))
		return
	}
	resp, err := h.svc.SetNetwork(c.Request.Context(), key, c.Param("sandboxID"), body.Policy)
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}
