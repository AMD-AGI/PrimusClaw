// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

const (
	sandboxMCPPath       = "/sandbox/mcp"
	sandboxMCPServerName = "agent-sandbox"
	sandboxMCPVersion    = "1.0.0"
	sandboxMCPBodyLimit  = 4 << 20
)

// sandboxMCPProtocols lists the protocol versions the server speaks, newest first.
var sandboxMCPProtocols = []string{"2025-06-18", "2025-03-26", "2024-11-05"}

// sandboxMCPProgressInterval is the time between progress notifications of a running tool call.
var sandboxMCPProgressInterval = 20 * time.Second

// sandboxMCPBodyTimeout bounds the read of a request body.
var sandboxMCPBodyTimeout = 30 * time.Second

// JSON-RPC error codes.
const (
	mcpParseError     = -32700
	mcpInvalidRequest = -32600
	mcpMethodNotFound = -32601
	mcpInvalidParams  = -32602
)

//go:embed mcp_tools.json
var sandboxMCPCatalogJSON []byte

// sandboxMCPTool is one tool of the catalog, as listed by tools/list.
type sandboxMCPTool struct {
	Name        string          `json:"name"`
	Description string          `json:"description"`
	InputSchema map[string]any  `json:"inputSchema"`
	Annotations json.RawMessage `json:"annotations"`
}

// sandboxMCPCatalog holds the tools in listing order and by name.
type sandboxMCPCatalog struct {
	list   []sandboxMCPTool
	byName map[string]sandboxMCPTool
}

// sandboxTools is the tool catalog of the sandbox MCP server.
var sandboxTools = loadSandboxMCPCatalog()

// loadSandboxMCPCatalog decodes the embedded catalog and checks that every tool has a request builder.
func loadSandboxMCPCatalog() sandboxMCPCatalog {
	var list []sandboxMCPTool
	if err := json.Unmarshal(sandboxMCPCatalogJSON, &list); err != nil {
		panic("sandbox MCP catalog: " + err.Error())
	}
	catalog := sandboxMCPCatalog{list: list, byName: make(map[string]sandboxMCPTool, len(list))}
	for _, tool := range list {
		if _, ok := sandboxBuilders[tool.Name]; !ok {
			panic("sandbox MCP tool without a request: " + tool.Name)
		}
		catalog.byName[tool.Name] = tool
	}
	return catalog
}

// mcpRequest is one JSON-RPC message received from a client.
type mcpRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// mcpReply is one JSON-RPC response of the server.
type mcpReply struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *mcpFault       `json:"error,omitempty"`
}

// mcpFault is the error object of a JSON-RPC response.
type mcpFault struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// mcpResult builds a successful JSON-RPC response.
func mcpResult(id json.RawMessage, result any) mcpReply {
	return mcpReply{JSONRPC: "2.0", ID: id, Result: result}
}

// mcpFailure builds a JSON-RPC error response.
func mcpFailure(id json.RawMessage, code int, message string) mcpReply {
	return mcpReply{JSONRPC: "2.0", ID: id, Error: &mcpFault{Code: code, Message: message}}
}

// registerSandboxMCPRoute mounts the sandbox MCP server, behind caller authentication when it is on.
func (s *Server) registerSandboxMCPRoute() {
	handlers := []gin.HandlerFunc{stripUntrustedIdentityHeaders()}
	if s.cfg.EnableAuth {
		handlers = append(handlers, s.sandboxMCPAuth())
	}
	s.engine.Any(sandboxMCPPath, append(handlers, s.handleSandboxMCP)...)
}

// sandboxMCPAuth admits a grant or sandbox key that the grant records of this cluster accept, and
// authenticates every other credential as callerAuthMiddleware does. The route a tool calls authorizes the call.
func (s *Server) sandboxMCPAuth() gin.HandlerFunc {
	caller := s.callerAuthMiddleware()
	return func(c *gin.Context) {
		key := callerCredential(c)
		if !e2b.IsGrantKey(key) || s.grants == nil {
			caller(c)
			return
		}
		if _, _, err := s.grants.LookupKey(c.Request.Context(), key); err != nil {
			var refused *grant.OpError
			if errors.As(err, &refused) && refused.Status == http.StatusUnauthorized {
				err = identity.ErrInactive
			}
			abortCaller(c, identity.RejectionFor(err))
			return
		}
		c.Next()
	}
}

