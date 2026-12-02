// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package e2b

// groupHasSupervisedMember has no process table to inspect outside Linux, so it
// never vouches for a group and after-exit signals are refused.
func groupHasSupervisedMember(pgid, supervisor int) bool {
	return false
}
