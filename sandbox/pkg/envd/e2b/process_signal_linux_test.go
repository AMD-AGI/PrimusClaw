// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package e2b

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// groupStarter starts the command as its own process group leader, as the job shim does.
func groupStarter(argv []string, _ string, _ map[string]string, _ bool) (Command, error) {
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return Command{}, err
	}
	exit := make(chan int, 1)
	go func() {
		_ = cmd.Wait()
		exit <- 0
	}()
	return Command{
		PID:    cmd.Process.Pid,
		Stdout: io.NopCloser(strings.NewReader("")),
		Stderr: io.NopCloser(strings.NewReader("")),
		Exit:   exit,
		Stop:   func() { _ = cmd.Process.Kill() },
	}, nil
}

// processGone reports whether the pid no longer exists or is a zombie.
func processGone(pid int) bool {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return true
	}
	s := string(data)
	idx := strings.LastIndex(s, ")")
	if idx < 0 || idx+2 >= len(s) {
		return false
	}
	return s[idx+2] == 'Z'
}

func waitPIDFile(t *testing.T, path string) int {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if data, err := os.ReadFile(path); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil {
				return pid
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("child pid file was not written")
	return 0
}

func TestSignalKillsCommandProcessGroup(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	procs := newProcesses(groupStarter)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "sleep 307 & echo $! > " + pidFile + "; wait; echo never"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	child := waitPIDFile(t, pidFile)
	t.Cleanup(func() {
		_ = syscall.Kill(child, syscall.SIGKILL)
		_ = syscall.Kill(-p.pid, syscall.SIGKILL)
	})

	if err := procs.signal(selector{PID: uint32(p.pid), Has: true}, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if processGone(p.pid) && processGone(child) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("descendant %d of the killed command is still running", child)
}

// waitDone blocks until the process entry is marked exited.
func waitDone(t *testing.T, p *proc) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if p.done() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("process did not finish")
}

func TestSignalReachesBackgroundAfterLeaderExit(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "bg.pid")
	procs := newProcesses(groupStarter)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "sleep 309 & echo $! > " + pidFile},
	}})
	if err != nil {
		t.Fatal(err)
	}
	child := waitPIDFile(t, pidFile)
	t.Cleanup(func() {
		_ = syscall.Kill(child, syscall.SIGKILL)
		_ = syscall.Kill(-p.pid, syscall.SIGKILL)
	})
	waitDone(t, p)

	if err := procs.signal(selector{PID: uint32(p.pid), Has: true}, syscall.SIGKILL); err != nil {
		t.Fatalf("signal after leader exit: %v", err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if processGone(child) {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("background child %d survived the group kill", child)
}

func TestSignalAfterExitWithEmptyGroupFails(t *testing.T) {
	procs := newProcesses(groupStarter)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "true"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	waitDone(t, p)

	if err := procs.signal(selector{PID: uint32(p.pid), Has: true}, syscall.SIGKILL); err == nil {
		t.Fatal("signal to a finished command with no live group must report not_found")
	}
}

func TestSignalKeepsDetachedSession(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "detached.pid")
	procs := newProcesses(groupStarter)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "setsid sleep 308 & echo $! > " + pidFile + "; wait"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	detached := waitPIDFile(t, pidFile)
	t.Cleanup(func() {
		_ = syscall.Kill(detached, syscall.SIGKILL)
		_ = syscall.Kill(-p.pid, syscall.SIGKILL)
	})

	if err := procs.signal(selector{PID: uint32(p.pid), Has: true}, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if processGone(detached) {
		t.Fatal("a descendant that left the command's session must survive the signal")
	}
}