// handleSandboxMCP serves one JSON-RPC message of the sandbox MCP server over Streamable HTTP.
func (s *Server) handleSandboxMCP(c *gin.Context) {
	if !s.cfg.EnableAuth {
		c.AbortWithStatusJSON(http.StatusServiceUnavailable, gin.H{
			"error": "the sandbox MCP server needs Router authentication", "code": "sandbox_mcp_unavailable",
		})
		return
	}
	if c.Request.Method != http.MethodPost {
		c.Header("Allow", http.MethodPost)
		c.AbortWithStatus(http.StatusMethodNotAllowed)
		return
	}
	// The deadline covers the body alone and is cleared so that a long tool call is not cut.
	deadline := http.NewResponseController(c.Writer)
	_ = deadline.SetReadDeadline(time.Now().Add(sandboxMCPBodyTimeout))
	body, err := io.ReadAll(io.LimitReader(c.Request.Body, sandboxMCPBodyLimit+1))
	if err != nil {
		c.AbortWithStatus(http.StatusBadRequest)
		return
	}
	if len(body) > sandboxMCPBodyLimit {
		c.AbortWithStatus(http.StatusRequestEntityTooLarge)
		return
	}
	_ = deadline.SetReadDeadline(time.Time{})
	if trimmed := bytes.TrimSpace(body); len(trimmed) > 0 && trimmed[0] == '[' {
		c.JSON(http.StatusBadRequest, mcpFailure(nil, mcpInvalidRequest, "batch requests are not supported"))
		return
	}

	var req mcpRequest
	if err := json.Unmarshal(body, &req); err != nil {
		c.JSON(http.StatusBadRequest, mcpFailure(nil, mcpParseError, "parse error"))
		return
	}
	if len(req.ID) == 0 {
		// A notification carries no id and gets no reply.
		c.Status(http.StatusAccepted)
		return
	}
	if req.JSONRPC != "2.0" || req.Method == "" {
		c.JSON(http.StatusOK, mcpFailure(req.ID, mcpInvalidRequest, "invalid request"))
		return
	}

	switch req.Method {
	case "initialize":
		c.JSON(http.StatusOK, sandboxMCPInitialize(req))
	case "ping":
		c.JSON(http.StatusOK, mcpResult(req.ID, map[string]any{}))
	case "tools/list":
		c.JSON(http.StatusOK, mcpResult(req.ID, map[string]any{"tools": sandboxTools.list}))
	case "tools/call":
		s.sandboxMCPCall(c, req)
	default:
		c.JSON(http.StatusOK, mcpFailure(req.ID, mcpMethodNotFound, "method not found: "+req.Method))
	}
}

// sandboxMCPInitialize answers the initialize request with the negotiated protocol version.
func sandboxMCPInitialize(req mcpRequest) mcpReply {
	var params struct {
		ProtocolVersion string `json:"protocolVersion"`
	}
	if len(req.Params) > 0 {
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return mcpFailure(req.ID, mcpInvalidParams, "initialize params must be an object")
		}
	}
	version := sandboxMCPProtocols[0]
	if slices.Contains(sandboxMCPProtocols, params.ProtocolVersion) {
		version = params.ProtocolVersion
	}
	return mcpResult(req.ID, map[string]any{
		"protocolVersion": version,
		"capabilities":    map[string]any{"tools": map[string]any{}},
		"serverInfo":      map[string]any{"name": sandboxMCPServerName, "version": sandboxMCPVersion},
	})
}

