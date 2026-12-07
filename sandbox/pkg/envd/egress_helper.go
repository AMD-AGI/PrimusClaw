// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"sigs.k8s.io/agent-sandbox/pkg/envd/egress"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/policy"
)

const (
	egressLaunchArg     = "--egress-launch"
	egressHelperArg     = "--egress-helper"
	egressHelperPIDEnv  = "AGENT_SANDBOX_EGRESS_HELPER_PID"
	egressHelperTimeout = 30 * time.Second
	egressReadyTimeout  = 15 * time.Second
)

// Launcher steps, replaced in tests.
var (
	spawnHelper = spawnEgressHelper
	dropNetCaps = egress.DropNetCapabilitiesForExec
	execProgram = syscall.Exec
	exitProcess = os.Exit
)

// egressSocketName is the abstract socket the helper of process pid listens on.
func egressSocketName(pid int) string {
	return "@agent-sandbox-egress-" + strconv.Itoa(pid)
}

// MaybeRunEgressLauncher runs the launcher when this process was started as
// "envd --egress-launch -- program args...". It does not return.
func MaybeRunEgressLauncher() bool {
	if len(os.Args) < 2 || os.Args[1] != egressLaunchArg {
		return false
	}
	runEgressLauncher(os.Args[2:])
	return true
}

// runEgressLauncher starts the egress helper, drops CAP_NET_ADMIN and
// CAP_NET_RAW for good, and executes args in this process, so the program and
// every descendant run without them. A failed drop exits without executing.
func runEgressLauncher(args []string) {
	if len(args) > 0 && args[0] == "--" {
		args = args[1:]
	}
	if len(args) == 0 {
		log.Error("egress launcher: no program to run")
		exitProcess(2)
		return
	}
	env := os.Environ()
	if pid, err := spawnHelper(); err != nil {
		log.Warn("egress launcher: helper unavailable; egress control is off", "error", err)
	} else {
		env = append(env, egressHelperPIDEnv+"="+strconv.Itoa(pid))
	}
	runtime.LockOSThread()
	if err := dropNetCaps(); err != nil {
		log.Error("egress launcher: failed to drop network capabilities", "error", err)
		exitProcess(1)
		return
	}
	path, err := exec.LookPath(args[0])
	if err == nil {
		err = execProgram(path, args, env)
	}
	log.Error("egress launcher: exec failed", "program", args[0], "error", err)
	exitProcess(1)
}

// spawnEgressHelper starts the helper for this process and waits until it
// listens. It returns the helper pid.
func spawnEgressHelper() (int, error) {
	self, err := os.Executable()
	if err != nil {
		return 0, err
	}
	readyR, readyW, err := os.Pipe()
	if err != nil {
		return 0, err
	}
	defer readyR.Close()
	cmd := exec.Command(self, egressHelperArg, strconv.Itoa(os.Getpid()))
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	cmd.ExtraFiles = []*os.File{readyW}
	err = cmd.Start()
	_ = readyW.Close()
	if err != nil {
		return 0, err
	}
	_ = readyR.SetReadDeadline(time.Now().Add(egressReadyTimeout))
	line, err := bufio.NewReader(readyR).ReadString('\n')
	if line = strings.TrimSpace(line); line != "ok" {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
		return 0, fmt.Errorf("helper not ready: %q %v", line, err)
	}
	return cmd.Process.Pid, nil
}

// MaybeRunEgressHelper runs the helper when this process was spawned as one,
// then returns true so the caller does not start the HTTP server.
func MaybeRunEgressHelper() bool {
	if len(os.Args) < 3 || os.Args[1] != egressHelperArg {
		return false
	}
	parentPID, err := strconv.Atoi(os.Args[2])
	if err != nil {
		os.Exit(2)
	}
	if err := runEgressHelper(parentPID, os.NewFile(3, "egress-ready")); err != nil {
		log.Error("egress helper exited", "error", err)
		os.Exit(1)
	}
	return true
}

// runEgressHelper listens for its parent, starts the transparent proxy, reports
// ready, then serves the parent's rule commands until the parent goes away.
// Installed rules stay in place when it exits.
func runEgressHelper(parentPID int, ready *os.File) error {
	fail := func(err error) error {
		_, _ = fmt.Fprintf(ready, "error: %s\n", strings.ReplaceAll(err.Error(), "\n", " "))
		_ = ready.Close()
		return err
	}
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: egressSocketName(parentPID), Net: "unix"})
	if err != nil {
		return fail(err)
	}
	defer ln.Close()
	if err := egress.ProbeEgressControl(); err != nil {
		return fail(err)
	}
	engine := policy.New(defaultEgressConfig())
	proxyCfg := egress.DefaultProxyConfig()
	proxyCfg.Mark = egress.ProxyMark
	if extra := os.Getenv("EGRESS_EXTRA_BLOCKED_CIDRS"); extra != "" {
		proxyCfg.ExtraBlockCIDRs = strings.Split(extra, ",")
	}
	proxy, err := egress.NewTransparentProxy(proxyCfg, egress.NewPolicyEngineAdapter(engine))
	if err != nil {
		return fail(err)
	}
	go func() {
		if err := proxy.Run(context.Background()); err != nil {
			log.Error("egress helper: proxy exited", "error", err)
		}
	}()
	_, _ = fmt.Fprintln(ready, "ok")
	_ = ready.Close()

	conn, err := acceptFrom(ln, parentPID, func() bool { return os.Getppid() == parentPID })
	if err != nil {
		return err
	}
	_ = ln.Close()
	return serveEgressCommands(conn, &engineRules{engine: engine})
}

