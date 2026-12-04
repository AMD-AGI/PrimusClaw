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

// The tests in this file make the test process a child subreaper, which is
// process-wide state, so none of them run in parallel.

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
	return startGroup(argv)
}

// startGroup starts argv in a new process group with pidfds for the command
// and for this test process, which supervises it.
func startGroup(argv []string) (Command, error) {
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
	leaderFD, err := OpenPidfd(cmd.Process.Pid)
	if err != nil {
		return Command{}, err
	}
	supervisorFD, err := OpenPidfd(os.Getpid())
	if err != nil {
		return Command{}, err
	}
	exit := make(chan int, 1)
	go func() {
		_ = cmd.Wait()
		exit <- 0
	}()
	return Command{
		PID:          cmd.Process.Pid,
		Stdout:       outR,
		Stderr:       errR,
		Exit:         exit,
		Stop:         func() { _ = cmd.Process.Kill() },
		LeaderFD:     leaderFD,
		Supervisor:   os.Getpid(),
		SupervisorFD: supervisorFD,
	}, nil
}

// reapedPidfd returns a pidfd whose process has already been reaped.
func reapedPidfd(t *testing.T) *os.File {
	t.Helper()
	cmd := exec.Command("true")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	fd, err := OpenPidfd(cmd.Process.Pid)
	if err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	t.Cleanup(func() { _ = fd.Close() })
	return fd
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

func leaderGone(p *proc) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.leaderGone
}

func kill(t *testing.T, p *proc) error {
	t.Helper()
	return newSignalTarget(p).signal(selector{PID: uint32(p.pid), Has: true}, syscall.SIGKILL)
}

// newSignalTarget wraps p in a table so signal resolves it by pid.
func newSignalTarget(p *proc) *processes {
	s := newProcesses(nil)
	s.byPID[p.pid] = p
	return s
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

	if err := kill(t, p); err != nil {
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

	if err := kill(t, p); err != nil {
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

	if err := kill(t, p); err != nil {
		t.Fatalf("signal after leader exit: %v", err)
	}
	waitGone(t, child, "background child to exit")
}

// The primary has been reaped but its entry is not finished, because a
// background child keeps writing and holds the output wait open.
func TestSignalInExitWindowReachesBackground(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "window.pid")
	procs := groupProcesses(t)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "(while :; do echo x; sleep 0.05; done) & echo $! > " + pidFile},
	}})
	if err != nil {
		t.Fatal(err)
	}
	child := waitPIDFile(t, pidFile)
	t.Cleanup(func() { _ = syscall.Kill(-p.pid, syscall.SIGKILL) })
	waitFor(t, "primary exit to be read", func() bool { return leaderGone(p) })
	if p.done() {
		t.Fatal("entry finished while its output was still being written")
	}

	if err := kill(t, p); err != nil {
		t.Fatalf("signal in exit window: %v", err)
	}
	waitGone(t, child, "background child to exit")
}

// lostStatusStarter reports an exit status at once while the command keeps
// running, as happens when the supervisor dies before relaying the real one.
// The supervisor is gone, so only the command's own pidfd identifies it.
func lostStatusStarter(argv []string, _ string, _ map[string]string, _ bool) (Command, error) {
	cmd, err := startGroup(argv)
	if err != nil {
		return Command{}, err
	}
	lost := make(chan int, 1)
	lost <- 1
	cmd.Exit = lost
	_ = cmd.SupervisorFD.Close()
	cmd.Supervisor = 0
	cmd.SupervisorFD = nil
	return cmd, nil
}

func TestSignalReachesLiveLeaderAfterExitStatusLost(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "lost.pid")
	enableSubreaper(t)
	procs := newProcesses(lostStatusStarter)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "sleep 312 & echo $! > " + pidFile + "; wait"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	child := waitPIDFile(t, pidFile)
	t.Cleanup(func() {
		_ = syscall.Kill(child, syscall.SIGKILL)
		_ = syscall.Kill(-p.pid, syscall.SIGKILL)
	})
	waitFor(t, "lost exit status to be read", func() bool { return leaderGone(p) })
	if processGone(p.pid) {
		t.Fatal("the command must still be running")
	}

	if err := kill(t, p); err != nil {
		t.Fatalf("signal to a live command after its exit status was lost: %v", err)
	}
	waitGone(t, p.pid, "command leader to exit")
	waitGone(t, child, "descendant of the killed command to exit")
}

// unreportedExitStarter has no pidfd for the command and never reports its
// exit, so the primary is reaped while the entry still looks live.
func unreportedExitStarter(argv []string, _ string, _ map[string]string, _ bool) (Command, error) {
	cmd, err := startGroup(argv)
	if err != nil {
		return Command{}, err
	}
	_ = cmd.LeaderFD.Close()
	cmd.LeaderFD = nil
	cmd.Exit = make(chan int)
	return cmd, nil
}

func TestSignalWithoutLeaderHandleSkipsReapedPrimary(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "unreported.pid")
	enableSubreaper(t)
	procs := newProcesses(unreportedExitStarter)
	p, err := procs.startOne(startRequest{Process: processConfig{
		Cmd:  "bash",
		Args: []string{"-c", "sleep 313 & echo $! > " + pidFile},
	}})
	if err != nil {
		t.Fatal(err)
	}
	child := waitPIDFile(t, pidFile)
	t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })
	waitFor(t, "primary to be reaped", func() bool {
		_, err := os.Stat(fmt.Sprintf("/proc/%d", p.pid))
		return os.IsNotExist(err)
	})
	if leaderGone(p) || p.done() {
		t.Fatal("the entry must not know that the primary exited")
	}

	if err := kill(t, p); err != nil {
		t.Fatalf("signal after an unreported exit: %v", err)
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

	if err := kill(t, p); err == nil {
		t.Fatal("signal to a finished command with no live group must report not_found")
	}
}

// Once the supervisor is reaped its pid may name another process, so parent
// links can no longer vouch for the group.
func TestSignalRejectedAfterSupervisorReaped(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "reaped.pid")
	enableSubreaper(t)
	dead := reapedPidfd(t)
	procs := newProcesses(func(argv []string, _ string, _ map[string]string, _ bool) (Command, error) {
		cmd, err := startGroup(argv)
		if err != nil {
			return Command{}, err
		}
		_ = cmd.SupervisorFD.Close()
		cmd.SupervisorFD = dead
		return cmd, nil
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

	if err := kill(t, p); err == nil {
		t.Fatal("signal must be refused once the supervisor has been reaped")
	}
	time.Sleep(300 * time.Millisecond)
	if processGone(child) {
		t.Fatal("a reaped supervisor must not lead to a group kill")
	}
}

func TestOpenChildPidfdRequiresParent(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
	})
	self, err := OpenPidfd(os.Getpid())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = self.Close() })

	if fd := OpenChildPidfd(cmd.Process.Pid, os.Getpid(), self); fd == nil {
		t.Fatal("a direct child must get a pidfd")
	} else {
		_ = fd.Close()
	}
	if fd := OpenChildPidfd(cmd.Process.Pid, os.Getppid(), self); fd != nil {
		_ = fd.Close()
		t.Fatal("a process whose parent differs must not get a pidfd")
	}
	if fd := OpenChildPidfd(cmd.Process.Pid, os.Getpid(), reapedPidfd(t)); fd != nil {
		_ = fd.Close()
		t.Fatal("a reaped parent handle must not vouch for a child")
	}
}
