// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/authz"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
	"sigs.k8s.io/agent-sandbox/pkg/usercr"
)

type fakeRunner struct {
	fail    error
	created []CreateRequest
	deleted []string
	// started is closed the first time Create is entered. The tests set it
	// before they start the create and only read it afterwards; the fake never
	// writes it again, so a late reader still sees the closed channel.
	started   chan struct{}
	startOnce sync.Once
	hold      chan struct{}
	observed  string
	failure   string
	node      string
	preferred string
	adopted   []time.Duration
	// pending is what Observe reports for a pending Workload.
	pending CreateResult
	// pods are the Workload pods Observe reports once the Workload left Pending.
	pods []WorkloadPod
	// onCancel runs when a held create is cancelled, before it returns.
	onCancel func()
	// deleteFail is the number of Delete calls that fail before one succeeds.
	deleteFail int
	// onDelete runs at the start of every Delete.
	onDelete func(sandboxID string)
	// deleting makes Observe report a Workload that is only being deleted.
	deleting bool
	// stopped holds the stop reason MarkStopped recorded per sandbox id.
	stopped map[string]string
	// phases is the phase Observe reports per sandbox id, ahead of observed.
	phases map[string]string
	// startedAt, timeoutAt and endedAt are the Workload times Observe reports
	// once the Workload left Pending.
	startedAt, timeoutAt, endedAt time.Time
	// timeouts are the timeouts SetTimeout received.
	timeouts []time.Duration
	// capped are the times CapDeadline received, and onCap runs at its start.
	capped []time.Time
	onCap  func()
	// onTimeout runs at the start of every SetTimeout.
	onTimeout func(timeout time.Duration)
	// onAdopt runs at the start of every Adopt.
	onAdopt func(timeout time.Duration)
	// timeoutFail is the error SetTimeout returns.
	timeoutFail error
	// stallObserve makes Observe wait until its context is done.
	stallObserve bool
	// onObserve runs at the start of every Observe.
	onObserve func(sandboxID string)
	// confirm is the phase ConfirmPlaced reports. Empty means the placement
	// is still missing.
	confirm string
}

func (f *fakeRunner) SetTimeout(_ context.Context, _ string, timeout time.Duration) error {
	if f.onTimeout != nil {
		f.onTimeout(timeout)
	}
	if f.timeoutFail != nil {
		return f.timeoutFail
	}
	f.timeouts = append(f.timeouts, timeout)
	return nil
}

// CapDeadline ends the Workload at until unless it ends earlier.
func (f *fakeRunner) CapDeadline(_ context.Context, _ string, until time.Time) (time.Time, error) {
	if f.onCap != nil {
		f.onCap()
	}
	if f.timeoutFail != nil {
		return time.Time{}, f.timeoutFail
	}
	f.capped = append(f.capped, until)
	if f.timeoutAt.After(until) {
		f.timeoutAt = until
	}
	return f.timeoutAt, nil
}

func (f *fakeRunner) MarkStopped(_ context.Context, sandboxID, reason string) error {
	if f.stopped == nil {
		f.stopped = map[string]string{}
	}
	f.stopped[sandboxID] = reason
	return nil
}

func (f *fakeRunner) Adopt(_ context.Context, _ string, _ CreateResult, timeout time.Duration) error {
	if f.onAdopt != nil {
		f.onAdopt(timeout)
	}
	f.adopted = append(f.adopted, timeout)
	return nil
}

func (f *fakeRunner) Create(ctx context.Context, req CreateRequest) (CreateResult, error) {
	f.created = append(f.created, req)
	if f.started != nil {
		f.startOnce.Do(func() { close(f.started) })
	}
	if f.hold != nil {
		select {
		case <-f.hold:
		case <-ctx.Done():
			if f.onCancel != nil {
				f.onCancel()
			}
			return CreateResult{}, ctx.Err()
		}
	}
	if f.fail != nil {
		return CreateResult{}, f.fail
	}
	return CreateResult{SandboxName: "pod-" + req.SandboxID, Namespace: req.Namespace, PodIP: "10.0.0.8", PodPort: 8080, NodeName: "node-a", PreferredNodes: f.preferred}, nil
}

func (f *fakeRunner) Observe(ctx context.Context, sandboxID string) (CreateResult, string, error) {
	if f.onObserve != nil {
		f.onObserve(sandboxID)
	}
	if f.stallObserve {
		<-ctx.Done()
		return CreateResult{}, "", ctx.Err()
	}
	phase := f.observed
	if own := f.phases[sandboxID]; own != "" {
		phase = own
	}
	if phase == "" || phase == WorkloadPending {
		return f.pending, WorkloadPending, nil
	}
	node := f.node
	if node == "" {
		node = "node-a"
	}
	return CreateResult{
		SandboxName: "pod-" + sandboxID, Namespace: "ns", PodIP: "10.0.0.8", PodPort: 8080, NodeName: node,
		Failure: f.failure, PreferredNodes: f.preferred, Pods: f.pods, Deleting: f.deleting,
		StartedAt: f.startedAt, TimeoutAt: f.timeoutAt, EndedAt: f.endedAt,
	}, phase, nil
}

func (f *fakeRunner) ConfirmPlaced(_ context.Context, placed CreateResult) (CreateResult, string, error) {
	if f.confirm == "" || f.confirm == WorkloadMissing {
		return CreateResult{}, WorkloadMissing, nil
	}
	node := placed.NodeName
	if node == "" {
		node = "node-a"
	}
	return CreateResult{
		SandboxName: placed.SandboxName, Namespace: placed.Namespace,
		PodIP: placed.PodIP, PodPort: placed.PodPort, NodeName: node,
		StartedAt: f.startedAt, TimeoutAt: f.timeoutAt,
	}, f.confirm, nil
}

func (f *fakeRunner) Delete(_ context.Context, sandboxID string) error {
	if f.onDelete != nil {
		f.onDelete(sandboxID)
	}
	f.deleted = append(f.deleted, sandboxID)
	if f.deleteFail > 0 {
		f.deleteFail--
		return errors.New("delete timed out")
	}
	return nil
}

// awaitStarted blocks until the fake runner has been entered. It waits on the
// runner's signal and not on the clock: how long the create takes to reach the
// runner depends on how busy the machine is, and a fixed budget fails on a slow
// one. The wait still ends early with the real cause if the create returns
// before it reaches the runner, and a create that never starts is stopped by
// the test binary's own timeout, which dumps where it is stuck.
func awaitStarted(t *testing.T, started <-chan struct{}, done <-chan error) {
	t.Helper()
	select {
	case <-started:
	case err := <-done:
		t.Fatalf("create returned before the runner started: %v", err)
	}
}

type grantClaims struct {
	jwt.RegisteredClaims
	Workspaces        []string `json:"workspaces"`
	Kinds             []string `json:"kinds"`
	MaxGPUsPerSandbox int      `json:"maxGpusPerSandbox"`
}

func testPlane(t *testing.T, maxSec int64, perGPU []int32, maxSandboxes int32) (*Service, *fakeRunner, map[string]string) {
	t.Helper()
	return testPlaneWithSpec(t, maxSec, perGPU, maxSandboxes, `{"acceptedEnvs":["FOO"],"inputs":["/in"],"outputs":["/out"]}`)
}

func testPlaneWithSpec(t *testing.T, maxSec int64, perGPU []int32, maxSandboxes int32, spec string) (*Service, *fakeRunner, map[string]string) {
	t.Helper()
	return testPlaneInWorkspaces(t, maxSec, perGPU, maxSandboxes, spec, []string{"pool-gpu-2"})
}

