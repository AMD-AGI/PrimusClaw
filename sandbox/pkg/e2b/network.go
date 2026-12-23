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

// switchEgress switches a sandbox that is not marked running yet to policy, unless policy is
// recorded for it and applied already.
func (s *Service) switchEgress(ctx context.Context, sandboxID, policy string) error {
	if s.egress == nil {
		return ErrEgressUnsupported
	}
	state, err := s.egress.QueryEgress(ctx, sandboxID)
	if err != nil {
		return err
	}
	if state.Applied && state.Policy == policy {
		return nil
	}
	if !state.Supported {
		return ErrEgressUnsupported
	}
	_, err = s.egress.SetEgress(ctx, sandboxID, policy)
	return err
}

// confirmEgress runs switchEgress until the sandbox confirms policy, for at most egressWait and
// until ctx ends. A sandbox that cannot restrict its egress, and one whose Workload is gone, is
// not asked again. An empty policy switches nothing.
func (s *Service) confirmEgress(ctx context.Context, sandboxID, policy string) error {
	if policy == "" {
		return nil
	}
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
		if err == nil || errors.Is(err, ErrEgressUnsupported) || errors.Is(err, store.ErrNotFound) {
			return err
		}
		select {
		case <-ctx.Done():
			return err
		case <-time.After(poll):
		}
	}
}

// refuseEgress ends a sandbox that did not take its egress policy with failed, deletes its
// Workload and returns failed. It returns nil and leaves the sandbox when that is running: the
// replica that marked it running confirmed the policy. When the record cannot be read or written
// it returns that error and leaves the Workload to a later adoption or to the pending timeout.
func (s *Service) refuseEgress(ctx context.Context, grantID, sandboxID string, failed *grant.OpError) error {
	ctx = context.WithoutCancel(ctx)
	ended, err := s.grants.ExpirePending(ctx, grantID, sandboxID, failed.Error())
	switch {
	case grant.IsReason(err, "sandbox_not_found"), grant.IsReason(err, "grant_not_found"):
		// No record holds the sandbox, so nothing else deletes its Workload.
	case err != nil:
		return err
	case !ended:
		return nil
	}
	_ = s.runner.Delete(ctx, sandboxID)
	return failed
}

// egressCreateError is the answer of a create whose sandbox did not take its egress policy.
func egressCreateError(err error) *grant.OpError {
	detail := "the egress policy of the sandbox was not applied: " + err.Error()
	switch {
	case errors.Is(err, ErrEgressUnsupported):
		return grant.Op(http.StatusConflict, "egress_unsupported", detail)
	case errors.Is(err, store.ErrNotFound):
		return grant.Op(http.StatusInternalServerError, "sandbox_create_failed", detail)
	}
	return grant.Op(http.StatusServiceUnavailable, "sandbox_unavailable", detail)
}

// confirmsEgress reports whether this process places the sandbox or confirms its egress policy.
func (s *Service) confirmsEgress(sandboxID string) bool {
	if _, placing := s.placements.Load(sandboxID); placing {
		return true
	}
	_, confirming := s.confirming.Load(sandboxID)
	return confirming
}

// adoptRestricted confirms policy for an adopted sandbox in the background, so that a sandbox
// that does not answer holds up neither the grant reaper nor a replay, and then finishes the
// adoption. The sandbox is ended when it does not take the policy in the time a create gives it,
// and as pending_timeout when its pending timeout ends first.
func (s *Service) adoptRestricted(ctx context.Context, grantID string, ref runtimev1alpha1.GrantSandboxRef, up grant.RunningUpdate, policy string) {
	if _, confirming := s.confirming.LoadOrStore(ref.ID, struct{}{}); confirming {
		return
	}
	ctx = context.WithoutCancel(ctx)
	go func() {
		defer s.confirming.Delete(ref.ID)
		pending := time.Duration(ref.PendingTimeoutSec) * time.Second
		asking, cancel := ctx, context.CancelFunc(func() {})
		if pending > 0 && !ref.StartedAt.IsZero() {
			asking, cancel = context.WithDeadline(ctx, ref.StartedAt.Add(pending))
		}
		defer cancel()
		err := s.confirmEgress(asking, ref.ID, policy)
		switch {
		case asking.Err() != nil:
			err = s.refuseEgress(ctx, grantID, ref.ID, pendingTimeoutError(pending, ""))
		case err != nil:
			err = s.refuseEgress(ctx, grantID, ref.ID, egressCreateError(err))
		default:
			_, _, err = s.finishAdoption(ctx, grantID, ref, up)
		}
		if err != nil {
			log.Warn("pending sandbox adopt failed", "grant", grantID, "sandbox", ref.ID, "error", err)
		}
	}()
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
