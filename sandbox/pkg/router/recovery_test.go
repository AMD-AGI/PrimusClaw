// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"syscall"
	"testing"

	"github.com/gin-gonic/gin"

	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// syncBuffer is a log sink the server goroutine writes and the test reads.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func TestRecoveryPropagatingAbort(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tests := []struct {
		name string
		// panicWith is what the handler panics with; nil means it returns.
		panicWith any
		// started: the handler has sent part of the response before it panics.
		started bool
		// wantAbort: the panic must reach net/http as http.ErrAbortHandler.
		wantAbort bool
		// wantStatus is checked when the request is not aborted and it is not 0.
		wantStatus int
		wantLog    string
	}{
		{name: "no panic", wantStatus: http.StatusOK},
		{name: "abort handler after the response started", panicWith: http.ErrAbortHandler, started: true, wantAbort: true, wantLog: "abort Handler"},
		{name: "abort handler before any byte", panicWith: http.ErrAbortHandler, wantAbort: true, wantLog: "abort Handler"},
		{name: "wrapped abort handler", panicWith: fmt.Errorf("copy: %w", http.ErrAbortHandler), started: true, wantAbort: true, wantLog: "abort Handler"},
		{name: "string panic", panicWith: "boom", wantStatus: http.StatusInternalServerError, wantLog: "panic recovered"},
		{name: "error panic", panicWith: errors.New("boom"), wantStatus: http.StatusInternalServerError, wantLog: "panic recovered"},
		{name: "broken pipe", panicWith: syscall.EPIPE, wantLog: "broken pipe"},
		{name: "connection reset", panicWith: syscall.ECONNRESET, wantLog: "connection reset"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var logs syncBuffer
			engine := gin.New()
			engine.Use(recoveryPropagatingAbort(&logs))
			engine.GET("/x", func(c *gin.Context) {
				if tt.started || tt.panicWith == nil {
					c.String(http.StatusOK, "partial")
				}
				if tt.panicWith != nil {
					panic(tt.panicWith)
				}
			})
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(http.MethodGet, "/x", nil)

			var escaped any
			func() {
				defer func() { escaped = recover() }()
				engine.ServeHTTP(rec, req)
			}()

			if tt.wantAbort {
				if escaped != http.ErrAbortHandler {
					t.Fatalf("panic that reached net/http = %v, want http.ErrAbortHandler", escaped)
				}
			} else {
				if escaped != nil {
					t.Fatalf("panic escaped the recovery: %v", escaped)
				}
				if tt.wantStatus != 0 && rec.Code != tt.wantStatus {
					t.Fatalf("status = %d, want %d", rec.Code, tt.wantStatus)
				}
			}
			if !strings.Contains(logs.String(), tt.wantLog) {
				t.Fatalf("log %q does not mention %q", logs.String(), tt.wantLog)
			}
		})
	}
}

// TestAbortedUpstreamBodyFailsTheClient drives the real Router engine: a
// download whose upstream (envd) drops the connection part-way must fail the
// client's read. Before the recovery passed http.ErrAbortHandler on, the
// Router finished the response as complete and the client got a clean EOF and
// a truncated file, on HTTP/1.1 and on HTTP/2 alike.
func TestAbortedUpstreamBodyFailsTheClient(t *testing.T) {
	const (
		token = "sat_abort_case"
		total = 256 << 10
	)
	gin.SetMode(gin.TestMode)
	for _, proto := range []string{"http1", "h2"} {
		for _, tt := range []struct {
			name    string
			abort   bool
			wantErr bool
		}{
			{name: "upstream drops mid-body", abort: true, wantErr: true},
			{name: "upstream completes", abort: false, wantErr: false},
		} {
			t.Run(proto+"/"+tt.name, func(t *testing.T) {
				// Like envd's /files GET: no Content-Length, so the body is chunked
				// and its length is the one thing the client cannot check.
				envd := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Content-Type", "application/octet-stream")
					_, _ = w.Write(bytes.Repeat([]byte("x"), total/2))
					w.(http.Flusher).Flush()
					if tt.abort {
						panic(http.ErrAbortHandler)
					}
					_, _ = w.Write(bytes.Repeat([]byte("x"), total/2))
				}))
				t.Cleanup(envd.Close)
				st := store.NewMemoryStore()
				if err := st.StoreSandbox(context.Background(), &store.SandboxInfo{
					SessionID: "sbx-1", PodIP: envdHost(t, envd), PodPort: envdPort(t, envd), Status: "running",
				}); err != nil {
					t.Fatal(err)
				}

				// setupRoutes builds the engine with the production recovery
				// middleware and writes its dump to gin.DefaultErrorWriter.
				var logs syncBuffer
				prev := gin.DefaultErrorWriter
				gin.DefaultErrorWriter = &logs
				srv := grantServer(t, token, "", false)
				srv.store = st
				srv.jwt = mustJWT(t)
				srv.setupRoutes()
				gin.DefaultErrorWriter = prev

				front := httptest.NewUnstartedServer(srv.engine)
				front.EnableHTTP2 = proto == "h2"
				if front.EnableHTTP2 {
					front.StartTLS()
				} else {
					front.Start()
				}
				t.Cleanup(front.Close)

				req, err := http.NewRequest(http.MethodGet, front.URL+"/files?path=/out/big.bin", nil)
				if err != nil {
					t.Fatal(err)
				}
				req.Header.Set("E2b-Sandbox-Id", "sbx-1")
				req.Header.Set("X-Access-Token", token)
				resp, err := front.Client().Do(req)
				if err != nil {
					t.Fatal(err)
				}
				defer resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					t.Fatalf("status = %d", resp.StatusCode)
				}
				if want := map[string]int{"http1": 1, "h2": 2}[proto]; resp.ProtoMajor != want {
					t.Fatalf("protocol = HTTP/%d, want HTTP/%d", resp.ProtoMajor, want)
				}
				body, readErr := io.ReadAll(resp.Body)

				if tt.wantErr {
					if readErr == nil {
						t.Fatalf("client read %d of %d bytes and a clean EOF; want a read error", len(body), total)
					}
					if len(body) >= total {
						t.Fatalf("client read the whole body (%d bytes) despite the error %v", len(body), readErr)
					}
				} else {
					if readErr != nil || len(body) != total {
						t.Fatalf("client read %d of %d bytes, err %v; want the whole body", len(body), total, readErr)
					}
				}

				// The dump the recovery writes must not carry the access token.
				out := logs.String()
				if strings.Contains(out, token) || strings.Contains(out, "sat_") {
					t.Fatalf("recovery log carries the access token:\n%s", out)
				}
				if tt.abort && !strings.Contains(out, "X-Access-Token: ***") {
					t.Fatalf("recovery log lacks the masked X-Access-Token header:\n%s", out)
				}
				if !tt.abort && out != "" {
					t.Fatalf("recovery logged on a clean download:\n%s", out)
				}
			})
		}
	}
}
