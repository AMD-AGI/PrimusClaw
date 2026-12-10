// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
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
	rec    *deadlineRecorder
	waited time.Duration
	calls  []stubCall
}

// deadlineRecorder is a ResponseWriter that takes a read deadline for the
// request body, as the server's does, and keeps every deadline it was given.
type deadlineRecorder struct {
	*httptest.ResponseRecorder
	mu        sync.Mutex
	deadlines []time.Time
}

func (d *deadlineRecorder) SetReadDeadline(t time.Time) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.deadlines = append(d.deadlines, t)
	return nil
}

// readDeadline is the deadline now in force, zero when there is none.
func (d *deadlineRecorder) readDeadline() time.Time {
	d.mu.Lock()
	defer d.mu.Unlock()
	if len(d.deadlines) == 0 {
		return time.Time{}
	}
	return d.deadlines[len(d.deadlines)-1]
}

// callWM sends call through proxyToWM to a Workload Manager that answers status
// after the given time (never, or a duration), and reports what the caller got
// and how long, on the fake clock, the Router held the call.
func callWM(t *testing.T, cfg Config, call wmCall, status int, after time.Duration) wmOutcome {
	t.Helper()
	return callWMHeader(t, cfg, call, nil, status, after)
}

// callWMHeader is callWM with request headers.
func callWMHeader(t *testing.T, cfg Config, call wmCall, header http.Header, status int, after time.Duration) wmOutcome {
	t.Helper()
	return callWMBody(t, cfg, call.method, call.path, header, func(*deadlineRecorder) io.ReadCloser {
		return io.NopCloser(strings.NewReader(call.body))
	}, status, after)
}

