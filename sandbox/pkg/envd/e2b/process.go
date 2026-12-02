// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"io"
	"os"
	"sync"
	"syscall"
	"time"
)

const maxCapture = 8 << 20

// Command is a started user process. Stdin is nil when the process was started closed.
type Command struct {
	PID    int
	Stdout io.ReadCloser
	Stderr io.ReadCloser
	Stdin  io.WriteCloser
	Exit   <-chan int
	Stop   func()
	// LeaderFD is a pidfd for PID, or nil when none could be opened.
	LeaderFD *os.File
	// Supervisor is the pid of the process that owns the command's tree, or 0.
	Supervisor int
	// SupervisorFD is a pidfd for Supervisor, or nil when none could be opened.
	SupervisorFD *os.File
}

// closeHandles releases the command's pidfds.
func (c Command) closeHandles() {
	if c.LeaderFD != nil {
		_ = c.LeaderFD.Close()
	}
	if c.SupervisorFD != nil {
		_ = c.SupervisorFD.Close()
	}
}

// Starter launches a command. The process must keep running if the caller stops reading.
type Starter func(argv []string, dir string, env map[string]string, withStdin bool) (Command, error)

type chunk struct {
	start bool
	pid   uint32
	data  []byte
	err   bool
	end   bool
	code  int
	text  string
	keep  bool
}

type proc struct {
	pid    int
	tag    string
	cfg    processConfig
	cmd    Command
	mu     sync.Mutex
	cond   *sync.Cond
	chunks []chunk
	bytes  int
	trunc  bool
	exited bool
	// leaderGone is set once the primary's exit status is read, after it was reaped.
	leaderGone bool
	code       int
	last       time.Time
}

func newProc(pid int, tag string, cfg processConfig, cmd Command) *proc {
	p := &proc{pid: pid, tag: tag, cfg: cfg, cmd: cmd}
	p.cond = sync.NewCond(&p.mu)
	return p
}

func (p *proc) add(c chunk) {
	p.mu.Lock()
	if c.data != nil {
		// Output from a detached descendant after the end event is drained, not kept.
		if p.exited {
			p.mu.Unlock()
			return
		}
		p.last = time.Now()
		if p.bytes >= maxCapture {
			p.trunc = true
			p.mu.Unlock()
			return
		}
		p.bytes += len(c.data)
	}
	p.chunks = append(p.chunks, c)
	p.cond.Broadcast()
	p.mu.Unlock()
}

func (p *proc) finish(code int, text string) {
	p.mu.Lock()
	if p.trunc && text == "" {
		text = "output truncated"
	}
	p.exited = true
	p.code = code
	p.chunks = append(p.chunks, chunk{end: true, code: code, text: text})
	p.cond.Broadcast()
	p.mu.Unlock()
}

func (p *proc) broadcast() {
	p.mu.Lock()
	p.cond.Broadcast()
	p.mu.Unlock()
}

type processes struct {
	mu    sync.Mutex
	byPID map[int]*proc
	byTag map[string]*proc
	start Starter
}

func newProcesses(start Starter) *processes {
	return &processes{
		byPID: map[int]*proc{},
		byTag: map[string]*proc{},
		start: start,
	}
}

func (s *processes) startOne(req startRequest) (*proc, error) {
	if s.start == nil {
		return nil, rpcErr("unavailable", "process starter is not configured")
	}
	if req.PTY {
		return nil, rpcErr("unimplemented", "pty is not supported")
	}
	if req.Process.Cmd == "" {
		return nil, rpcErr("invalid_argument", "command is required")
	}
	// An omitted stdin field means the caller will not write. Opening a pipe
	// in that case holds the stream open after the process exits.
	withStdin := false
	if req.Stdin != nil {
		withStdin = *req.Stdin
	}
	argv := append([]string{req.Process.Cmd}, req.Process.Args...)
	cmd, err := s.start(argv, req.Process.Cwd, req.Process.Envs, withStdin)
	if err != nil {
		return nil, rpcErr("invalid_argument", err.Error())
	}
	p := newProc(cmd.PID, req.Tag, req.Process, cmd)
	s.mu.Lock()
	if req.Tag != "" {
		if old := s.byTag[req.Tag]; old != nil && !old.done() {
			s.mu.Unlock()
			if cmd.Stdout != nil {
				_ = cmd.Stdout.Close()
			}
			if cmd.Stderr != nil {
				_ = cmd.Stderr.Close()
			}
			if cmd.Stop != nil {
				cmd.Stop()
			}
			cmd.closeHandles()
			return nil, rpcErr("already_exists", "tag is in use")
		}
		s.byTag[req.Tag] = p
	}
	// A pid already in the table belongs to a reaped command whose number was reused.
	if old := s.byPID[cmd.PID]; old != nil {
		old.cmd.closeHandles()
	}
	s.byPID[cmd.PID] = p
	s.evictLocked()
	s.mu.Unlock()
	p.add(chunk{start: true, pid: uint32(cmd.PID)})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		copyPipe(p, cmd.Stdout, false)
		wg.Done()
	}()
	go func() {
		copyPipe(p, cmd.Stderr, true)
		wg.Done()
	}()
	go func() {
		code := 1
		if cmd.Exit != nil {
			code = <-cmd.Exit
			p.markLeaderGone()
		}
		closed := make(chan struct{})
		go func() {
			wg.Wait()
			close(closed)
		}()
		p.closeInput()
		p.awaitOutput(closed)
		p.finish(code, "")
	}()
	return p, nil
}

