// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// Handler serves the E2B sandbox routes.
type Handler struct {
	svc *Service
}

// NewHandler returns HTTP handlers for svc.
func NewHandler(svc *Service) *Handler {
	return &Handler{svc: svc}
}

// Mount registers the E2B routes and the /ext/v1 extension routes on the engine root.
// SDK 2.51+ creates and connects on /v2. The Router forwards the compatibility
// aliases as these standard routes.
func (h *Handler) Mount(r gin.IRoutes) {
	r.POST("/sandboxes", h.create)
	r.GET("/sandboxes", h.list)
	r.GET("/sandboxes/metrics", h.batchMetrics)
	r.GET("/sandboxes/:sandboxID/metrics", h.metrics)
	r.GET("/sandboxes/:sandboxID/logs", h.logs)
	r.GET("/sandboxes/:sandboxID", h.get)
	r.DELETE("/sandboxes/:sandboxID", h.kill)
	r.POST("/sandboxes/:sandboxID/connect", h.connect)
	r.POST("/sandboxes/:sandboxID/timeout", h.timeout)
	r.POST("/v2/sandboxes", h.create)
	r.GET("/v2/sandboxes", h.list)
	r.GET("/v2/sandboxes/:sandboxID/logs", h.logs)
	r.POST("/v2/sandboxes/:sandboxID/connect", h.connect)
	r.GET("/ext/v1/sandboxes", h.listExtended)
	r.GET("/ext/v1/sandboxes/:sandboxID", h.detail)
	r.GET("/ext/v1/sandboxes/:sandboxID/network", h.network)
	r.PUT("/ext/v1/sandboxes/:sandboxID/network", h.setNetwork)
	r.POST("/ext/v1/keys", h.createKey)
	r.GET("/ext/v1/keys", h.listKeys)
	r.DELETE("/ext/v1/keys/:keyID", h.deleteKey)
	r.GET("/ext/v1/keys/:keyID/sandboxes", h.listKeySandboxes)
	r.DELETE("/ext/v1/keys/:keyID/sandboxes/:sandboxID", h.killKeySandbox)
}

// keyRevokeTimeout bounds how long a revoke waits for the sandboxes of the key to end.
const keyRevokeTimeout = 60 * time.Second

// createKey issues a sandbox key of the calling account. It reads at most
// maxKeyBodyBytes of the body.
func (h *Handler) createKey(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	body, err := decodeKeyBody(http.MaxBytesReader(c.Writer, c.Request.Body, maxKeyBodyBytes))
	if err != nil {
		writeErr(c, err)
		return
	}
	resp, err := h.svc.CreateKey(c.Request.Context(), key, body)
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(http.StatusCreated, resp)
}

// listKeys answers the sandbox keys of the calling account as an array.
func (h *Handler) listKeys(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	resp, err := h.svc.ListKeys(c.Request.Context(), key)
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

// deleteKey revokes a sandbox key of the calling account.
func (h *Handler) deleteKey(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), keyRevokeTimeout)
	defer cancel()
	if err := h.svc.DeleteKey(ctx, key, c.Param("keyID")); err != nil {
		writeErr(c, err)
		return
	}
	c.Status(http.StatusNoContent)
}

// listKeySandboxes lists the sandboxes of a sandbox key of the calling account.
func (h *Handler) listKeySandboxes(c *gin.Context) {
	id := c.Param("keyID")
	h.serveList(c, func(ctx context.Context, key, metadata, state, nextToken string, limit int) (ListResponse, error) {
		return h.svc.ListKeySandboxes(ctx, key, id, metadata, state, nextToken, limit)
	})
}

