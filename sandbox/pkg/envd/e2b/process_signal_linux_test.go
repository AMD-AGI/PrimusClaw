// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package e2b

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

const prSetChildSubreaper = 36

// enableSubreaper makes this test process adopt orphans, as the job shim does.
func enableSubreaper(t *testing.T) {
	t.Helper()
	if _, _, errno := syscall.Syscall6(syscall.SYS_PRCTL, prSetChildSubreaper, 1, 0, 0, 0, 0); errno != 0 {
		t.Fatalf("enable subreaper: %v", errno)
	}
	t.Cleanup(func() {
		_, _, _ = syscall.Syscall6(syscall.SYS_PRCTL, prSetChildSubreaper, 0, 0, 0, 0, 0)
	})
}

// groupProcesses returns a process table whose commands lead their own group,
// with this test process acting as their supervisor.
func groupProcesses(t *testing.T) *processes {
	t.Helper()
	enableSubreaper(t)
	return newProcesses(groupStarter)
}

// groupStarter starts the command as its own process group leader, as the job shim does.
func groupStarter(argv []string, _ string, _ map[string]string, _ bool) (Command, error) {
	return startGroup(argv, nil)
}

// startGroup starts argv in a new process group and returns it as a Command.
// The caller's supervisor is this test process.
func startGroup(argv []string, reaped <-chan struct{}) (Command, error) {
	outR, outW, err := os.Pipe()
	if err != nil {
		return Command{}, err
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		return Command{}, err
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Stdout = outW
	cmd.Stderr = errW
	if err := cmd.Start(); err != nil {
		return Command{}, err
	}
	// The write ends belong to the command now. Background children keep them open.
	_ = outW.Close()
	_ = errW.Close()
	exit := make(chan int, 1)
	go func() {
		_ = cmd.Wait()
		exit <- 0
	}()
	return Command{
		PID:        cmd.Process.Pid,
		Stdout:     outR,
		Stderr:     errR,
		Exit:       exit,
		Stop:       func() { _ = cmd.Process.Kill() },
		Supervisor: os.Getpid(),
		Reaped:     reaped,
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

// waitFor polls cond until it holds or the deadline passes.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func waitGone(t *testing.T, pid int, what string) {
	t.Helper()
	waitFor(t, what, func() bool { return processGone(pid) })
}

func TestSignalKillsCommandProcessGroup(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	procs := groupProcesses(t)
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
	waitGone(t, p.pid, "command leader to exit")
	waitGone(t, child, "descendant of the killed command to exit")
}

func TestSignalKeepsDetachedSession(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "detached.pid")
	procs := groupProcesses(t)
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

// Background child left running after the primary exits, and the entry has been marked finished.
func TestSignalReachesBackgroundAfterLeaderExit(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "bg.pid")
	procs := groupProcesses(t)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "sleep 309 & echo $! > " + pidFile},
	}})
	if err != nil {
		t.Fatal(err)
	}
	child := waitPIDFile(t, pidFile)
	t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })
	waitFor(t, "command entry to finish", p.done)

	if err := procs.signal(selector{PID: uint32(p.pid), Has: true}, syscall.SIGKILL); err != nil {
		t.Fatalf("signal after leader exit: %v", err)
	}
	waitGone(t, child, "background child to exit")
}

// The primary has been reaped but its entry is not finished yet, which is the
// window in which the output pipe is still being drained.
func TestSignalInExitWindowReachesBackground(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "window.pid")
	procs := groupProcesses(t)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "sleep 310 & echo $! > " + pidFile},
	}})
	if err != nil {
		t.Fatal(err)
	}
	child := waitPIDFile(t, pidFile)
	t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })
	waitFor(t, "primary exit to be read", func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.leaderGone
	})
	if p.done() {
		t.Skip("entry finished before the window could be observed")
	}

	if err := procs.signal(selector{PID: uint32(p.pid), Has: true}, syscall.SIGKILL); err != nil {
		t.Fatalf("signal in exit window: %v", err)
	}
	waitGone(t, child, "background child to exit")
}

func TestSignalAfterExitWithEmptyGroupFails(t *testing.T) {
	procs := groupProcesses(t)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "true"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, "command entry to finish", p.done)

	if err := procs.signal(selector{PID: uint32(p.pid), Has: true}, syscall.SIGKILL); err == nil {
		t.Fatal("signal to a finished command with no live group must report not_found")
	}
}

// Once the supervisor is reaped the tree is empty and the pid is no longer trusted.
func TestSignalRejectedAfterSupervisorReaped(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "reaped.pid")
	enableSubreaper(t)
	reaped := make(chan struct{})
	close(reaped)
	procs := newProcesses(func(argv []string, _ string, _ map[string]string, _ bool) (Command, error) {
		return startGroup(argv, reaped)
	})
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "sleep 311 & echo $! > " + pidFile},
	}})
	if err != nil {
		t.Fatal(err)
	}
	child := waitPIDFile(t, pidFile)
	t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })
	waitFor(t, "command entry to finish", p.done)

	if err := procs.signal(selector{PID: uint32(p.pid), Has: true}, syscall.SIGKILL); err == nil {
		t.Fatal("signal must be refused once the supervisor has been reaped")
	}
	time.Sleep(300 * time.Millisecond)
	if processGone(child) {
		t.Fatal("a reaped supervisor must not lead to a group kill")
	}
}
