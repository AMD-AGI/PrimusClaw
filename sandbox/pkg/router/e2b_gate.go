// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bytes"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// WithGrants attaches the grant execution copy used by the E2B data plane.
// The control plane still checks the API key on the Workload Manager.
func (s *Server) WithGrants(svc *grant.Service) *Server {
	s.grants = svc
	return s
}

const (
	// extFilesPrefix is the public path of the envd file API.
	extFilesPrefix = "/ext/v1/files"
	// envdFilesPrefix is the envd path of the file API; the E2B data plane does not serve it.
	envdFilesPrefix = "/api/files"
)

// underPrefix reports whether path is prefix or a path below it.
func underPrefix(path, prefix string) bool {
	return path == prefix || strings.HasPrefix(path, prefix+"/")
}

// rewriteExtFiles maps an /ext/v1/files path to the envd /api/files path.
func rewriteExtFiles(r *http.Request) {
	u := r.URL
	if !underPrefix(u.Path, extFilesPrefix) {
		return
	}
	u.Path = envdFilesPrefix + strings.TrimPrefix(u.Path, extFilesPrefix)
	if u.RawPath != "" {
		u.RawPath = envdFilesPrefix + strings.TrimPrefix(u.RawPath, extFilesPrefix)
	}
	r.RequestURI = u.RequestURI()
}

// e2bAccessGate handles a request that carries both E2B data-plane headers.
// Other requests continue to the existing routes.
func (s *Server) e2bAccessGate(c *gin.Context) {
	sandboxID := c.GetHeader("E2b-Sandbox-Id")
	token := c.GetHeader("X-Access-Token")
	if sandboxID == "" || token == "" {
		c.Next()
		return
	}
	if underPrefix(c.Request.URL.Path, envdFilesPrefix) {
		writeGate(c, http.StatusNotFound, "not_found", "the file API is served under "+extFilesPrefix)
		c.Abort()
		return
	}
	rewriteExtFiles(c.Request)
	if s.grants == nil {
		writeGate(c, http.StatusServiceUnavailable, "sandbox_unavailable", "grant service is not configured")
		c.Abort()
		return
	}
	ref, err := s.grants.LookupAccess(c.Request.Context(), sandboxID, token)
	if err != nil {
		writeGateErr(c, err)
		c.Abort()
		return
	}
	if ref.State == runtimev1alpha1.SandboxEnded {
		writeGate(c, http.StatusBadGateway, "sandbox_ended", sandboxID)
		c.Abort()
		return
	}
	rawPath := c.Request.URL.Path
	if c.Request.URL.RawQuery != "" {
		rawPath += "?" + c.Request.URL.RawQuery
	}
	if !e2b.SealedAllows(c.Request.Method, rawPath, ref.Sealed, ref.Inputs, ref.Outputs) {
		writeGate(c, http.StatusForbidden, "sealed_denied", "path is outside the sealed allow-list")
		c.Abort()
		return
	}
	if ref.Sealed && e2b.FilesystemRPC(c.Request.URL.Path) && !sealedFilesystemCall(c, c.Request.URL.Path, ref) {
		c.Abort()
		return
	}
	if base, ok := s.forwardTarget(ref.Cluster); ok {
		s.forwardDataPlane(c, sandboxID, base, ref)
		c.Abort()
		return
	}
	if s.store == nil {
		writeGate(c, http.StatusBadGateway, "sandbox_unavailable", "session store is not configured")
		c.Abort()
		return
	}
	info, err := s.store.GetSandboxBySessionID(c.Request.Context(), sandboxID)
	if err != nil || info.PodIP == "" {
		writeGate(c, http.StatusBadGateway, "sandbox_unavailable", sandboxID)
		c.Abort()
		return
	}
	s.proxyEnvD(c, info, ref)
	c.Abort()
}

// proxyE2B forwards an E2B control-plane call after requiring an API key.
// The key is X-API-KEY or an Authorization bearer token. The Workload Manager
// resolves it. An upstream-only Router refuses the call: the E2B control plane
// is served by the managing Router.
func (s *Server) proxyE2B(c *gin.Context) {
	if s.dp.upstreamOnly {
		s.rejectDirectCaller(c)
		return
	}
	if identity.E2BKey(c.Request.Header) == "" {
		writeGate(c, http.StatusUnauthorized, "invalid_key", identity.MissingCredential.Message)
		return
	}
	s.proxyToWM(c)
}

