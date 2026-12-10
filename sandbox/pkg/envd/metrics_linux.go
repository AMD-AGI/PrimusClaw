// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package envd

import "golang.org/x/sys/unix"

// diskUsage returns the used and total bytes of the filesystem holding path.
func diskUsage(path string) (used, total int64) {
	var st unix.Statfs_t
	if path == "" || unix.Statfs(path, &st) != nil {
		return 0, 0
	}
	bsize := int64(st.Bsize)
	total = int64(st.Blocks) * bsize
	used = total - int64(st.Bfree)*bsize
	return used, total
}
