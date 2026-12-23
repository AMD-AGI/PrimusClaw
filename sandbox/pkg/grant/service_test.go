// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"errors"

	"github.com/golang-jwt/jwt/v5"

	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/audit"
	"sigs.k8s.io/agent-sandbox/pkg/authz"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

type staticAuth struct{}

func (staticAuth) Authenticate(context.Context, string) error { return nil }

type staticIdentity struct{}

func (staticIdentity) Introspect(context.Context, string) (identity.Token, error) {
	return identity.Token{Subject: "u-123", Username: "alice"}, nil
}

// workspaceReviewer allows use of the listed workspaces and nothing else.
type workspaceReviewer struct {
	allow []string
}

func (r workspaceReviewer) Create(_ context.Context, sar *authorizationv1.SubjectAccessReview, _ metav1.CreateOptions) (*authorizationv1.SubjectAccessReview, error) {
	out := sar.DeepCopy()
	a := sar.Spec.ResourceAttributes
	out.Status.Allowed = a != nil && a.Resource == "workspaces" && a.Verb == "use" && contains(r.allow, a.Name)
	return out, nil
}

type memRecord struct {
	mu     sync.Mutex
	events []string
	full   []*audit.AuditEvent
}

func (m *memRecord) Record(_ context.Context, event *audit.AuditEvent) {
	m.mu.Lock()
	m.events = append(m.events, event.EventType)
	m.full = append(m.full, event)
	m.mu.Unlock()
}

type memExists struct {
	gone map[string]bool
}

func (m memExists) Exists(_ context.Context, ref SandboxRef) (bool, error) {
	return !m.gone[ref.ID], nil
}

type memReclaimer struct {
	mu  sync.Mutex
	ids []string
}

func (m *memReclaimer) Reclaim(_ context.Context, ref SandboxRef) error {
	m.mu.Lock()
	m.ids = append(m.ids, ref.ID)
	m.mu.Unlock()
	return nil
}

type failOnceReclaimer struct {
	calls int
}

func (r *failOnceReclaimer) Reclaim(_ context.Context, _ SandboxRef) error {
	r.calls++
	if r.calls == 1 {
		return errors.New("temporary delete failure")
	}
	return nil
}

func testService(t *testing.T, now time.Time, intercept ...interceptor.Funcs) (*Service, *ecdsa.PrivateKey, *memRecord, *memReclaimer) {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	builder := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{})
	if len(intercept) == 1 {
		builder = builder.WithInterceptorFuncs(intercept[0])
	}
	cl := builder.Build()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	checker, err := NewJWKSChecker(jwksFor(t, &priv.PublicKey))
	if err != nil {
		t.Fatal(err)
	}
	rec := &memRecord{}
	reclaimer := &memReclaimer{}
	svc := New(Options{
		Client:      cl,
		Namespace:   "agent-sandbox-system",
		DataKey:     bytes32('k'),
		Authn:       staticAuth{},
		Attest:      checker,
		Identity:    staticIdentity{},
		Authz:       authz.NewClient(workspaceReviewer{allow: []string{"lab", "prod"}}, "primus:"),
		ReviewOwner: true,
		Reclaimer:   reclaimer,
		Record:      rec,
		Now:         func() time.Time { return now },
	})
	return svc, priv, rec, reclaimer
}

func bytes32(b byte) []byte {
	key := make([]byte, 32)
	for i := range key {
		key[i] = b
	}
	return key
}

func jwksFor(t *testing.T, pub *ecdsa.PublicKey) []byte {
	t.Helper()
	x := base64.RawURLEncoding.EncodeToString(pub.X.FillBytes(make([]byte, 32)))
	y := base64.RawURLEncoding.EncodeToString(pub.Y.FillBytes(make([]byte, 32)))
	doc := map[string]any{
		"keys": []map[string]string{{
			"kty": "EC", "crv": "P-256", "kid": "test", "alg": "ES256", "x": x, "y": y,
		}},
	}
	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func signGrant(t *testing.T, priv *ecdsa.PrivateKey, req IssueRequest) string {
	t.Helper()
	return signGrantShape(t, priv, req, []string{"PyTorchJob", "Sandbox"}, 8)
}

func signGrantShape(t *testing.T, priv *ecdsa.PrivateKey, req IssueRequest, kinds []string, maxGPUs int) string {
	t.Helper()
	claims := grantClaims{
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    attestationIssuer,
			Audience:  jwt.ClaimStrings{attestationAudience},
			Subject:   req.Owner.UserID,
			ID:        req.GrantID,
			ExpiresAt: jwt.NewNumericDate(req.ExpiresAt),
			IssuedAt:  jwt.NewNumericDate(req.ExpiresAt.Add(-time.Hour)),
		},
		Workspaces:        req.Owner.Workspaces,
		Kinds:             kinds,
		MaxGPUsPerSandbox: maxGPUs,
	}
	token := jwt.NewWithClaims(jwt.SigningMethodES256, claims)
	token.Header["kid"] = "test"
	signed, err := token.SignedString(priv)
	if err != nil {
		t.Fatal(err)
	}
	return signed
}

func sampleRequest(expires time.Time) IssueRequest {
	return IssueRequest{
		GrantID:     "gr-01jb7m9k2x",
		Owner:       OwnerRequest{UserID: "u-123", Workspaces: []string{"lab"}},
		PlatformKey: "ak-test",
		Issuer:      IssuerRequest{SessionID: "s-8f2a", AppRunID: "ar-01ja"},
		Roles: map[string]RoleRequest{
			"measurement": {Templates: []string{"runner"}, MaxSandboxes: 16, MaxGPUs: 128},
		},
		Templates:      []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1, 8}}},
		GPUHoursBudget: 1,
		ExpiresAt:      expires,
		Attestation:    "placeholder",
	}
}

func TestExpandTemplatesUsesDNSName(t *testing.T) {
	const runID = "ktsk_01m5y2heq8zekk0js2n9nw51ey"
	roles, expanded, _, err := expandTemplates(runID, map[string]RoleRequest{
		"measurement": {Templates: []string{"runner"}, MaxSandboxes: 1, MaxGPUs: 1},
	}, []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1}}})
	if err != nil {
		t.Fatal(err)
	}
	want := "ktsk-01m5y2heq8zekk0js2n9nw51ey-runner-g1"
	if got := expanded["runner"]; len(got) != 1 || got[0] != want || strings.Contains(got[0], "_") {
		t.Fatalf("expanded=%v", got)
	}
	if roles["measurement"].Templates[0] != want {
		t.Fatalf("role=%v", roles["measurement"].Templates)
	}
}

// assertTemplatesByRole checks that sampleRequest's names are listed under its role, not its template.
func assertTemplatesByRole(t *testing.T, got map[string][]string) {
	t.Helper()
	names := got["measurement"]
	if len(got) != 1 || len(names) != 2 || names[0] != "ar-01ja-runner-g1" || names[1] != "ar-01ja-runner-g8" {
		t.Fatalf("templates=%v", got)
	}
}

