// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package egress

import (
	"errors"
	"fmt"
	"syscall"

	"golang.org/x/sys/unix"

	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

// Linux capability constants.
const (
	capSetgid   = 6  // CAP_SETGID
	capNetAdmin = 12 // CAP_NET_ADMIN
	capNetRaw   = 13 // CAP_NET_RAW

	prCapBsetDrop = 24 // PR_CAPBSET_DROP
)

// DropNetCapabilities removes CAP_NET_ADMIN and CAP_NET_RAW from the process
// bounding set so that neither this process nor any child can regain them.
// Must be called after iptables setup is complete.
func DropNetCapabilities() error {
	for _, cap := range []struct {
		id   uintptr
		name string
	}{
		{capNetAdmin, "CAP_NET_ADMIN"},
		{capNetRaw, "CAP_NET_RAW"},
		{capSetgid, "CAP_SETGID"},
	} {
		if err := prctlCapBsetDrop(cap.id); err != nil {
			return fmt.Errorf("drop %s: %w", cap.name, err)
		}
		log.Info("egress: dropped capability", "cap", cap.name)
	}
	return nil
}

// DropNetCapabilitiesForExec removes CAP_NET_ADMIN and CAP_NET_RAW from the
// effective, permitted, inheritable and ambient sets of the calling thread and
// sets no_new_privs, so no program it executes, nor any descendant, can regain
// them. It needs no privilege. The caller must lock its OS thread and exec from
// it.
func DropNetCapabilitiesForExec() error {
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return fmt.Errorf("set no_new_privs: %w", err)
	}
	for _, c := range []uintptr{capNetAdmin, capNetRaw} {
		if err := unix.Prctl(unix.PR_CAP_AMBIENT, unix.PR_CAP_AMBIENT_LOWER, c, 0, 0); err != nil && !errors.Is(err, unix.EINVAL) {
			return fmt.Errorf("lower ambient capability %d: %w", c, err)
		}
	}
	const mask = uint32(1<<capNetAdmin | 1<<capNetRaw)
	hdr := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var data [2]unix.CapUserData
	if err := unix.Capget(&hdr, &data[0]); err != nil {
		return fmt.Errorf("capget: %w", err)
	}
	data[0].Effective &^= mask
	data[0].Permitted &^= mask
	data[0].Inheritable &^= mask
	if err := unix.Capset(&hdr, &data[0]); err != nil {
		return fmt.Errorf("capset: %w", err)
	}
	if err := unix.Capget(&hdr, &data[0]); err != nil {
		return fmt.Errorf("capget: %w", err)
	}
	if (data[0].Effective|data[0].Permitted|data[0].Inheritable)&mask != 0 {
		return errors.New("network capabilities are still held")
	}
	return nil
}

// prctlCapBsetDrop uses AllThreadsSyscall6 to drop a capability from the
// bounding set on ALL OS threads. Plain Syscall6 is per-thread and would
// leave other Go scheduler threads (and their fork'd children) unaffected.
func prctlCapBsetDrop(capID uintptr) error {
	_, _, errno := syscall.AllThreadsSyscall6(
		syscall.SYS_PRCTL,
		prCapBsetDrop,
		capID,
		0, 0, 0, 0,
	)
	if errno != 0 {
		return fmt.Errorf("prctl(PR_CAPBSET_DROP, %d): %w", capID, errno)
	}
	return nil
}
