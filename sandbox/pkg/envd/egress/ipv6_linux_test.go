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
	"slices"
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
		rt, ok := ipv6Route(tc.msg)
		if got := ok && leavesOverIPv6(rt, tc.msg, lo); got != tc.want {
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

// ipv6Namespace moves the test to a network namespace of its own with two links,
// and returns a function that reports whether routing refuses IPv6 in it.
func ipv6Namespace(t *testing.T) (refused func() bool) {
	// The thread is not unlocked, so it ends with the test and its namespace.
	runtime.LockOSThread()
	if err := unix.Unshare(unix.CLONE_NEWNET); err != nil {
		t.Skipf("no network namespace: %v", err)
	}
	// The rule of the kernel is there too, so priority 0 may have two now.
	if err := addRule(localRule6); err != nil {
		t.Skipf("no IPv6 rules: %v", err)
	}
	kind := append(rtAttr(unix.IFLA_INFO_KIND, 5), "dummy\x00\x00\x00"...)
	var link bytes.Buffer
	_ = binary.Write(&link, binary.NativeEndian, unix.IfInfomsg{Flags: unix.IFF_UP, Change: unix.IFF_UP})
	link.Write(append(rtAttr(unix.IFLA_LINKINFO, len(kind)), kind...))
	for range 2 {
		if err := netlinkRequest(unix.RTM_NEWLINK, unix.NLM_F_CREATE|unix.NLM_F_EXCL, link.Bytes()); err != nil {
			t.Logf("no link, so no routes to expire: %v", err)
		}
	}
	before := routeList(t)
	has := func(r ipv6Rule) bool {
		err := netlinkRequest(unix.RTM_DELRULE, 0, r.encode())
		if err == unix.ENOENT {
			return false
		}
		if err == nil {
			err = netlinkRequest(unix.RTM_NEWRULE, unix.NLM_F_CREATE, r.encode())
		}
		if err != nil {
			t.Fatal(err)
		}
		return true
	}
	return func() bool {
		t.Helper()
		local, loopback, reject := has(localRule6), has(loopbackRule6), has(rejectRule6)
		if reject == local || reject && !loopback {
			t.Errorf("rules: local %v, loopback %v, reject %v", local, loopback, reject)
		}
		if after := routeList(t); !slices.Equal(after, before) {
			t.Errorf("routes %q, were %q", after, before)
		}
		return reject
	}
}

// routeList returns the multicast routes, which a link has as soon as it is up,
// and the marked ones, without the parts of a dump that change with time.
func routeList(t *testing.T) (list []string) {
	t.Helper()
	routes, err := ipv6Routes(func(rt unix.RtMsg, _ syscall.NetlinkMessage, _ int) bool {
		return rt.Type == unix.RTN_MULTICAST || rt.Protocol == markedRoute
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, r := range routes {
		list = append(list, string(r.Data[:unix.SizeofRtMsg]))
	}
	return list
}

// failRequest makes the routing request number n fail, and returns the count of
// the requests that were made.
func failRequest(t *testing.T, n int) (made *int) {
	made = new(int)
	routing = func(kind, flags uint16, body []byte) error {
		if *made++; *made == n {
			return unix.ENOBUFS
		}
		return netlinkRequest(kind, flags, body)
	}
	t.Cleanup(func() { routing = netlinkRequest })
	return made
}

// TestRejectIPv6 switches a network namespace there and back, each twice.
func TestRejectIPv6(t *testing.T) {
	refused := ipv6Namespace(t)
	for i, want := range []bool{true, true, false, false} {
		do := acceptIPv6
		if want {
			do = rejectIPv6
		}
		if err := do(); err != nil {
			t.Fatalf("step %d: %v", i, err)
		}
		if got := refused(); got != want {
			t.Errorf("step %d: refused %v, want %v", i, got, want)
		}
		if got, err := refusesIPv6(); err != nil || got != want {
			t.Errorf("step %d: refusesIPv6 %v, %v, want %v", i, got, err, want)
		}
	}
}

// TestIPv6SwitchFails fails each request of a switch in turn: routing refuses
// IPv6 afterwards only if it did before, and the routes are the same.
func TestIPv6SwitchFails(t *testing.T) {
	refused := ipv6Namespace(t)
	open := func() error { return openIPv6(func() error { return nil }) }
	for _, tc := range []struct {
		name   string
		before func() error
		do     func() error
		want   bool
	}{
		{"reject", open, rejectIPv6, false}, {"reject again", rejectIPv6, rejectIPv6, true}, {"open", rejectIPv6, open, true},
	} {
		for n := 1; ; n++ {
			routing = netlinkRequest
			if err := tc.before(); err != nil {
				t.Fatal(err)
			}
			made := failRequest(t, n)
			err := tc.do()
			if *made < n {
				if err != nil || n < 4 {
					t.Fatalf("%s: %d requests, %v", tc.name, *made, err)
				}
				break
			}
			if !errors.Is(err, unix.ENOBUFS) {
				t.Errorf("%s, request %d failed: %v", tc.name, n, err)
			}
			routing = netlinkRequest
			if got := refused(); got != tc.want {
				t.Errorf("%s, request %d failed: refused %v, want %v", tc.name, n, got, tc.want)
			}
		}
	}
}

// TestOpenIPv6Restores checks routing refuses IPv6 again when the rest of a
// switch to default fails, and only if it did before.
func TestOpenIPv6Restores(t *testing.T) {
	refused := ipv6Namespace(t)
	failed := errors.New("chains stay")
	for _, before := range []bool{false, true} {
		if before {
			if err := rejectIPv6(); err != nil {
				t.Fatal(err)
			}
		}
		if err := openIPv6(func() error { return failed }); !errors.Is(err, failed) {
			t.Errorf("error %v", err)
		}
		if got := refused(); got != before {
			t.Errorf("refused %v, was %v", got, before)
		}
	}
}

// TestSwitchKeepsForeignRoutes checks a switch there and back leaves a route
// with the protocol number of the temporary ones that it did not add.
func TestSwitchKeepsForeignRoutes(t *testing.T) {
	ipv6Namespace(t)
	prefix := net.ParseIP("2001:db8::")
	var foreign bytes.Buffer
	_ = binary.Write(&foreign, binary.NativeEndian, unix.RtMsg{
		Family: unix.AF_INET6, Dst_len: 64, Table: unix.RT_TABLE_MAIN, Protocol: markedRoute, Type: unix.RTN_UNREACHABLE,
	})
	foreign.Write(append(rtAttr(unix.RTA_DST, len(prefix)), prefix...))
	if err := netlinkRequest(unix.RTM_NEWROUTE, unix.NLM_F_CREATE|unix.NLM_F_EXCL, foreign.Bytes()); err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(rejectIPv6(), acceptIPv6()); err != nil {
		t.Fatal(err)
	}
	if err := netlinkRequest(unix.RTM_DELROUTE, 0, foreign.Bytes()); err != nil {
		t.Errorf("the route is gone: %v", err)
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
	if err := binary.Read(bytes.NewReader(body), binary.NativeEndian, &rt); err != nil || rt.Type != unix.RTN_PROHIBIT || rt.Protocol != markedRoute || rt.Dst_len != 64 || rt.Table != unix.RT_TABLE_MAIN {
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
