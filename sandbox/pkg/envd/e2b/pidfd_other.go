// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package e2b

import (
	"errors"
	"os"
	"syscall"
)

// OpenPidfd is unavailable outside Linux.
func OpenPidfd(int) (*os.File, error) {
	return nil, errors.New("pidfd requires Linux")
}

// OpenChildPidfd is unavailable outside Linux and always returns nil.
func OpenChildPidfd(int, int, *os.File) *os.File {
	return nil
}

// pidfdAlive reports false because no pidfd can be opened outside Linux.
func pidfdAlive(*os.File) bool {
	return false
}

// pidfdSignal is unavailable outside Linux.
func pidfdSignal(*os.File, syscall.Signal) error {
	return syscall.ESRCH
}
