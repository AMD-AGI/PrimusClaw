// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package egress

import (
	"bytes"
	"encoding/binary"
	"errors"
	"math"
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

// ipv6Namespace moves the test to a network namespace of its own, and returns
// whether routing refuses IPv6 in it.
func ipv6Namespace(t *testing.T) (refused func() bool) {
	// The thread is not unlocked, so it ends with the test and its namespace.
	runtime.LockOSThread()
	if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
		t.Skipf("no network namespace: %v", err)
	}
	// The rule of the kernel is there too, so priority 0 may have two now.
	if _, err := addRule(localRule6); err != nil {
		t.Skipf("no IPv6 rules: %v", err)
	}
	has := func(r ipv6Rule) bool {
		err := netlinkRequest(unix.RTM_DELRULE, 0, r.encode())
		if err == nil {
			err = netlinkRequest(unix.RTM_NEWRULE, unix.NLM_F_CREATE, r.encode())
			if err != nil {
				t.Fatal(err)
			}
			return true
		}
		if err != unix.ENOENT {
			t.Fatal(err)
		}
		return false
	}
	return func() bool {
		local, loopback, reject := has(localRule6), has(loopbackRule6), has(rejectRule6)
		if reject == local || reject && !loopback {
			t.Errorf("rules: local %v, loopback %v, reject %v", local, loopback, reject)
		}
		return reject
	}
}

// TestRejectIPv6 switches a network namespace there and back, each twice.
func TestRejectIPv6(t *testing.T) {
	refused := ipv6Namespace(t)
	for i, step := range []struct {
		do   func() error
		want bool
	}{{rejectIPv6, true}, {rejectIPv6, true}, {acceptIPv6, false}, {acceptIPv6, false}} {
		if err := step.do(); err != nil {
			t.Fatalf("step %d: %v", i, err)
		}
		if got := refused(); got != step.want {
			t.Errorf("step %d: refused %v, want %v", i, got, step.want)
		}
	}
}

// TestRejectIPv6Fails fails each request of a switch in turn: routing refuses
// IPv6 afterwards only if it did before.
func TestRejectIPv6Fails(t *testing.T) {
	refused := ipv6Namespace(t)
	t.Cleanup(func() { routing = netlinkRequest })
	for _, before := range []bool{false, true} {
		for failAt := 1; ; failAt++ {
			routing = netlinkRequest
			set := acceptIPv6
			if before {
				set = rejectIPv6
			}
			if err := set(); err != nil {
				t.Fatal(err)
			}
			n := 0
			routing = func(kind, flags uint16, body []byte) error {
				if n++; n == failAt {
					return unix.ENOBUFS
				}
				return netlinkRequest(kind, flags, body)
			}
			err := rejectIPv6()
			if n < failAt {
				if err != nil {
					t.Fatal(err)
				}
				break
			}
			if !errors.Is(err, unix.ENOBUFS) {
				t.Errorf("refused before: %v, request %d failed: %v", before, failAt, err)
			}
			if got := refused(); got != before {
				t.Errorf("refused before: %v, after request %d failed: %v", before, failAt, got)
			}
		}
	}
}

// TestRefusingRoute checks the route beside another has its prefix and table,
// and refuses with the lowest preference.
func TestRefusingRoute(t *testing.T) {
	link := routeMessage(unix.AF_INET6, unix.RTN_UNICAST, 0, 2)
	prefix := net.ParseIP("fe80::")
	link.Data = append(append(link.Data, rtAttr(unix.RTA_DST, len(prefix))...), prefix...)
	body, err := refusingRoute(link)
	if err != nil {
		t.Fatal(err)
	}
	m := syscall.NetlinkMessage{Header: syscall.NlMsghdr{Type: unix.RTM_NEWROUTE}, Data: body}
	var rt unix.RtMsg
	if err := binary.Read(bytes.NewReader(body), binary.NativeEndian, &rt); err != nil || rt.Type != unix.RTN_PROHIBIT || rt.Dst_len != 64 || rt.Table != unix.RT_TABLE_MAIN {
		t.Errorf("header %+v, %v", rt, err)
	}
	attrs, err := syscall.ParseNetlinkRouteAttr(&m)
	if err != nil || len(attrs) != 2 {
		t.Fatalf("%d attributes, %v", len(attrs), err)
	}
	if a := attrs[0]; a.Attr.Type != unix.RTA_PRIORITY || binary.NativeEndian.Uint32(a.Value) != math.MaxUint32 {
		t.Errorf("preference %v", a)
	}
	if a := attrs[1]; a.Attr.Type != unix.RTA_DST || !bytes.Equal(a.Value, prefix) {
		t.Errorf("prefix %v", a)
	}
}