func TestIssueReturnsKeysOnce(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, rec, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	ctx := context.Background()

	first, status, err := svc.Issue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if status != 201 || first.Keys["measurement"] == "" {
		t.Fatalf("status=%d keys=%v", status, first.Keys)
	}
	assertTemplatesByRole(t, first.Templates)

	again, status, err := svc.Issue(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if status != 200 || again.Keys != nil {
		t.Fatalf("replay status=%d keys=%v", status, again.Keys)
	}
	assertTemplatesByRole(t, again.Templates)
	if len(rec.events) != 1 || rec.events[0] != audit.EventGrantCreated {
		t.Fatalf("events=%v", rec.events)
	}

	grantID, role, err := svc.LookupKey(ctx, first.Keys["measurement"])
	if err != nil || grantID != req.GrantID || role != "measurement" {
		t.Fatalf("lookup %s %s %v", grantID, role, err)
	}
}

func TestIssueReplayMatchesExecutionSpec(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.MaxSandboxSeconds = 600
	req.Templates[0].Spec = json.RawMessage(`{"fromImage":"image:v1"}`)
	req.Attestation = signGrant(t, priv, req)
	ctx := context.Background()
	if _, status, err := svc.Issue(ctx, req); err != nil || status != 201 {
		t.Fatalf("issue status=%d err=%v", status, err)
	}

	resigned := cloneIssue(req)
	resigned.Attestation = signGrant(t, priv, resigned)
	if resigned.Attestation == req.Attestation {
		t.Fatal("re-sign produced the same token")
	}
	again, status, err := svc.Issue(ctx, resigned)
	if err != nil || status != 200 || again.Keys != nil {
		t.Fatalf("resigned replay status=%d keys=%v err=%v", status, again.Keys, err)
	}

	cases := []struct {
		name string
		edit func(*IssueRequest)
	}{
		{"session", func(r *IssueRequest) { r.Issuer.SessionID = "s-other" }},
		{"app run", func(r *IssueRequest) { r.Issuer.AppRunID = "ar-other" }},
		{"workspace", func(r *IssueRequest) { r.Owner.Workspaces = []string{"prod"} }},
		{"budget", func(r *IssueRequest) { r.GPUHoursBudget = 2 }},
		{"lifetime", func(r *IssueRequest) { r.MaxSandboxSeconds = 60 }},
		{"cards", func(r *IssueRequest) { r.Templates[0].PerGPUCount = []int32{1} }},
		{"image", func(r *IssueRequest) { r.Templates[0].Spec = json.RawMessage(`{"fromImage":"image:v2"}`) }},
		{"caps", func(r *IssueRequest) {
			r.Roles["measurement"] = RoleRequest{Templates: []string{"runner"}, MaxSandboxes: 1, MaxGPUs: 1}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			next := cloneIssue(req)
			tc.edit(&next)
			next.Attestation = signGrant(t, priv, next)
			_, _, err := svc.Issue(ctx, next)
			if !IsReason(err, "grant_conflict") {
				t.Fatalf("err=%v", err)
			}
		})
	}
}

func cloneIssue(req IssueRequest) IssueRequest {
	out := req
	out.Owner.Workspaces = append([]string(nil), req.Owner.Workspaces...)
	out.Roles = make(map[string]RoleRequest, len(req.Roles))
	for role, cap := range req.Roles {
		cap.Templates = append([]string(nil), cap.Templates...)
		out.Roles[role] = cap
	}
	out.Templates = append([]TemplateRequest(nil), req.Templates...)
	for i := range out.Templates {
		out.Templates[i].PerGPUCount = append([]int32(nil), req.Templates[i].PerGPUCount...)
		out.Templates[i].Spec = append(json.RawMessage(nil), req.Templates[i].Spec...)
	}
	return out
}

func TestIssueRejectsAttestationShape(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrantShape(t, priv, req, []string{"PyTorchJob"}, 8)
	if _, _, err := svc.Issue(context.Background(), req); !IsReason(err, "attestation_invalid") {
		t.Fatalf("kinds err=%v", err)
	}
	req.Attestation = signGrantShape(t, priv, req, []string{"Sandbox"}, 1)
	if _, _, err := svc.Issue(context.Background(), req); !IsReason(err, "attestation_invalid") {
		t.Fatalf("gpu err=%v", err)
	}
}

func TestIssueRejectsExistingTemplateAboveGPUCap(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	ci := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "ar-01ja-eval-g8", Namespace: svc.namespace},
		Spec: runtimev1alpha1.CodeInterpreterSpec{
			GPU: &runtimev1alpha1.GPUConfig{Count: 16},
		},
	}
	if err := svc.client.Create(context.Background(), ci); err != nil {
		t.Fatal(err)
	}
	req := sampleRequest(now.Add(time.Hour))
	req.GrantID = "gr-gpu-cap"
	req.Roles = map[string]RoleRequest{
		"measurement": {Templates: []string{"eval-g8"}, MaxSandboxes: 1, MaxGPUs: 16},
	}
	req.Templates = []TemplateRequest{{Name: "eval-g8"}}
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); !IsReason(err, "attestation_invalid") {
		t.Fatalf("err=%v", err)
	}
}

func TestIssueRejectsClusterRoleAboveGPUCap(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	for name, role := range map[string]string{
		"gpus":      `{"name":"worker","replicas":2,"gpus":16,"cpu":"8","memory":"32Gi"}`,
		"gpuCounts": `{"name":"worker","replicas":2,"gpus":8,"gpuCounts":[16],"cpu":"8","memory":"32Gi"}`,
	} {
		t.Run(name, func(t *testing.T) {
			req := sampleRequest(now.Add(time.Hour))
			req.GrantID = "gr-cluster-cap-" + strings.ToLower(name)
			req.Templates = []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1}, Spec: json.RawMessage(`{"cluster":{"kind":"RayJob","roles":[` + role + `]}}`)}}
			req.Attestation = signGrant(t, priv, req)
			if _, _, err := svc.Issue(context.Background(), req); !IsReason(err, "attestation_invalid") {
				t.Fatalf("err=%v", err)
			}
		})
	}
	req := sampleRequest(now.Add(time.Hour))
	req.GrantID = "gr-cluster-cap-ok"
	req.Templates = []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1}, Spec: json.RawMessage(`{"cluster":{"kind":"RayJob","roles":[{"name":"head","replicas":1,"cpu":"8","memory":"32Gi"},{"name":"worker","replicas":2,"gpus":2,"gpuCounts":[4],"cpu":"8","memory":"32Gi"}]}}`)}}
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatalf("largest total within the cap: err=%v", err)
	}
}

