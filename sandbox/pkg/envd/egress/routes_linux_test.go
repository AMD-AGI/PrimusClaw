// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package egress

import (
	"bytes"
	"encoding/binary"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

// routeMessage returns a route as a netlink dump lists it; oif 0 names no interface.
func routeMessage(family, kind uint8, flags, oif uint32) syscall.NetlinkMessage {
	var b bytes.Buffer
	_ = binary.Write(&b, binary.NativeEndian, unix.RtMsg{Family: family, Dst_len: 64, Table: unix.RT_TABLE_MAIN, Type: kind, Flags: flags})
	if oif != 0 {
		_ = binary.Write(&b, binary.NativeEndian, unix.RtAttr{Len: 8, Type: unix.RTA_OIF})
		_ = binary.Write(&b, binary.NativeEndian, oif)
	}
	return syscall.NetlinkMessage{Header: syscall.NlMsghdr{Type: unix.RTM_NEWROUTE}, Data: b.Bytes()}
}

// TestLeavesOverIPv6 checks only IPv6 routes to other hosts count: a route of
// another family, to an own address, of the loopback interface or cached stays.
func TestLeavesOverIPv6(t *testing.T) {
	const lo, eth = 1, 2
	done := routeMessage(unix.AF_INET6, unix.RTN_UNICAST, 0, eth)
	done.Header.Type = unix.NLMSG_DONE
	for _, tc := range []struct {
		name string
		msg  syscall.NetlinkMessage
		want bool
	}{
		{"link", routeMessage(unix.AF_INET6, unix.RTN_UNICAST, 0, eth), true},
		{"multicast", routeMessage(unix.AF_INET6, unix.RTN_MULTICAST, 0, eth), true},
		{"several next hops", routeMessage(unix.AF_INET6, unix.RTN_UNICAST, 0, 0), true},
		{"IPv4", routeMessage(unix.AF_INET, unix.RTN_UNICAST, 0, eth), false},
		{"own address", routeMessage(unix.AF_INET6, unix.RTN_LOCAL, 0, eth), false},
		{"loopback interface", routeMessage(unix.AF_INET6, unix.RTN_UNICAST, 0, lo), false},
		{"unreachable", routeMessage(unix.AF_INET6, unix.RTN_UNREACHABLE, 0, lo), false},
		{"cached", routeMessage(unix.AF_INET6, unix.RTN_UNICAST, unix.RTM_F_CLONED, eth), false},
		{"end of the dump", done, false},
		{"short", syscall.NetlinkMessage{Header: syscall.NlMsghdr{Type: unix.RTM_NEWROUTE}, Data: []byte{unix.AF_INET6}}, false},
	} {
		if got := leavesOverIPv6(tc.msg, lo); got != tc.want {
			t.Errorf("%s: %v, want %v", tc.name, got, tc.want)
		}
	}
}
