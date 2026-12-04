// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package e2b

import (
	"fmt"
	"os"
	"strconv"
	"strings"
)

// maxAncestorDepth bounds the parent walk when matching a member to its supervisor.
const maxAncestorDepth = 64

// groupHasSupervisedMember reports whether a live process in group pgid descends from supervisor.
func groupHasSupervisedMember(pgid, supervisor int) bool {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return false
	}
	for _, entry := range entries {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil {
			continue
		}
		group, parent, ok := readGroupAndParent(pid)
		if !ok || group != pgid {
			continue
		}
		if descendsFrom(parent, supervisor) {
			return true
		}
	}
	return false
}

// descendsFrom walks parent links from start and reports whether supervisor is reached.
func descendsFrom(start, supervisor int) bool {
	pid := start
	for range maxAncestorDepth {
		if pid == supervisor {
			return true
		}
		if pid <= 1 {
			return false
		}
		_, parent, ok := readGroupAndParent(pid)
		if !ok {
			return false
		}
		pid = parent
	}
	return false
}

// readGroupAndParent returns the process group and parent pid from /proc/<pid>/stat.
func readGroupAndParent(pid int) (group, parent int, ok bool) {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0, 0, false
	}
	s := string(data)
	idx := strings.LastIndex(s, ")")
	if idx < 0 {
		return 0, 0, false
	}
	// Fields after ")" start at state, then ppid, then pgrp.
	fields := strings.Fields(s[idx+1:])
	if len(fields) < 3 {
		return 0, 0, false
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return 0, 0, false
	}
	pgrp, err := strconv.Atoi(fields[2])
	if err != nil {
		return 0, 0, false
	}
	return pgrp, ppid, true
}