func testPlaneInWorkspaces(t *testing.T, maxSec int64, perGPU []int32, maxSandboxes int32, spec string, workspaces []string) (*Service, *fakeRunner, map[string]string) {
	t.Helper()
	return testPlaneReviewed(t, maxSec, perGPU, maxSandboxes, spec, workspaces, defaultAuthz())
}

// testPlaneInWorkspacesWith builds the default grant plane with the given permission reviews.
func testPlaneInWorkspacesWith(t *testing.T, az *fakeAuthz) (*Service, *fakeRunner, map[string]string) {
	t.Helper()
	return testPlaneReviewed(t, 3600, []int32{1}, 2, `{"acceptedEnvs":["FOO"],"inputs":["/in"],"outputs":["/out"]}`, []string{"prod"}, az)
}

func testPlaneReviewed(t *testing.T, maxSec int64, perGPU []int32, maxSandboxes int32, spec string, workspaces []string, az *fakeAuthz) (*Service, *fakeRunner, map[string]string) {
	t.Helper()
	return testPlaneConfigured(t, maxSec, perGPU, maxSandboxes, spec, workspaces, func(o *grant.Options) {
		if az != nil {
			o.Authz = az
			o.ReviewOwner = true
		}
	})
}

// testPlaneSAROff builds the default grant plane with the User authorizer and no workspace SAR.
func testPlaneSAROff(t *testing.T, users staticUsers, attest bool, opts ...usercr.Option) (*Service, *fakeRunner, map[string]string) {
	t.Helper()
	return testPlaneConfigured(t, 3600, []int32{1}, 2, `{"acceptedEnvs":["FOO"],"inputs":["/in"],"outputs":["/out"]}`, []string{"lab"}, func(o *grant.Options) {
		o.Authz = usercr.NewFromReader(users, opts...)
		o.AttestWorkloads = attest
	})
}

// testPlaneWithClient builds the default grant plane and also returns its fake cluster client.
func testPlaneWithClient(t *testing.T, maxSec int64, perGPU []int32, maxSandboxes int32, spec string, workspaces []string) (*Service, *fakeRunner, map[string]string, client.Client) {
	t.Helper()
	az := defaultAuthz()
	return testPlaneConfiguredClient(t, maxSec, perGPU, maxSandboxes, spec, workspaces, func(o *grant.Options) {
		o.Authz = az
		o.ReviewOwner = true
	})
}

// testPlaneConfigured issues the default grant on a plane whose grant options configure adjusts.
func testPlaneConfigured(t *testing.T, maxSec int64, perGPU []int32, maxSandboxes int32, spec string, workspaces []string, configure func(*grant.Options)) (*Service, *fakeRunner, map[string]string) {
	t.Helper()
	svc, runner, keys, _ := testPlaneConfiguredClient(t, maxSec, perGPU, maxSandboxes, spec, workspaces, configure)
	return svc, runner, keys
}

// testPlaneConfiguredClient is testPlaneConfigured that also returns the fake cluster client.
func testPlaneConfiguredClient(t *testing.T, maxSec int64, perGPU []int32, maxSandboxes int32, spec string, workspaces []string, configure func(*grant.Options)) (*Service, *fakeRunner, map[string]string, client.Client) {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Second)
	scheme := runtime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).Build()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	checker, err := grant.NewJWKSChecker(jwksFor(t, &priv.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	opts := grant.Options{
		Client: cl, Namespace: "agent-sandbox-system", DataKey: bytes32(),
		Authn: allowAuth{}, Attest: checker, Identity: allowIdentity{},
		Now: func() time.Time { return now },
	}
	configure(&opts)
	gs := grant.New(opts)
	req := grant.IssueRequest{
		GrantID:     "gr-01jb7m9k2x",
		Owner:       grant.OwnerRequest{UserID: "u-123", Workspaces: workspaces},
		PlatformKey: "ak-test",
		Issuer:      grant.IssuerRequest{SessionID: "s-8f2a", AppRunID: "ar-01ja"},
		Roles: map[string]grant.RoleRequest{
			"measurement": {Templates: []string{"runner"}, MaxSandboxes: maxSandboxes, MaxGPUs: 128},
			"dev":         {Templates: []string{"runner"}, MaxSandboxes: maxSandboxes, MaxGPUs: 128},
		},
		Templates: []grant.TemplateRequest{{
			Name: "runner", PerGPUCount: perGPU,
			Spec: json.RawMessage(spec),
		}},
		MaxSandboxSeconds: maxSec,
		ExpiresAt:         now.Add(time.Hour),
	}
	req.Attestation = sign(t, priv, req)
	issued, _, err := gs.Issue(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	runner := &fakeRunner{}
	return New(Options{Grants: gs, Runner: runner, Namespace: "agent-sandbox-system"}), runner, issued.Keys, cl
}

func bytes32() []byte {
	key := make([]byte, 32)
	for i := range key {
		key[i] = 'k'
	}
	return key
}

func jwksFor(t *testing.T, pub *ecdsa.PublicKey) []byte {
	t.Helper()
	x := base64.RawURLEncoding.EncodeToString(pub.X.FillBytes(make([]byte, 32)))
	y := base64.RawURLEncoding.EncodeToString(pub.Y.FillBytes(make([]byte, 32)))
	raw, err := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "EC", "crv": "P-256", "kid": "test", "alg": "ES256", "x": x, "y": y,
	}}})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func sign(t *testing.T, priv *ecdsa.PrivateKey, req grant.IssueRequest) string {
	t.Helper()
	token := jwt.NewWithClaims(jwt.SigningMethodES256, grantClaims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer: "primus-claw", Audience: jwt.ClaimStrings{"agent-sandbox-workload"},
			Subject: req.Owner.UserID, ID: req.GrantID,
			ExpiresAt: jwt.NewNumericDate(req.ExpiresAt), IssuedAt: jwt.NewNumericDate(req.ExpiresAt.Add(-time.Hour)),
		},
		Workspaces: req.Owner.Workspaces, Kinds: []string{"Sandbox"}, MaxGPUsPerSandbox: 136,
	})
	token.Header["kid"] = "test"
	signed, err := token.SignedString(priv)
	if err != nil {
		t.Fatal(err)
	}
	return signed
}

type allowAuth struct{}

func (allowAuth) Authenticate(context.Context, string) error { return nil }

// allowIdentity answers every platform key as the grant owner u-123.
type allowIdentity struct{}

func (allowIdentity) Introspect(context.Context, string) (identity.Token, error) {
	return identity.Token{Subject: "u-123", Username: "alice"}, nil
}

// fakeAuthz answers permission reviews from per-user workspace lists and a set of
// platform admins. A "*" workspace allows any workspace.
type fakeAuthz struct {
	workspaces map[string][]string
	admins     map[string]bool
	readers    map[string]bool
	err        error
}

func (f *fakeAuthz) CanUseWorkspace(_ context.Context, tok identity.Token, ws string) (bool, error) {
	if ws == "" {
		return false, authz.ErrEmptyWorkspace
	}
	if f.err != nil {
		return false, f.err
	}
	return f.admins[tok.Subject] || contains(f.workspaces[tok.Subject], "*") || contains(f.workspaces[tok.Subject], ws), nil
}

func (f *fakeAuthz) CanUseAllWorkspaces(_ context.Context, tok identity.Token) (bool, error) {
	if f.err != nil {
		return false, f.err
	}
	return f.admins[tok.Subject] || contains(f.workspaces[tok.Subject], "*"), nil
}

