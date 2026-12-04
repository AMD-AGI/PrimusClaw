// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package envd

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
)

// A kill sent through the e2b API reaches the command's background children
// through the real job shim, both while the command runs and after it exits.
func TestE2BKillThroughShimReachesBackground(t *testing.T) {
	requireJobShim(t)
	// Short paths keep every proto field under the one-byte length the helpers encode.
	dir, err := os.MkdirTemp("", "k")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	srv, err := New(Config{Workspace: dir})
	if err != nil {
		t.Fatal(err)
	}
	front := httptest.NewServer(srv.Handler())
	defer front.Close()

	t.Run("running", func(t *testing.T) {
		e2bStartAsync(t, front.URL, e2bStart(dir, "bash", "-c", "echo $$ > l1; sleep 314 & echo $! > c1; wait"))
		leader := shimKillReadPID(t, filepath.Join(dir, "l1"))
		child := shimKillReadPID(t, filepath.Join(dir, "c1"))
		t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })

		if status := e2bSendKill(t, front.URL, leader); status != http.StatusOK {
			t.Fatalf("kill status %d", status)
		}
		shimKillWaitGone(t, leader)
		shimKillWaitGone(t, child)
	})

	t.Run("after exit", func(t *testing.T) {
		e2bStartAsync(t, front.URL, e2bStart(dir, "bash", "-c", "echo $$ > l2; sleep 315 & echo $! > c2"))
		leader := shimKillReadPID(t, filepath.Join(dir, "l2"))
		child := shimKillReadPID(t, filepath.Join(dir, "c2"))
		t.Cleanup(func() { _ = syscall.Kill(child, syscall.SIGKILL) })
		shimKillWaitGone(t, leader)

		if status := e2bSendKill(t, front.URL, leader); status != http.StatusOK {
			t.Fatalf("kill status %d", status)
		}
		shimKillWaitGone(t, child)
	})
}

// e2bStartAsync posts a start request and drains its stream in the background.
func e2bStartAsync(t *testing.T, base string, body []byte) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, base+"/process.Process/Start", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/proto")
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
	}()
}

// e2bSendKill sends SIGKILL to pid through SendSignal and returns the HTTP status.
func e2bSendKill(t *testing.T, base string, pid int) int {
	t.Helper()
	sel := protowire.AppendTag(nil, 1, protowire.VarintType)
	sel = protowire.AppendVarint(sel, uint64(pid))
	body := protowire.AppendTag(nil, 1, protowire.BytesType)
	body = protowire.AppendBytes(body, sel)
	body = protowire.AppendTag(body, 2, protowire.VarintType)
	body = protowire.AppendVarint(body, uint64(syscall.SIGKILL))
	resp, err := http.Post(base+"/process.Process/SendSignal", "application/proto", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	return resp.StatusCode
}

func shimKillReadPID(t *testing.T, path string) int {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if raw, err := os.ReadFile(path); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil {
				return pid
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s was not written", path)
	return 0
}

// shimKillWaitGone waits until pid no longer exists or is a zombie.
func shimKillWaitGone(t *testing.T, pid int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
		if err != nil {
			return
		}
		s := string(raw)
		if i := strings.LastIndex(s, ")"); i >= 0 && i+2 < len(s) && s[i+2] == 'Z' {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("pid %d is still running", pid)
}