// Bounds on the output wait after the command exits. A descendant the command
// detached can hold the output pipes open for as long as it runs, so the
// stream ends without waiting for them to close.
const (
	OutputQuietPeriod    = 100 * time.Millisecond
	OutputFirstByteGrace = 500 * time.Millisecond
	OutputQuietCeiling   = 2 * time.Second
)

type outputClock struct {
	now   func() time.Time
	sleep func(time.Duration)
}

// WaitForOutput returns once drained closes, or once output written before the
// wait has had a quiet period. A write older than the wait counts from the
// start, so the quiet period is measured after the exit. Nothing written is
// bounded by OutputFirstByteGrace. The wait never exceeds OutputQuietCeiling.
func WaitForOutput(drained <-chan struct{}, lastWrite func() time.Time) {
	waitForOutput(drained, lastWrite, outputClock{})
}

func waitForOutput(drained <-chan struct{}, lastWrite func() time.Time, clock outputClock) {
	now := time.Now
	if clock.now != nil {
		now = clock.now
	}
	sleep := time.Sleep
	if clock.sleep != nil {
		sleep = clock.sleep
	}
	started := now()
	deadline := started.Add(OutputQuietCeiling)
	for now().Before(deadline) {
		select {
		case <-drained:
			return
		default:
		}
		at := lastWrite()
		if at.IsZero() {
			if now().Sub(started) >= OutputFirstByteGrace {
				return
			}
		} else {
			if at.Before(started) {
				at = started
			}
			if now().Sub(at) >= OutputQuietPeriod {
				return
			}
		}
		sleep(10 * time.Millisecond)
	}
}

// awaitOutput waits for the process output pipes using the shared quiet period.
func (p *proc) awaitOutput(closed <-chan struct{}) {
	waitForOutput(closed, func() time.Time {
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.last
	}, outputClock{})
}

// closeInput closes the process stdin pipe. The copy into the shim otherwise
// stays blocked and the supervisor is never reaped.
func (p *proc) closeInput() {
	p.mu.Lock()
	w := p.cmd.Stdin
	p.cmd.Stdin = nil
	p.mu.Unlock()
	if w != nil {
		_ = w.Close()
	}
}

func (p *proc) done() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.exited
}

func copyPipe(p *proc, r io.Reader, stderr bool) {
	if r == nil {
		return
	}
	if c, ok := r.(io.Closer); ok {
		defer c.Close()
	}
	buf := make([]byte, 32<<10)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			cp := append([]byte(nil), buf[:n]...)
			p.add(chunk{data: cp, err: stderr})
		}
		if err != nil {
			return
		}
	}
}

func (s *processes) evictLocked() {
	if len(s.byPID) <= 128 {
		return
	}
	for pid, p := range s.byPID {
		if p.done() {
			delete(s.byPID, pid)
			if p.tag != "" && s.byTag[p.tag] == p {
				delete(s.byTag, p.tag)
			}
			p.cmd.closeHandles()
		}
	}
}

func (s *processes) get(sel selector) (*proc, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sel.PID != 0 {
		p := s.byPID[int(sel.PID)]
		if p == nil {
			return nil, rpcErr("not_found", "process not found")
		}
		return p, nil
	}
	if sel.Tag != "" {
		p := s.byTag[sel.Tag]
		if p == nil {
			return nil, rpcErr("not_found", "process not found")
		}
		return p, nil
	}
	return nil, rpcErr("invalid_argument", "pid or tag is required")
}

func (s *processes) list() []procInfo {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []procInfo
	for _, p := range s.byPID {
		if p.done() {
			continue
		}
		out = append(out, procInfo{cfg: p.cfg, pid: uint32(p.pid), tag: p.tag})
	}
	return out
}

type procInfo struct {
	cfg processConfig
	pid uint32
	tag string
}

func (s *processes) signal(sel selector, sig syscall.Signal) error {
	p, err := s.get(sel)
	if err != nil {
		return err
	}
	if p.cmd.LeaderFD != nil {
		return p.signalByHandle(sig)
	}
	if p.leaderExited() {
		return p.signalAfterExit(sig)
	}
	return p.signalByPID(sig)
}

