// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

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

	// createBodyLimit is how much of a create body the Router reads ahead to
	// find its metadata. A larger body is forwarded whole and read no further.
	createBodyLimit = 1 << 20
)

// maxCreateWait is the longest one synchronous create is held open.
func (s *Server) maxCreateWait() time.Duration {
	if s.cfg.MaxCreateWait > 0 {
		return s.cfg.MaxCreateWait
	}
	return DefaultMaxCreateWait
}

// waitsForPlacement reports whether r is a create that holds its call open
// until the sandbox runs, as far as the request path and method say: an E2B
// create (a replay of its idempotency key included), or a code-interpreter
// create, which waits for its Pod inside the Workload Manager.
func waitsForPlacement(r *http.Request) bool {
	if r.Method != http.MethodPost {
		return false
	}
	switch strings.TrimRight(r.URL.Path, "/") {
	case "/v1/code-interpreter", "/v1/code-interpreter/stream":
		return true
	}
	return isE2BCreate(r)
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

// wmWait is how long proxyToWM waits for the Workload Manager to answer r, or,
// when the request asks for a wait one synchronous create cannot have, why it is
// refused.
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
// at the template's pending timeout. A create with agent-sandbox.io/async=true
// answers before the sandbox runs and is bounded like any other call.
func (s *Server) wmWait(r *http.Request) (wait time.Duration, refusal string) {
	if !waitsForPlacement(r) {
		return wmCallTimeout, ""
	}
	ceiling := s.maxCreateWait()
	if !isE2BCreate(r) {
		return ceiling, ""
	}
	metadata := peekCreateMetadata(r)
	if metadata[grant.AsyncMetadataKey] == "true" {
		return wmCallTimeout, ""
	}
	pending, ok := e2b.RequestedPendingWait(metadata)
	if !ok {
		return ceiling, ""
	}
	if pending+createWaitMargin > ceiling {
		return 0, fmt.Sprintf("agent-sandbox.io/pending-timeout is %d seconds, longer than one synchronous create can wait: "+
			"this Router holds a create open for at most %d seconds, of which %d are kept for the answer, "+
			"so the pending timeout can be at most %d seconds. Lower it, or create with agent-sandbox.io/async=true "+
			"and read the sandbox on /ext/v1/sandboxes/{id}",
			int64(pending/time.Second), int64(ceiling/time.Second), int64(createWaitMargin/time.Second),
			int64(max(ceiling-createWaitMargin, 0)/time.Second))
	}
	return min(max(wmCallTimeout, pending+createWaitMargin), ceiling), ""
}

// peekCreateMetadata returns the metadata of the create body of r, nil when the
// body has none, is not a JSON object of the create shape or is larger than
// createBodyLimit. r.Body still reads the whole body afterwards. What the body
// means is for the Workload Manager to judge: a body this cannot read is
// forwarded as it is.
func peekCreateMetadata(r *http.Request) map[string]string {
	if r.Body == nil || r.Body == http.NoBody {
		return nil
	}
	// A read error is not handled here: the forwarded body hits it again.
	head, _ := io.ReadAll(io.LimitReader(r.Body, createBodyLimit+1))
	r.Body = struct {
		io.Reader
		io.Closer
	}{io.MultiReader(bytes.NewReader(head), r.Body), r.Body}
	if len(head) > createBodyLimit {
		return nil
	}
	var body struct {
		Metadata map[string]string `json:"metadata"`
	}
	if json.Unmarshal(head, &body) != nil {
		return nil
	}
	return body.Metadata
}
