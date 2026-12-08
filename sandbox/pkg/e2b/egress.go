// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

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