func (f *fakeAuthz) PlatformRole(_ context.Context, tok identity.Token) (string, error) {
	if f.err != nil {
		return "", f.err
	}
	if f.admins[tok.Subject] {
		return identity.RoleSystemAdmin, nil
	}
	if f.readers[tok.Subject] {
		return identity.RoleSystemAdminReadonly, nil
	}
	return identity.RoleDefault, nil
}

// ChooseWorkspace is the test double of a permission review. One listed workspace is still inferred here.
// The production SAR client does not infer a workspace.
func (f *fakeAuthz) ChooseWorkspace(ctx context.Context, tok identity.Token, requested string) (string, error) {
	all, err := f.CanUseAllWorkspaces(ctx, tok)
	if err != nil {
		return "", err
	}
	if all {
		if requested == "" {
			return "", authz.ErrWorkspaceRequired
		}
		return requested, nil
	}
	if requested != "" {
		ok, err := f.CanUseWorkspace(ctx, tok, requested)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", authz.ErrNotInWorkspace
		}
		return requested, nil
	}
	names := f.workspaces[tok.Subject]
	if len(names) == 1 && names[0] != "" && names[0] != "*" {
		return names[0], nil
	}
	if len(names) == 0 {
		return "", authz.ErrNotInWorkspace
	}
	return "", authz.ErrWorkspaceRequired
}

// defaultAuthz lets the grant owner use any workspace, u-1 use lab, u-2 use lab and prod,
// and makes u-8 and u-9 platform admins.
func defaultAuthz() *fakeAuthz {
	return &fakeAuthz{
		workspaces: map[string][]string{"u-123": {"*"}, "u-1": {"lab"}, "u-2": {"lab", "prod"}},
		admins:     map[string]bool{"u-8": true, "u-9": true},
		readers:    map[string]bool{"u-7": true},
	}
}

// staticUsers serves SaFE Users by id. A missing id is a User that does not exist.
type staticUsers map[string]usercr.User

func (u staticUsers) Read(_ context.Context, userID string) (usercr.User, error) {
	return u[userID], nil
}

func TestOriginalCreateReportsFailureBeforeReplay(t *testing.T) {
	cases := []struct {
		name   string
		fail   error
		hold   bool
		status int
		reason string
		want   string
	}{
		{name: "workload failed", fail: errors.New("workload sbx-1 phase Failed: CapacityGone: allocation generation is Lost"), status: http.StatusInternalServerError, reason: "sandbox_create_failed", want: "CapacityGone"},
		{name: "pending timeout", hold: true, status: http.StatusServiceUnavailable, reason: "pending_timeout", want: "not running after 1s"},
		{name: "admission refused", fail: fmt.Errorf("%w: workload sbx-1: admission webhook \"pod-policy.example.com\" denied the request: PolicyRefused: host path is outside the workspace", ErrCreateRefused), status: http.StatusUnprocessableEntity, reason: "sandbox_refused", want: "denied the request: PolicyRefused"},
		// An answer the backend gives with its own status and code is the create's answer.
		{name: "backend needs SaFE", fail: grant.Op(http.StatusBadRequest, "safe_backend_required", "a privileged sandbox needs the SaFE Workload backend"), status: http.StatusBadRequest, reason: "safe_backend_required", want: "needs the SaFE Workload backend"},
		{name: "namespace not admitted", fail: grant.Op(http.StatusForbidden, "namespace_not_admitted", "namespace \"other\" is not served by this deployment"), status: http.StatusForbidden, reason: "namespace_not_admitted", want: "is not served by this deployment"},
		{name: "namespace admission not ready", fail: fmt.Errorf("create: %w", grant.Op(http.StatusServiceUnavailable, "namespace_admission_unavailable", "namespace admission is not ready, retry later")), status: http.StatusServiceUnavailable, reason: "namespace_admission_unavailable", want: "retry later"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 1, `{"pendingTimeoutSec":1}`)
			runner.fail = tc.fail
			if tc.hold {
				runner.hold = make(chan struct{})
			}
			body := CreateBody{TemplateID: "runner", Timeout: 60, Metadata: map[string]string{idempotencyMetadataKey: "once"}}
			_, _, err := svc.Create(context.Background(), keys["measurement"], body)
			var oe *grant.OpError
			if !errors.As(err, &oe) || oe.Status != tc.status || oe.Reason != tc.reason || !strings.Contains(oe.Detail, tc.want) {
				t.Fatalf("create=%v", err)
			}
			_, _, err = svc.Create(context.Background(), keys["measurement"], body)
			if !errors.As(err, &oe) || oe.Status != http.StatusGone || oe.Reason != "idempotency_key_spent" || !strings.HasPrefix(oe.Detail, "sbx-") || !strings.Contains(oe.Detail, ": "+tc.reason) || !strings.Contains(oe.Detail, tc.want) {
				t.Fatalf("replay=%v", err)
			}
		})
	}
}

// answerAfterDeadline is a runner whose create answers with err once its context ends.
type answerAfterDeadline struct {
	*fakeRunner
	err error
}

func (r answerAfterDeadline) Create(ctx context.Context, _ CreateRequest) (CreateResult, error) {
	<-ctx.Done()
	return CreateResult{}, r.err
}

// A create that passes its pending wait answers with the pending timeout, whatever
// status the runner answers with afterwards, and the sandbox ends with that reason.
func TestPendingTimeoutOutranksTheRunnersAnswer(t *testing.T) {
	svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 1, `{"pendingTimeoutSec":1}`)
	svc.runner = answerAfterDeadline{fakeRunner: runner,
		err: grant.Op(http.StatusBadRequest, "safe_backend_required", "a privileged sandbox needs the SaFE Workload backend")}
	body := CreateBody{TemplateID: "runner", Timeout: 60, Metadata: map[string]string{idempotencyMetadataKey: "once"}}
	_, _, err := svc.Create(context.Background(), keys["measurement"], body)
	var oe *grant.OpError
	if !errors.As(err, &oe) || oe.Status != http.StatusServiceUnavailable || oe.Reason != "pending_timeout" {
		t.Fatalf("create=%v", err)
	}
	_, _, err = svc.Create(context.Background(), keys["measurement"], body)
	if !errors.As(err, &oe) || oe.Status != http.StatusGone || !strings.Contains(oe.Detail, ": pending_timeout") {
		t.Fatalf("replay=%v", err)
	}
}

// A replay that reads the Workload while the expired create deletes it reports
// the pending timeout, not the deletion it observed.
func TestPendingTimeoutReplayDuringDeleteReportsPendingTimeout(t *testing.T) {
	svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 1, `{"pendingTimeoutSec":1}`)
	runner.hold = make(chan struct{})
	body := CreateBody{TemplateID: "runner", Timeout: 60, Metadata: map[string]string{idempotencyMetadataKey: "once"}}
	var replayErr error
	runner.onCancel = func() {
		runner.observed = WorkloadFinished
		runner.failure = "workload sbx-1 is being deleted: phase NotReady: In queue"
		_, _, replayErr = svc.Create(context.Background(), keys["measurement"], body)
	}
	_, _, err := svc.Create(context.Background(), keys["measurement"], body)
	var oe *grant.OpError
	if !errors.As(replayErr, &oe) || oe.Status != http.StatusGone || !strings.Contains(oe.Detail, ": pending_timeout") || strings.Contains(oe.Detail, "being deleted") {
		t.Fatalf("replay=%v", replayErr)
	}
	if !errors.As(err, &oe) || oe.Reason != "pending_timeout" || !strings.Contains(oe.Detail, "pendingTimeoutSec=1") {
		t.Fatalf("create=%v", err)
	}
}