// TestIssueRejectsClusterTotalAboveGPUCap checks the largest GPU total a
// cluster create may ask for is bounded by maxGpusPerSandbox.
func TestIssueRejectsClusterTotalAboveGPUCap(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	for name, roles := range map[string]string{
		"replicas":    `{"name":"worker","replicas":2,"gpus":8,"cpu":"8","memory":"32Gi"}`,
		"maxReplicas": `{"name":"worker","replicas":1,"maxReplicas":4,"gpus":4,"cpu":"8","memory":"32Gi"}`,
		"gpuCounts":   `{"name":"worker","replicas":2,"gpus":2,"gpuCounts":[8],"cpu":"8","memory":"32Gi"}`,
		"roles":       `{"name":"a","replicas":1,"gpus":8,"cpu":"8","memory":"32Gi"},{"name":"b","replicas":1,"gpus":1,"cpu":"8","memory":"32Gi"}`,
	} {
		t.Run(name, func(t *testing.T) {
			req := sampleRequest(now.Add(time.Hour))
			req.GrantID = "gr-cluster-total-" + strings.ToLower(name)
			req.Templates = []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1}, Spec: json.RawMessage(`{"cluster":{"kind":"RayJob","roles":[` + roles + `]}}`)}}
			req.Attestation = signGrant(t, priv, req)
			if _, _, err := svc.Issue(context.Background(), req); !IsReason(err, "attestation_invalid") {
				t.Fatalf("err=%v", err)
			}
		})
	}
}

func TestIssueRejectsLongGrantID(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.GrantID = "g" + strings.Repeat("r", 63)
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); !IsReason(err, "invalid_grant") {
		t.Fatalf("err=%v", err)
	}
}

func TestIssueRejectsBadWorkspace(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Owner.Workspaces = []string{"other"}
	req.Attestation = signGrant(t, priv, req)
	_, _, err := svc.Issue(context.Background(), req)
	if !IsReason(err, "user_not_in_workspace") {
		t.Fatalf("err=%v", err)
	}
}

func TestReserveStopsAtCap(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	// A grant read slower than the conflict retry interval lets concurrent
	// callers read the same resourceVersion, as a busy API server does.
	var inFlight, maxInFlight atomic.Int32
	slowRead := interceptor.Funcs{Get: func(ctx context.Context, c ctrlclient.WithWatch, key ctrlclient.ObjectKey, obj ctrlclient.Object, opts ...ctrlclient.GetOption) error {
		if _, ok := obj.(*runtimev1alpha1.SandboxGrant); !ok {
			return c.Get(ctx, key, obj, opts...)
		}
		n := inFlight.Add(1)
		defer inFlight.Add(-1)
		for m := maxInFlight.Load(); n > m && !maxInFlight.CompareAndSwap(m, n); m = maxInFlight.Load() {
		}
		err := c.Get(ctx, key, obj, opts...)
		time.Sleep(time.Millisecond)
		return err
	}}
	svc, priv, _, _ := testService(t, now, slowRead)
	req := sampleRequest(now.Add(time.Hour))
	req.Roles["measurement"] = RoleRequest{Templates: []string{"runner"}, MaxSandboxes: 16, MaxGPUs: 128}
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	var mu sync.Mutex
	okN, denyN := 0, 0
	for i := 0; i < 32; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			err := svc.Reserve(context.Background(), req.GrantID, "measurement", idOf(i), "sess-"+idOf(i), 1)
			mu.Lock()
			if err == nil {
				okN++
			} else if IsReason(err, "grant_quota_exceeded") {
				denyN++
			} else {
				t.Errorf("reserve %d: %v", i, err)
			}
			mu.Unlock()
		}(i)
	}
	wg.Wait()
	if okN != 16 || denyN != 16 {
		t.Fatalf("ok=%d deny=%d", okN, denyN)
	}
	if got := maxInFlight.Load(); got != 1 {
		t.Fatalf("%d grant reads overlapped; writes of one grant must queue", got)
	}
}

func TestReserveOutlastsAnotherReplica(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	// Another replica writes the grant between each of our first five reads
	// and our update, which is more conflicts than retry.DefaultRetry absorbs.
	var interfere atomic.Int32
	otherReplica := interceptor.Funcs{Get: func(ctx context.Context, c ctrlclient.WithWatch, key ctrlclient.ObjectKey, obj ctrlclient.Object, opts ...ctrlclient.GetOption) error {
		if err := c.Get(ctx, key, obj, opts...); err != nil {
			return err
		}
		if _, ok := obj.(*runtimev1alpha1.SandboxGrant); !ok || interfere.Add(-1) < 0 {
			return nil
		}
		other := &runtimev1alpha1.SandboxGrant{}
		if err := c.Get(ctx, key, other); err != nil {
			return err
		}
		other.Labels = map[string]string{"other-replica-write": strconv.Itoa(int(interfere.Load()))}
		return c.Update(ctx, other)
	}}
	svc, priv, _, _ := testService(t, now, otherReplica)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	interfere.Store(5)
	if err := svc.Reserve(context.Background(), req.GrantID, "measurement", "sbx-1", "sess-1", 1); err != nil {
		t.Fatal(err)
	}
	if left := interfere.Load(); left >= 0 {
		t.Fatalf("other replica wrote only %d of 5 times", 5-left)
	}
}

// TestQuotaSumsDoNotWrap checks that a GPU count at the top of the int32 range
// is held to the role cap, the grant cap and the quota of the account, and
// that a negative GPU count is refused.
func TestQuotaSumsDoNotWrap(t *testing.T) {
	const huge = int32(math.MaxInt32)
	eight := int32(8)
	record := func(grantGPUs *int32) *runtimev1alpha1.SandboxGrant {
		return &runtimev1alpha1.SandboxGrant{
			Spec: runtimev1alpha1.SandboxGrantSpec{MaxGPUs: grantGPUs, Roles: map[string]runtimev1alpha1.GrantRole{
				"capped": {MaxSandboxes: -1, MaxGPUs: 2}, "open": {MaxSandboxes: -1, MaxGPUs: -1}}},
			Status: runtimev1alpha1.SandboxGrantStatus{State: runtimev1alpha1.GrantStateActive, Usage: map[string]runtimev1alpha1.GrantRoleUsage{
				"capped": {Sandboxes: 1, GPUs: 1}, "open": {Sandboxes: 1, GPUs: 1}}},
		}
	}
	account := func(gpus int32) *AccountUsage {
		return &AccountUsage{Sandboxes: 1, GPUs: 1, Quota: OwnerQuota{MaxSandboxes: -1, MaxGPUs: gpus}}
	}
	for name, err := range map[string]error{
		"role cap":            checkQuota(record(nil), "capped", record(nil).Spec.Roles["capped"], huge),
		"grant cap":           checkQuota(record(&eight), "open", record(nil).Spec.Roles["open"], huge),
		"role without a cap":  checkQuota(record(nil), "open", record(nil).Spec.Roles["open"], huge),
		"account quota":       checkAccountQuota(record(nil), account(8), huge),
		"account usage total": checkAccountQuota(record(nil), &AccountUsage{GPUs: math.MaxInt32, Quota: OwnerQuota{MaxSandboxes: -1, MaxGPUs: 8}}, 1),
	} {
		if !IsReason(err, "grant_quota_exceeded") {
			t.Errorf("%s: err = %v, want grant_quota_exceeded", name, err)
		}
	}
	if err := checkQuota(record(&eight), "capped", record(nil).Spec.Roles["capped"], 1); err != nil {
		t.Errorf("a create within the caps: %v", err)
	}
	if err := checkAccountQuota(record(nil), account(8), 1); err != nil {
		t.Errorf("a create within the quota of the account: %v", err)
	}
	g := record(nil)
	err := beginOne(g, BeginRequest{SandboxID: "sbx-1", Role: "open", TemplateID: "tpl", UserTemplate: true, GPUs: -1}, time.Now())
	if !IsReason(err, "invalid_sandbox") || len(g.Status.Sandboxes) != 0 || g.Status.Usage["open"].GPUs != 1 {
		t.Errorf("a negative GPU count: err = %v, usage = %+v", err, g.Status.Usage)
	}
}

