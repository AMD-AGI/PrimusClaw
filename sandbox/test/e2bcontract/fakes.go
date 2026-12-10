// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

const (
	ownerID   = "u-ci"
	workspace = "ci"
	signerKID = "ci"
)

// allowAuth accepts every grant admin caller.
type allowAuth struct{}

// Authenticate accepts the caller.
func (allowAuth) Authenticate(context.Context, string) error { return nil }

// fixedIdentity answers every platform key as the grant owner.
type fixedIdentity struct{}

// Introspect returns the grant owner.
func (fixedIdentity) Introspect(context.Context, string) (identity.Token, error) {
	return identity.Token{Subject: ownerID, Username: "ci"}, nil
}

// workspaceAuthz lets the grant owner use the ci workspace only.
type workspaceAuthz struct{}

// CanUseWorkspace accepts the ci workspace.
func (workspaceAuthz) CanUseWorkspace(_ context.Context, _ identity.Token, ws string) (bool, error) {
	return ws == workspace, nil
}

// CanUseAllWorkspaces refuses.
func (workspaceAuthz) CanUseAllWorkspaces(context.Context, identity.Token) (bool, error) {
	return false, nil
}

// PlatformRole answers the default role.
func (workspaceAuthz) PlatformRole(context.Context, identity.Token) (string, error) {
	return identity.RoleDefault, nil
}

// ChooseWorkspace answers the ci workspace.
func (workspaceAuthz) ChooseWorkspace(context.Context, identity.Token, string) (string, error) {
	return workspace, nil
}

// grantClaims is the Claw attestation JWT body.
type grantClaims struct {
	jwt.RegisteredClaims
	Workspaces        []string `json:"workspaces"`
	Kinds             []string `json:"kinds"`
	MaxGPUsPerSandbox int      `json:"maxGpusPerSandbox"`
}

// jwksFor encodes an ES256 public key as a JWKS document.
func jwksFor(pub *ecdsa.PublicKey) ([]byte, error) {
	x := base64.RawURLEncoding.EncodeToString(pub.X.FillBytes(make([]byte, 32)))
	y := base64.RawURLEncoding.EncodeToString(pub.Y.FillBytes(make([]byte, 32)))
	return json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "EC", "crv": "P-256", "kid": signerKID, "alg": "ES256", "x": x, "y": y,
	}}})
}

// signAttestation issues the Claw attestation of req.
func signAttestation(priv *ecdsa.PrivateKey, req grant.IssueRequest, issuedAt time.Time) (string, error) {
	token := jwt.NewWithClaims(jwt.SigningMethodES256, grantClaims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    "primus-claw",
			Audience:  jwt.ClaimStrings{"agent-sandbox-workload"},
			Subject:   req.Owner.UserID,
			ID:        req.GrantID,
			ExpiresAt: jwt.NewNumericDate(req.ExpiresAt),
			IssuedAt:  jwt.NewNumericDate(issuedAt),
		},
		Workspaces:        req.Owner.Workspaces,
		Kinds:             []string{"Sandbox"},
		MaxGPUsPerSandbox: 8,
	})
	token.Header["kid"] = signerKID
	return token.SignedString(priv)
}