// A sandbox a replay adopted as running before the pending deadline is not
// ended or deleted when the deadline passes.
func TestPendingDeadlineKeepsAdoptedRunningSandbox(t *testing.T) {
	svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 1, `{"pendingTimeoutSec":1}`)
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	body := CreateBody{TemplateID: "runner", Timeout: 60, Metadata: map[string]string{idempotencyMetadataKey: "once"}}
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Create(context.Background(), keys["measurement"], body)
		done <- err
	}()
	awaitStarted(t, runner.started, done)
	runner.observed = WorkloadRunning
	if _, status, err := svc.Create(context.Background(), keys["measurement"], body); err != nil || status != http.StatusCreated {
		t.Fatalf("replay status=%d err=%v", status, err)
	}
	time.Sleep(1500 * time.Millisecond)
	refs, err := svc.grants.ListRoleSandboxes(context.Background(), "gr-01jb7m9k2x", "measurement")
	if err != nil || len(refs) != 1 || refs[0].State != runtimev1alpha1.SandboxRunning {
		t.Fatalf("refs=%+v err=%v", refs, err)
	}
	close(runner.hold)
	if err := <-done; err != nil {
		t.Fatalf("create=%v", err)
	}
}

// endAt counts the sandbox timeout from the time it was first running.
func TestDetailEndAtCountsFromRunning(t *testing.T) {
	svc, _, _ := testPlane(t, 600, []int32{1}, 1)
	created := time.Date(2026, 11, 9, 3, 14, 0, 0, time.UTC)
	ref := runtimev1alpha1.GrantSandboxRef{
		ID: "sbx-1", StartedAt: metav1.NewTime(created), RunningAt: metav1.NewTime(created.Add(20 * time.Minute)), TimeoutSec: 600,
	}
	got := svc.detail(context.Background(), "gr-01jb7m9k2x", ref)
	if want := created.Add(30 * time.Minute).Format(time.RFC3339); got.EndAt != want || got.StartedAt != created.Add(20*time.Minute).Format(time.RFC3339) {
		t.Fatalf("startedAt=%s endAt=%s want endAt %s", got.StartedAt, got.EndAt, want)
	}
}

func TestReplayThatEndsTheRefKeepsTheReason(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
	failure := "workload sbx-1 phase Failed: CapacityGone: allocation generation is Lost"
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	runner.observed = WorkloadFinished
	runner.failure = failure
	runner.fail = errors.New(failure)
	body := CreateBody{TemplateID: "runner", Timeout: 60, Metadata: map[string]string{idempotencyMetadataKey: "once"}}
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Create(context.Background(), keys["measurement"], body)
		done <- err
	}()
	awaitStarted(t, runner.started, done)
	_, _, err := svc.Create(context.Background(), keys["measurement"], body)
	var oe *grant.OpError
	if !errors.As(err, &oe) || oe.Status != http.StatusGone || oe.Reason != "idempotency_key_spent" || !strings.HasPrefix(oe.Detail, "sbx-") || !strings.Contains(oe.Detail, failure) {
		t.Fatalf("replay=%v", err)
	}
	refs, err := svc.grants.ListRoleSandboxes(context.Background(), "gr-01jb7m9k2x", "measurement")
	if err != nil || len(refs) != 1 || !strings.Contains(refs[0].EndReason, "CapacityGone") {
		t.Fatalf("refs=%+v err=%v", refs, err)
	}
	close(runner.hold)
	if err := <-done; !errors.As(err, &oe) || oe.Status != http.StatusInternalServerError || !strings.Contains(oe.Detail, "CapacityGone") {
		t.Fatalf("create=%v", err)
	}
}

func TestReplayWithoutEndReasonNamesOnlyTheSandbox(t *testing.T) {
	svc, _, keys := testPlane(t, 600, []int32{1}, 1)
	key := keys["measurement"]
	created, status, err := svc.Create(context.Background(), key, CreateBody{
		TemplateID: "runner", Timeout: 60, Metadata: map[string]string{idempotencyMetadataKey: "once"},
	})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("status=%d err=%v", status, err)
	}
	if err := svc.grants.EndSandbox(context.Background(), "gr-01jb7m9k2x", created.SandboxID, ""); err != nil {
		t.Fatal(err)
	}
	_, _, err = svc.Create(context.Background(), key, CreateBody{
		TemplateID: "runner", Metadata: map[string]string{idempotencyMetadataKey: "once"},
	})
	var oe *grant.OpError
	if !errors.As(err, &oe) || oe.Status != http.StatusGone || oe.Reason != "idempotency_key_spent" || oe.Detail != created.SandboxID {
		t.Fatalf("replay=%v", err)
	}
}

func TestSealedFilesystemReadFollowsOutputs(t *testing.T) {
	inputs, outputs := []string{"/in"}, []string{"/out"}
	for _, filePath := range []string{"/in", "/in/..", "/", "/work", "/out/../in"} {
		body := []byte(`{"path":"` + filePath + `"}`)
		if SealedFilesystemRead("application/json", body, inputs, outputs) {
			t.Fatalf("json read allowed: %s", filePath)
		}
		if SealedFilesystemRead("application/connect+proto", connectPath(filePath), inputs, outputs) {
			t.Fatalf("proto read allowed: %s", filePath)
		}
	}
	if !SealedFilesystemRead("application/json", []byte(`{"path":"/out"}`), inputs, outputs) {
		t.Fatal("output root denied")
	}
	if !SealedFilesystemRead("application/connect+proto", connectPath("/out/a"), inputs, outputs) {
		t.Fatal("output child denied")
	}
	if SealedFilesystemRead("application/json", []byte("{"), inputs, outputs) {
		t.Fatal("malformed body allowed")
	}
}

func TestSealedFilesystemCallChecksMoveFields(t *testing.T) {
	inputs, outputs := []string{"/in"}, []string{"/out"}
	move := func(src, dst string) []byte {
		msg := append([]byte{0x0a, byte(len(src))}, src...)
		msg = append(append(msg, 0x12, byte(len(dst))), dst...)
		out := make([]byte, 5+len(msg))
		binary.BigEndian.PutUint32(out[1:5], uint32(len(msg)))
		copy(out[5:], msg)
		return out
	}
	const rpc = "/filesystem.Filesystem/Move"
	if SealedFilesystemCall(rpc, "application/connect+proto", move("/in/a", "/out/b"), inputs, outputs) {
		t.Fatal("move into outputs allowed")
	}
	if !SealedFilesystemCall(rpc, "application/connect+proto", move("/in/a", "/in/b"), inputs, outputs) {
		t.Fatal("move inside inputs denied")
	}
	if SealedFilesystemCall("/filesystem.Filesystem/WatchDir", "application/json", []byte(`{"path":"/out"}`), inputs, outputs) {
		t.Fatal("unchecked rpc allowed")
	}
}

func connectPath(filePath string) []byte {
	msg := append([]byte{0x0a, byte(len(filePath))}, filePath...)
	out := make([]byte, 5+len(msg))
	binary.BigEndian.PutUint32(out[1:5], uint32(len(msg)))
	copy(out[5:], msg)
	return out
}

