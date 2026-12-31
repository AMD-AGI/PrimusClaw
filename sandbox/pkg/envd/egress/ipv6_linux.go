// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package egress

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"net"
	"syscall"

	"golang.org/x/sys/unix"
)

// ipv6Rule is a routing rule for every IPv6 packet, or for packets to ::1 only.
// The kernel asks the rules by priority, the lowest first.
type ipv6Rule struct {
	priority     uint32
	action       uint8
	table        uint8
	loopbackOnly bool
}

var (
	// localRule6 is the rule of the kernel that reaches the own addresses.
	localRule6 = ipv6Rule{priority: 0, action: unix.FR_ACT_TO_TBL, table: unix.RT_TABLE_LOCAL}
	// loopbackRule6 reaches ::1 while rejectRule6 refuses every other address.
	loopbackRule6 = ipv6Rule{priority: 1, action: unix.FR_ACT_TO_TBL, table: unix.RT_TABLE_LOCAL, loopbackOnly: true}
	rejectRule6   = ipv6Rule{priority: 2, action: unix.FR_ACT_PROHIBIT}
)

// routing sends a routing request; tests replace it.
var routing = netlinkRequest

// rejectIPv6 makes routing refuse every IPv6 packet of this network namespace
// but those to ::1, also over a route that is added later, and cuts the
// connections that are open. When it fails, routing refuses IPv6 only if it did
// before. A namespace without IPv6 needs no rules.
func rejectIPv6() error {
	routes, err := routesOverIPv6()
	if err != nil {
		return err
	}
	_, err = addRule(loopbackRule6)
	if errors.Is(err, unix.EAFNOSUPPORT) && len(routes) == 0 {
		return nil
	}
	if err != nil {
		return err
	}
	added, err := addRule(rejectRule6)
	if err == nil {
		err = removeRule(localRule6)
	}
	if err == nil {
		err = expireRoutes(routes)
	}
	if err != nil && added {
		return errors.Join(err, acceptIPv6())
	}
	return err
}

// acceptIPv6 removes the rules of rejectIPv6. The own addresses are reachable
// again first, so a failure leaves other hosts refused.
func acceptIPv6() error {
	_, err := addRule(localRule6)
	if errors.Is(err, unix.EAFNOSUPPORT) {
		return nil
	}
	if err != nil {
		return err
	}
	return errors.Join(removeRule(rejectRule6), removeRule(loopbackRule6))
}

// addRule adds r and reports whether it was missing.
func addRule(r ipv6Rule) (bool, error) {
	err := routing(unix.RTM_NEWRULE, unix.NLM_F_CREATE|unix.NLM_F_EXCL, r.encode())
	if errors.Is(err, unix.EEXIST) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("add IPv6 rule %d: %w", r.priority, err)
	}
	return true, nil
}

// removeRule removes r, however often it is there: the kernel does not take
// its own rule of priority 0 and one that addRule adds for the same.
func removeRule(r ipv6Rule) error {
	for {
		if err := routing(unix.RTM_DELRULE, 0, r.encode()); errors.Is(err, unix.ENOENT) {
			return nil
		} else if err != nil {
			return fmt.Errorf("remove IPv6 rule %d: %w", r.priority, err)
		}
	}
}

// encode returns the netlink form of r. The header of a rule has the layout of
// the one of a route, with the action as the type.
func (r ipv6Rule) encode() []byte {
	hdr := unix.RtMsg{Family: unix.AF_INET6, Table: r.table, Type: r.action}
	attrs := binary.NativeEndian.AppendUint32(rtAttr(unix.FRA_PRIORITY, 4), r.priority)
	if r.loopbackOnly {
		hdr.Dst_len = 128
		attrs = append(append(attrs, rtAttr(unix.FRA_DST, net.IPv6len)...), net.IPv6loopback...)
	}
	var b bytes.Buffer
	_ = binary.Write(&b, binary.NativeEndian, hdr)
	b.Write(attrs)
	return b.Bytes()
}

// rtAttr returns the header of a netlink attribute whose value has size bytes.
func rtAttr(kind uint16, size int) []byte {
	b := binary.NativeEndian.AppendUint16(nil, uint16(unix.SizeofRtAttr+size))
	return binary.NativeEndian.AppendUint16(b, kind)
}

// expireRoutes makes the connections that use one of routes ask the rules again.
// The kernel does so when the routes to a prefix change, so a refusing route of
// the lowest preference comes and goes beside each; routes stay as they are.
func expireRoutes(routes []syscall.NetlinkMessage) error {
	for _, route := range routes {
		beside, err := refusingRoute(route)
		if err != nil {
			return fmt.Errorf("read IPv6 route: %w", err)
		}
		if err := routing(unix.RTM_NEWROUTE, unix.NLM_F_CREATE|unix.NLM_F_EXCL, beside); err != nil && !errors.Is(err, unix.EEXIST) {
			return fmt.Errorf("expire IPv6 route: %w", err)
		}
		if err := routing(unix.RTM_DELROUTE, 0, beside); err != nil && !errors.Is(err, unix.ESRCH) {
			return fmt.Errorf("expire IPv6 route: %w", err)
		}
	}
	return nil
}