// proxyE2BAs returns a handler that forwards the request as method on
// /sandboxes/{sandboxID}+suffix, the standard E2B route of an alias.
func (s *Server) proxyE2BAs(method, suffix string) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Request.Method = method
		c.Request.URL.Path = "/sandboxes/" + c.Param("sandboxID") + suffix
		c.Request.URL.RawPath = ""
		s.proxyE2B(c)
	}
}

func (s *Server) proxyEnvD(c *gin.Context, info *store.SandboxInfo, ref runtimev1alpha1.GrantSandboxRef) {
	port := info.PodPort
	if port == 0 {
		port = 8080
	}
	target := &url.URL{Scheme: "http", Host: net.JoinHostPort(info.PodIP, strconv.Itoa(port))}
	sandboxID := c.GetHeader("E2b-Sandbox-Id")
	bearer := ""
	if s.jwt != nil {
		token, err := s.jwt.GenerateScopedToken(sandboxID, e2b.RequestPolicy{
			Sealed:  ref.Sealed,
			Inputs:  ref.Inputs,
			Outputs: ref.Outputs,
			Egress:  s.dataPlaneEgress(c, sandboxID),
		})
		if err != nil {
			log.Error("JWT: failed to sign token; refusing to proxy", "error", err, "session_id", sandboxID)
			writeGate(c, http.StatusServiceUnavailable, "sandbox_unavailable", "sandbox authentication unavailable")
			return
		}
		bearer = "Bearer " + token
	}
	proxy := &httputil.ReverseProxy{
		FlushInterval: -1,
		Director: func(req *http.Request) {
			req.URL.Scheme = target.Scheme
			req.URL.Host = target.Host
			req.Host = target.Host
			if bearer != "" {
				req.Header.Set("Authorization", bearer)
			}
			if sandboxID != "" {
				req.Header.Set("x-session-id", sandboxID)
			}
			req.Header.Del(identity.APIKeyHeader)
			// Sealed policy travels in the signed token. Drop any client headers.
			req.Header.Del(e2b.HeaderSealed)
			req.Header.Del(e2b.HeaderInputs)
			req.Header.Del(e2b.HeaderOutputs)
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Error("envd proxy: upstream error", "podIP", info.PodIP, "port", port, "error", err)
			if gw, ok := w.(gin.ResponseWriter); ok && gw.Written() {
				return
			}
			http.Error(w, "sandbox_unavailable: envd unreachable", http.StatusBadGateway)
		},
	}
	proxy.ServeHTTP(c.Writer, c.Request)
}

// filesystemBodyLimit bounds a filesystem RPC body. The paths are short fields.
const filesystemBodyLimit = 1 << 20

// sealedFilesystemCall applies the sealed allow-list to a filesystem RPC body.
// The body is restored for an allowed call. A missing or unreadable path is refused.
func sealedFilesystemCall(c *gin.Context, rpcPath string, ref runtimev1alpha1.GrantSandboxRef) bool {
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, filesystemBodyLimit+1))
	if err != nil || len(body) > filesystemBodyLimit ||
		!e2b.SealedFilesystemCall(rpcPath, c.GetHeader("Content-Type"), body, ref.Inputs, ref.Outputs) {
		writeGate(c, http.StatusForbidden, "sealed_denied", "path is outside the sealed allow-list")
		return false
	}
	c.Request.Body = io.NopCloser(bytes.NewReader(body))
	c.Request.ContentLength = int64(len(body))
	return true
}

func writeGateErr(c *gin.Context, err error) {
	var oe *grant.OpError
	if errors.As(err, &oe) {
		writeGate(c, oe.Status, oe.Reason, oe.Message())
		return
	}
	writeGate(c, http.StatusInternalServerError, "internal", "internal: sandbox request failed")
}

func writeGate(c *gin.Context, status int, reason, detail string) {
	message := reason
	if detail != "" && detail != reason {
		if len(detail) >= len(reason) && detail[:len(reason)] == reason {
			message = detail
		} else {
			message = reason + ": " + detail
		}
	}
	c.JSON(status, gin.H{"code": status, "reason": reason, "message": message})
}
