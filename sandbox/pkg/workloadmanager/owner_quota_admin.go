// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"io"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"

	"sigs.k8s.io/agent-sandbox/pkg/grant"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

// mountOwnerQuotaRoutes registers the owner policy quota API on g, a group
// under /v1. Every route requires caller auth and the system-admin role. The
// workspace query selects the section of one workspace. The user id is the rest
// of the path: gin matches the decoded path, where an encoded slash is a slash.
func (s *Server) mountOwnerQuotaRoutes(g *gin.RouterGroup) {
	g.Use(s.requireVerifiedSystemAdmin(), s.requireOwnerPolicyStore())
	g.GET("/owners/*userId", s.handleOwnerQuotaGet)
	g.PUT("/owners/*userId", s.handleOwnerQuotaPut)
	g.DELETE("/owners/*userId", s.handleOwnerQuotaDelete)
	g.GET("/default", s.handleDefaultQuotaGet)
	g.PUT("/default", s.handleDefaultQuotaPut)
}

// quotaUserID returns the decoded user id of an owners route.
func quotaUserID(c *gin.Context) string {
	return strings.TrimPrefix(c.Param("userId"), "/")
}

// handleOwnerQuotaGet returns the quota entry and the effective quotas of one user.
func (s *Server) handleOwnerQuotaGet(c *gin.Context) {
	out, err := s.ownerPolicy.OwnerQuota(c.Request.Context(), quotaUserID(c), c.Query("workspace"))
	writeOwnerQuota(c, out, err)
}

// handleDefaultQuotaGet returns the default quota of users.
func (s *Server) handleDefaultQuotaGet(c *gin.Context) {
	out, err := s.ownerPolicy.DefaultQuota(c.Request.Context(), c.Query("workspace"))
	writeOwnerQuota(c, out, err)
}

// handleOwnerQuotaPut replaces the quota entry of one user, then applies the stored policy.
func (s *Server) handleOwnerQuotaPut(c *gin.Context) {
	owner, workspace := quotaUserID(c), c.Query("workspace")
	body, ok := readQuotaBody(c)
	if !ok {
		return
	}
	rv, err := s.ownerPolicy.PutOwnerQuota(c.Request.Context(), owner, workspace, body)
	if !s.quotaWritten(c, "put", owner, workspace, rv, err) {
		return
	}
	s.handleOwnerQuotaGet(c)
}

// handleOwnerQuotaDelete removes the quota entry of one user, then applies the stored policy.
func (s *Server) handleOwnerQuotaDelete(c *gin.Context) {
	owner, workspace := quotaUserID(c), c.Query("workspace")
	rv, err := s.ownerPolicy.DeleteOwnerQuota(c.Request.Context(), owner, workspace)
	if s.quotaWritten(c, "delete", owner, workspace, rv, err) {
		c.Status(http.StatusNoContent)
	}
}

// handleDefaultQuotaPut replaces the default quota of users, then applies the stored policy.
func (s *Server) handleDefaultQuotaPut(c *gin.Context) {
	workspace := c.Query("workspace")
	body, ok := readQuotaBody(c)
	if !ok {
		return
	}
	rv, err := s.ownerPolicy.PutDefaultQuota(c.Request.Context(), workspace, body)
	if !s.quotaWritten(c, "put", "default", workspace, rv, err) {
		return
	}
	s.handleDefaultQuotaGet(c)
}

// readQuotaBody reads a quota body of at most ownerPolicyBodyLimit bytes and answers 400 when it cannot.
func readQuotaBody(c *gin.Context) ([]byte, bool) {
	body, err := io.ReadAll(http.MaxBytesReader(c.Writer, c.Request.Body, ownerPolicyBodyLimit))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "request body cannot be read", "code": "invalid_quota"})
		return nil, false
	}
	return body, true
}

// quotaWritten logs a quota write and answers its error. It reports whether the write succeeded.
func (s *Server) quotaWritten(c *gin.Context, action, owner, workspace, rv string, err error) bool {
	if err != nil {
		log.Warn("owner policy quota write failed", "action", action, "owner", owner, "workspace", workspace, "userId", currentUserID(c), "error", err)
		writeOwnerPolicyErr(c, err)
		return false
	}
	log.Info("owner policy quota stored", "action", action, "owner", owner, "workspace", workspace, "userId", currentUserID(c), "resourceVersion", rv)
	return true
}

// writeOwnerQuota answers a quota view or its error.
func writeOwnerQuota(c *gin.Context, out grant.OwnerQuotaView, err error) {
	if err != nil {
		writeOwnerPolicyErr(c, err)
		return
	}
	c.JSON(http.StatusOK, out)
}
