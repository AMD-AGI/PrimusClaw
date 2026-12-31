// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// fakeRunner is the sealed template's process: it publishes in/spec.json as out/status.json in one step.
const fakeRunner = "import os,time,shutil\n" +
	"root=os.environ['HYPERLOOM_SANDBOX_ROOT']\n" +
	"src=root+'/in/spec.json'\n" +
	"while not os.path.exists(src): time.sleep(0.02)\n" +
	"time.sleep(0.05)\n" +
	"shutil.copy(src, root+'/out/.status.tmp')\n" +
	"os.rename(root+'/out/.status.tmp', root+'/out/status.json')\n" +
	"time.sleep(600)\n"

const (
	sandboxWorkspace = "/home/sandbox"
	nodeName         = "node-a"
	startTimeout     = 20 * time.Second
	killWait         = 10 * time.Second
)

var (
	systemDirs = []string{"/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32"}
	etcFiles   = []string{"passwd", "group", "nsswitch.conf", "hosts", "resolv.conf", "ld.so.cache", "ld.so.conf", "ld.so.conf.d"}
	devices    = []string{"null", "zero", "full", "random", "urandom", "tty"}
	emptyDirs  = []string{"proc", "dev", "dev/shm", "etc", "tmp", "run", "work", "root", "var/tmp",
		"home/sandbox/in", "home/sandbox/out"}
)

// errClosed is returned by a create that races the shutdown.
var errClosed = errors.New("runner is shutting down")

// localSandbox is one envd process tree.
type localSandbox struct {
	cmd      *exec.Cmd
	port     int
	root     string
	timer    *time.Timer
	finished bool
	done     chan struct{}
}

// localRunner implements e2b.Runner, e2b.WorkloadObserver, e2b.TimeoutRunner and
// the grant reclaimer by running one chrooted envd per sandbox.
type localRunner struct {
	envd      string
	workdir   string
	store     *store.MemoryStore
	publicKey string

	mu     sync.Mutex
	boxes  map[string]*localSandbox
	closed bool
}

// newLocalRunner returns a runner that starts envd under workdir.
func newLocalRunner(envd, workdir string, st *store.MemoryStore) *localRunner {
	return &localRunner{envd: envd, workdir: workdir, store: st, boxes: map[string]*localSandbox{}}
}

// freePort returns an unused localhost port.
func freePort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port, nil
}

// shellQuote quotes s for sh.
func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

// initScript builds the namespace init: a tmpfs root, read-only system binds, the session file and envd.
func (r *localRunner) initScript(root, sandboxID string, port int, sealed bool) string {
	lines := []string{"set -e", "R=" + shellQuote(root), `mount -t tmpfs -o mode=755 tmpfs "$R"`}
	for _, d := range systemDirs {
		fi, err := os.Lstat(d)
		if err != nil {
			continue
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			target, _ := os.Readlink(d)
			lines = append(lines, fmt.Sprintf(`ln -s %s "$R"%s`, shellQuote(target), shellQuote(d)))
			continue
		}
		lines = append(lines,
			fmt.Sprintf(`mkdir -p "$R"%s`, shellQuote(d)),
			fmt.Sprintf(`mount --bind %s "$R"%s`, shellQuote(d), shellQuote(d)),
			fmt.Sprintf(`mount -o remount,bind,ro "$R"%s`, shellQuote(d)))
	}
	for _, d := range emptyDirs {
		lines = append(lines, fmt.Sprintf(`mkdir -p "$R"/%s`, d))
	}
	lines = append(lines, `mount -t proc proc "$R/proc"`, `mount -t tmpfs tmpfs "$R/dev/shm"`, `chmod 1777 "$R/tmp"`)
	for _, f := range etcFiles {
		if _, err := os.Stat("/etc/" + f); err == nil {
			lines = append(lines, fmt.Sprintf(`cp -rL /etc/%s "$R/etc/%s"`, f, f))
		}
	}
	for _, d := range devices {
		if _, err := os.Stat("/dev/" + d); err == nil {
			lines = append(lines, fmt.Sprintf(`: > "$R/dev/%s"`, d), fmt.Sprintf(`mount --bind /dev/%s "$R/dev/%s"`, d, d))
		}
	}
	lines = append(lines, `: > "$R/envd"`, fmt.Sprintf(`mount --bind %s "$R/envd"`, shellQuote(r.envd)),
		fmt.Sprintf(`printf %%s %s > "$R/run/session-id"`, shellQuote(sandboxID)))
	if sealed {
		lines = append(lines, fmt.Sprintf(`(chroot "$R" env HYPERLOOM_SANDBOX_ROOT=%s /usr/bin/python3 -c %s) >"$R/run/template.log" 2>&1 &`,
			sandboxWorkspace, shellQuote(fakeRunner)))
	}
	lines = append(lines, fmt.Sprintf(`exec chroot "$R" /envd -port %d -workspace %s`, port, sandboxWorkspace))
	return strings.Join(lines, "\n")
}