// callWMBody is callWM with a request body made from the response writer, which
// holds the read deadline the body is read under.
func callWMBody(t *testing.T, cfg Config, method, path string, header http.Header, body func(*deadlineRecorder) io.ReadCloser,
	status int, after time.Duration) wmOutcome {
	t.Helper()
	var out wmOutcome
	synctest.Test(t, func(t *testing.T) {
		stubWM.script(status, after)
		cfg.WorkloadManagerURL = stubScheme + "://wm"
		s := &Server{cfg: cfg}
		rec := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(method, path, nil)
		for name, values := range header {
			c.Request.Header[name] = values
		}
		c.Request.Body = body(rec)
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
// read ahead in the body or not, and the read deadline the Router puts on the
// body is lifted again once the body is in.
func TestCreateBodyIsForwardedWhole(t *testing.T) {
	small := createBody(pendingTimeout("1500"))
	// The largest body the Router takes, with the pending timeout in it.
	pad := createBodyLimit - len(`{"templateID":"tpl","metadata":{"agent-sandbox.io/pending-timeout":"7200"},"envVars":{"PAD":""}}`)
	largest := `{"templateID":"tpl","metadata":{"agent-sandbox.io/pending-timeout":"1500"},"envVars":{"PAD":"` +
		strings.Repeat("x", pad) + `"}}`
	if len(largest) != createBodyLimit {
		t.Fatalf("test body is %d bytes", len(largest))
	}
	for name, body := range map[string]string{"small": small, "the largest the Router takes": largest} {
		t.Run(name, func(t *testing.T) {
			out := callWM(t, Config{}, wmCall{http.MethodPost, "/v2/sandboxes", body}, http.StatusCreated, time.Second)
			if out.rec.Code != http.StatusCreated || len(out.calls) != 1 || !bytes.Equal(out.calls[0].Body, []byte(body)) {
				t.Fatalf("status=%d calls=%d body=%s", out.rec.Code, len(out.calls), out.rec.Body.String())
			}
			if n := len(out.rec.deadlines); n != 2 || out.rec.deadlines[0].IsZero() || !out.rec.deadlines[1].IsZero() {
				t.Fatalf("read deadlines set: %v; want one for the body, then none", out.rec.deadlines)
			}
		})
	}
}

// The Router cannot size the wait of a create it cannot read whole, and a
// create body is a few lines of JSON: a larger one is refused, not forwarded
// with a wait the Router guessed.
func TestCreateBodyOverTheLimitIsRefused(t *testing.T) {
	body := `{"templateID":"tpl","metadata":{"agent-sandbox.io/pending-timeout":"86400"},"envVars":{"PAD":"` +
		strings.Repeat("x", createBodyLimit) + `"}}`
	out := callWM(t, Config{}, wmCall{http.MethodPost, "/v2/sandboxes", body}, http.StatusCreated, time.Second)
	if out.rec.Code != http.StatusRequestEntityTooLarge || len(out.calls) != 0 ||
		!strings.Contains(out.rec.Body.String(), `"reason":"invalid_sandbox"`) {
		t.Fatalf("status=%d calls=%d body=%s", out.rec.Code, len(out.calls), out.rec.Body.String())
	}
}

// A client that sends part of a create and stops must not hold the Router: the
// body has its own deadline, since no deadline bounds the call yet.
func TestCreateBodyThatDoesNotArriveIsRefused(t *testing.T) {
	var started time.Time
	out := callWMBody(t, Config{}, http.MethodPost, "/v2/sandboxes", nil, func(rec *deadlineRecorder) io.ReadCloser {
		started = time.Now()
		return &stalledBody{rec: rec, head: []byte(`{"templateID":"tpl",`)}
	}, http.StatusCreated, time.Second)
	if out.rec.Code != http.StatusRequestTimeout || len(out.calls) != 0 || out.waited != createBodyReadTimeout ||
		!strings.Contains(out.rec.Body.String(), `"reason":"request_timeout"`) {
		t.Fatalf("status=%d calls=%d waited=%s body=%s", out.rec.Code, len(out.calls), out.waited, out.rec.Body.String())
	}
	if first := out.rec.deadlines[0]; first.Sub(started) != createBodyReadTimeout {
		t.Fatalf("body deadline %s after the request started, want %s", first.Sub(started), createBodyReadTimeout)
	}
}

// stalledBody delivers head and then nothing, until the read deadline the
// writer holds passes: what a connection does when the client stops sending.
type stalledBody struct {
	rec  *deadlineRecorder
	head []byte
	sent bool
}

func (b *stalledBody) Read(p []byte) (int, error) {
	if !b.sent {
		b.sent = true
		return copy(p, b.head), nil
	}
	deadline := b.rec.readDeadline()
	if deadline.IsZero() {
		time.Sleep(time.Hour) // no deadline: the client is waited on for good
		return 0, io.ErrUnexpectedEOF
	}
	time.Sleep(time.Until(deadline))
	return 0, os.ErrDeadlineExceeded
}

func (b *stalledBody) Close() error { return nil }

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

// The Workload Manager reads the create body with a JSON decoder, which takes the
// first value of the body and leaves what follows it alone. The Router reads
// the same body for the same metadata: a body with bytes after its JSON object
// gets the wait its pending timeout asks for, and is refused when the pending
// timeout is too long, as the same body without them.
func TestCreateBodyWithTrailingBytesIsReadLikeTheWorkloadManagerReadsIt(t *testing.T) {
	for name, trailing := range map[string]string{
		"a newline":        "\n",
		"a second object":  `{"metadata":{"agent-sandbox.io/pending-timeout":"30"}}`,
		"text":             " trailing",
		"an unclosed text": `{"metadata":`,
	} {
		t.Run(name, func(t *testing.T) {
			held := callWM(t, Config{}, wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("1500")) + trailing},
				http.StatusCreated, never)
			if held.rec.Code != http.StatusGatewayTimeout || held.waited != 1560*time.Second {
				t.Fatalf("status=%d waited=%s, want the pending timeout plus a minute; body=%s",
					held.rec.Code, held.waited, held.rec.Body.String())
			}
			if len(held.calls) != 1 || !strings.HasSuffix(string(held.calls[0].Body), trailing) {
				t.Fatalf("the Workload Manager was not sent the body as it came: %+v", held.calls)
			}
			refused := callWM(t, Config{}, wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("7200")) + trailing},
				http.StatusCreated, time.Second)
			if refused.rec.Code != http.StatusBadRequest || len(refused.calls) != 0 {
				t.Fatalf("status=%d calls=%d body=%s", refused.rec.Code, len(refused.calls), refused.rec.Body.String())
			}
		})
	}
}

