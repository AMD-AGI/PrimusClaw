// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/gin-gonic/gin"
)

// stubScheme routes the Router's Workload Manager calls to stubWM, which
// answers on the fake clock of a synctest bubble. A real listener would not do:
// a goroutine blocked in network I/O keeps the bubble's clock from advancing.
// The stub is registered on wmClient's own transport, so the calls go through
// the client and the deadline the Router really uses.
const stubScheme = "wm-stub"

// never is the answer time of a Workload Manager that does not answer.
const never = time.Duration(-1)

var stubWM = &stubWMTransport{}

func init() {
	gin.SetMode(gin.TestMode)
	wmClient.Transport.(*http.Transport).RegisterProtocol(stubScheme, stubWM)
}

type stubCall struct {
	Method string
	Path   string
	Body   []byte
}

// stubWMTransport is a Workload Manager that answers status after the given
// time, or never.
type stubWMTransport struct {
	mu     sync.Mutex
	after  time.Duration
	status int
	calls  []stubCall
}

func (s *stubWMTransport) script(status int, after time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.status, s.after, s.calls = status, after, nil
}

func (s *stubWMTransport) seen() []stubCall {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]stubCall(nil), s.calls...)
}

func (s *stubWMTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		defer req.Body.Close()
		body, _ = io.ReadAll(req.Body)
	}
	s.mu.Lock()
	s.calls = append(s.calls, stubCall{Method: req.Method, Path: req.URL.Path, Body: body})
	after, status := s.after, s.status
	s.mu.Unlock()
	if after < 0 {
		<-req.Context().Done()
		return nil, req.Context().Err()
	}
	select {
	case <-time.After(after):
	case <-req.Context().Done():
		return nil, req.Context().Err()
	}
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": {"application/json"}},
		Body:       io.NopCloser(strings.NewReader(`{"sandboxID":"sbx-stub"}`)),
		Request:    req,
	}, nil
}

type wmCall struct {
	method, path, body string
}

type wmOutcome struct {
	rec    *httptest.ResponseRecorder
	waited time.Duration
	calls  []stubCall
}

// callWM sends call through proxyToWM to a Workload Manager that answers status
// after the given time (never, or a duration), and reports what the caller got
// and how long, on the fake clock, the Router held the call.
func callWM(t *testing.T, cfg Config, call wmCall, status int, after time.Duration) wmOutcome {
	t.Helper()
	var out wmOutcome
	synctest.Test(t, func(t *testing.T) {
		stubWM.script(status, after)
		cfg.WorkloadManagerURL = stubScheme + "://wm"
		s := &Server{cfg: cfg}
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(call.method, call.path, strings.NewReader(call.body))
		start := time.Now()
		s.proxyToWM(c)
		out = wmOutcome{rec: rec, waited: time.Since(start), calls: stubWM.seen()}
	})
	return out
}

func createBody(metadata map[string]string) string {
	body := map[string]any{"templateID": "tpl"}
	if metadata != nil {
		body["metadata"] = metadata
	}
	raw, _ := json.Marshal(body)
	return string(raw)
}

func pendingTimeout(sec string) map[string]string {
	return map[string]string{"agent-sandbox.io/pending-timeout": sec}
}