func TestReplayWaitsWhilePending(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	body := CreateBody{TemplateID: "runner", Timeout: 60, Metadata: map[string]string{"agent-sandbox.io/idempotency-key": "once"}}
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Create(context.Background(), keys["measurement"], body)
		done <- err
	}()
	awaitStarted(t, runner.started, done)
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	_, _, err := svc.Create(ctx, keys["measurement"], body)
	if !grant.IsReason(err, "sandbox_unavailable") {
		t.Fatalf("err=%v", err)
	}
	close(runner.hold)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestCallerCancelKeepsThePendingSandbox(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	body := CreateBody{TemplateID: "runner", Timeout: 60, Metadata: map[string]string{"agent-sandbox.io/idempotency-key": "once"}}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Create(ctx, keys["measurement"], body)
		done <- err
	}()
	awaitStarted(t, runner.started, done)
	cancel()
	select {
	case err := <-done:
		t.Fatalf("caller cancel ended the create: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	replayed := make(chan error, 1)
	go func() {
		got, status, err := svc.Create(context.Background(), keys["measurement"], body)
		if err == nil && (status != http.StatusCreated || got.SandboxID == "") {
			err = errors.New("replay did not return the pending sandbox")
		}
		replayed <- err
	}()
	close(runner.hold)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := <-replayed; err != nil {
		t.Fatal(err)
	}
	if len(runner.deleted) != 0 || len(runner.created) != 1 {
		t.Fatalf("created=%d deleted=%v", len(runner.created), runner.deleted)
	}
}

func TestReplayAdoptsARunningWorkload(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	body := CreateBody{TemplateID: "runner", Timeout: 60, Metadata: map[string]string{
		idempotencyMetadataKey: "once",
		avoidNodesMetadata:     "elsewhere,node-a",
	}}
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Create(context.Background(), keys["measurement"], body)
		done <- err
	}()
	awaitStarted(t, runner.started, done)
	runner.observed = WorkloadRunning
	runner.node = "node-a"
	got, status, err := svc.Create(context.Background(), keys["measurement"], body)
	if err != nil || status != http.StatusCreated {
		t.Fatalf("status=%d err=%v", status, err)
	}
	detail, err := svc.Get(context.Background(), keys["measurement"], got.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Metadata[sameNodeMetadata] != "true" || detail.Metadata[nodeNameMetadata] != "node-a" {
		t.Fatalf("metadata=%v", detail.Metadata)
	}
	close(runner.hold)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestPromotePendingAppliesTheTimeout(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
	started := make(chan struct{})
	runner.started = started
	runner.hold = make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "runner", Timeout: 300})
		done <- err
	}()
	awaitStarted(t, started, done)
	refs, err := svc.grants.ListRoleSandboxes(context.Background(), "gr-01jb7m9k2x", "measurement")
	if err != nil || len(refs) != 1 || refs[0].State != runtimev1alpha1.SandboxPending {
		t.Fatalf("refs=%+v err=%v", refs, err)
	}
	runner.observed = WorkloadRunning
	if err := svc.PromotePending(context.Background(), "gr-01jb7m9k2x", refs[0]); err != nil {
		t.Fatal(err)
	}
	if len(runner.adopted) != 1 || runner.adopted[0] != 300*time.Second {
		t.Fatalf("adopted=%v", runner.adopted)
	}
	ref, err := svc.grants.Sandbox(context.Background(), "gr-01jb7m9k2x", "measurement", refs[0].ID)
	if err != nil || ref.State != runtimev1alpha1.SandboxRunning {
		t.Fatalf("ref=%+v err=%v", ref, err)
	}
	close(runner.hold)
	<-done
}

func TestSameNodeMarksOnlyAnAvoidedNode(t *testing.T) {
	cases := []struct {
		avoid string
		want  string
	}{
		{},
		{avoid: "elsewhere"},
		{avoid: "elsewhere,node-a", want: "true"},
		{avoid: "node-b; node-a", want: "true"},
	}
	for _, tc := range cases {
		t.Run(tc.avoid, func(t *testing.T) {
			svc, _, keys := testPlane(t, 600, []int32{1}, 1)
			md := map[string]string{}
			if tc.avoid != "" {
				md[avoidNodesMetadata] = tc.avoid
			}
			got, status, err := svc.Create(context.Background(), keys["measurement"], CreateBody{
				TemplateID: "runner", Timeout: 60, Metadata: md,
			})
			if err != nil || status != http.StatusCreated {
				t.Fatalf("status=%d err=%v", status, err)
			}
			ref, err := svc.grants.Sandbox(context.Background(), "gr-01jb7m9k2x", "measurement", got.SandboxID)
			if err != nil {
				t.Fatal(err)
			}
			if ref.Metadata[nodeNameMetadata] != "node-a" || ref.Metadata[sameNodeMetadata] != tc.want {
				t.Fatalf("metadata=%v", ref.Metadata)
			}
		})
	}
}

// preferred-node says whether the sandbox landed on a node its template
// prefers, and is left out when the template prefers none.
func TestPreferredNodeMarksTheLanding(t *testing.T) {
	cases := []struct {
		preferred string
		want      string
	}{
		{},
		{preferred: "node-b", want: "false"},
		{preferred: "node-b node-a", want: "true"},
	}
	for _, tc := range cases {
		t.Run(tc.preferred, func(t *testing.T) {
			svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
			runner.preferred = tc.preferred
			got, status, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "runner", Timeout: 60})
			if err != nil || status != http.StatusCreated {
				t.Fatalf("status=%d err=%v", status, err)
			}
			ref, err := svc.grants.Sandbox(context.Background(), "gr-01jb7m9k2x", "measurement", got.SandboxID)
			if err != nil {
				t.Fatal(err)
			}
			if v, ok := ref.Metadata[preferredNodeMetadata]; v != tc.want || ok != (tc.want != "") {
				t.Fatalf("metadata=%v", ref.Metadata)
			}
		})
	}
}

