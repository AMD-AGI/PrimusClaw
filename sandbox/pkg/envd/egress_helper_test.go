// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"errors"
	"net"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

// launcherRun records what runEgressLauncher did with its replaced steps.
type launcherRun struct {
	steps []string
	argv  []string
	env   []string
	code  int
}

// runLauncher runs the launcher with fake steps; helperErr and dropErr are
// what spawning the helper and dropping capabilities return.
func runLauncher(t *testing.T, args []string, helperErr, dropErr error) *launcherRun {
	t.Helper()
	run := &launcherRun{code: -1}
	saved := []any{spawnHelper, dropNetCaps, execProgram, exitProcess}
	t.Cleanup(func() {
		spawnHelper = saved[0].(func() (int, error))
		dropNetCaps = saved[1].(func() error)
		execProgram = saved[2].(func(string, []string, []string) error)
		exitProcess = saved[3].(func(int))
	})
	spawnHelper = func() (int, error) {
		run.steps = append(run.steps, "spawn")
		return 4242, helperErr
	}
	dropNetCaps = func() error {
		run.steps = append(run.steps, "drop")
		return dropErr
	}
	execProgram = func(_ string, argv, env []string) error {
		run.steps = append(run.steps, "exec")
		run.argv, run.env = argv, env
		return nil
	}
	exitProcess = func(code int) { run.code = code }
	runEgressLauncher(args)
	return run
}

// TestEgressLauncherDropsCapsWithoutHelper checks the program never runs with
// the network capabilities, even when the helper cannot start.
func TestEgressLauncherDropsCapsWithoutHelper(t *testing.T) {
	run := runLauncher(t, []string{"--", "/bin/true", "x"}, errors.New("no iptables"), nil)
	if !reflect.DeepEqual(run.steps, []string{"spawn", "drop", "exec"}) {
		t.Fatalf("steps=%v", run.steps)
	}
	if !reflect.DeepEqual(run.argv, []string{"/bin/true", "x"}) {
		t.Fatalf("argv=%v", run.argv)
	}
	if slices.ContainsFunc(run.env, func(e string) bool { return strings.HasPrefix(e, egressHelperPIDEnv+"=") }) {
		t.Fatal("helper pid passed without a helper")
	}
}

// TestEgressLauncherFailsClosed checks a failed drop exits without running
// the program.
func TestEgressLauncherFailsClosed(t *testing.T) {
	run := runLauncher(t, []string{"/bin/true"}, nil, errors.New("capset denied"))
	if !reflect.DeepEqual(run.steps, []string{"spawn", "drop"}) || run.code != 1 {
		t.Fatalf("steps=%v code=%d", run.steps, run.code)
	}
	if run := runLauncher(t, []string{"--"}, nil, nil); len(run.steps) != 0 || run.code != 2 {
		t.Fatalf("empty program: steps=%v code=%d", run.steps, run.code)
	}
}

// TestEgressLauncherPassesHelperPID checks the program learns the helper pid.
func TestEgressLauncherPassesHelperPID(t *testing.T) {
	run := runLauncher(t, []string{"/bin/true"}, nil, nil)
	if !slices.Contains(run.env, egressHelperPIDEnv+"=4242") {
		t.Fatalf("env lacks helper pid")
	}
}

// listenHelper listens on the helper socket keyed by a test-unique number.
func listenHelper(t *testing.T) (*net.UnixListener, int) {
	t.Helper()
	key := 1<<22 + os.Getpid()%1000*1000 + int(time.Now().UnixNano()%1000)
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: egressSocketName(key), Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return ln, key
}

// TestAcceptFromOnlyParent checks the helper rejects a peer that is not its
// parent and stops waiting once the parent is gone.
func TestAcceptFromOnlyParent(t *testing.T) {
	ln, key := listenHelper(t)
	addr := &net.UnixAddr{Name: egressSocketName(key), Net: "unix"}
	stranger, err := net.DialUnix("unix", nil, addr)
	if err != nil {
		t.Fatal(err)
	}
	defer stranger.Close()
	checks := 0
	if _, err := acceptFrom(ln, 1, func() bool { checks++; return checks < 2 }); err == nil {
		t.Fatal("accepted a peer that is not the parent")
	}
	if _, err := stranger.Read(make([]byte, 1)); err == nil {
		t.Fatal("rejected connection left open")
	}

	parent, err := net.DialUnix("unix", nil, addr)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()
	conn, err := acceptFrom(ln, os.Getpid(), func() bool { return true })
	if err != nil {
		t.Fatal(err)
	}
	_ = conn.Close()
}

// TestEgressHelperClient checks envd verifies the helper pid, relays commands
// and their errors, and stops using a connection that broke.
func TestEgressHelperClient(t *testing.T) {
	ln, key := listenHelper(t)
	rules := &fakeCommander{}
	served := make(chan error, 1)
	go func() {
		// The first connection is the dial that rejects the helper pid.
		conn, err := acceptFrom(ln, os.Getpid(), func() bool { return true })
		if err == nil {
			_ = conn.Close()
			conn, err = acceptFrom(ln, os.Getpid(), func() bool { return true })
		}
		if err == nil {
			err = serveEgressCommands(conn, rules)
		}
		served <- err
	}()

	if _, err := dialEgressHelper(key, os.Getpid()+1); err == nil {
		t.Fatal("accepted a helper with the wrong pid")
	}
	h, err := dialEgressHelper(key, os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	if err := h.Restrict([]string{"llm.example.com"}); err != nil {
		t.Fatal(err)
	}
	rules.fail = errors.New("xtables lock")
	if err := h.Open(); err == nil || !strings.Contains(err.Error(), "xtables lock") {
		t.Fatalf("err=%v", err)
	}
	if !reflect.DeepEqual(rules.ops, []string{egressOpRestrict, egressOpOpen}) || !reflect.DeepEqual(rules.hosts, []string{"llm.example.com"}) {
		t.Fatalf("ops=%v hosts=%v", rules.ops, rules.hosts)
	}

	_ = ln.Close()
	_ = h.conn.CloseWrite()
	if err := <-served; err != nil {
		t.Fatal(err)
	}
	if err := h.Open(); err == nil {
		t.Fatal("command succeeded after the helper closed")
	}
	if err := h.Open(); err == nil || !h.broken {
		t.Fatalf("connection not marked broken: %v", err)
	}
}

// TestParentPIDOf checks the parent pid is read from /proc.
func TestParentPIDOf(t *testing.T) {
	got, err := parentPIDOf(os.Getpid())
	if err != nil || got != os.Getppid() {
		t.Fatalf("got %d %v, want %d", got, err, os.Getppid())
	}
	if _, err := parentPIDOf(1 << 30); err == nil {
		t.Fatal("no error for a missing pid")
	}
}
