// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package egress

import (
	"errors"
	"net"
	"time"
)

// markedDial refuses every dial: socket marks exist only on Linux.
func markedDial(int) func(network, addr string, timeout time.Duration) (net.Conn, error) {
	return func(string, string, time.Duration) (net.Conn, error) {
		return nil, errors.New("socket marks are not supported on this platform")
	}
}
