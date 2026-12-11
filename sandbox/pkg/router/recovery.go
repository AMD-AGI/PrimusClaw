// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"errors"
	"io"
	"net/http"

	"github.com/gin-gonic/gin"

	"sigs.k8s.io/agent-sandbox/pkg/cmdlog"
)

// routerRecovery is the Router's panic recovery. The panic dump goes through
// cmdlog.RedactingWriter, because gin masks only Authorization in the request
// headers it prints and the data plane carries credentials in others
// (X-Access-Token, X-Hands-Token).
func routerRecovery(out io.Writer) gin.HandlerFunc {
	return recoveryPropagatingAbort(cmdlog.RedactingWriter(out))
}

// recoveryPropagatingAbort is gin.RecoveryWithWriter, except that a handler's
// http.ErrAbortHandler panic is passed on to net/http after gin has logged it.
//
// httputil.ReverseProxy panics with http.ErrAbortHandler when copying the
// upstream body fails after the response has started (the upstream reset, an
// idle timeout cut the connection, the sandbox ended). The panic is the only
// way left to tell the client that the response is incomplete: net/http then
// closes the connection, or resets the HTTP/2 stream, and the client's read
// fails. gin treats the same panic as a dead client, logs it, and lets the
// handler return normally. net/http then finishes the response as if it were
// complete: the chunked terminator or END_STREAM is sent, and a download of a
// file with no Content-Length ends in a clean EOF and a truncated file.
//
// gin records a swallowed http.ErrAbortHandler (and a broken pipe or a
// connection reset) as the last error of the request. Any other panic is
// still recovered with a 500, and a broken pipe still ends the request quietly.
func recoveryPropagatingAbort(out io.Writer) gin.HandlerFunc {
	recovery := gin.RecoveryWithWriter(out)
	return func(c *gin.Context) {
		recovery(c)
		if last := c.Errors.Last(); last != nil && errors.Is(last.Err, http.ErrAbortHandler) {
			// The sentinel itself, not last.Err: net/http skips logging a stack
			// only for the sentinel, and this frame is not worth one.
			panic(http.ErrAbortHandler)
		}
	}
}