func TestBudgetExhausted(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if err := svc.Reserve(context.Background(), req.GrantID, "measurement", "sbx-1", "sess-1", 1); err != nil {
		t.Fatal(err)
	}
	if err := svc.Release(context.Background(), req.GrantID, "sbx-1", 3600); err != nil {
		t.Fatal(err)
	}
	err := svc.Reserve(context.Background(), req.GrantID, "measurement", "sbx-2", "sess-2", 1)
	oe, ok := err.(*OpError)
	if !ok || oe.Status != http.StatusForbidden || oe.Reason != "grant_budget_exhausted" || !strings.Contains(oe.Error(), "grant_budget_exhausted") {
		t.Fatalf("err=%v", err)
	}
}

func TestRevokeDropsKey(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, reclaimer := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	issued, _, err := svc.Issue(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.Reserve(context.Background(), req.GrantID, "measurement", "sbx-1", "sess-1", 1); err != nil {
		t.Fatal(err)
	}
	resp, err := svc.Revoke(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if resp.Remaining != 0 || len(reclaimer.ids) != 1 {
		t.Fatalf("resp=%+v reclaimed=%v", resp, reclaimer.ids)
	}
	_, _, err = svc.LookupKey(context.Background(), issued.Keys["measurement"])
	if !IsReason(err, "grant_revoked") {
		t.Fatalf("err=%v", err)
	}
	again, err := svc.Revoke(context.Background(), req.GrantID)
	if err != nil || again.Remaining != 0 {
		t.Fatalf("again=%+v err=%v", again, err)
	}
}

func TestReapExpiresGrant(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, rec, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Minute))
	req.Attestation = signGrant(t, priv, req)
	issued, _, err := svc.Issue(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	svc.now = func() time.Time { return now.Add(2 * time.Minute) }
	svc.ReapOnce(context.Background())
	_, _, err = svc.LookupKey(context.Background(), issued.Keys["measurement"])
	if !IsReason(err, "grant_expired") {
		t.Fatalf("err=%v", err)
	}
	found := false
	for _, ev := range rec.events {
		if ev == audit.EventGrantExpired {
			found = true
		}
	}
	if !found {
		t.Fatalf("events=%v", rec.events)
	}
}

func TestExpiredGrantRetriesReclaimAndCleansSecrets(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	clock := now
	svc, priv, _, _ := testService(t, now)
	reclaimer := &failOnceReclaimer{}
	svc.reclaimer = reclaimer
	svc.now = func() time.Time { return clock }
	req := sampleRequest(now.Add(time.Minute))
	req.Templates[0].Spec = json.RawMessage(`{"fromImage":"example:latest"}`)
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 60,
	}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(2 * time.Minute)
	svc.ReapOnce(context.Background())
	first, err := svc.get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if first.Status.State != runtimev1alpha1.GrantStateExpired ||
		first.Status.Sandboxes[0].State == runtimev1alpha1.SandboxEnded {
		t.Fatalf("first=%+v", first.Status)
	}
	svc.ReapOnce(context.Background())
	second, err := svc.get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if second.Status.Sandboxes[0].State != runtimev1alpha1.SandboxEnded ||
		second.Spec.PlatformKeyCiphertext != "" ||
		reclaimer.calls != 2 {
		t.Fatalf("second=%+v calls=%d", second, reclaimer.calls)
	}
	ci := &runtimev1alpha1.CodeInterpreter{}
	err = svc.reader.Get(context.Background(), types.NamespacedName{
		Name: "ar-01ja-runner-g1", Namespace: svc.namespace,
	}, ci)
	if !apierrors.IsNotFound(err) {
		t.Fatalf("template still present: %v", err)
	}
}

func TestReconcileDropsMissingSandbox(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	svc.exists = memExists{gone: map[string]bool{"sbx-1": true}}
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if err := svc.Reserve(context.Background(), req.GrantID, "measurement", "sbx-1", "sess-1", 4); err != nil {
		t.Fatal(err)
	}
	svc.ReapOnce(context.Background())
	view, err := svc.Get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Sandboxes) != 1 || view.Sandboxes[0].State != runtimev1alpha1.SandboxEnded {
		t.Fatalf("view=%+v", view)
	}
	if view.Usage["measurement"].GPUs != 0 || view.Usage["measurement"].Sandboxes != 0 {
		t.Fatalf("usage=%+v", view.Usage)
	}
}

// TestReapDeletesLeftoverWorkloadOfEndedSandbox checks the reaper deletes a
// sandbox still present after it ended, and leaves one already gone.
func TestReapDeletesLeftoverWorkloadOfEndedSandbox(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, reclaimer := testService(t, now)
	svc.exists = memExists{gone: map[string]bool{"sbx-2": true}}
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	ends := map[string]string{"sbx-1": "killed", "sbx-2": "killed", "sbx-3": "pending_timeout"}
	for _, id := range []string{"sbx-1", "sbx-2", "sbx-3"} {
		if err := svc.Reserve(context.Background(), req.GrantID, "measurement", id, id, 1); err != nil {
			t.Fatal(err)
		}
		if err := svc.EndSandbox(context.Background(), req.GrantID, id, ends[id]); err != nil {
			t.Fatal(err)
		}
	}
	svc.ReapOnce(context.Background())
	sort.Strings(reclaimer.ids)
	if strings.Join(reclaimer.ids, ",") != "sbx-1,sbx-3" {
		t.Fatalf("reclaimed=%v, want [sbx-1 sbx-3]", reclaimer.ids)
	}
}

func TestReconcileKeepsMissingPendingSandboxWithinTemplateWindow(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	clock := now
	svc, priv, _, _ := testService(t, now)
	svc.now = func() time.Time { return clock }
	svc.exists = memExists{gone: map[string]bool{"sbx-1": true}}
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 4, TimeoutSec: 60, PendingTimeoutSec: 90,
	}); err != nil {
		t.Fatal(err)
	}
	svc.ReapOnce(context.Background())
	view, err := svc.Get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Sandboxes[0].State != runtimev1alpha1.SandboxPending || view.Usage["measurement"].GPUs != 4 {
		t.Fatalf("pending sandbox was reclaimed: %+v", view)
	}
	clock = now.Add(90 * time.Second)
	svc.ReapOnce(context.Background())
	view, err = svc.Get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Sandboxes[0].State != runtimev1alpha1.SandboxEnded || view.Sandboxes[0].EndReason != "missing" ||
		view.Usage["measurement"].Sandboxes != 0 || view.Usage["measurement"].GPUs != 0 {
		t.Fatalf("expired pending sandbox was not reclaimed: %+v", view)
	}
}

