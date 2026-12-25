// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
)

// Egress modes a Router token can carry.
const (
	// EgressDefault leaves outbound traffic as the sandbox started.
	EgressDefault = "default"
	// EgressLLMOnly permits outbound traffic only to the LLM hosts.
	EgressLLMOnly = "llm-only"
)

// EgressPolicy is the outbound traffic policy of a sandbox. A policy with a
// higher Version replaces one with a lower Version; Version 0 means none.
type EgressPolicy struct {
	Mode    string
	Hosts   []string
	Version int64
}

var (
	// ErrEgressUnsupported reports a sandbox whose envd cannot restrict egress.
	ErrEgressUnsupported = errors.New("egress control is not available for this sandbox")
	// ErrEgressUnavailable reports a sandbox whose egress state could not be read or confirmed.
	ErrEgressUnavailable = errors.New("sandbox egress state could not be confirmed")
)

// EgressState is the egress policy a sandbox's envd reports as applied.
type EgressState struct {
	Policy    string `json:"policy"`
	Version   int64  `json:"version"`
	Supported bool   `json:"supported"`
	// Applied reports that a policy is recorded for the sandbox and that envd reports that
	// policy at its version or a later one. Only QueryEgress sets it.
	Applied bool `json:"-"`
}

// EgressSwitcher reads and changes the egress policy of a running sandbox.
// A sandbox that is not a live Workload is store.ErrNotFound.
type EgressSwitcher interface {
	// SwitchesTo reports whether this deployment can switch a sandbox to mode.
	SwitchesTo(mode string) bool
	QueryEgress(ctx context.Context, sandboxID string) (EgressState, error)
	SetEgress(ctx context.Context, sandboxID, mode string) (EgressState, error)
}

// ValidEgressMode reports whether mode is a mode a caller may set.
func ValidEgressMode(mode string) bool {
	return mode == EgressDefault || mode == EgressLLMOnly
}