// healthy reports whether envd on port answers /health.
func healthy(port int) bool {
	c := http.Client{Timeout: time.Second}
	resp, err := c.Get(fmt.Sprintf("http://127.0.0.1:%d/health", port))
	if err != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode/100 == 2
}

// result is the address of a running sandbox.
func result(sandboxID string, port int) e2b.CreateResult {
	return e2b.CreateResult{SandboxName: sandboxID, Namespace: namespace, PodIP: "127.0.0.1", PodPort: port, NodeName: nodeName}
}

// start launches the namespace init of req; the process group dies with the server.
func (r *localRunner) start(req e2b.CreateRequest) (*localSandbox, error) {
	port, err := freePort()
	if err != nil {
		return nil, err
	}
	root := filepath.Join(r.workdir, req.SandboxID)
	if err := os.MkdirAll(root, 0o755); err != nil {
		return nil, err
	}
	logf, err := os.Create(root + ".log")
	if err != nil {
		return nil, err
	}
	sealed := req.SigningKeyPEM != ""
	cmd := exec.Command("unshare", "--mount", "--pid", "--fork", "--kill-child", "sh", "-c", r.initScript(root, req.SandboxID, port, sealed))
	cmd.Env = []string{
		"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME=/root", "LANG=C.UTF-8",
		"ENVD_AUTH_PUBLIC_KEY=" + r.publicKey, "ENVD_SESSION_ID_FILE=/run/session-id",
	}
	for k, v := range req.Env {
		cmd.Env = append(cmd.Env, k+"="+v)
	}
	cmd.Stdout, cmd.Stderr = logf, logf
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
	if err := cmd.Start(); err != nil {
		logf.Close()
		return nil, err
	}
	box := &localSandbox{cmd: cmd, port: port, root: root, done: make(chan struct{})}
	go func() {
		_ = cmd.Wait()
		logf.Close()
		close(box.done)
	}()
	return box, nil
}

// Create starts envd for req and waits until it is healthy.
func (r *localRunner) Create(ctx context.Context, req e2b.CreateRequest) (e2b.CreateResult, error) {
	box, err := r.start(req)
	if err != nil {
		return e2b.CreateResult{}, err
	}
	deadline := time.Now().Add(startTimeout)
	for !healthy(box.port) {
		select {
		case <-box.done:
			return e2b.CreateResult{}, fmt.Errorf("envd exited during start, see %s.log", box.root)
		case <-ctx.Done():
			r.kill(box)
			return e2b.CreateResult{}, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
		if time.Now().After(deadline) {
			r.kill(box)
			return e2b.CreateResult{}, fmt.Errorf("envd not healthy after %s, see %s.log", startTimeout, box.root)
		}
	}
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		r.kill(box)
		return e2b.CreateResult{}, errClosed
	}
	r.boxes[req.SandboxID] = box
	if req.Timeout > 0 {
		box.timer = time.AfterFunc(req.Timeout, func() { r.expire(req.SandboxID) })
	}
	r.mu.Unlock()
	now := time.Now()
	if err := r.store.StoreSandbox(ctx, &store.SandboxInfo{
		Kind: store.WorkloadKind, SessionID: req.SandboxID, SandboxName: req.SandboxID, Namespace: req.Namespace,
		PodIP: "127.0.0.1", PodPort: box.port, CreatedAt: now, LastActivity: now, ExpiresAt: now.Add(req.Timeout), Status: "running",
	}); err != nil {
		_ = r.Delete(ctx, req.SandboxID)
		return e2b.CreateResult{}, err
	}
	res := result(req.SandboxID, box.port)
	res.Namespace = req.Namespace
	return res, nil
}