func TestReconcileEndsPresentPendingSandboxAtDeadline(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	clock := now
	svc, priv, _, reclaimer := testService(t, now)
	svc.now = func() time.Time { return clock }
	svc.exists = memExists{}
	svc.reclaimer = reclaimer
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 4, TimeoutSec: 60, PendingTimeoutSec: 90,
	}); err != nil {
		t.Fatal(err)
	}
	svc.ReapOnce(context.Background())
	view, err := svc.Get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Sandboxes[0].State != runtimev1alpha1.SandboxPending {
		t.Fatalf("pending sandbox ended early: %+v", view.Sandboxes[0])
	}
	clock = now.Add(90 * time.Second)
	svc.ReapOnce(context.Background())
	view, err = svc.Get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if view.Sandboxes[0].State != runtimev1alpha1.SandboxEnded || !strings.HasPrefix(view.Sandboxes[0].EndReason, "pending_timeout") {
		t.Fatalf("present pending sandbox was kept: %+v", view.Sandboxes[0])
	}
	if len(reclaimer.ids) != 1 || reclaimer.ids[0] != "sbx-1" {
		t.Fatalf("reclaimed=%v", reclaimer.ids)
	}
}

func TestExtendRejectsEarlierExpiry(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(2 * time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	_, err := svc.Extend(context.Background(), req.GrantID, ExtendRequest{ExpiresAt: now.Add(time.Hour), Attestation: req.Attestation})
	if !IsReason(err, "invalid_grant") {
		t.Fatalf("err=%v", err)
	}
}

func idOf(i int) string {
	return "sbx-" + itoa(i)
}

func TestEndKeepsSandboxRef(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	ref, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 60, IdempotencyKey: "once",
		AccessTokenHash: "abc", Metadata: map[string]string{"large": strings.Repeat("x", 1024)},
		Inputs: []string{"/in"}, Outputs: []string{"/out"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if ref.State != runtimev1alpha1.SandboxPending || ref.SessionID != "sbx-1" {
		t.Fatalf("ref=%+v", ref)
	}
	if err := svc.EndSandbox(context.Background(), req.GrantID, "sbx-1", "killed"); err != nil {
		t.Fatal(err)
	}
	view, err := svc.Get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Sandboxes) != 1 || view.Sandboxes[0].State != runtimev1alpha1.SandboxEnded {
		t.Fatalf("view=%+v", view.Sandboxes)
	}
	if view.Usage["measurement"].Sandboxes != 0 || view.Sandboxes[0].AccessTokenHash != "" {
		t.Fatalf("usage=%+v hash=%q", view.Usage, view.Sandboxes[0].AccessTokenHash)
	}
	if len(view.Sandboxes[0].Metadata) != 0 || len(view.Sandboxes[0].Inputs) != 0 || len(view.Sandboxes[0].Outputs) != 0 {
		t.Fatalf("ended ref was not compacted: %+v", view.Sandboxes[0])
	}
	_, err = svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-2",
		TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 60, IdempotencyKey: "once",
	})
	var replay *Replay
	if !errors.As(err, &replay) || replay.Ref.ID != "sbx-1" || replay.Ref.State != runtimev1alpha1.SandboxEnded {
		t.Fatalf("err=%v replay=%+v", err, replay)
	}
}

func assertQuantity(t *testing.T, list corev1.ResourceList, cpu, memory string) {
	t.Helper()
	gotCPU := list[corev1.ResourceCPU]
	gotMemory := list[corev1.ResourceMemory]
	if gotCPU.Cmp(resource.MustParse(cpu)) != 0 || gotMemory.Cmp(resource.MustParse(memory)) != 0 {
		t.Fatalf("resources=%v", list)
	}
}

func envValue(env []corev1.EnvVar, name string) string {
	for _, item := range env {
		if item.Name == name {
			return item.Value
		}
	}
	return ""
}

func TestIssueRegistersFromImage(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Templates[0].Spec = json.RawMessage(`{"template":{"fromImage":"example@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","steps":[{"type":"run","args":["echo pth"]}]}}`)
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"ar-01ja-runner-g1", "ar-01ja-runner-g8"} {
		ci := &runtimev1alpha1.CodeInterpreter{}
		if err := svc.client.Get(context.Background(), types.NamespacedName{Name: name, Namespace: svc.namespace}, ci); err != nil {
			t.Fatal(name, err)
		}
		if ci.Spec.Template == nil || !strings.HasPrefix(ci.Spec.Template.FromImage, "example@sha256:") {
			t.Fatalf("%s image=%+v", name, ci.Spec.Template)
		}
		if len(ci.Spec.Template.Steps) != 1 || ci.Spec.Template.Steps[0].Args[0] != "echo pth" {
			t.Fatalf("%s steps=%+v", name, ci.Spec.Template.Steps)
		}
		if ci.Annotations["agent-sandbox.io/grant-id"] != req.GrantID || ci.Spec.GPU == nil || ci.Spec.GPU.ResourceName != "amd.com/gpu" {
			t.Fatalf("%s ci=%+v", name, ci)
		}
	}
	g1 := &runtimev1alpha1.CodeInterpreter{}
	if err := svc.client.Get(context.Background(), types.NamespacedName{Name: "ar-01ja-runner-g1", Namespace: svc.namespace}, g1); err != nil {
		t.Fatal(err)
	}
	if g1.Spec.GPU.Count != 1 || g1.Spec.GPU.SharedMemory != "125Gi" {
		t.Fatalf("gpu=%+v", g1.Spec.GPU)
	}
	assertQuantity(t, g1.Spec.Template.Resources.Requests, "24", "224Gi")
	if got := g1.Spec.Template.Resources.Requests[corev1.ResourceEphemeralStorage]; got.Cmp(resource.MustParse("187.5Gi")) != 0 {
		t.Fatalf("storage=%s", got.String())
	}
	if digest := envValue(g1.Spec.Template.Environment, "HYPERLOOM_ACTIVE_IMAGE_DIGEST"); digest != "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" {
		t.Fatalf("digest=%q", digest)
	}
	g8 := &runtimev1alpha1.CodeInterpreter{}
	if err := svc.client.Get(context.Background(), types.NamespacedName{Name: "ar-01ja-runner-g8", Namespace: svc.namespace}, g8); err != nil {
		t.Fatal(err)
	}
	if g8.Spec.GPU.Count != 8 || g8.Spec.GPU.SharedMemory != "1000Gi" {
		t.Fatalf("gpu=%+v", g8.Spec.GPU)
	}
	assertQuantity(t, g8.Spec.Template.Resources.Requests, "192", "1792Gi")
	if got := g8.Spec.Template.Resources.Requests[corev1.ResourceEphemeralStorage]; got.Cmp(resource.MustParse("1500Gi")) != 0 {
		t.Fatalf("storage=%s", got.String())
	}
	if _, err := svc.Revoke(context.Background(), req.GrantID); err != nil {
		t.Fatal(err)
	}
	err := svc.client.Get(context.Background(), types.NamespacedName{Name: "ar-01ja-runner-g1", Namespace: svc.namespace}, &runtimev1alpha1.CodeInterpreter{})
	if !apierrors.IsNotFound(err) {
		t.Fatalf("err=%v", err)
	}
}

