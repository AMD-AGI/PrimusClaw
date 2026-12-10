// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

const (
	// DefaultMaxCreateWait is Config.MaxCreateWait when it is zero: the 3600 s
	// the chart's ingress annotations keep a call open.
	DefaultMaxCreateWait = time.Hour

	// wmCallTimeout is how long the Router waits for the Workload Manager to
	// answer any call that is not a create waiting for a sandbox to run.
	wmCallTimeout = 10 * time.Minute

	// createWaitMargin is what the Router waits for the Workload Manager beyond
	// the pending wait of a create: the Workload Manager ends a sandbox that is
	// not running at the pending wait, removes its Workload and only then
	// answers 503 pending_timeout, and that answer has to arrive before the
	// Router gives up.
	createWaitMargin = time.Minute

	// createBodyLimit is the largest E2B create body the Router accepts: it
	// reads the body ahead to find the create's metadata, and a body it cannot
	// read whole it cannot size the wait of. The same bound the Router puts on
	// a sealed filesystem call.
	createBodyLimit = 1 << 20
)

// createBodyReadTimeout is how long the body of an E2B create may take to
// arrive. The Workload Manager reads a request for 15 seconds at most, so a
// body slower than this was refused there before the Router read ahead. A var
// so that a test can shorten it.
var createBodyReadTimeout = 15 * time.Second

// MinMaxCreateWait is the least Config.MaxCreateWait the Router accepts. A
// synchronous create is held open for at least wmCallTimeout, the wait of any
// other call, and MaxCreateWait is the most it is held open: a smaller maximum
// would cut a create before the call that has no pending wait of its own.
const MinMaxCreateWait = wmCallTimeout

// CheckMaxCreateWait reports why d cannot be the longest the Router holds a
// synchronous create open: a maximum below MinMaxCreateWait. Zero and a
// negative duration are below it too, so a flag set to 0 is refused instead of
// being replaced by the default behind the operator's back.
func CheckMaxCreateWait(d time.Duration) error {
	if d < MinMaxCreateWait {
		return fmt.Errorf("the maximum create wait is %s, below the %s that is the least a synchronous create "+
			"is held open (the wait of any other call to the Workload Manager)", d, MinMaxCreateWait)
	}
	return nil
}

// maxCreateWait is the longest one synchronous create is held open.
func (s *Server) maxCreateWait() time.Duration {
	if s.cfg.MaxCreateWait > 0 {
		return s.cfg.MaxCreateWait
	}
	return DefaultMaxCreateWait
}

// isE2BCreate reports whether r is POST /sandboxes or POST /v2/sandboxes.
func isE2BCreate(r *http.Request) bool {
	if r.Method != http.MethodPost {
		return false
	}
	switch strings.TrimRight(r.URL.Path, "/") {
	case "/sandboxes", "/v2/sandboxes":
		return true
	}
	return false
}

// refusal is a request the Router answers itself instead of forwarding.
type refusal struct {
	status  int
	reason  string
	message string
}

