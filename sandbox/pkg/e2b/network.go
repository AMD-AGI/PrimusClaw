// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"net/http"
	"time"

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

const (
	// defaultEgressWait is how long a create waits for its sandbox to confirm its egress policy.
	defaultEgressWait = 30 * time.Second
	// defaultEgressPoll is how often a create asks a sandbox that does not answer.
	defaultEgressPoll = time.Second
)

// switchEgress switches a sandbox that is not marked running yet to policy, unless the sandbox
// reports it applied already. An empty policy switches nothing.
func (s *Service) switchEgress(ctx context.Context, sandboxID, policy string) error {
	if policy == "" {
		return nil
	}
	if s.egress == nil {
		return ErrEgressUnsupported
	}
	if state, err := s.egress.QueryEgress(ctx, sandboxID); err == nil && state.Policy == policy {
		return nil
	}
	_, err := s.egress.SetEgress(ctx, sandboxID, policy)
	return err
}

// confirmEgress runs switchEgress until the sandbox confirms policy, for at most egressWait.
// Only a sandbox that does not answer (ErrEgressUnavailable) is asked again.
func (s *Service) confirmEgress(ctx context.Context, sandboxID, policy string) error {
	wait, poll := s.egressWait, s.egressPoll
	if wait <= 0 {
		wait = defaultEgressWait
	}
	if poll <= 0 {
		poll = defaultEgressPoll
	}
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	for {
		err := s.switchEgress(ctx, sandboxID, policy)
		if !errors.Is(err, ErrEgressUnavailable) {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(poll):
		}
	}
}

// egressCreateError is the answer of a create whose sandbox did not take its egress policy.
func egressCreateError(err error) *grant.OpError {
	detail := "the egress policy of the sandbox was not applied: " + err.Error()
	switch {
	case errors.Is(err, ErrEgressUnsupported):
		return grant.Op(http.StatusConflict, "egress_unsupported", detail)
	case errors.Is(err, ErrEgressUnavailable):
		return grant.Op(http.StatusServiceUnavailable, "sandbox_unavailable", detail)
	}
	return grant.Op(http.StatusInternalServerError, "sandbox_create_failed", detail)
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
