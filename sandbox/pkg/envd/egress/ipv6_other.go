// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package egress

import "errors"

// rejectIPv6 fails: routing rules are managed on Linux only.
func rejectIPv6() error {
	return errors.New("routing rules are not managed on this platform")
}

// acceptIPv6 has nothing to undo, as rejectIPv6 always fails.
func acceptIPv6() error { return nil }

// openIPv6 runs rest.
func openIPv6(rest func() error) error { return rest() }
