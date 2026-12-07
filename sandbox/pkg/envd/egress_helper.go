// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"bufio"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"sigs.k8s.io/agent-sandbox/pkg/envd/egress"
)

const (
	egressHelperArg     = "--egress-helper"
	egressHelperTimeout = 30 * time.Second
)

// MaybeRunEgressHelper runs the rule helper when this process was spawned as
// one, then returns true so the caller does not start the HTTP server.
func MaybeRunEgressHelper() bool {
	if len(os.Args) < 2 || os.Args[1] != egressHelperArg {
		return false
	}
	runEgressHelper(os.NewFile(3, "egress-commands"), os.NewFile(4, "egress-results"))
	return true
}

// runEgressHelper executes one rule operation per command line until the
// command stream closes, answering "ok" or "error: <reason>".
func runEgressHelper(commands *os.File, results *os.File) {
	scanner := bufio.NewScanner(commands)
	for scanner.Scan() {
		var err error
		switch op := scanner.Text(); op {
		case egressOpRestrict:
			err = egress.RestrictEgress()
		case egressOpOpen:
			err = egress.OpenEgress()
		case egressOpProbe:
			err = egress.ProbeEgressControl()
		default:
			err = fmt.Errorf("unknown operation %q", op)
		}
		reply := "ok"
		if err != nil {
			reply = "error: " + strings.ReplaceAll(err.Error(), "\n", " ")
		}
		if _, werr := fmt.Fprintln(results, reply); werr != nil {
			return
		}
	}
}

// egressHelper is the client side of a running rule helper.
type egressHelper struct {
	mu       sync.Mutex
	cmd      *exec.Cmd
	commands *os.File
	results  *bufio.Reader
	broken   bool
}

// startEgressHelper spawns the rule helper. It must run before envd drops
// CAP_NET_ADMIN so the helper keeps it.
func startEgressHelper() (*egressHelper, error) {
	self, err := os.Executable()
	if err != nil {
		return nil, err
	}
	cmdR, cmdW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	resR, resW, err := os.Pipe()
	if err != nil {
		_ = cmdR.Close()
		_ = cmdW.Close()
		return nil, err
	}
	cmd := exec.Command(self, egressHelperArg)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	cmd.ExtraFiles = []*os.File{cmdR, resW}
	err = cmd.Start()
	_ = cmdR.Close()
	_ = resW.Close()
	if err != nil {
		_ = cmdW.Close()
		_ = resR.Close()
		return nil, err
	}
	go func() { _ = cmd.Wait() }()
	return &egressHelper{cmd: cmd, commands: cmdW, results: bufio.NewReader(resR)}, nil
}

// Do runs op in the helper. A helper that fails to answer in time is killed
// and every later operation fails.
func (h *egressHelper) Do(op string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.broken {
		return errors.New("egress helper is not running")
	}
	type answer struct {
		line string
		err  error
	}
	done := make(chan answer, 1)
	go func() {
		if _, err := fmt.Fprintln(h.commands, op); err != nil {
			done <- answer{err: err}
			return
		}
		line, err := h.results.ReadString('\n')
		done <- answer{line: strings.TrimSpace(line), err: err}
	}()
	select {
	case a := <-done:
		if a.err != nil {
			h.broken = true
			return fmt.Errorf("egress helper: %w", a.err)
		}
		if a.line != "ok" {
			return fmt.Errorf("egress helper %s: %s", op, strings.TrimPrefix(a.line, "error: "))
		}
		return nil
	case <-time.After(egressHelperTimeout):
		h.broken = true
		_ = h.cmd.Process.Kill()
		return fmt.Errorf("egress helper %s: timed out", op)
	}
}