// A sandbox adopted from a running Workload is marked from the preferred
// nodes recorded on the Workload, like one created in this process.
func TestReplayMarksAPreferredNode(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	body := CreateBody{TemplateID: "runner", Timeout: 60, Metadata: map[string]string{idempotencyMetadataKey: "once"}}
	done := make(chan error, 1)
	go func() {
		_, _, err := svc.Create(context.Background(), keys["measurement"], body)
		done <- err
	}()
	awaitStarted(t, runner.started, done)
	runner.observed = WorkloadRunning
	runner.node = "node-b"
	runner.preferred = "node-b"
	got, status, err := svc.Create(context.Background(), keys["measurement"], body)
	if err != nil || status != http.StatusCreated {
		t.Fatalf("status=%d err=%v", status, err)
	}
	detail, err := svc.Get(context.Background(), keys["measurement"], got.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	if detail.Metadata[preferredNodeMetadata] != "true" || detail.Metadata[nodeNameMetadata] != "node-b" {
		t.Fatalf("metadata=%v", detail.Metadata)
	}
	close(runner.hold)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// A caller may not set agent-sandbox.io/preferred-node; preferred-node is its own key.
func TestPreferredNodeMetadataIsReserved(t *testing.T) {
	if err := checkCallerMetadata(map[string]string{preferredNodeMetadata: "true"}); !grant.IsReason(err, "metadata_reserved") {
		t.Fatalf("err=%v", err)
	}
	if err := checkCallerMetadata(map[string]string{"preferred-node": "true"}); err != nil {
		t.Fatalf("unprefixed key err=%v", err)
	}
}

func TestCreateReplayKillAndQuota(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 1)
	key := keys["measurement"]
	first, status, err := svc.Create(context.Background(), key, CreateBody{
		TemplateID: "runner", Timeout: 60,
		Metadata: map[string]string{"agent-sandbox.io/idempotency-key": "once", "agent-sandbox.io/team": "a"},
		EnvVars:  map[string]string{"FOO": "1"},
	})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("status=%d err=%v", status, err)
	}
	if first.EnvdAccessToken == "" || first.ClientID != first.SandboxID || first.Domain != first.SandboxID || first.Alias != "runner" {
		t.Fatalf("first=%+v", first)
	}
	if first.TemplateID != "ar-01ja-runner-g1" || first.EnvdVersion != "0.5.2" {
		t.Fatalf("first=%+v", first)
	}
	created := runner.created[0]
	if len(runner.created) != 1 || created.Env["FOO"] != "1" || created.UserID != "u-123" ||
		created.Role != "measurement" || created.SessionID != "s-8f2a" || created.Workspace != "pool-gpu-2" ||
		created.GrantID != "gr-01jb7m9k2x" || created.Attestation == "" {
		t.Fatalf("created=%+v", runner.created)
	}
	ref, err := svc.grants.Sandbox(context.Background(), "gr-01jb7m9k2x", "measurement", first.SandboxID)
	if err != nil || ref.PendingTimeoutSec != int64(defaultPendingWait/time.Second) {
		t.Fatalf("ref=%+v err=%v", ref, err)
	}
	if ref.Metadata["agent-sandbox.io/signing-public-key"] != "" || ref.Metadata["agent-sandbox.io/same-node"] != "" || ref.Metadata["agent-sandbox.io/node-name"] != "node-a" {
		t.Fatalf("unsealed metadata=%v", ref.Metadata)
	}
	second, status, err := svc.Create(context.Background(), key, CreateBody{
		TemplateID: "runner", Metadata: map[string]string{"agent-sandbox.io/idempotency-key": "once"},
		EnvVars: map[string]string{"FOO": "1"},
	})
	if err != nil || status != http.StatusCreated || second.SandboxID != first.SandboxID || second.EnvdAccessToken == "" {
		t.Fatalf("status=%d err=%v second=%+v", status, err, second)
	}
	connected, err := svc.Connect(context.Background(), key, first.SandboxID)
	if err != nil || connected.EnvdAccessToken == "" {
		t.Fatal(err)
	}
	for _, token := range []string{first.EnvdAccessToken, second.EnvdAccessToken, connected.EnvdAccessToken} {
		if _, err := svc.grants.LookupAccess(context.Background(), first.SandboxID, token); err != nil {
			t.Fatalf("token rejected after connect: %v", err)
		}
	}
	if len(runner.created) != 1 {
		t.Fatalf("replay created again: %d", len(runner.created))
	}
	listed, err := svc.List(context.Background(), key, "agent-sandbox.io/team=a", "", "", 0)
	if err != nil || len(listed.Sandboxes) != 1 || listed.Sandboxes[0].State != runtimev1alpha1.SandboxRunning {
		t.Fatalf("listed=%+v err=%v", listed, err)
	}
	if listed.Sandboxes[0].StartedAt == "" || listed.Sandboxes[0].EndAt == "" || listed.Sandboxes[0].CPUCount < 1 || listed.Sandboxes[0].MemoryMB < 128 || listed.Sandboxes[0].Metadata["agent-sandbox.io/team"] != "a" {
		t.Fatalf("listed=%+v", listed.Sandboxes[0])
	}
	if listed.Sandboxes[0].Metadata["agent-sandbox.io/signing-public-key"] != "" || listed.Sandboxes[0].Metadata["agent-sandbox.io/same-node"] != "" || listed.Sandboxes[0].Metadata["agent-sandbox.io/node-name"] != "node-a" {
		t.Fatalf("metadata=%v", listed.Sandboxes[0].Metadata)
	}
	if created.SigningKeyPEM != "" {
		t.Fatal("unsealed sandbox received a signing key")
	}
	_, _, err = svc.Create(context.Background(), key, CreateBody{
		TemplateID: "runner", Metadata: map[string]string{"agent-sandbox.io/idempotency-key": "other"},
	})
	if !grant.IsReason(err, "grant_quota_exceeded") || !strings.HasPrefix(err.Error(), "grant_quota_exceeded") {
		t.Fatalf("err=%v", err)
	}
	other, err := svc.Get(context.Background(), keys["dev"], first.SandboxID)
	if other.SandboxID != "" || !grant.IsReason(err, "sandbox_not_found") {
		t.Fatalf("other=%+v err=%v", other, err)
	}
	if err := svc.Kill(context.Background(), key, first.SandboxID); err != nil {
		t.Fatal(err)
	}
	if err := svc.Kill(context.Background(), key, first.SandboxID); !grant.IsReason(err, "sandbox_not_found") {
		t.Fatalf("repeated kill err=%v", err)
	}
	if len(runner.deleted) != 2 {
		t.Fatalf("deleted=%v", runner.deleted)
	}
	got, err := svc.Detail(context.Background(), key, first.SandboxID)
	if err != nil || got.State != runtimev1alpha1.SandboxEnded || got.EndReason != "killed" {
		t.Fatalf("got=%+v err=%v", got, err)
	}
	_, err = svc.grants.LookupAccess(context.Background(), first.SandboxID, first.EnvdAccessToken)
	var ended *grant.OpError
	if !errors.As(err, &ended) || ended.Status != http.StatusBadGateway || !strings.Contains(ended.Error(), "was not found") {
		t.Fatalf("killed data plane err=%v", err)
	}
	listed, err = svc.List(context.Background(), key, "", "", "", 0)
	if err != nil || len(listed.Sandboxes) != 0 {
		t.Fatalf("listed=%+v err=%v", listed, err)
	}
	_, _, err = svc.Create(context.Background(), key, CreateBody{
		TemplateID: "ar-01ja-runner-g1", Metadata: map[string]string{"agent-sandbox.io/idempotency-key": "once"},
		EnvVars: map[string]string{"FOO": "1"},
	})
	var spent *grant.OpError
	if !errors.As(err, &spent) || spent.Status != http.StatusGone || spent.Reason != "idempotency_key_spent" || spent.Detail != first.SandboxID+": killed" {
		t.Fatalf("err=%v", err)
	}
	if _, err := svc.Connect(context.Background(), key, first.SandboxID); !grant.IsReason(err, "sandbox_not_found") {
		t.Fatalf("connect err=%v", err)
	}
}

func TestListFiltersHyperloomMetadata(t *testing.T) {
	svc, _, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	for _, purpose := range []string{"measure", "other"} {
		_, _, err := svc.Create(context.Background(), key, CreateBody{
			TemplateID: "ar-01ja-runner-g1",
			Metadata: map[string]string{
				"agent-sandbox.io/idempotency-key": purpose,
				"hyperloom.run-id":                 "run-9",
				"hyperloom.purpose":                purpose,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	listed, err := svc.List(context.Background(), key, "hyperloom.run-id=run-9&hyperloom.purpose=measure", "", "", 0)
	if err != nil || len(listed.Sandboxes) != 1 || listed.Sandboxes[0].Metadata["hyperloom.purpose"] != "measure" {
		t.Fatalf("listed=%+v err=%v", listed, err)
	}
}

func TestCreateKeepsFreeFormMetadataRefusesEnvAndLowersTimeout(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1, 8}, 4)
	key := keys["measurement"]
	md := map[string]string{"node-name": "n1", "idempotency-key": "once", "other": "x"}
	for _, k := range []string{nodeNameMetadata, signingPublicKeyMetadata, ownerUserMetadata} {
		forged := map[string]string{k: "x"}
		for name, value := range md {
			forged[name] = value
		}
		_, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: forged})
		if !grant.IsReason(err, "metadata_reserved") {
			t.Fatalf("platform metadata %s err=%v", k, err)
		}
	}
	created, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: md})
	if err != nil {
		t.Fatalf("free-form metadata err=%v", err)
	}
	got, err := svc.Detail(context.Background(), key, created.SandboxID)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"node-name", "idempotency-key", "other"} {
		if got.Metadata[k] != md[k] {
			t.Fatalf("metadata %s=%q", k, got.Metadata[k])
		}
	}
	_, _, err = svc.Create(context.Background(), key, CreateBody{TemplateID: "runner"})
	if !grant.IsReason(err, "template_not_allowed") {
		t.Fatalf("err=%v", err)
	}
	_, _, err = svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", EnvVars: map[string]string{"BAR": "1"}})
	if !grant.IsReason(err, "env_not_allowed") {
		t.Fatalf("err=%v", err)
	}
	_, _, err = svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Timeout: 1000})
	if err != nil || runner.created[len(runner.created)-1].Timeout != 600*time.Second {
		t.Fatalf("create above the grant cap: %v, requests = %+v", err, runner.created)
	}
}