func TestIssueUsesStructuredGPUCountForExistingTemplate(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	ci := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "ar-01ja-eval-g8", Namespace: svc.namespace},
		Spec: runtimev1alpha1.CodeInterpreterSpec{
			GPU: &runtimev1alpha1.GPUConfig{Count: 3},
		},
	}
	if err := svc.client.Create(context.Background(), ci); err != nil {
		t.Fatal(err)
	}
	req := sampleRequest(now.Add(time.Hour))
	req.Roles = map[string]RoleRequest{
		"measurement": {Templates: []string{"eval-g8"}, MaxSandboxes: 1, MaxGPUs: 3},
	}
	req.Templates = []TemplateRequest{{Name: "eval-g8"}}
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	g, err := svc.get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if got := g.Spec.Templates[0].GPUCounts; len(got) != 1 || got[0] != 3 {
		t.Fatalf("gpuCounts=%v", got)
	}
}

func TestCompactEndedRefsBoundsStatus(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	g := &runtimev1alpha1.SandboxGrant{}
	g.Status.Sandboxes = append(g.Status.Sandboxes, runtimev1alpha1.GrantSandboxRef{
		ID: "live", State: runtimev1alpha1.SandboxRunning,
	})
	g.Status.Sandboxes = append(g.Status.Sandboxes, runtimev1alpha1.GrantSandboxRef{
		ID: "old", State: runtimev1alpha1.SandboxEnded,
		EndedAt: metav1.NewTime(now.Add(-retention - time.Second)),
	})
	g.Status.Sandboxes = append(g.Status.Sandboxes, runtimev1alpha1.GrantSandboxRef{
		ID: "held", State: runtimev1alpha1.SandboxEnded,
		EndedAt:      metav1.NewTime(now.Add(-retention - time.Second)),
		PlacingUntil: metav1.NewTime(now.Add(time.Second)),
	}, runtimev1alpha1.GrantSandboxRef{
		ID: "lapsed", State: runtimev1alpha1.SandboxEnded,
		EndedAt:      metav1.NewTime(now.Add(-retention - time.Second)),
		PlacingUntil: metav1.NewTime(now),
	})
	for i := 0; i < maxEndedSandboxRefs+2; i++ {
		g.Status.Sandboxes = append(g.Status.Sandboxes, runtimev1alpha1.GrantSandboxRef{
			ID:      idOf(i),
			State:   runtimev1alpha1.SandboxEnded,
			EndedAt: metav1.NewTime(now),
		})
	}
	if !compactEndedRefs(g, now) {
		t.Fatal("refs were not compacted")
	}
	if len(g.Status.Sandboxes) != maxEndedSandboxRefs+2 || g.Status.Sandboxes[0].ID != "live" || g.Status.Sandboxes[1].ID != "held" {
		t.Fatalf("refs=%d first=%s second=%s", len(g.Status.Sandboxes), g.Status.Sandboxes[0].ID, g.Status.Sandboxes[1].ID)
	}
	if g.Status.Sandboxes[2].ID != idOf(2) {
		t.Fatalf("oldest retained=%s", g.Status.Sandboxes[2].ID)
	}
}

func TestIssueRejectsRoleName(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	for _, role := range []string{"Planner", "code_runner", strings.Repeat("a", 41)} {
		svc, priv, _, _ := testService(t, now)
		req := sampleRequest(now.Add(time.Hour))
		req.Roles = map[string]RoleRequest{role: {Templates: []string{"runner"}, MaxSandboxes: 1, MaxGPUs: 1}}
		req.Attestation = signGrant(t, priv, req)
		_, _, err := svc.Issue(context.Background(), req)
		if !IsReason(err, "invalid_grant") || !strings.Contains(err.Error(), "display name") {
			t.Fatalf("role %s err=%v", role, err)
		}
	}
}

func TestTimeoutCannotOutliveGrant(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	clock := now
	svc, priv, _, _ := testService(t, now)
	svc.now = func() time.Time { return clock }
	req := sampleRequest(now.Add(time.Hour))
	req.MaxSandboxSeconds = 600
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 600,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SetSandboxTimeout(context.Background(), req.GrantID, "measurement", "sbx-1", 100); !IsReason(err, "sandbox_not_found") {
		t.Fatalf("pending sandbox timeout err=%v", err)
	}
	if err := svc.MarkRunning(context.Background(), req.GrantID, "sbx-1", RunningUpdate{SandboxName: "sbx-1"}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(500 * time.Second)
	for _, c := range []struct{ ask, want int64 }{{101, 100}, {100, 100}, {60, 60}} {
		set, err := svc.SetSandboxTimeout(context.Background(), req.GrantID, "measurement", "sbx-1", c.ask)
		if err != nil || set != c.want {
			t.Fatalf("timeout %d set as %d, %v, want %d", c.ask, set, err, c.want)
		}
	}
	clock = now.Add(600 * time.Second)
	if _, err := svc.SetSandboxTimeout(context.Background(), req.GrantID, "measurement", "sbx-1", 60); !IsReason(err, "timeout_not_allowed") {
		t.Fatalf("timeout at the end of the lifetime err=%v", err)
	}
}

// The lifetime cap of a timeout change counts from the time the sandbox was first running.
func TestTimeoutCapCountsFromRunning(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	clock := now
	svc, priv, _, _ := testService(t, now)
	svc.now = func() time.Time { return clock }
	req := sampleRequest(now.Add(2 * time.Hour))
	req.MaxSandboxSeconds = 600
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 600,
	}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(400 * time.Second)
	if err := svc.MarkRunning(context.Background(), req.GrantID, "sbx-1", RunningUpdate{SandboxName: "sbx-1"}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(500 * time.Second)
	for _, ask := range []int64{500, 501} {
		if set, err := svc.SetSandboxTimeout(context.Background(), req.GrantID, "measurement", "sbx-1", ask); err != nil || set != 500 {
			t.Fatalf("timeout %d set as %d, %v, want 500 from running", ask, set, err)
		}
	}
}

func TestReclaimCountsLiveGPUSecondsOnce(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	clock := now
	svc, priv, _, reclaimer := testService(t, now)
	svc.now = func() time.Time { return clock }
	req := sampleRequest(now.Add(time.Hour))
	req.GPUHoursBudget = 10
	req.Roles["measurement"] = RoleRequest{Templates: []string{"runner"}, MaxSandboxes: 2, MaxGPUs: 8}
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 2, TimeoutSec: 60,
	}); err != nil {
		t.Fatal(err)
	}
	if err := svc.MarkRunning(context.Background(), req.GrantID, "sbx-1", RunningUpdate{}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(10 * time.Second)
	if err := svc.EndSandbox(context.Background(), req.GrantID, "sbx-1", "killed"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-2",
		TemplateID: "ar-01ja-runner-g1", GPUs: 4, TimeoutSec: 60,
	}); err != nil {
		t.Fatal(err)
	}
	if err := svc.MarkRunning(context.Background(), req.GrantID, "sbx-2", RunningUpdate{}); err != nil {
		t.Fatal(err)
	}
	clock = now.Add(15 * time.Second)
	resp, err := svc.Revoke(context.Background(), req.GrantID)
	if err != nil || resp.Remaining != 0 {
		t.Fatalf("resp=%+v err=%v", resp, err)
	}
	view, err := svc.Get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	if view.GPUSeconds != 40 || view.Usage["measurement"].Sandboxes != 0 || len(view.Sandboxes) != 2 {
		t.Fatalf("view gpu=%d usage=%+v sandboxes=%d", view.GPUSeconds, view.Usage["measurement"], len(view.Sandboxes))
	}
	if len(reclaimer.ids) != 1 || reclaimer.ids[0] != "sbx-2" {
		t.Fatalf("reclaimed=%v", reclaimer.ids)
	}
}

