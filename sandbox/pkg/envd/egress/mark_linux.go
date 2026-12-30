// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package egress

import (
	"context"
	"net"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// markedDial returns a dial function whose sockets carry mark. Setting a mark
// needs CAP_NET_ADMIN.
func markedDial(mark int) func(network, addr string, timeout time.Duration) (net.Conn, error) {
	return func(network, addr string, timeout time.Duration) (net.Conn, error) {
		return markedDialer(mark, timeout).Dial(network, addr)
	}
}

// markedDialContext is markedDial for a caller that bounds the dial with a context.
func markedDialContext(mark int) func(ctx context.Context, network, addr string) (net.Conn, error) {
	return markedDialer(mark, 0).DialContext
}

// markedDialer returns a dialer whose sockets carry mark; timeout 0 sets none.
func markedDialer(mark int, timeout time.Duration) *net.Dialer {
	return &net.Dialer{Timeout: timeout, Control: func(_, _ string, c syscall.RawConn) error {
		var serr error
		if err := c.Control(func(fd uintptr) {
			serr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_MARK, mark)
		}); err != nil {
			return err
		}
		return serr
	}}
}