// sandboxMCPCall validates a tools/call request and answers it, streaming progress when the caller asked for it.
func (s *Server) sandboxMCPCall(c *gin.Context, req mcpRequest) {
	var params struct {
		Name      string         `json:"name"`
		Arguments map[string]any `json:"arguments"`
		Meta      struct {
			ProgressToken any `json:"progressToken"`
		} `json:"_meta"`
	}
	if err := json.Unmarshal(req.Params, &params); err != nil || params.Name == "" {
		c.JSON(http.StatusOK, mcpFailure(req.ID, mcpInvalidParams, "tools/call needs a tool name and object arguments"))
		return
	}
	tool, ok := sandboxTools.byName[params.Name]
	if !ok {
		c.JSON(http.StatusOK, mcpFailure(req.ID, mcpInvalidParams, "unknown tool: "+params.Name))
		return
	}
	args := params.Arguments
	if args == nil {
		args = map[string]any{}
	}
	if err := checkSandboxObject(tool.InputSchema, args, ""); err != nil {
		c.JSON(http.StatusOK, mcpFailure(req.ID, mcpInvalidParams,
			fmt.Sprintf("invalid arguments for %s: %v", params.Name, err)))
		return
	}

	ctx := c.Request.Context()
	// Only the credential the endpoint authenticated is forwarded.
	credential := callerCredential(c)
	run := func() sandboxAnswer { return s.runSandboxTool(ctx, credential, params.Name, args) }
	if params.Meta.ProgressToken == nil || !strings.Contains(c.GetHeader("Accept"), "text/event-stream") {
		c.JSON(http.StatusOK, mcpResult(req.ID, run().toolResult()))
		return
	}
	s.streamSandboxCall(c, req.ID, params.Meta.ProgressToken, run)
}

// streamSandboxCall answers a tool call as an event stream that reports progress until the call returns.
func (s *Server) streamSandboxCall(c *gin.Context, id json.RawMessage, token any, run func() sandboxAnswer) {
	c.Header("Content-Type", "text/event-stream")
	c.Header("Cache-Control", "no-cache")
	c.Status(http.StatusOK)

	done := make(chan sandboxAnswer, 1)
	go func() { done <- run() }()

	ticker := time.NewTicker(sandboxMCPProgressInterval)
	defer ticker.Stop()
	progress := 0
	for {
		select {
		case <-ticker.C:
			progress++
			writeSandboxMCPEvent(c, map[string]any{
				"jsonrpc": "2.0",
				"method":  "notifications/progress",
				"params":  map[string]any{"progressToken": token, "progress": progress},
			})
		case answer := <-done:
			writeSandboxMCPEvent(c, mcpResult(id, answer.toolResult()))
			return
		case <-c.Request.Context().Done():
			return
		}
	}
}

// writeSandboxMCPEvent writes one message of the event stream and flushes it.
func writeSandboxMCPEvent(c *gin.Context, msg any) {
	data, err := json.Marshal(msg)
	if err != nil {
		return
	}
	_, _ = fmt.Fprintf(c.Writer, "event: message\ndata: %s\n\n", data)
	c.Writer.Flush()
}

// sandboxAnswer is the outcome of one tool call.
type sandboxAnswer struct {
	data    any
	isError bool
}

// toolResult formats the outcome as MCP text content.
func (a sandboxAnswer) toolResult() map[string]any {
	text, ok := a.data.(string)
	if !ok {
		text = sandboxJSON(a.data)
	}
	result := map[string]any{"content": []map[string]any{{"type": "text", "text": text}}}
	if a.isError {
		result["isError"] = true
	}
	return result
}

// sandboxJSON encodes a value as indented JSON without escaping HTML characters.
func sandboxJSON(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(v); err != nil {
		return ""
	}
	return strings.TrimSuffix(buf.String(), "\n")
}

// runSandboxTool runs one tool call against the routes of this Router with the caller's credential.
func (s *Server) runSandboxTool(ctx context.Context, credential, name string, args map[string]any) sandboxAnswer {
	call, err := sandboxBuilders[name](args)
	if err != nil {
		return sandboxAnswer{data: map[string]any{"error": err.Error()}, isError: true}
	}
	data, fail := s.dispatchSandboxCall(ctx, credential, call)
	if fail != nil {
		out := map[string]any{"error": fail.message, "status": fail.status, "detail": fail.detail}
		for k, v := range call.context {
			out[k] = v
		}
		return sandboxAnswer{data: out, isError: true}
	}
	if call.shape != nil {
		data = call.shape(data)
	}
	return sandboxAnswer{data: data}
}