// isTermination reports whether sig is delivered to the command's whole process group.
func isTermination(sig syscall.Signal) bool {
	return sig == syscall.SIGKILL || sig == syscall.SIGTERM
}

// signalByHandle signals the command through the primary's pidfd. While the
// primary is unreaped its pid names no other process or group, so SIGKILL and
// SIGTERM reach the group it leads, and the primary alone when it leads none.
// Once the primary is reaped, only its remaining group is signalled.
func (p *proc) signalByHandle(sig syscall.Signal) error {
	if !pidfdAlive(p.cmd.LeaderFD) {
		return p.signalAfterExit(sig)
	}
	if isTermination(sig) {
		if err := syscall.Kill(-p.pid, sig); err == nil {
			return nil
		}
	}
	if err := pidfdSignal(p.cmd.LeaderFD, sig); err != nil {
		if errors.Is(err, syscall.ESRCH) {
			return p.signalAfterExit(sig)
		}
		return rpcErr("not_found", err.Error())
	}
	return nil
}

// signalByPID signals the command by pid when it has no pidfd. A primary that
// can no longer be found is treated as reaped, and its pid is not signalled.
func (p *proc) signalByPID(sig syscall.Signal) error {
	pgid, err := syscall.Getpgid(p.pid)
	if err != nil {
		return p.signalAfterExit(sig)
	}
	if isTermination(sig) && pgid == p.pid {
		if err := syscall.Kill(-p.pid, sig); err == nil {
			return nil
		}
	}
	if err := syscall.Kill(p.pid, sig); err != nil {
		return rpcErr("not_found", err.Error())
	}
	return nil
}

// leaderExited reports whether the primary's exit has been reported, after which its pid is not trusted.
func (p *proc) leaderExited() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.exited || p.leaderGone
}

func (p *proc) markLeaderGone() {
	p.mu.Lock()
	p.leaderGone = true
	p.mu.Unlock()
}

// signalAfterExit terminates background members left in the group of a reaped
// primary. The primary's pid is trusted as a group id only while the group
// holds a member that descends from the command's supervisor and the
// supervisor is still unreaped; otherwise the signal is refused. The group is
// signalled by number after that check, so the two steps are not atomic.
func (p *proc) signalAfterExit(sig syscall.Signal) error {
	if !isTermination(sig) || p.cmd.Supervisor == 0 || p.cmd.SupervisorFD == nil {
		return rpcErr("not_found", "process not found")
	}
	if !groupHasSupervisedMember(p.pid, p.cmd.Supervisor) {
		return rpcErr("not_found", "process not found")
	}
	// Parent pids read during the scan name the supervisor only if it is still unreaped afterwards.
	if !pidfdAlive(p.cmd.SupervisorFD) {
		return rpcErr("not_found", "process not found")
	}
	if err := syscall.Kill(-p.pid, sig); err != nil {
		return rpcErr("not_found", "process not found")
	}
	return nil
}

func (s *processes) writeInput(sel selector, data []byte) error {
	p, err := s.get(sel)
	if err != nil {
		return err
	}
	p.mu.Lock()
	w := p.cmd.Stdin
	exited := p.exited
	p.mu.Unlock()
	if exited {
		return rpcErr("not_found", "process not found")
	}
	if w == nil {
		return rpcErr("failed_precondition", "stdin is closed")
	}
	if _, err := w.Write(data); err != nil {
		return rpcErr("failed_precondition", err.Error())
	}
	return nil
}

func (s *processes) closeStdin(sel selector) error {
	p, err := s.get(sel)
	if err != nil {
		return err
	}
	p.mu.Lock()
	w := p.cmd.Stdin
	p.cmd.Stdin = nil
	p.mu.Unlock()
	if w == nil {
		return nil
	}
	if err := w.Close(); err != nil {
		return rpcErr("internal", err.Error())
	}
	return nil
}

// nextChunk returns the chunk at index i, or a keepalive when nothing new arrived.
// The bool is false when ctx is done and no chunk is waiting.
func (p *proc) nextChunk(ctx context.Context, i int) (chunk, int, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if i < len(p.chunks) {
		return p.chunks[i], i + 1, true
	}
	if p.exited {
		return chunk{end: true, code: p.code, text: p.text()}, i, true
	}
	if ctx.Err() != nil {
		return chunk{}, i, false
	}
	p.cond.Wait()
	if i < len(p.chunks) {
		return p.chunks[i], i + 1, true
	}
	if ctx.Err() != nil {
		return chunk{}, i, false
	}
	if p.exited {
		return chunk{end: true, code: p.code, text: p.text()}, i, true
	}
	return chunk{keep: true}, i, true
}

func (p *proc) text() string {
	if p.trunc {
		return "output truncated"
	}
	return ""
}

// keepAliveInterval is how often a quiet stream emits an event so proxies stay open.
const keepAliveInterval = 5 * time.Second
