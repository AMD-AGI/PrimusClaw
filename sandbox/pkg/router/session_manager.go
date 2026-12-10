// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

// Package router — SessionManager interface for sandbox lookup.
package router

import (
	"context"
	"errors"
	"fmt"

	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// SessionManager abstracts sandbox lookup for the Router.
type SessionManager interface {
	// GetSandboxBySession returns the sandbox recorded for sessionID. A session
	// the store does not hold is an error that names the session as not found.
	GetSandboxBySession(ctx context.Context, sessionID, namespace, name, kind string) (*store.SandboxInfo, error)
}

// defaultSessionManager resolves sessions from the session store.
type defaultSessionManager struct {
	storeClient store.Store
}

// NewSessionManager returns a SessionManager backed by st.
func NewSessionManager(st store.Store) SessionManager {
	return &defaultSessionManager{storeClient: st}
}

// GetSandboxBySession implements SessionManager.
func (m *defaultSessionManager) GetSandboxBySession(
	ctx context.Context,
	sessionID, _, _, _ string,
) (*store.SandboxInfo, error) {
	if sessionID == "" {
		return nil, fmt.Errorf("session id is required")
	}
	info, err := m.storeClient.GetSandboxBySessionID(ctx, sessionID)
	if err == nil {
		return info, nil
	}
	if errors.Is(err, store.ErrNotFound) {
		return nil, fmt.Errorf("session %q not found (may have expired or been deleted). "+
			"Create a sandbox via POST /sandboxes to get a fresh session id.", sessionID)
	}
	return nil, fmt.Errorf("store lookup failed: %w", err)
}
