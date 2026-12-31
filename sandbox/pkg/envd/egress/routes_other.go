// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package egress

import "errors"

// removeIPv6Routes fails: the routes are managed on Linux only.
func removeIPv6Routes() error {
	return errors.New("routes are not managed on this platform")
}