// A sandbox on a cold node starts after more than ten minutes. The call that
// waits for it is held open for as long as the create's pending timeout
// needs, and the answer reaches the caller.
func TestSyncCreateIsHeldOpenForItsPendingWait(t *testing.T) {
	cases := []struct {
		name       string
		cfg        Config
		call       wmCall
		answer     time.Duration
		wantStatus int
		wantWaited time.Duration
	}{
		{
			name: "no pending timeout, answered after eleven minutes",
			call: wmCall{http.MethodPost, "/v2/sandboxes", createBody(nil)}, answer: 11 * time.Minute,
			wantStatus: http.StatusCreated, wantWaited: 11 * time.Minute,
		},
		{
			name: "no pending timeout, the template wait is not the Router's to know: held to the maximum",
			call: wmCall{http.MethodPost, "/v2/sandboxes", createBody(nil)}, answer: never,
			wantStatus: http.StatusGatewayTimeout, wantWaited: time.Hour,
		},
		{
			name: "the maximum is configurable",
			cfg:  Config{MaxCreateWait: 30 * time.Minute},
			call: wmCall{http.MethodPost, "/v2/sandboxes", createBody(nil)}, answer: never,
			wantStatus: http.StatusGatewayTimeout, wantWaited: 30 * time.Minute,
		},
		{
			name: "pending timeout 1500 s, answered after 1559 s",
			call: wmCall{http.MethodPost, "/sandboxes", createBody(pendingTimeout("1500"))}, answer: 1559 * time.Second,
			wantStatus: http.StatusCreated, wantWaited: 1559 * time.Second,
		},
		{
			name: "pending timeout 1500 s: the wait is the pending timeout plus a minute",
			call: wmCall{http.MethodPost, "/sandboxes", createBody(pendingTimeout("1500"))}, answer: never,
			wantStatus: http.StatusGatewayTimeout, wantWaited: 1560 * time.Second,
		},
		{
			name: "a short pending timeout does not shorten the wait below an ordinary call's",
			call: wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("30"))}, answer: never,
			wantStatus: http.StatusGatewayTimeout, wantWaited: 10 * time.Minute,
		},
		{
			name: "the longest pending timeout that fits",
			call: wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("3540"))}, answer: never,
			wantStatus: http.StatusGatewayTimeout, wantWaited: time.Hour,
		},
		{
			name: "code-interpreter create",
			call: wmCall{http.MethodPost, "/v1/code-interpreter", `{"name":"tpl"}`}, answer: 20 * time.Minute,
			wantStatus: http.StatusCreated, wantWaited: 20 * time.Minute,
		},
		{
			name: "code-interpreter stream create",
			call: wmCall{http.MethodPost, "/v1/code-interpreter/stream", `{"name":"tpl"}`}, answer: never,
			wantStatus: http.StatusGatewayTimeout, wantWaited: time.Hour,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out := callWM(t, tc.cfg, tc.call, http.StatusCreated, tc.answer)
			if out.rec.Code != tc.wantStatus || out.waited != tc.wantWaited {
				t.Fatalf("status=%d waited=%s, want status=%d waited=%s; body=%s",
					out.rec.Code, out.waited, tc.wantStatus, tc.wantWaited, out.rec.Body.String())
			}
			if tc.wantStatus == http.StatusCreated && !strings.Contains(out.rec.Body.String(), "sbx-stub") {
				t.Fatalf("the Workload Manager's answer did not reach the caller: %s", out.rec.Body.String())
			}
		})
	}
}

// A create asks for a pending timeout one synchronous call cannot wait for: it
// is refused at once, before anything is created, and the answer says what to
// ask for instead.
func TestSyncCreateRefusedWhenItsPendingTimeoutCannotBeWaitedFor(t *testing.T) {
	cases := []struct {
		name string
		cfg  Config
		sec  string
		want string // the largest pending timeout the message names
	}{
		{name: "one second too long", sec: "3541", want: "at most 3540 seconds"},
		{name: "a day", sec: "86400", want: "at most 3540 seconds"},
		{name: "configured maximum", cfg: Config{MaxCreateWait: 30 * time.Minute}, sec: "1741", want: "at most 1740 seconds"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out := callWM(t, tc.cfg, wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout(tc.sec))},
				http.StatusCreated, time.Second)
			if out.rec.Code != http.StatusBadRequest || len(out.calls) != 0 || out.waited != 0 {
				t.Fatalf("status=%d calls=%d waited=%s body=%s", out.rec.Code, len(out.calls), out.waited, out.rec.Body.String())
			}
			var body struct {
				Code    int    `json:"code"`
				Reason  string `json:"reason"`
				Message string `json:"message"`
			}
			if err := json.Unmarshal(out.rec.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if body.Code != http.StatusBadRequest || body.Reason != "invalid_sandbox" ||
				!strings.Contains(body.Message, "agent-sandbox.io/pending-timeout is "+tc.sec+" seconds") ||
				!strings.Contains(body.Message, tc.want) ||
				!strings.Contains(body.Message, "agent-sandbox.io/async=true") {
				t.Fatalf("body=%s", out.rec.Body.String())
			}
		})
	}
}

