// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package egress

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"syscall"

	"golang.org/x/sys/unix"
)

// removeIPv6Routes removes the IPv6 routes of this network namespace to other
// hosts, so that no packet leaves it over IPv6. ::1 and the sandbox's own
// addresses stay reachable. It fails when a route is left.
func removeIPv6Routes() error {
	lo, err := net.InterfaceByName("lo")
	if err != nil {
		return fmt.Errorf("loopback interface: %w", err)
	}
	// The second pass finds nothing, unless a route was added meanwhile.
	for range 3 {
		routes, err := routesOverIPv6(lo.Index)
		if err != nil || len(routes) == 0 {
			return err
		}
		for _, route := range routes {
			if err := deleteRoute(route.Data); err != nil {
				return fmt.Errorf("remove IPv6 route: %w", err)
			}
		}
	}
	return errors.New("IPv6 routes are added again")
}

// routesOverIPv6 lists the routes of every table that leavesOverIPv6 reports.
func routesOverIPv6(lo int) ([]syscall.NetlinkMessage, error) {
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
		if leavesOverIPv6(m, lo) {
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

// deleteRoute removes the route that a dump describes with route. A route that
// is gone already is no error.
func deleteRoute(route []byte) error {
	fd, err := unix.Socket(unix.AF_NETLINK, unix.SOCK_RAW|unix.SOCK_CLOEXEC, unix.NETLINK_ROUTE)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	var req bytes.Buffer
	if err := binary.Write(&req, binary.NativeEndian, unix.NlMsghdr{
		Len: uint32(unix.SizeofNlMsghdr + len(route)), Type: unix.RTM_DELROUTE, Flags: unix.NLM_F_REQUEST | unix.NLM_F_ACK, Seq: 1,
	}); err != nil {
		return err
	}
	req.Write(route)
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
	errno := unix.Errno(-int32(binary.NativeEndian.Uint32(msgs[0].Data)))
	if errno == 0 || errno == unix.ESRCH {
		return nil
	}
	return errno
}