// gpuSecondsGrant issues a grant with a GPU-hour budget and a clock the test moves.
func gpuSecondsGrant(t *testing.T) (*Service, IssueRequest, *time.Time) {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Second)
	clock := now
	svc, priv, _, _ := testService(t, now)
	svc.now = func() time.Time { return clock }
	req := sampleRequest(now.Add(2 * time.Hour))
	req.GPUHoursBudget = 6
	req.Roles["measurement"] = RoleRequest{Templates: []string{"runner"}, MaxSandboxes: 2, MaxGPUs: 8}
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"sbx-1", "sbx-2"} {
		if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
			GrantID: req.GrantID, Role: "measurement", SandboxID: id,
			TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 3600,
		}); err != nil {
			t.Fatal(err)
		}
	}
	return svc, req, &clock
}

func grantGPUSeconds(t *testing.T, svc *Service, grantID string) int64 {
	t.Helper()
	view, err := svc.Get(context.Background(), grantID)
	if err != nil {
		t.Fatal(err)
	}
	return view.GPUSeconds
}

// Two sandboxes held SchedulingGated for 1677 s and then deleted must not
// spend the grant's GPU hours (hosting smoke #4 charged 3354 s).
func TestPendingSandboxEndedChargesNoGPUSeconds(t *testing.T) {
	svc, req, clock := gpuSecondsGrant(t)
	*clock = clock.Add(1677 * time.Second)
	if err := svc.EndSandbox(context.Background(), req.GrantID, "sbx-1", "killed"); err != nil {
		t.Fatal(err)
	}
	if err := svc.FailSandbox(context.Background(), req.GrantID, "sbx-2", "pending_timeout"); err != nil {
		t.Fatal(err)
	}
	if got := grantGPUSeconds(t, svc, req.GrantID); got != 0 {
		t.Fatalf("gpuSeconds=%d after two never-running sandboxes ended, want 0", got)
	}
}

// A sandbox pending for 100 s and then running for 30 s on 1 GPU charges 30 s.
// Marking it running again does not move the start of the charge.
func TestGPUSecondsChargeOnlyRunningTime(t *testing.T) {
	svc, req, clock := gpuSecondsGrant(t)
	start := *clock
	*clock = start.Add(100 * time.Second)
	if err := svc.MarkRunning(context.Background(), req.GrantID, "sbx-1", RunningUpdate{}); err != nil {
		t.Fatal(err)
	}
	*clock = start.Add(120 * time.Second)
	if err := svc.MarkRunning(context.Background(), req.GrantID, "sbx-1", RunningUpdate{NodeName: "node-a"}); err != nil {
		t.Fatal(err)
	}
	*clock = start.Add(130 * time.Second)
	if err := svc.EndSandbox(context.Background(), req.GrantID, "sbx-1", "killed"); err != nil {
		t.Fatal(err)
	}
	if got := grantGPUSeconds(t, svc, req.GrantID); got != 30 {
		t.Fatalf("gpuSeconds=%d, want 30 (running 100s..130s on 1 GPU)", got)
	}
	// The pending sibling reclaimed at revoke adds nothing.
	*clock = start.Add(200 * time.Second)
	if _, err := svc.Revoke(context.Background(), req.GrantID); err != nil {
		t.Fatal(err)
	}
	if got := grantGPUSeconds(t, svc, req.GrantID); got != 30 {
		t.Fatalf("gpuSeconds=%d after revoke, want 30", got)
	}
}

// A running ref written before runningAt existed is still charged from startedAt.
func TestChargedGPUSecondsLegacyRunningRef(t *testing.T) {
	start := time.Now().UTC().Truncate(time.Second)
	end := start.Add(50 * time.Second)
	legacy := runtimev1alpha1.GrantSandboxRef{GPUs: 2, State: runtimev1alpha1.SandboxRunning, StartedAt: metav1.NewTime(start)}
	if got := chargedGPUSeconds(legacy, end); got != 100 {
		t.Fatalf("legacy running=%d, want 100", got)
	}
	pending := runtimev1alpha1.GrantSandboxRef{GPUs: 2, State: runtimev1alpha1.SandboxPending, StartedAt: metav1.NewTime(start)}
	if got := chargedGPUSeconds(pending, end); got != 0 {
		t.Fatalf("pending=%d, want 0", got)
	}
}

func TestLookupAccessRejectsRevokedGrant(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	svc.reclaimer = &failOnceReclaimer{}
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	const token = "sat_test"
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 60,
		AccessTokenHash: HashKey(token),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.LookupAccess(context.Background(), "sbx-1", token); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Revoke(context.Background(), req.GrantID); err != nil {
		t.Fatal(err)
	}
	_, err := svc.LookupAccess(context.Background(), "sbx-1", token)
	if !IsReason(err, "grant_revoked") {
		t.Fatalf("err=%v", err)
	}
}

type recordingPromoter struct {
	ids []string
}

func (p *recordingPromoter) PromotePending(_ context.Context, _ string, ref runtimev1alpha1.GrantSandboxRef) error {
	p.ids = append(p.ids, ref.ID)
	return nil
}

func TestReaperPromotesPendingSandbox(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	promoter := &recordingPromoter{}
	svc.SetPromoter(promoter)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 60,
	}); err != nil {
		t.Fatal(err)
	}
	svc.ReapOnce(context.Background())
	if len(promoter.ids) != 1 || promoter.ids[0] != "sbx-1" {
		t.Fatalf("promoted=%v", promoter.ids)
	}
}

func TestMeasurementTemplateDeniesEgress(t *testing.T) {
	base := &templateSpec{template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{FromImage: "image:v1"}}
	measurement, err := codeInterpreter("gr", "ar-01ja-measurement-g8", base, 8, "ns")
	if err != nil {
		t.Fatal(err)
	}
	if measurement.Spec.RuntimePolicy != "agent-restricted" {
		t.Fatalf("policy=%s", measurement.Spec.RuntimePolicy)
	}
	dev, err := codeInterpreter("gr", "ar-01ja-dev-g1", base, 1, "ns")
	if err != nil {
		t.Fatal(err)
	}
	if dev.Spec.RuntimePolicy != "" {
		t.Fatalf("dev policy=%s", dev.Spec.RuntimePolicy)
	}
}

func TestIssueRejectsInvalidTemplateLayers(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Minute))
	req.Templates[0].Spec = json.RawMessage(`{"fromImage":"example:latest","layers":[{"image":"layer:latest","from":"/layer","mount":"/opt/host"}]}`)
	req.Attestation = signGrant(t, priv, req)
	_, _, err := svc.Issue(context.Background(), req)
	var op *OpError
	if !errors.As(err, &op) || op.Status != http.StatusBadRequest {
		t.Fatalf("err = %v", err)
	}
}