// acceptFrom returns the first connection whose peer is process pid and
// closes every other. It fails once alive reports false.
func acceptFrom(ln *net.UnixListener, pid int, alive func() bool) (*net.UnixConn, error) {
	for {
		if !alive() {
			return nil, errors.New("parent process exited")
		}
		_ = ln.SetDeadline(time.Now().Add(2 * time.Second))
		conn, err := ln.AcceptUnix()
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				continue
			}
			return nil, err
		}
		if got, err := peerPID(conn); err == nil && got == pid {
			return conn, nil
		}
		_ = conn.Close()
	}
}

// peerPID returns the pid of the process at the other end of conn.
func peerPID(conn *net.UnixConn) (int, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0, err
	}
	var cred *syscall.Ucred
	var serr error
	if err := raw.Control(func(fd uintptr) {
		cred, serr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return 0, err
	}
	if serr != nil {
		return 0, serr
	}
	return int(cred.Pid), nil
}

// parentPIDOf returns the parent pid of process pid.
func parentPIDOf(pid int) (int, error) {
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0, err
	}
	// The command name in field 2 may contain spaces; fields after it do not.
	rest := string(raw)
	i := strings.LastIndexByte(rest, ')')
	if i < 0 {
		return 0, fmt.Errorf("malformed stat for pid %d", pid)
	}
	fields := strings.Fields(rest[i+1:])
	if len(fields) < 2 {
		return 0, fmt.Errorf("malformed stat for pid %d", pid)
	}
	return strconv.Atoi(fields[1])
}

// egressCommand is one request from envd to the helper.
type egressCommand struct {
	Op    string   `json:"op"`
	Hosts []string `json:"hosts,omitempty"`
}

// egressReply answers one egressCommand; Error is empty on success.
type egressReply struct {
	Error string `json:"error"`
}

// engineRules applies commands to the helper's policy engine and iptables.
type engineRules struct {
	engine *policy.Engine
}

// Restrict points the proxy at hosts, then installs the restrict rules.
func (r *engineRules) Restrict(hosts []string) error {
	r.engine.UpdateConfig(&policy.PolicyConfig{
		RuntimePolicy: policy.PresetLLMOnly, Mode: "enforce", AllowedEgressHosts: hosts,
	})
	return egress.RestrictEgress()
}

// Open removes the restrict rules, then resets the proxy policy.
func (r *engineRules) Open() error {
	if err := egress.OpenEgress(); err != nil {
		return err
	}
	r.engine.UpdateConfig(defaultEgressConfig())
	return nil
}

// serveEgressCommands executes one command per line until conn closes.
func serveEgressCommands(conn net.Conn, rules egressCommander) error {
	defer conn.Close()
	scanner := bufio.NewScanner(conn)
	enc := json.NewEncoder(conn)
	for scanner.Scan() {
		var cmd egressCommand
		var err error
		if err = json.Unmarshal(scanner.Bytes(), &cmd); err == nil {
			switch cmd.Op {
			case egressOpRestrict:
				err = rules.Restrict(cmd.Hosts)
			case egressOpOpen:
				err = rules.Open()
			default:
				err = fmt.Errorf("unknown operation %q", cmd.Op)
			}
		}
		reply := egressReply{}
		if err != nil {
			reply.Error = err.Error()
		}
		if err := enc.Encode(reply); err != nil {
			return err
		}
	}
	return scanner.Err()
}

// egressHelper is envd's connection to the helper its launcher started.
type egressHelper struct {
	mu     sync.Mutex
	conn   *net.UnixConn
	reader *bufio.Reader
	broken bool
}

// dialEgressHelper connects to the helper of process parentPID and requires
// the peer to be process helperPID.
func dialEgressHelper(parentPID, helperPID int) (*egressHelper, error) {
	conn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: egressSocketName(parentPID), Net: "unix"})
	if err != nil {
		return nil, err
	}
	if got, err := peerPID(conn); err != nil || got != helperPID {
		_ = conn.Close()
		return nil, fmt.Errorf("egress helper peer is pid %d, want %d: %v", got, helperPID, err)
	}
	return &egressHelper{conn: conn, reader: bufio.NewReader(conn)}, nil
}

// Restrict asks the helper to allow only hosts.
func (h *egressHelper) Restrict(hosts []string) error {
	return h.do(egressCommand{Op: egressOpRestrict, Hosts: hosts})
}

// Open asks the helper to remove the restriction.
func (h *egressHelper) Open() error {
	return h.do(egressCommand{Op: egressOpOpen})
}

// do sends cmd and waits for its reply. A failed exchange breaks the
// connection and every later command fails.
func (h *egressHelper) do(cmd egressCommand) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.broken {
		return errors.New("egress helper is not connected")
	}
	_ = h.conn.SetDeadline(time.Now().Add(egressHelperTimeout))
	line, err := json.Marshal(cmd)
	if err == nil {
		_, err = h.conn.Write(append(line, '\n'))
	}
	var reply egressReply
	if err == nil {
		var raw []byte
		if raw, err = h.reader.ReadBytes('\n'); err == nil {
			err = json.Unmarshal(raw, &reply)
		}
	}
	if err != nil {
		h.broken = true
		_ = h.conn.Close()
		return fmt.Errorf("egress helper: %w", err)
	}
	if reply.Error != "" {
		return fmt.Errorf("egress helper %s: %s", cmd.Op, reply.Error)
	}
	return nil
}
