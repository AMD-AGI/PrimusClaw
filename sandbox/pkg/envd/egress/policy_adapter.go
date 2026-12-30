// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package egress

import (
	"context"

	"sigs.k8s.io/agent-sandbox/pkg/policy"
)

// PolicyEngineAdapter adapts policy.Engine to the egress.PolicyEvaluator interface.
type PolicyEngineAdapter struct {
	engine *policy.Engine
}

// NewPolicyEngineAdapter wraps a policy Engine as a PolicyEvaluator.
func NewPolicyEngineAdapter(engine *policy.Engine) *PolicyEngineAdapter {
	return &PolicyEngineAdapter{engine: engine}
}

// Evaluate converts egress.EgressRequest to policy.EgressRequest and delegates.
func (a *PolicyEngineAdapter) Evaluate(ctx context.Context, req EgressRequest) Decision {
	pReq := policy.EgressRequest{
		OriginalIP:   req.OriginalIP.String(),
		OriginalPort: req.OriginalPort,
		Domain:       req.Domain,
		IsTLS:        req.IsTLS,
	}
	if req.ResolvedIP != nil {
		pReq.ResolvedIP = req.ResolvedIP.String()
	}

	d := a.engine.Evaluate(ctx, pReq)

	return Decision{
		Action: d.Action,
		Reason: d.Reason,
	}
}

// TrustsDomain reports whether the engine lets domain reach a private address.
func (a *PolicyEngineAdapter) TrustsDomain(domain string) bool {
	return a.engine.TrustsDomain(domain)
}

// RestrictsNames reports whether the engine refuses to look up any name.
func (a *PolicyEngineAdapter) RestrictsNames() bool {
	return a.engine.RestrictsNames()
}

// MayResolve reports whether the engine lets domain be looked up.
func (a *PolicyEngineAdapter) MayResolve(domain string) bool {
	return a.engine.MayResolve(domain)
}
