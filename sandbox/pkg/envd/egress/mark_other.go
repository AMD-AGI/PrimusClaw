// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package egress

import (
	"context"
	"errors"
	"net"
	"time"
)

var errNoMarks = errors.New("socket marks are not supported on this platform")

// markedDial refuses every dial: socket marks exist only on Linux.
func markedDial(int) func(network, addr string, timeout time.Duration) (net.Conn, error) {
	return func(string, string, time.Duration) (net.Conn, error) {
		return nil, errNoMarks
	}
}

// markedDialContext refuses every dial, as markedDial does.
func markedDialContext(int) func(ctx context.Context, network, addr string) (net.Conn, error) {
	return func(context.Context, string, string) (net.Conn, error) {
		return nil, errNoMarks
	}
}
