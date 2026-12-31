// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package egress

import (
	"bytes"
	"encoding/binary"
	"net"
	"runtime"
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

// TestIPv6RuleEncode checks the netlink form of the rules, as the kernel reads it.
func TestIPv6RuleEncode(t *testing.T) {
	for _, tc := range []struct {
		name  string
		rule  ipv6Rule
		hdr   unix.RtMsg
		attrs map[uint16][]byte
	}{
		{"loopback", loopbackRule6, unix.RtMsg{Family: unix.AF_INET6, Dst_len: 128, Table: unix.RT_TABLE_LOCAL, Type: unix.FR_ACT_TO_TBL},
			map[uint16][]byte{unix.FRA_PRIORITY: binary.NativeEndian.AppendUint32(nil, 1), unix.FRA_DST: net.IPv6loopback}},
		{"reject", rejectRule6, unix.RtMsg{Family: unix.AF_INET6, Type: unix.FR_ACT_PROHIBIT},
			map[uint16][]byte{unix.FRA_PRIORITY: binary.NativeEndian.AppendUint32(nil, 2)}},
	} {
		// The parser of routes takes a rule too: both have the same layout.
		m := syscall.NetlinkMessage{Header: syscall.NlMsghdr{Type: unix.RTM_NEWROUTE}, Data: tc.rule.encode()}
		var hdr unix.RtMsg
		if err := binary.Read(bytes.NewReader(m.Data), binary.NativeEndian, &hdr); err != nil || hdr != tc.hdr {
			t.Errorf("%s: header %+v, %v, want %+v", tc.name, hdr, err, tc.hdr)
		}
		attrs, err := syscall.ParseNetlinkRouteAttr(&m)
		if err != nil || len(attrs) != len(tc.attrs) {
			t.Fatalf("%s: %d attributes, %v", tc.name, len(attrs), err)
		}
		for _, a := range attrs {
			if !bytes.Equal(a.Value, tc.attrs[a.Attr.Type]) {
				t.Errorf("%s: attribute %d is %v, want %v", tc.name, a.Attr.Type, a.Value, tc.attrs[a.Attr.Type])
			}
		}
	}
}

// TestRejectIPv6 switches a network namespace of its own there and back, each
// twice. It needs the right to make one.
func TestRejectIPv6(t *testing.T) {
	// The thread is not unlocked, so it ends with the test and its namespace.
	runtime.LockOSThread()
	if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
		t.Skipf("no network namespace: %v", err)
	}
	// The rule of the kernel is there too, so priority 0 may have two now.
	if err := addRule(localRule6); err != nil {
		t.Skipf("no IPv6 rules: %v", err)
	}
	for _, step := range []struct {
		name string
		do   func() error
		held []ipv6Rule
		gone []ipv6Rule
	}{
		{"reject", rejectIPv6, []ipv6Rule{loopbackRule6, rejectRule6}, []ipv6Rule{localRule6}},
		{"reject again", rejectIPv6, []ipv6Rule{loopbackRule6, rejectRule6}, []ipv6Rule{localRule6}},
		{"accept", acceptIPv6, []ipv6Rule{localRule6}, []ipv6Rule{loopbackRule6, rejectRule6}},
		{"accept again", acceptIPv6, []ipv6Rule{localRule6}, []ipv6Rule{loopbackRule6, rejectRule6}},
	} {
		if err := step.do(); err != nil {
			t.Fatalf("%s: %v", step.name, err)
		}
		for _, r := range step.held {
			if err := netlinkRequest(unix.RTM_NEWRULE, unix.NLM_F_CREATE|unix.NLM_F_EXCL, r.encode()); err != unix.EEXIST {
				t.Errorf("%s: rule %d is missing (%v)", step.name, r.priority, err)
			}
		}
		for _, r := range step.gone {
			if err := netlinkRequest(unix.RTM_DELRULE, 0, r.encode()); err != unix.ENOENT {
				t.Errorf("%s: rule %d is there (%v)", step.name, r.priority, err)
			}
		}
	}
}