// kill ends the process group of box and removes its empty root.
func (r *localRunner) kill(box *localSandbox) {
	if box.cmd.Process != nil {
		_ = syscall.Kill(-box.cmd.Process.Pid, syscall.SIGKILL)
	}
	select {
	case <-box.done:
	case <-time.After(killWait):
	}
	_ = os.Remove(box.root)
}

// expire ends a sandbox whose lifetime passed and keeps it as a finished Workload.
func (r *localRunner) expire(sandboxID string) {
	r.mu.Lock()
	box := r.boxes[sandboxID]
	if box != nil {
		box.finished = true
	}
	r.mu.Unlock()
	if box != nil {
		r.kill(box)
		_ = r.store.DeleteSandboxBySessionID(context.Background(), sandboxID)
	}
}

// Delete ends sandboxID; a missing sandbox is not an error.
func (r *localRunner) Delete(ctx context.Context, sandboxID string) error {
	r.mu.Lock()
	box := r.boxes[sandboxID]
	delete(r.boxes, sandboxID)
	r.mu.Unlock()
	if box != nil {
		if box.timer != nil {
			box.timer.Stop()
		}
		r.kill(box)
	}
	_ = r.store.DeleteSandboxBySessionID(ctx, sandboxID)
	return nil
}

// Observe reports the phase of a sandbox as a Workload phase.
func (r *localRunner) Observe(_ context.Context, sandboxID string) (e2b.CreateResult, string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	box := r.boxes[sandboxID]
	if box == nil {
		return e2b.CreateResult{}, e2b.WorkloadMissing, nil
	}
	res := result(sandboxID, box.port)
	if box.finished {
		res.Failure = "timeout"
		return res, e2b.WorkloadFinished, nil
	}
	return res, e2b.WorkloadRunning, nil
}

// SetTimeout moves the end of sandboxID to now plus timeout.
func (r *localRunner) SetTimeout(_ context.Context, sandboxID string, timeout time.Duration) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	box := r.boxes[sandboxID]
	if box == nil {
		return store.ErrNotFound
	}
	if box.timer != nil {
		box.timer.Stop()
	}
	box.timer = time.AfterFunc(timeout, func() { r.expire(sandboxID) })
	return nil
}

// Reclaim deletes a sandbox of an ended grant.
func (r *localRunner) Reclaim(ctx context.Context, ref grant.SandboxRef) error {
	return r.Delete(ctx, ref.ID)
}

// Exists reports whether a sandbox process record is present.
func (r *localRunner) Exists(_ context.Context, ref grant.SandboxRef) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, ok := r.boxes[ref.ID]
	return ok, nil
}

// stopAll refuses new sandboxes and kills every running one.
func (r *localRunner) stopAll() {
	r.mu.Lock()
	r.closed = true
	ids := make([]string, 0, len(r.boxes))
	for id := range r.boxes {
		ids = append(ids, id)
	}
	r.mu.Unlock()
	for _, id := range ids {
		_ = r.Delete(context.Background(), id)
	}
}

var (
	_ e2b.Runner           = (*localRunner)(nil)
	_ e2b.WorkloadObserver = (*localRunner)(nil)
	_ e2b.TimeoutRunner    = (*localRunner)(nil)
)
