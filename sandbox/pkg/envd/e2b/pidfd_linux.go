// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package e2b

import (
	"errors"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

// OpenPidfd returns a pidfd for pid. The descriptor keeps naming that process
// after its pid is reused, so it must be opened before the process is reaped.
func OpenPidfd(pid int) (*os.File, error) {
	fd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), "pidfd"), nil
}

// OpenChildPidfd returns a pidfd for pid only when it is a child of parent,
// and nil otherwise. parentFD must name parent, which keeps the parent pid
// meaningful while the check runs.
func OpenChildPidfd(pid, parent int, parentFD *os.File) *os.File {
	if parentFD == nil {
		return nil
	}
	f, err := OpenPidfd(pid)
	if err != nil {
		return nil
	}
	_, ppid, ok := readGroupAndParent(pid)
	// The stat read names the pidfd's process only if that process is still
	// unreaped afterwards, and the parent pid names parent only if parent is too.
	if !ok || ppid != parent || !pidfdAlive(f) || !pidfdAlive(parentFD) {
		_ = f.Close()
		return nil
	}
	return f
}

// pidfdAlive reports whether the process behind f has not been reaped yet.
func pidfdAlive(f *os.File) bool {
	return pidfdSignal(f, 0) == nil
}

// pidfdSignal sends sig to the exact process behind f.
func pidfdSignal(f *os.File, sig syscall.Signal) error {
	if f == nil {
		return syscall.ESRCH
	}
	conn, err := f.SyscallConn()
	if err != nil {
		return err
	}
	var sendErr error
	if err := conn.Control(func(fd uintptr) {
		sendErr = unix.PidfdSendSignal(int(fd), sig, nil, 0)
	}); err != nil {
		return err
	}
	if errors.Is(sendErr, syscall.ESRCH) {
		return syscall.ESRCH
	}
	return sendErr
}