func TestIssueRejectsReservedAppRunID(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	for _, appRunID := range []string{"e2b", "E2B", "e2b_", "e2b-foo", "E2B.run"} {
		req := sampleRequest(now.Add(time.Minute))
		req.Issuer.AppRunID = appRunID
		req.Attestation = signGrant(t, priv, req)
		_, _, err := svc.Issue(context.Background(), req)
		var op *OpError
		if !errors.As(err, &op) || op.Status != http.StatusBadRequest {
			t.Fatalf("%s: err = %v", appRunID, err)
		}
	}
	for _, appRunID := range []string{"e2bx", "run-e2b"} {
		req := sampleRequest(now.Add(time.Minute))
		req.Issuer.AppRunID = appRunID
		if err := validateIssue(req, now); err != nil {
			t.Fatalf("%s: err = %v", appRunID, err)
		}
	}
}

// A Workload deletion observed after the pending deadline does not replace
// the pending_timeout reason.
func TestFailSandboxKeepsPendingTimeout(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
		GrantID: req.GrantID, Role: "measurement", SandboxID: "sbx-1",
		TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 60,
	}); err != nil {
		t.Fatal(err)
	}
	for _, reason := range []string{
		"pending_timeout: not running after 1s (pendingTimeoutSec=1)",
		"sandbox_create_failed: workload sbx-1 is being deleted: phase NotReady: In queue",
	} {
		if err := svc.FailSandbox(context.Background(), req.GrantID, "sbx-1", reason); err != nil {
			t.Fatal(err)
		}
	}
	view, err := svc.Get(context.Background(), req.GrantID)
	if err != nil || len(view.Sandboxes) != 1 || !strings.HasPrefix(view.Sandboxes[0].EndReason, "pending_timeout: ") {
		t.Fatalf("sandboxes=%+v err=%v", view.Sandboxes, err)
	}
}

func TestFailSandboxKeepsTheCreateReason(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"sbx-1", "sbx-2"} {
		if _, err := svc.BeginSandbox(context.Background(), BeginRequest{
			GrantID: req.GrantID, Role: "measurement", SandboxID: id,
			TemplateID: "ar-01ja-runner-g1", GPUs: 1, TimeoutSec: 60,
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := svc.EndSandbox(context.Background(), req.GrantID, "sbx-1", "create_failed"); err != nil {
		t.Fatal(err)
	}
	if err := svc.EndSandbox(context.Background(), req.GrantID, "sbx-2", "killed"); err != nil {
		t.Fatal(err)
	}
	long := "pending_timeout: not running after 1m0s: " + strings.Repeat("\u00e9", 300)
	for _, id := range []string{"sbx-1", "sbx-2"} {
		if err := svc.FailSandbox(context.Background(), req.GrantID, id, long); err != nil {
			t.Fatal(err)
		}
	}
	view, err := svc.Get(context.Background(), req.GrantID)
	if err != nil {
		t.Fatal(err)
	}
	reasons := map[string]string{}
	for _, ref := range view.Sandboxes {
		reasons[ref.ID] = ref.EndReason
	}
	got := reasons["sbx-1"]
	if !strings.HasPrefix(got, "pending_timeout: ") || len(got) > endReasonLimit || !utf8.ValidString(got) {
		t.Fatalf("sbx-1 reason=%q len=%d", got, len(got))
	}
	if reasons["sbx-2"] != "killed" {
		t.Fatalf("sbx-2 reason=%q", reasons["sbx-2"])
	}
}

// TestFailSandboxPodKeepsTheEndOfAKilledSandbox checks a later Workload end
// does not overwrite the end of a sandbox already killed.
func TestFailSandboxPodKeepsTheEndOfAKilledSandbox(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatal(err)
	}
	if err := svc.Reserve(context.Background(), req.GrantID, "measurement", "sbx-1", "sbx-1", 1); err != nil {
		t.Fatal(err)
	}
	if err := svc.EndSandbox(context.Background(), req.GrantID, "sbx-1", "killed"); err != nil {
		t.Fatal(err)
	}
	if err := svc.FailSandboxPod(context.Background(), req.GrantID, "sbx-1", "workload_finished", &runtimev1alpha1.EndedPod{Name: "p"}); err != nil {
		t.Fatal(err)
	}
	ref, err := svc.Sandbox(context.Background(), req.GrantID, "measurement", "sbx-1")
	if err != nil || ref.EndReason != "killed" || ref.EndPod != nil {
		t.Fatalf("ref=%+v err=%v", ref, err)
	}
}

// TestIssueRejectsClusterTemplateWithRunSteps checks a cluster template that
// sets run or workdir steps is refused, and env steps are kept.
func TestIssueRejectsClusterTemplateWithRunSteps(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	cluster := `"cluster":{"kind":"RayJob","roles":[{"name":"head","replicas":1,"cpu":"8","memory":"32Gi"}]}`
	for name, steps := range map[string]string{
		"run":     `[{"type":"run","args":["pip install x"]}]`,
		"workdir": `[{"type":"workdir","args":["/w"]}]`,
	} {
		for form, spec := range map[string]string{
			"nested": `{"template":{"steps":` + steps + `},` + cluster + `}`,
			"flat":   `{"fromImage":"harbor.example.com/team/img:1","steps":` + steps + `,` + cluster + `}`,
		} {
			req := sampleRequest(now.Add(time.Hour))
			req.GrantID = "gr-cluster-steps-" + name + "-" + form
			req.Templates = []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1}, Spec: json.RawMessage(spec)}}
			req.Attestation = signGrant(t, priv, req)
			if _, _, err := svc.Issue(context.Background(), req); !IsReason(err, "invalid_grant") {
				t.Fatalf("%s %s: err=%v", name, form, err)
			}
		}
	}
	req := sampleRequest(now.Add(time.Hour))
	req.GrantID = "gr-cluster-steps-env"
	req.Templates = []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1}, Spec: json.RawMessage(`{"template":{"steps":[{"type":"env","args":["A=b"]}]},` + cluster + `}`)}}
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); err != nil {
		t.Fatalf("env steps: err=%v", err)
	}
}

// TestIssueRejectsClusterTemplateWithResourceOverrides checks a cluster
// template cannot allow resource overrides, which a cluster create refuses.
func TestIssueRejectsClusterTemplateWithResourceOverrides(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	svc, priv, _, _ := testService(t, now)
	req := sampleRequest(now.Add(time.Hour))
	req.GrantID = "gr-cluster-overrides"
	req.Templates = []TemplateRequest{{Name: "runner", PerGPUCount: []int32{1}, Spec: json.RawMessage(
		`{"overrides":{"resources":{"max":{"cpu":"8"}}},"cluster":{"kind":"RayJob","roles":[{"name":"head","replicas":1,"cpu":"8","memory":"32Gi"}]}}`)}}
	req.Attestation = signGrant(t, priv, req)
	if _, _, err := svc.Issue(context.Background(), req); !IsReason(err, "invalid_grant") {
		t.Fatalf("err=%v", err)
	}
}