// A create that carries an idempotency key may be the replay of one whose
// sandbox is still being placed, and a replay waits for that sandbox, not for
// the pending timeout it was sent with: the replay may set another, or none, and
// the Workload Manager does not compare it. Such a create is held open up to the
// maximum, whatever its own pending timeout is. The Workload Manager ends the
// wait itself at the sandbox's pending timeout, so a first create is not
// kept longer than it would be.
func TestCreateWithAnIdempotencyKeyIsHeldUpToTheMaximum(t *testing.T) {
	keyHeader := http.Header{"Idempotency-Key": {"key-1"}}
	keyMetadata := func(md map[string]string) string {
		md["agent-sandbox.io/idempotency-key"] = "key-1"
		return createBody(md)
	}
	cases := []struct {
		name       string
		cfg        Config
		call       wmCall
		header     http.Header
		wantWaited time.Duration
	}{
		{
			name: "key header, a short pending timeout",
			call: wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("30"))}, header: keyHeader,
			wantWaited: time.Hour,
		},
		{
			name: "key header, a pending timeout of 1500 s",
			call: wmCall{http.MethodPost, "/sandboxes", createBody(pendingTimeout("1500"))}, header: keyHeader,
			wantWaited: time.Hour,
		},
		{
			name: "key header, no pending timeout",
			call: wmCall{http.MethodPost, "/v2/sandboxes", createBody(nil)}, header: keyHeader,
			wantWaited: time.Hour,
		},
		{
			name: "key header, no body",
			call: wmCall{http.MethodPost, "/v2/sandboxes", ""}, header: keyHeader,
			wantWaited: time.Hour,
		},
		{
			name:       "key in the metadata, a pending timeout of 1500 s",
			call:       wmCall{http.MethodPost, "/v2/sandboxes", keyMetadata(pendingTimeout("1500"))},
			wantWaited: time.Hour,
		},
		{
			name:       "key in the metadata, a short pending timeout",
			call:       wmCall{http.MethodPost, "/v2/sandboxes", keyMetadata(pendingTimeout("30"))},
			wantWaited: time.Hour,
		},
		{
			name: "the maximum is the configured one",
			cfg:  Config{MaxCreateWait: 30 * time.Minute},
			call: wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("30"))}, header: keyHeader,
			wantWaited: 30 * time.Minute,
		},
		{
			name:       "an empty key header is no key",
			call:       wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("1500"))},
			header:     http.Header{"Idempotency-Key": {"  "}},
			wantWaited: 1560 * time.Second,
		},
		{
			name: "an empty key in the metadata is no key",
			call: wmCall{http.MethodPost, "/v2/sandboxes", func() string {
				md := pendingTimeout("1500")
				md["agent-sandbox.io/idempotency-key"] = ""
				return createBody(md)
			}()},
			wantWaited: 1560 * time.Second,
		},
		{
			name:       "no key: a pending timeout of 1500 s sizes the wait",
			call:       wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("1500"))},
			wantWaited: 1560 * time.Second,
		},
		{
			name:       "an async create with a key answers before the sandbox runs",
			call:       wmCall{http.MethodPost, "/v2/sandboxes", keyMetadata(map[string]string{"agent-sandbox.io/async": "true"})},
			wantWaited: 10 * time.Minute,
		},
		{
			name: "a key does not lengthen an ordinary call",
			call: wmCall{http.MethodPost, "/v2/sandboxes/sbx-1/connect", createBody(pendingTimeout("30"))}, header: keyHeader,
			wantWaited: 10 * time.Minute,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			out := callWMHeader(t, tc.cfg, tc.call, tc.header, http.StatusCreated, never)
			if out.rec.Code != http.StatusGatewayTimeout || out.waited != tc.wantWaited {
				t.Fatalf("status=%d waited=%s, want waited=%s; body=%s",
					out.rec.Code, out.waited, tc.wantWaited, out.rec.Body.String())
			}
		})
	}
	// The answer of the Workload Manager reaches the caller of a replay that
	// waited for a sandbox past the ten minutes an ordinary call has.
	out := callWMHeader(t, Config{}, wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("30"))},
		keyHeader, http.StatusCreated, 25*time.Minute)
	if out.rec.Code != http.StatusCreated || out.waited != 25*time.Minute || !strings.Contains(out.rec.Body.String(), "sbx-stub") {
		t.Fatalf("status=%d waited=%s body=%s", out.rec.Code, out.waited, out.rec.Body.String())
	}
}