// An async create answers before the sandbox runs, so its pending timeout is
// not a wait of this call: nothing is refused and the call is bounded like any other.
func TestAsyncCreateIsBoundedLikeAnyOtherCall(t *testing.T) {
	md := map[string]string{"agent-sandbox.io/async": "true", "agent-sandbox.io/pending-timeout": "7200"}
	call := wmCall{http.MethodPost, "/v2/sandboxes", createBody(md)}

	out := callWM(t, Config{}, call, http.StatusAccepted, time.Second)
	if out.rec.Code != http.StatusAccepted || len(out.calls) != 1 {
		t.Fatalf("status=%d calls=%d body=%s", out.rec.Code, len(out.calls), out.rec.Body.String())
	}
	out = callWM(t, Config{}, call, http.StatusAccepted, never)
	if out.rec.Code != http.StatusGatewayTimeout || out.waited != 10*time.Minute {
		t.Fatalf("status=%d waited=%s body=%s", out.rec.Code, out.waited, out.rec.Body.String())
	}
}

// Only a create that waits for its sandbox gets the longer wait. Every other
// call to the Workload Manager keeps its ten minutes, a create's pending
// timeout in its body or not.
func TestOrdinaryCallsKeepTheirBound(t *testing.T) {
	withPending := createBody(pendingTimeout("1500"))
	cases := []wmCall{
		{http.MethodGet, "/v1/templates", ""},
		{http.MethodPost, "/v1/templates", withPending},
		{http.MethodGet, "/v2/sandboxes", ""},
		{http.MethodDelete, "/v2/sandboxes/sbx-1", ""},
		{http.MethodPost, "/v2/sandboxes/sbx-1/connect", withPending},
		{http.MethodPost, "/v2/sandboxes/sbx-1/timeout", `{"timeout":60}`},
		{http.MethodGet, "/v1/code-interpreter/sessions", ""},
		{http.MethodGet, "/v1/health", ""},
	}
	for _, call := range cases {
		t.Run(call.method+" "+call.path, func(t *testing.T) {
			out := callWM(t, Config{}, call, http.StatusOK, never)
			if out.rec.Code != http.StatusGatewayTimeout || out.waited != 10*time.Minute ||
				strings.Contains(out.rec.Body.String(), "sandbox is still pending") {
				t.Fatalf("status=%d waited=%s body=%s", out.rec.Code, out.waited, out.rec.Body.String())
			}
		})
	}
}

// What the Workload Manager is sent is what the caller sent, whether the Router
// read ahead in the body or not.
func TestCreateBodyIsForwardedWhole(t *testing.T) {
	small := createBody(pendingTimeout("1500"))
	// Larger than the part the Router reads ahead: its metadata is not read and
	// the Workload Manager judges the pending timeout.
	large := `{"templateID":"tpl","metadata":{"agent-sandbox.io/pending-timeout":"7200"},"envVars":{"PAD":"` +
		strings.Repeat("x", createBodyLimit+10) + `"}}`
	for name, body := range map[string]string{"small": small, "larger than the read-ahead": large} {
		t.Run(name, func(t *testing.T) {
			out := callWM(t, Config{}, wmCall{http.MethodPost, "/v2/sandboxes", body}, http.StatusCreated, time.Second)
			if out.rec.Code != http.StatusCreated || len(out.calls) != 1 || !bytes.Equal(out.calls[0].Body, []byte(body)) {
				t.Fatalf("status=%d calls=%d body=%s", out.rec.Code, len(out.calls), out.rec.Body.String())
			}
		})
	}
}

// A pending timeout the Workload Manager refuses is the Workload Manager's to
// refuse, with its own message; the Router does not stand in for it.
func TestInvalidPendingTimeoutIsLeftToTheWorkloadManager(t *testing.T) {
	for _, raw := range []string{"abc", "0", "-5", "1.5", "86401", ""} {
		t.Run("pending-timeout="+raw, func(t *testing.T) {
			out := callWM(t, Config{}, wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout(raw))},
				http.StatusBadRequest, time.Second)
			if out.rec.Code != http.StatusBadRequest || len(out.calls) != 1 {
				t.Fatalf("status=%d calls=%d body=%s", out.rec.Code, len(out.calls), out.rec.Body.String())
			}
		})
	}
	// A body that is not JSON, and a create without a body, are forwarded as well.
	for _, body := range []string{"not json", `{"metadata":{"agent-sandbox.io/pending-timeout":7200}}`, ""} {
		out := callWM(t, Config{}, wmCall{http.MethodPost, "/v2/sandboxes", body}, http.StatusBadRequest, time.Second)
		if out.rec.Code != http.StatusBadRequest || len(out.calls) != 1 {
			t.Fatalf("body %q: status=%d calls=%d", body, out.rec.Code, len(out.calls))
		}
	}
}