func TestSealedTemplateGetsSigningKey(t *testing.T) {
	svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 1, `{"sealed":true,"inputs":["/in"],"outputs":["/out"]}`)
	_, status, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "runner"})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("status=%d err=%v", status, err)
	}
	ref, err := svc.grants.Sandbox(context.Background(), "gr-01jb7m9k2x", "measurement", runner.created[0].SandboxID)
	if err != nil || !strings.Contains(ref.Metadata["agent-sandbox.io/signing-public-key"], "BEGIN PUBLIC KEY") {
		t.Fatalf("metadata=%v err=%v", ref.Metadata, err)
	}
	if !strings.Contains(runner.created[0].SigningKeyPEM, "BEGIN PRIVATE KEY") {
		t.Fatal("sealed sandbox did not receive a signing key")
	}
}

func TestCreateClampsDefaultTimeoutToGrant(t *testing.T) {
	svc, runner, keys := testPlane(t, 120, []int32{1}, 1)
	created, status, err := svc.Create(context.Background(), keys["measurement"], CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Metadata:   map[string]string{"agent-sandbox.io/avoid-nodes": "node-a, node-b"},
	})
	if err != nil || status != http.StatusCreated || created.Alias != "ar-01ja-runner-g1" {
		t.Fatalf("status=%d err=%v alias=%s", status, err, created.Alias)
	}
	if runner.created[0].AvoidNodes != "node-a node-b" {
		t.Fatalf("avoid=%q", runner.created[0].AvoidNodes)
	}
	if len(runner.created) != 1 || runner.created[0].Timeout != 120*time.Second {
		t.Fatalf("created=%+v", runner.created)
	}
}

// TestCreateOnAGrantWithoutACapTakesTheUserLifetime checks a create without a
// timeout on a grant without a lifetime cap gets the built-in max lifetime of
// a user.
func TestCreateOnAGrantWithoutACapTakesTheUserLifetime(t *testing.T) {
	svc, runner, keys := testPlane(t, 0, []int32{1}, 1)
	if _, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "ar-01ja-runner-g1"}); err != nil {
		t.Fatal(err)
	}
	if got := runner.created[0].Timeout; got != 12*time.Hour {
		t.Fatalf("timeout = %s, want 12h", got)
	}
}

func TestTemplateMissingIsUnavailable(t *testing.T) {
	svc, runner, keys := testPlane(t, 0, []int32{1}, 2)
	runner.fail = ErrTemplateMissing
	_, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "ar-01ja-runner-g1"})
	if !grant.IsReason(err, "template_unavailable") {
		t.Fatalf("err=%v", err)
	}
}

func TestQuotaMessageBody(t *testing.T) {
	gin.SetMode(gin.TestMode)
	svc, _, keys := testPlane(t, 600, []int32{1}, 1)
	h := NewHandler(svc)
	r := gin.New()
	h.Mount(r)
	body := []byte(`{"templateID":"ar-01ja-runner-g1","timeout":30}`)
	for i := 0; i < 2; i++ {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/sandboxes", bytes.NewReader(body))
		req.Header.Set("X-API-KEY", keys["measurement"])
		r.ServeHTTP(w, req)
		if i == 0 && w.Code != http.StatusCreated {
			t.Fatalf("first=%d %s", w.Code, w.Body.String())
		}
		if i == 1 {
			if w.Code != http.StatusTooManyRequests || !strings.Contains(w.Body.String(), `"message":"grant_quota_exceeded:`) {
				t.Fatalf("second=%d %s", w.Code, w.Body.String())
			}
		}
	}
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/sandboxes", bytes.NewReader(body))
	r.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("missing key=%d %s", w.Code, w.Body.String())
	}
}

func TestSandboxCreateAcceptsBearerAPIKey(t *testing.T) {
	gin.SetMode(gin.TestMode)
	svc, _, keys := testPlane(t, 600, []int32{1}, 2)
	h := NewHandler(svc)
	r := gin.New()
	h.Mount(r)
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/sandboxes", strings.NewReader(`{"templateID":"ar-01ja-runner-g1","timeout":30}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+keys["measurement"])
	r.ServeHTTP(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("bearer create=%d %s", w.Code, w.Body.String())
	}
}

func TestSandboxCreatePrefersAPIKeyOverBearer(t *testing.T) {
	gin.SetMode(gin.TestMode)
	svc, _, keys := testPlane(t, 600, []int32{1}, 2)
	h := NewHandler(svc)
	r := gin.New()
	h.Mount(r)
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/sandboxes", strings.NewReader(`{"templateID":"ar-01ja-runner-g1","timeout":30}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer not-a-platform-key")
	req.Header.Set("X-API-KEY", keys["measurement"])
	r.ServeHTTP(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("api key with bearer=%d %s", w.Code, w.Body.String())
	}
}

func TestSandboxCreateAcceptsIdentityKeyAsBearer(t *testing.T) {
	gin.SetMode(gin.TestMode)
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-alice": {Subject: "u-1", Email: "alice@example.com"}}}
	plane, _, _ := ownerPlane(t, ids, samplePolicy())
	r := gin.New()
	NewHandler(plane).Mount(r)
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/sandboxes", strings.NewReader(`{"templateID":"runner","timeout":30}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer ak-alice")
	r.ServeHTTP(w, req)
	if w.Code != http.StatusCreated || ids.calls != 1 {
		t.Fatalf("identity bearer=%d calls=%d %s", w.Code, ids.calls, w.Body.String())
	}
}

func TestMissingSandboxCredentialNamesBothHeaders(t *testing.T) {
	gin.SetMode(gin.TestMode)
	svc, _, _ := testPlane(t, 600, []int32{1}, 1)
	h := NewHandler(svc)
	r := gin.New()
	h.Mount(r)
	w := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/sandboxes", strings.NewReader(`{"templateID":"ar-01ja-runner-g1","timeout":30}`))
	r.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized || !strings.Contains(w.Body.String(), "X-API-KEY") || !strings.Contains(w.Body.String(), "Authorization") {
		t.Fatalf("missing=%d %s", w.Code, w.Body.String())
	}
}

func TestV2RoutesReachHandlers(t *testing.T) {
	gin.SetMode(gin.TestMode)
	svc, _, keys := testPlane(t, 600, []int32{1}, 2)
	h := NewHandler(svc)
	r := gin.New()
	h.Mount(r)
	key := keys["measurement"]
	body := `{"templateID":"ar-01ja-runner-g1","timeout":30}`
	cases := []struct {
		method string
		path   string
		want   int
	}{
		{http.MethodPost, "/v2/sandboxes", http.StatusCreated},
		{http.MethodGet, "/v2/sandboxes", http.StatusOK},
		{http.MethodPost, "/v2/sandboxes/missing/connect", http.StatusNotFound},
	}
	for _, tc := range cases {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-API-KEY", key)
		r.ServeHTTP(w, req)
		if w.Code != tc.want || strings.Contains(w.Body.String(), "page not found") {
			t.Fatalf("%s %s=%d %s", tc.method, tc.path, w.Code, w.Body.String())
		}
		if tc.method == http.MethodGet && tc.path == "/v2/sandboxes" && !strings.HasPrefix(strings.TrimSpace(w.Body.String()), "[") {
			t.Fatalf("list body %s", w.Body.String())
		}
	}
}