// wmWait is how long proxyToWM waits for the Workload Manager to answer c's
// request, or why the Router refuses the request instead of forwarding it.
//
// A call is bounded by wmCallTimeout, except a create that waits for its
// sandbox to run. That wait is set by the sandbox's pending timeout, which a
// fixed bound cannot follow: a Workload on a cold node takes longer to start
// than any fixed bound, and the Router cutting the call at it leaves the
// sandbox still being placed with a client that has been told it timed out.
// An E2B create that sets agent-sandbox.io/pending-timeout is held open for that
// wait plus createWaitMargin, and never less than wmCallTimeout. A create that
// sets none takes its wait from the template, which the Router does not see, so
// it is held open up to MaxCreateWait; the Workload Manager ends the wait itself
// at the template's pending timeout. So is a create that carries an idempotency
// key: it may replay a create whose sandbox is still being placed, which waits
// for that sandbox and not for the pending timeout the replay was sent with (the
// Workload Manager does not compare the two), and the Router cannot tell a
// replay from a first create. A create with agent-sandbox.io/async=true answers
// before the sandbox runs and is bounded like any other call.
func (s *Server) wmWait(c *gin.Context) (time.Duration, *refusal) {
	r := c.Request
	if !isE2BCreate(r) {
		return wmCallTimeout, nil
	}
	ceiling := s.maxCreateWait()
	metadata, refused := peekCreateMetadata(c)
	if refused != nil {
		return 0, refused
	}
	if metadata[grant.AsyncMetadataKey] == "true" {
		return wmCallTimeout, nil
	}
	pending, ok := e2b.RequestedPendingWait(metadata)
	if ok && pending+createWaitMargin > ceiling {
		return 0, &refusal{http.StatusBadRequest, "invalid_sandbox", fmt.Sprintf(
			"agent-sandbox.io/pending-timeout is %d seconds, longer than one synchronous create can wait: "+
				"this Router holds a create open for at most %d seconds, of which %d are kept for the answer, "+
				"so the pending timeout can be at most %d seconds. Lower it, or create with agent-sandbox.io/async=true "+
				"and read the sandbox on /ext/v1/sandboxes/{id}",
			int64(pending/time.Second), int64(ceiling/time.Second), int64(createWaitMargin/time.Second),
			int64(max(ceiling-createWaitMargin, 0)/time.Second))}
	}
	// The pending timeout above is refused when it is too long whatever else the
	// create carries: the Router cannot tell a replay from a first create, and a
	// first create would be cut with its sandbox still being placed.
	if !ok || e2b.HasIdempotencyKey(c.GetHeader("Idempotency-Key"), metadata) {
		return ceiling, nil
	}
	return min(max(wmCallTimeout, pending+createWaitMargin), ceiling), nil
}

// peekCreateMetadata returns the metadata of the E2B create body of c, nil when
// the body has none or is not a JSON object of the create shape: what a body
// means is for the Workload Manager to judge, and one that is not understood
// here is forwarded as it is. c.Request.Body still reads the whole body afterwards.
//
// The body is read here, before a deadline bounds the call, so the read has its
// own: createBodyReadTimeout, set on the connection and lifted again once the
// body is in. A body that does not arrive in time is answered 408, and one larger
// than createBodyLimit 413, since the Router cannot size the wait of a create it
// cannot read whole; the connection is then closed.
func peekCreateMetadata(c *gin.Context) (map[string]string, *refusal) {
	r := c.Request
	if r.Body == nil || r.Body == http.NoBody {
		return nil, nil
	}
	// A writer without read deadlines (a test's) keeps the read as it was.
	rc := http.NewResponseController(c.Writer)
	_ = rc.SetReadDeadline(time.Now().Add(createBodyReadTimeout))
	head, err := io.ReadAll(io.LimitReader(r.Body, createBodyLimit+1))
	// The deadline stays on a refusal: the server reads what is left of the
	// body, up to a limit, before it sends the answer, and must not wait on a
	// client that has stopped.
	if err != nil {
		var netErr net.Error
		if errors.Is(err, os.ErrDeadlineExceeded) || (errors.As(err, &netErr) && netErr.Timeout()) {
			return nil, &refusal{http.StatusRequestTimeout, "request_timeout", "the create body did not arrive in time"}
		}
		return nil, &refusal{http.StatusBadRequest, "invalid_sandbox", "the create body could not be read"}
	}
	if len(head) > createBodyLimit {
		return nil, &refusal{http.StatusRequestEntityTooLarge, "invalid_sandbox",
			fmt.Sprintf("the create body is larger than %d bytes", createBodyLimit)}
	}
	_ = rc.SetReadDeadline(time.Time{})
	r.Body = io.NopCloser(bytes.NewReader(head))
	var body struct {
		Metadata map[string]string `json:"metadata"`
	}
	// A decoder, as the Workload Manager reads the body: it takes the first JSON
	// value and leaves bytes after it alone, where json.Unmarshal refuses them and
	// the Router would size the wait of a create the Workload Manager reads.
	if json.NewDecoder(bytes.NewReader(head)).Decode(&body) != nil {
		return nil, nil
	}
	return body.Metadata, nil
}
