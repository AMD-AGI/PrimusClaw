// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package envd

// diskUsage has no statfs implementation outside Linux.
func diskUsage(string) (used, total int64) { return 0, 0 }
