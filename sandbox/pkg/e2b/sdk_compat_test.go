// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

// compatServer serves the E2B routes on a real listener with one running
// sandbox, and returns the body its create answered.
type compatServer struct {
	URL       string
	Key       string
	SandboxID string
	Created   []byte
	do        func(method, path, body string) *httptest.ResponseRecorder
}

func newCompatServer(t *testing.T) *compatServer {
	t.Helper()
	gin.SetMode(gin.TestMode)
	svc, _, keys := testPlane(t, 600, []int32{1}, 2)
	r := gin.New()
	NewHandler(svc).Mount(r)
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)
	cs := &compatServer{URL: srv.URL, Key: keys["measurement"]}
	cs.do = func(method, path, body string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-API-KEY", cs.Key)
		r.ServeHTTP(w, req)
		return w
	}
	w := cs.do(http.MethodPost, "/v2/sandboxes", `{"templateID":"ar-01ja-runner-g1","timeout":30}`)
	if w.Code != http.StatusCreated {
		t.Fatalf("create=%d %s", w.Code, w.Body.String())
	}
	var created struct {
		SandboxID string `json:"sandboxID"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &created); err != nil || created.SandboxID == "" {
		t.Fatalf("create body %s: %v", w.Body.String(), err)
	}
	cs.SandboxID = created.SandboxID
	cs.Created = bytes.Clone(w.Body.Bytes())
	return cs
}

// requiredKeys reads testdata/e2b_required_keys.json: per SDK version, the keys
// the generated Python model of each response schema reads with no default.
func requiredKeys(t *testing.T) map[string]map[string][]string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "e2b_required_keys.json"))
	if err != nil {
		t.Fatal(err)
	}
	var all map[string]json.RawMessage
	if err := json.Unmarshal(raw, &all); err != nil {
		t.Fatal(err)
	}
	out := map[string]map[string][]string{}
	for version, body := range all {
		if strings.HasPrefix(version, "_") {
			continue
		}
		var schemas map[string][]string
		if err := json.Unmarshal(body, &schemas); err != nil {
			t.Fatalf("%s: %v", version, err)
		}
		out[version] = schemas
	}
	if len(out) < 2 {
		t.Fatalf("fixture lists versions %v", out)
	}
	return out
}

func objectKeys(t *testing.T, body []byte) map[string]json.RawMessage {
	t.Helper()
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(body, &obj); err != nil {
		t.Fatalf("not a JSON object: %s: %v", body, err)
	}
	return obj
}

func missingKeys(obj map[string]json.RawMessage, want []string) []string {
	var missing []string
	for _, k := range want {
		if _, ok := obj[k]; !ok {
			missing = append(missing, k)
		}
	}
	sort.Strings(missing)
	return missing
}

// SDK 2.67.0 reads pausedRetentionSeconds and expiresAt of every detail and
// listed sandbox with no default, so a body without them raises KeyError in the
// client. Every key any SDK version reads that way must be in every body.
func TestSandboxBodiesCarryEveryKeyTheSDKRequires(t *testing.T) {
	cs := newCompatServer(t)
	keys := requiredKeys(t)

	get := cs.do(http.MethodGet, "/sandboxes/"+cs.SandboxID, "")
	if get.Code != http.StatusOK {
		t.Fatalf("get=%d %s", get.Code, get.Body.String())
	}
	bodies := map[string][]byte{"SandboxDetail": get.Body.Bytes()}
	for _, path := range []string{"/sandboxes", "/v2/sandboxes"} {
		w := cs.do(http.MethodGet, path, "")
		if w.Code != http.StatusOK {
			t.Fatalf("list %s=%d %s", path, w.Code, w.Body.String())
		}
		var items []json.RawMessage
		if err := json.Unmarshal(w.Body.Bytes(), &items); err != nil || len(items) != 1 {
			t.Fatalf("list %s body %s: %v", path, w.Body.String(), err)
		}
		bodies["ListedSandbox "+path] = items[0]
	}
	bodies["Sandbox (create)"] = cs.Created
	connect := cs.do(http.MethodPost, "/v2/sandboxes/"+cs.SandboxID+"/connect", `{"timeout":30}`)
	if connect.Code/100 != 2 {
		t.Fatalf("connect=%d %s", connect.Code, connect.Body.String())
	}
	bodies["Sandbox (connect)"] = connect.Body.Bytes()

	for name, body := range bodies {
		schema := strings.Fields(name)[0]
		for version, schemas := range keys {
			want, ok := schemas[schema]
			if !ok {
				t.Fatalf("fixture has no %s for %s", schema, version)
			}
			if missing := missingKeys(objectKeys(t, body), want); len(missing) != 0 {
				t.Errorf("%s body lacks %v, required by e2b %s: %s", name, missing, version, body)
			}
		}
	}
}

// Neither key has a truthful value here: a sandbox is listed and read only
// while it runs, and nothing pauses it or deletes it after a pause, so there is
// no retention and no expiry. The schema allows null for exactly that, and
// expiresAt is not the sandbox's end time (endAt is).
func TestPausedRetentionAndExpiresAtAreNull(t *testing.T) {
	cs := newCompatServer(t)
	get := cs.do(http.MethodGet, "/sandboxes/"+cs.SandboxID, "")
	list := cs.do(http.MethodGet, "/v2/sandboxes", "")
	var items []json.RawMessage
	if err := json.Unmarshal(list.Body.Bytes(), &items); err != nil || len(items) != 1 {
		t.Fatalf("list %s: %v", list.Body.String(), err)
	}
	for name, body := range map[string][]byte{"get": get.Body.Bytes(), "list": items[0]} {
		obj := objectKeys(t, body)
		for _, k := range []string{"pausedRetentionSeconds", "expiresAt"} {
			if got := string(obj[k]); got != "null" {
				t.Errorf("%s %s=%q, want null: %s", name, k, got, body)
			}
		}
		var endAt string
		if err := json.Unmarshal(obj["endAt"], &endAt); err != nil || endAt == "" {
			t.Errorf("%s endAt=%s", name, obj["endAt"])
		}
	}
}

// The create and connect body is the Sandbox schema, which has neither key.
func TestCreateBodyIsNotADetail(t *testing.T) {
	cs := newCompatServer(t)
	obj := objectKeys(t, cs.Created)
	for _, k := range []string{"pausedRetentionSeconds", "expiresAt", "endAt", "state"} {
		if _, ok := obj[k]; ok {
			t.Errorf("create body carries %s: %s", k, cs.Created)
		}
	}
}

// The real e2b Python SDK reads the handler's own responses. E2B_SDK_PYTHONS
// is a comma-separated list of label=path pairs, each path the python of a
// virtualenv with that e2b version installed (CI builds 2.66.0 and 2.67.0);
// unset, the test is skipped.
func TestE2BPythonSDKParsesOurBodies(t *testing.T) {
	spec := os.Getenv("E2B_SDK_PYTHONS")
	if spec == "" {
		t.Skip("E2B_SDK_PYTHONS is not set")
	}
	cs := newCompatServer(t)
	dir := t.TempDir()
	created := filepath.Join(dir, "created.json")
	if err := os.WriteFile(created, cs.Created, 0o600); err != nil {
		t.Fatal(err)
	}
	probe, err := filepath.Abs(filepath.Join("testdata", "e2b_sdk_probe.py"))
	if err != nil {
		t.Fatal(err)
	}
	for _, pair := range strings.Split(spec, ",") {
		label, python, ok := strings.Cut(strings.TrimSpace(pair), "=")
		if !ok || label == "" || python == "" {
			t.Fatalf("E2B_SDK_PYTHONS entry %q is not label=path", pair)
		}
		t.Run("e2b-"+label, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			cmd := exec.CommandContext(ctx, python, probe, cs.URL, cs.Key, cs.SandboxID, created)
			cmd.Env = append(os.Environ(), "NO_PROXY=127.0.0.1,localhost", "no_proxy=127.0.0.1,localhost")
			out, err := cmd.CombinedOutput()
			t.Logf("%s", out)
			if err != nil {
				t.Fatalf("e2b %s cannot read our responses: %v", label, err)
			}
			if !strings.Contains(string(out), "OK e2b "+label) {
				t.Fatalf("e2b %s: probe ran another version: %s", label, out)
			}
		})
	}
}