func TestSealedAllowsFilesOnly(t *testing.T) {
	if SealedAllows(http.MethodPost, "/api/execute", true, []string{"/in"}, []string{"/out"}) {
		t.Fatal("execute allowed")
	}
	if SealedAllows(http.MethodGet, "/files?path=/in/a", true, []string{"/in"}, []string{"/out"}) {
		t.Fatal("input read allowed")
	}
	if !SealedAllows(http.MethodPut, "/files?path=/in/a", true, []string{"/in"}, []string{"/out"}) {
		t.Fatal("input write denied")
	}
	if SealedAllows(http.MethodPut, "/files?path=/in", true, []string{"/in"}, []string{"/out"}) {
		t.Fatal("input root write allowed")
	}
	if SealedAllows(http.MethodPut, "/files/out/b", true, []string{"/in"}, []string{"/out"}) {
		t.Fatal("output write allowed")
	}
	if !SealedAllows(http.MethodGet, "/files?path=/out/b", true, []string{"/in"}, []string{"/out"}) {
		t.Fatal("output read denied")
	}
	if SealedAllows(http.MethodGet, "/files?path=/out/../in/a", true, []string{"/in"}, []string{"/out"}) {
		t.Fatal("traversal read allowed")
	}
	if SealedAllows(http.MethodPost, "/process.Process/Start", true, nil, nil) {
		t.Fatal("sealed process rpc")
	}
	for _, rawPath := range []string{
		"/api/session/create",
		"/api/session/s1/exec",
		"/api/terminal/t1/send_keys",
		"/api/jobs",
		"/health",
	} {
		if SealedAllows(http.MethodPost, rawPath, true, []string{"/in"}, []string{"/out"}) {
			t.Fatalf("sealed route allowed: %s", rawPath)
		}
	}
	if !SealedAllows(http.MethodPost, "/filesystem.Filesystem/Stat", true, []string{"/in"}, []string{"/out"}) {
		t.Fatal("filesystem rpc path is enforced in envd")
	}
	if SealedFileAllows(http.MethodGet, "/in/a", []string{"/in"}, []string{"/out"}) {
		t.Fatal("read input")
	}
	if !SealedFileAllows(http.MethodPost, "/in/a", []string{"/in"}, []string{"/out"}) {
		t.Fatal("write input")
	}
	if SealedFileAllows(http.MethodPost, "/in", []string{"/in"}, []string{"/out"}) {
		t.Fatal("write input root")
	}
	for _, filePath := range []string{"/in/../secret", "/in/sub/../../secret"} {
		if SealedFileAllows(http.MethodGet, filePath, []string{"/in"}, []string{"/out"}) {
			t.Fatalf("traversal allowed: %s", filePath)
		}
		if SealedAllows(http.MethodGet, "/files?path="+url.QueryEscape(filePath), true, []string{"/in"}, []string{"/out"}) {
			t.Fatalf("HTTP traversal allowed: %s", filePath)
		}
	}
	if !SealedAllows(http.MethodPost, "/api/execute", false, nil, nil) {
		t.Fatal("unsealed denied")
	}
}

func TestListLimitAndMetadataLiterals(t *testing.T) {
	svc, _, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	_, _, err := svc.Create(context.Background(), key, CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Metadata: map[string]string{
			"agent-sandbox.io/idempotency-key": "plus",
			"hyperloom.run-id":                 "a+b",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	listed, err := svc.List(context.Background(), key, "hyperloom.run-id=a%2Bb", "", "", math.MaxInt)
	if err != nil || len(listed.Sandboxes) != 1 || listed.Sandboxes[0].Metadata["hyperloom.run-id"] != "a+b" {
		t.Fatalf("listed=%+v err=%v", listed, err)
	}
	listed, err = svc.List(context.Background(), key, "", "", encodeOffset(math.MaxInt), math.MaxInt)
	if err != nil || len(listed.Sandboxes) != 0 {
		t.Fatalf("listed=%+v err=%v", listed, err)
	}
	got, err := parseMetadataQuery("hyperloom.run-id=a%26b&hyperloom.purpose=a%3Db&note=a%25b")
	if err != nil || got["hyperloom.run-id"] != "a&b" || got["hyperloom.purpose"] != "a=b" || got["note"] != "a%b" {
		t.Fatalf("got=%v err=%v", got, err)
	}
}

func TestKillWithoutRunner(t *testing.T) {
	svc, _, keys := testPlane(t, 600, []int32{1}, 1)
	key := keys["measurement"]
	created, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Timeout: 30})
	if err != nil {
		t.Fatal(err)
	}
	svc.runner = nil
	if err := svc.Kill(context.Background(), key, created.SandboxID); !grant.IsReason(err, "sandbox_unavailable") {
		t.Fatalf("err=%v", err)
	}
	got, err := svc.Get(context.Background(), key, created.SandboxID)
	if err != nil || got.State != runtimev1alpha1.SandboxRunning {
		t.Fatalf("got=%+v err=%v", got, err)
	}
}

// A grant that lists the app's workspace first must still place a template's
// sandbox in the workspace that template names (measurement
// sandboxes of a pool-gpu-2 template landed in pool-gpu).
func TestGrantSandboxRunsInTheTemplateWorkspace(t *testing.T) {
	svc, runner, keys := testPlaneInWorkspaces(t, 600, []int32{1}, 2, `{"workspace":"pool-gpu-2"}`, []string{"pool-gpu", "pool-gpu-2"})
	if _, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "runner", Timeout: 60}); err != nil {
		t.Fatalf("create=%v", err)
	}
	if len(runner.created) != 1 || runner.created[0].Workspace != "pool-gpu-2" {
		t.Fatalf("created=%+v, want one sandbox in pool-gpu-2", runner.created)
	}
}

// A template that names no workspace keeps the grant's first one.
func TestGrantSandboxWithoutTemplateWorkspaceUsesTheFirstListed(t *testing.T) {
	svc, runner, keys := testPlaneInWorkspaces(t, 600, []int32{1}, 2, `{}`, []string{"pool-gpu-2", "pool-gpu"})
	if _, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "runner", Timeout: 60}); err != nil {
		t.Fatalf("create=%v", err)
	}
	if len(runner.created) != 1 || runner.created[0].Workspace != "pool-gpu-2" {
		t.Fatalf("created=%+v, want one sandbox in pool-gpu-2", runner.created)
	}
}

// A template workspace outside the grant's list was never attested: refused, nothing created.
func TestGrantSandboxTemplateWorkspaceOutsideTheGrantIsRefused(t *testing.T) {
	svc, runner, keys := testPlaneInWorkspaces(t, 600, []int32{1}, 2, `{"workspace":"other-ws"}`, []string{"pool-gpu", "pool-gpu-2"})
	_, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "runner", Timeout: 60})
	var oe *grant.OpError
	if !errors.As(err, &oe) || oe.Status != http.StatusForbidden || oe.Reason != "workspace_not_allowed" {
		t.Fatalf("create=%v, want 403 workspace_not_allowed", err)
	}
	if len(runner.created) != 0 {
		t.Fatalf("created=%+v, want none", runner.created)
	}
}