// killKeySandbox ends a sandbox of a sandbox key of the calling account.
func (h *Handler) killKeySandbox(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	if err := h.svc.KillKeySandbox(c.Request.Context(), key, c.Param("keyID"), c.Param("sandboxID")); err != nil {
		writeErr(c, err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (h *Handler) create(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	var body CreateBody
	if err := c.ShouldBindJSON(&body); err != nil {
		writeErr(c, createBodyError(err))
		return
	}
	if err := applyIdempotencyHeader(&body, c.GetHeader("Idempotency-Key")); err != nil {
		writeErr(c, err)
		return
	}
	resp, status, err := h.svc.Create(c.Request.Context(), key, body)
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(status, resp)
}

// createBodyError is the 400 invalid_sandbox of a create body that does not
// decode: the error of its mounts when they are what fails, else invalid JSON.
func createBodyError(err error) error {
	var oe *grant.OpError
	if errors.As(err, &oe) {
		return oe
	}
	return grant.Op(http.StatusBadRequest, "invalid_sandbox", "request body is not valid JSON")
}

func (h *Handler) get(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	resp, err := h.svc.Get(c.Request.Context(), key, c.Param("sandboxID"))
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

// detail serves the extension sandbox detail in any state.
func (h *Handler) detail(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	resp, err := h.svc.Detail(c.Request.Context(), key, c.Param("sandboxID"))
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

// list serves the E2B list.
func (h *Handler) list(c *gin.Context) {
	h.serveList(c, h.svc.List)
}

// listExtended serves the extension list, which also takes state pending.
func (h *Handler) listExtended(c *gin.Context) {
	h.serveList(c, h.svc.ListExtended)
}

// serveList parses the list query and answers the page of list as an array.
func (h *Handler) serveList(c *gin.Context, list func(context.Context, string, string, string, string, int) (ListResponse, error)) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	limit := 0
	if raw := c.Query("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 0 {
			writeErr(c, grant.Op(http.StatusBadRequest, "invalid_sandbox", "limit must be >= 0"))
			return
		}
		limit = n
	}
	resp, err := list(c.Request.Context(), key, c.Query("metadata"), strings.Join(c.QueryArray("state"), ","), c.Query("nextToken"), limit)
	if err != nil {
		writeErr(c, err)
		return
	}
	if resp.NextToken != "" {
		c.Header("X-Next-Token", resp.NextToken)
	}
	// The E2B SDK decodes the list body as a JSON array.
	c.JSON(http.StatusOK, resp.Sandboxes)
}

func (h *Handler) kill(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	if err := h.svc.Kill(c.Request.Context(), key, c.Param("sandboxID")); err != nil {
		writeErr(c, err)
		return
	}
	c.Status(http.StatusNoContent)
}

func (h *Handler) connect(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	resp, err := h.svc.Connect(c.Request.Context(), key, c.Param("sandboxID"))
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(http.StatusOK, resp)
}

func (h *Handler) timeout(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	var body struct {
		Timeout int64 `json:"timeout"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		writeErr(c, grant.Op(http.StatusBadRequest, "invalid_sandbox", "request body is not valid JSON"))
		return
	}
	if err := h.svc.Timeout(c.Request.Context(), key, c.Param("sandboxID"), body.Timeout); err != nil {
		writeErr(c, err)
		return
	}
	c.Status(http.StatusNoContent)
}

// metrics answers the sandbox's resource samples within the optional start
// and end query bounds, in Unix seconds.
func (h *Handler) metrics(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	start, err1 := parseUnixQuery(c.Query("start"))
	end, err2 := parseUnixQuery(c.Query("end"))
	if err1 != nil || err2 != nil {
		writeErr(c, grant.Op(http.StatusBadRequest, "invalid_query", "start and end must be Unix seconds"))
		return
	}
	points, err := h.svc.Metrics(c.Request.Context(), key, c.Param("sandboxID"), start, end)
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(http.StatusOK, points)
}

// batchMetrics answers the newest sample of each sandbox named by the
// sandbox_ids query that the key may read.
func (h *Handler) batchMetrics(c *gin.Context) {
	key, ok := apiKey(c)
	if !ok {
		return
	}
	ids, err := parseSandboxIDs(c.Query("sandbox_ids"))
	if err != nil {
		writeErr(c, err)
		return
	}
	points, err := h.svc.BatchMetrics(c.Request.Context(), key, ids)
	if err != nil {
		writeErr(c, err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"sandboxes": points})
}

// parseUnixQuery parses an optional non-negative Unix seconds query value.
func parseUnixQuery(v string) (int64, error) {
	if v == "" {
		return 0, nil
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 0 {
		return 0, strconv.ErrSyntax
	}
	return n, nil
}

func (h *Handler) logs(c *gin.Context) {
	if _, ok := h.ready(c); !ok {
		return
	}
	c.JSON(http.StatusOK, gin.H{"logs": []any{}, "logEntries": []any{}})
}

// ready authenticates the caller and requires a running sandbox.
func (h *Handler) ready(c *gin.Context) (string, bool) {
	key, ok := apiKey(c)
	if !ok {
		return "", false
	}
	if _, err := h.svc.Get(c.Request.Context(), key, c.Param("sandboxID")); err != nil {
		writeErr(c, err)
		return "", false
	}
	return key, true
}

func apiKey(c *gin.Context) (string, bool) {
	key := identity.E2BKey(c.Request.Header)
	if key == "" {
		writeErr(c, grant.Op(http.StatusUnauthorized, "invalid_key", identity.MissingCredential.Message))
		return "", false
	}
	return key, true
}

func writeErr(c *gin.Context, err error) {
	var oe *grant.OpError
	if errors.As(err, &oe) {
		c.JSON(oe.Status, gin.H{"code": oe.Status, "reason": oe.Reason, "error_code": oe.Reason, "message": oe.Message()})
		return
	}
	c.JSON(http.StatusInternalServerError, gin.H{
		"code":    http.StatusInternalServerError,
		"reason":  "internal",
		"message": "internal: sandbox request failed",
	})
}