// A key does not excuse a pending timeout no synchronous create can wait for:
// the Router cannot tell a replay from a first create, and the first would be cut
// with its sandbox still being placed.
func TestCreateWithAnIdempotencyKeyIsStillRefusedForATooLongPendingTimeout(t *testing.T) {
	out := callWMHeader(t, Config{}, wmCall{http.MethodPost, "/v2/sandboxes", createBody(pendingTimeout("3541"))},
		http.Header{"Idempotency-Key": {"key-1"}}, http.StatusCreated, time.Second)
	if out.rec.Code != http.StatusBadRequest || len(out.calls) != 0 ||
		!strings.Contains(out.rec.Body.String(), "at most 3540 seconds") {
		t.Fatalf("status=%d calls=%d body=%s", out.rec.Code, len(out.calls), out.rec.Body.String())
	}
}

// A synchronous create is held open for 10 minutes at the least, and
// MaxCreateWait is the most: a maximum below the 10 minutes is refused, so that
// the wait the documentation promises holds for every value that is accepted.
func TestCheckMaxCreateWaitRefusesAMaximumBelowTheLeastACreateIsHeld(t *testing.T) {
	tests := []struct {
		name    string
		d       time.Duration
		wantErr bool
	}{
		{name: "negative", d: -time.Second, wantErr: true},
		{name: "zero", d: 0, wantErr: true},
		{name: "one second", d: time.Second, wantErr: true},
		{name: "five minutes", d: 5 * time.Minute, wantErr: true},
		{name: "one nanosecond under ten minutes", d: 10*time.Minute - time.Nanosecond, wantErr: true},
		{name: "ten minutes", d: 10 * time.Minute},
		{name: "one nanosecond over ten minutes", d: 10*time.Minute + time.Nanosecond},
		{name: "half an hour", d: 30 * time.Minute},
		{name: "the default", d: DefaultMaxCreateWait},
		{name: "a day", d: 24 * time.Hour},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := CheckMaxCreateWait(tc.d)
			if tc.wantErr && err == nil {
				t.Fatalf("CheckMaxCreateWait(%s) accepted a maximum below %s", tc.d, MinMaxCreateWait)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("CheckMaxCreateWait(%s) = %v, want nil", tc.d, err)
			}
			if err != nil && !strings.Contains(err.Error(), tc.d.String()) {
				t.Errorf("the error does not name the value %s: %v", tc.d, err)
			}
		})
	}
	if MinMaxCreateWait != wmCallTimeout {
		t.Errorf("MinMaxCreateWait = %s, want wmCallTimeout %s: the least a create is held open", MinMaxCreateWait, wmCallTimeout)
	}
}

// The Router refuses to be built with a maximum below the least a create is
// held, rather than serving creates it cuts before the documented 10 minutes.
// The check runs before the store and the clientset are used.
func TestNewRefusesAMaxCreateWaitBelowTheLeastACreateIsHeld(t *testing.T) {
	for _, d := range []time.Duration{-time.Minute, 5 * time.Minute, 10*time.Minute - time.Second} {
		cfg := DefaultConfig()
		cfg.MaxCreateWait = d
		s, err := New(context.Background(), cfg, nil, nil)
		if err == nil || s != nil {
			t.Fatalf("New with MaxCreateWait %s = (%v, %v), want a refusal", d, s, err)
		}
		// Not another failure of New: the one the check names.
		if want := CheckMaxCreateWait(d); want == nil || err.Error() != want.Error() {
			t.Errorf("New with MaxCreateWait %s: %v, want %v", d, err, want)
		}
	}
}
