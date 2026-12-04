// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import "os"

const jobShimArg = "--job-shim"

// MaybeRunJobShim runs the per-execute subreaper when this process was spawned
// as a job shim, then returns true so the caller does not start the HTTP server.
func MaybeRunJobShim() bool {
	if len(os.Args) < 2 || os.Args[1] != jobShimArg {
		return false
	}
	runJobShim()
	return true
}

// supervision identifies the process that owns a started command's tree.
// Either pidfd is nil when it could not be opened.
type supervision struct {
	pid      int
	pidFD    *os.File
	leaderFD *os.File
}

// close releases the pidfds held by s.
func (s supervision) close() {
	if s.pidFD != nil {
		_ = s.pidFD.Close()
	}
	if s.leaderFD != nil {
		_ = s.leaderFD.Close()
	}
}
