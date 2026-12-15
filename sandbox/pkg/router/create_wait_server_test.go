// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

// The read deadline on a create body is set through gin's writer on a real
// server connection, which the fake clock tests cannot show: a client that
// sends part of a create and stops gets 408 when the deadline passes, and a
// complete create is forwarded as it was sent.
func TestCreateBodyReadDeadlineOnARealConnection(t *testing.T) {
	prev := createBodyReadTimeout
	createBodyReadTimeout = 300 * time.Millisecond
	t.Cleanup(func() { createBodyReadTimeout = prev })

	var forwarded atomic.Int32
	var gotBody atomic.Value
	wm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		body, _ := io.ReadAll(r.Body)
		gotBody.Store(string(body))
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"sandboxID":"sbx-real"}`))
	}))
	t.Cleanup(wm.Close)

	s := &Server{cfg: Config{WorkloadManagerURL: wm.URL}}
	engine := gin.New()
	engine.POST("/v2/sandboxes", s.proxyToWM)
	router := httptest.NewServer(engine)
	t.Cleanup(router.Close)

	t.Run("a body that stops arriving", func(t *testing.T) {
		conn, err := net.Dial("tcp", strings.TrimPrefix(router.URL, "http://"))
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		partial := `{"templateID":"tpl",`
		_, err = io.WriteString(conn, "POST /v2/sandboxes HTTP/1.1\r\nHost: router\r\nContent-Type: application/json\r\n"+
			"Content-Length: 200\r\n\r\n"+partial)
		if err != nil {
			t.Fatal(err)
		}
		_ = conn.SetReadDeadline(time.Now().Add(10 * time.Second))
		start := time.Now()
		resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
		if err != nil {
			t.Fatalf("no answer to a create whose body stopped: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusRequestTimeout || time.Since(start) > 5*time.Second || forwarded.Load() != 0 {
			t.Fatalf("status=%d after %s, forwarded=%d", resp.StatusCode, time.Since(start), forwarded.Load())
		}
	})

	t.Run("a complete create", func(t *testing.T) {
		body := `{"templateID":"tpl","metadata":{"agent-sandbox.io/pending-timeout":"1500"}}`
		resp, err := http.Post(router.URL+"/v2/sandboxes", "application/json", strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		answer, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusCreated || string(answer) != `{"sandboxID":"sbx-real"}` ||
			forwarded.Load() != 1 || gotBody.Load() != body {
			t.Fatalf("status=%d answer=%s forwarded=%d body=%v", resp.StatusCode, answer, forwarded.Load(), gotBody.Load())
		}
	})
}