// refusingRoute returns a route of the lowest preference that refuses the
// destinations of route, in the same table.
func refusingRoute(route syscall.NetlinkMessage) ([]byte, error) {
	var rt unix.RtMsg
	if err := binary.Read(bytes.NewReader(route.Data), binary.NativeEndian, &rt); err != nil {
		return nil, err
	}
	attrs, err := syscall.ParseNetlinkRouteAttr(&route)
	if err != nil {
		return nil, err
	}
	var b bytes.Buffer
	_ = binary.Write(&b, binary.NativeEndian, unix.RtMsg{
		Family: rt.Family, Dst_len: rt.Dst_len, Table: rt.Table, Protocol: unix.RTPROT_STATIC, Type: unix.RTN_PROHIBIT,
	})
	b.Write(binary.NativeEndian.AppendUint32(rtAttr(unix.RTA_PRIORITY, 4), math.MaxUint32))
	for _, a := range attrs {
		if a.Attr.Type == unix.RTA_DST || a.Attr.Type == unix.RTA_TABLE {
			b.Write(append(rtAttr(a.Attr.Type, len(a.Value)), a.Value...))
		}
	}
	return b.Bytes(), nil
}

// routesOverIPv6 lists the routes of every table that leavesOverIPv6 reports.
func routesOverIPv6() ([]syscall.NetlinkMessage, error) {
	lo, err := net.InterfaceByName("lo")
	if err != nil {
		return nil, fmt.Errorf("loopback interface: %w", err)
	}
	dump, err := syscall.NetlinkRIB(unix.RTM_GETROUTE, unix.AF_INET6)
	if err != nil {
		return nil, fmt.Errorf("list IPv6 routes: %w", err)
	}
	msgs, err := syscall.ParseNetlinkMessage(dump)
	if err != nil {
		return nil, fmt.Errorf("parse IPv6 routes: %w", err)
	}
	var routes []syscall.NetlinkMessage
	for _, m := range msgs {
		if leavesOverIPv6(m, lo.Index) {
			routes = append(routes, m)
		}
	}
	return routes, nil
}

// leavesOverIPv6 reports whether m is an IPv6 route to other hosts over an
// interface other than lo.
func leavesOverIPv6(m syscall.NetlinkMessage, lo int) bool {
	var rt unix.RtMsg
	if m.Header.Type != unix.RTM_NEWROUTE || binary.Read(bytes.NewReader(m.Data), binary.NativeEndian, &rt) != nil {
		return false
	}
	// Without IPv6 the kernel answers the dump with the routes of other families.
	if rt.Family != unix.AF_INET6 || rt.Flags&unix.RTM_F_CLONED != 0 {
		return false
	}
	if rt.Type != unix.RTN_UNICAST && rt.Type != unix.RTN_MULTICAST {
		return false
	}
	attrs, err := syscall.ParseNetlinkRouteAttr(&m)
	if err != nil {
		return true
	}
	for _, a := range attrs {
		if a.Attr.Type == unix.RTA_OIF && len(a.Value) == 4 {
			return int(binary.NativeEndian.Uint32(a.Value)) != lo
		}
	}
	return true
}

// netlinkRequest sends a routing request with body and returns the error the
// kernel answers.
func netlinkRequest(kind, flags uint16, body []byte) error {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.NETLINK_ROUTE)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var req bytes.Buffer
	_ = binary.Write(&req, binary.NativeEndian, unix.NlMsghdr{
		Len: uint32(unix.SizeofNlMsghdr + len(body)), Type: kind, Flags: flags | unix.NLM_F_REQUEST | unix.NLM_F_ACK, Seq: 1,
	})
	req.Write(body)
	if err := unix.Sendto(fd, req.Bytes(), 0, &unix.SockaddrNetlink{Family: unix.AF_NETLINK}); err != nil {
		return err
	}
	buf := make([]byte, 8192)
	n, _, err := unix.Recvfrom(fd, buf, 0)
	if err != nil {
		return err
	}
	msgs, err := syscall.ParseNetlinkMessage(buf[:n])
	if err != nil {
		return err
	}
	if len(msgs) == 0 || msgs[0].Header.Type != unix.NLMSG_ERROR || len(msgs[0].Data) < 4 {
		return errors.New("unexpected netlink answer")
	}
	// The answer starts with the negative errno, 0 for success.
	if errno := -int32(binary.NativeEndian.Uint32(msgs[0].Data)); errno != 0 {
		return unix.Errno(errno)
	}
	return nil
}