// sandboxFailure is a call answered with a non-2xx status.
type sandboxFailure struct {
	status  int
	message string
	detail  any
}

// dispatchSandboxCall sends one call through the route table of this Router, decoding its answer as the REST client did.
func (s *Server) dispatchSandboxCall(ctx context.Context, credential string, call sandboxCall) (any, *sandboxFailure) {
	target := call.path
	if len(call.query) > 0 {
		target += "?" + call.query.Encode()
	}
	var body io.Reader
	if call.body != nil {
		raw, err := json.Marshal(call.body)
		if err != nil {
			return nil, &sandboxFailure{message: err.Error()}
		}
		body = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, call.method, "http://sandbox-router"+target, body)
	if err != nil {
		return nil, &sandboxFailure{message: err.Error()}
	}
	req.Header.Set("Authorization", "Bearer "+credential)
	if call.body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for name, v := range call.headers {
		if v != "" {
			req.Header.Set(name, v)
		}
	}

	rec := &sandboxMCPRecorder{header: make(http.Header)}
	if !s.serveSandboxCall(rec, req) {
		return nil, &sandboxFailure{status: http.StatusBadGateway, message: "the upstream ended before the answer was complete"}
	}
	status := rec.status
	if status == 0 {
		status = http.StatusOK
	}
	if status == http.StatusNoContent {
		return map[string]any{"ok": true, "status": status}, nil
	}
	ok := status >= 200 && status < 300
	raw := rec.body.Bytes()
	if call.binary && ok {
		contentType := rec.header.Get("Content-Type")
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		return map[string]any{
			"content_base64": base64.StdEncoding.EncodeToString(raw),
			"content_type":   contentType,
			"size":           len(raw),
		}, nil
	}

	var parsed any
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &parsed); err != nil {
			parsed = string(raw)
		}
	} else {
		parsed = map[string]any{"ok": ok, "status": status}
	}
	if !ok {
		return nil, &sandboxFailure{status: status, message: sandboxFailureMessage(parsed, status), detail: parsed}
	}
	if call.paged {
		out := map[string]any{"items": parsed}
		if next := rec.header.Get("X-Next-Token"); next != "" {
			out["nextToken"] = next
		}
		return out, nil
	}
	return parsed, nil
}

// serveSandboxCall serves req through the route table and reports whether the answer is complete.
// A route aborts a cut response with http.ErrAbortHandler, and an in-process call has no net/http
// server above it to recover that panic.
func (s *Server) serveSandboxCall(rec *sandboxMCPRecorder, req *http.Request) (complete bool) {
	defer func() {
		if p := recover(); p != nil && p != http.ErrAbortHandler {
			panic(p)
		}
	}()
	s.engine.ServeHTTP(rec, req)
	return true
}

// sandboxFailureMessage names the reason of a failed call from its answer.
func sandboxFailureMessage(parsed any, status int) string {
	if m, ok := parsed.(map[string]any); ok {
		if v, ok := m["error"]; ok {
			return fmt.Sprint(v)
		}
		if v, ok := m["message"]; ok {
			return fmt.Sprint(v)
		}
	}
	if s, ok := parsed.(string); ok && s != "" {
		return s
	}
	return fmt.Sprintf("HTTP %d", status)
}

// sandboxMCPRecorder keeps the status, headers and body of an in-process call to a route.
type sandboxMCPRecorder struct {
	header http.Header
	status int
	body   bytes.Buffer
}

// Header returns the headers of the answer.
func (r *sandboxMCPRecorder) Header() http.Header { return r.header }

// WriteHeader records the status of the answer on the first call.
func (r *sandboxMCPRecorder) WriteHeader(code int) {
	if r.status == 0 {
		r.status = code
	}
}

// Write appends to the body of the answer.
func (r *sandboxMCPRecorder) Write(p []byte) (int, error) {
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.body.Write(p)
}
