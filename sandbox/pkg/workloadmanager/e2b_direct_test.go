// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	sandboxv1alpha1 "sigs.k8s.io/agent-sandbox/api/v1alpha1"
	extensionsv1alpha1 "sigs.k8s.io/agent-sandbox/extensions/api/v1alpha1"
	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

var errStopAfterSandbox = errors.New("stop after the sandbox create")

// directServer returns a Server without the SaFE Workload client whose
// Kubernetes client records the Sandbox it is asked to create and then fails.
func directServer(t *testing.T, created *[]*sandboxv1alpha1.Sandbox) (*Server, store.Store) {
	t.Helper()
	ci := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "tmpl", Namespace: "agent-sandbox-system"},
		Spec: runtimev1alpha1.CodeInterpreterSpec{
			AuthMode: runtimev1alpha1.AuthModeNone,
			Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{FromImage: "python:3.11"},
		},
	}
	c := fake.NewClientBuilder().
		WithScheme(policyRollbackScheme(t)).
		WithObjects(ci).
		WithInterceptorFuncs(interceptor.Funcs{
			Create: func(ctx context.Context, cl ctrlclient.WithWatch, obj ctrlclient.Object, opts ...ctrlclient.CreateOption) error {
				if sb, ok := obj.(*sandboxv1alpha1.Sandbox); ok {
					*created = append(*created, sb.DeepCopy())
					return errStopAfterSandbox
				}
				return cl.Create(ctx, obj, opts...)
			},
		}).
		Build()
	st := store.NewMemoryStore()
	return New(DefaultConfig(), st).WithK8s(&K8sSandboxCreator{client: c}), st
}

// TestConfirmPlacedReadsTheSandboxByNamespaceAndName checks the direct
// backend confirms a placement by the Sandbox object identity when the
// session index has not caught up yet.
func TestConfirmPlacedReadsTheSandboxByNamespaceAndName(t *testing.T) {
	sb := &sandboxv1alpha1.Sandbox{
		ObjectMeta: metav1.ObjectMeta{Name: "warm-1", Namespace: "lab"},
	}
	c := fake.NewClientBuilder().WithScheme(policyRollbackScheme(t)).WithObjects(sb).Build()
	st := store.NewMemoryStore()
	s := New(DefaultConfig(), st).WithK8s(&K8sSandboxCreator{client: c})
	got, phase, err := s.ConfirmPlaced(context.Background(), e2b.CreateResult{
		SandboxName: "warm-1", Namespace: "lab", PodIP: "10.0.0.9", PodPort: 8080, NodeName: "n1",
	})
	if err != nil || phase != e2b.WorkloadRunning || got.SandboxName != "warm-1" || got.Namespace != "lab" || got.PodIP != "10.0.0.9" {
		t.Fatalf("confirm = %+v phase=%s err=%v", got, phase, err)
	}
	_, phase, err = s.ConfirmPlaced(context.Background(), e2b.CreateResult{
		SandboxName: "missing", Namespace: "lab", PodIP: "10.0.0.9",
	})
	if err != nil || phase != e2b.WorkloadMissing {
		t.Fatalf("missing confirm phase=%s err=%v, want missing", phase, err)
	}
	if _, err := st.GetSandboxBySessionID(context.Background(), "sbx-warm"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("confirm must not write a session record: %v", err)
	}
}

// TestConfirmPlacedReadsTheAPIServer checks the confirmation of a placement
// reads the Sandbox from the API server: one that only the cache still holds
// is missing, and a read that fails is pending.
func TestConfirmPlacedReadsTheAPIServer(t *testing.T) {
	scheme := policyRollbackScheme(t)
	placed := e2b.CreateResult{SandboxName: "warm-1", Namespace: "lab", PodIP: "192.0.2.9", PodPort: 8080}
	cached := fake.NewClientBuilder().WithScheme(scheme).WithObjects(&sandboxv1alpha1.Sandbox{
		ObjectMeta: metav1.ObjectMeta{Name: "warm-1", Namespace: "lab"},
	}).Build()
	for _, c := range []struct {
		name   string
		getErr error
		want   string
	}{
		{"deleted", nil, e2b.WorkloadMissing},
		{"read fails", errors.New("etcd leader changed"), e2b.WorkloadPending},
	} {
		t.Run(c.name, func(t *testing.T) {
			live := fake.NewClientBuilder().WithScheme(scheme).WithInterceptorFuncs(interceptor.Funcs{
				Get: func(ctx context.Context, cl ctrlclient.WithWatch, key ctrlclient.ObjectKey, obj ctrlclient.Object, opts ...ctrlclient.GetOption) error {
					if c.getErr != nil {
						return c.getErr
					}
					return cl.Get(ctx, key, obj, opts...)
				},
			}).Build()
			creator := &K8sSandboxCreator{client: live}
			if c.getErr == nil {
				creator.cachedReader = cached
			}
			s := New(DefaultConfig(), store.NewMemoryStore()).WithK8s(creator)
			if _, phase, err := s.ConfirmPlaced(context.Background(), placed); err != nil || phase != c.want {
				t.Fatalf("confirm phase=%s err=%v, want %s", phase, err, c.want)
			}
		})
	}
}

func TestE2BCreateWithoutSafeBuildsSandboxFromTemplate(t *testing.T) {
	var created []*sandboxv1alpha1.Sandbox
	s, st := directServer(t, &created)
	_, err := s.Create(context.Background(), e2b.CreateRequest{
		SandboxID: "sbx-direct1", TemplateID: "tmpl", Namespace: "agent-sandbox-system", Workspace: "lab",
		Timeout: 30 * time.Minute, UserID: "u1", UserName: "user one",
		Env:    map[string]string{"FOO": "bar"},
		Labels: map[string]string{"team": "primus-claw"},
	})
	if !errors.Is(err, errStopAfterSandbox) {
		t.Fatalf("create err = %v, want the Sandbox create to be attempted", err)
	}
	if len(created) != 1 {
		t.Fatalf("created %d Sandboxes, want 1", len(created))
	}
	sb := created[0]
	if sb.Namespace != "lab" {
		t.Fatalf("sandbox namespace = %q, want the workspace namespace", sb.Namespace)
	}
	if got := sb.Annotations[sessionIDAnnotationKey]; got != "sbx-direct1" {
		t.Fatalf("session-id annotation = %q, want the E2B sandbox id", got)
	}
	if got := sb.Spec.PodTemplate.ObjectMeta.Labels["team"]; got != "primus-claw" {
		t.Fatalf("pod label team = %q, want the caller label", got)
	}
	env := map[string]string{}
	for _, e := range sb.Spec.PodTemplate.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if env["FOO"] != "bar" {
		t.Fatalf("container env = %v, want FOO=bar", env)
	}
	if sb.Spec.ShutdownTime == nil || time.Until(sb.Spec.ShutdownTime.Time) > 31*time.Minute {
		t.Fatalf("shutdown time = %v, want the requested timeout", sb.Spec.ShutdownTime)
	}
	if _, err := st.GetSandboxBySessionID(context.Background(), "sbx-direct1"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a failed create left a session record: %v", err)
	}
}

func TestE2BCreateWithoutSafeRefusesSafeOnlyFields(t *testing.T) {
	gpus := 1
	cases := map[string]e2b.CreateRequest{
		"cluster":    {Cluster: &e2b.ClusterPlan{}},
		"sealed":     {SigningKeyPEM: "key"},
		"privileged": {Privileged: true},
		"mounts":     {Mounts: []e2b.Mount{{Path: "/shared/models"}}},
		"docker":     {DockerInPod: true},
		"image":      {Image: "example.invalid/x:1"},
		"cpu":        {CPU: "2"},
		"gpus":       {GPUs: &gpus},
		"sandboxKey": {SandboxKey: true},
	}
	for name, req := range cases {
		t.Run(name, func(t *testing.T) {
			var created []*sandboxv1alpha1.Sandbox
			s, _ := directServer(t, &created)
			req.SandboxID, req.TemplateID, req.Namespace, req.Workspace = "sbx-direct2", "tmpl", "agent-sandbox-system", "lab"
			_, err := s.Create(context.Background(), req)
			var op *grant.OpError
			if !errors.As(err, &op) || op.Status != http.StatusBadRequest || op.Reason != "safe_backend_required" {
				t.Fatalf("err = %v, want 400 safe_backend_required", err)
			}
			if len(created) != 0 {
				t.Fatal("a refused create reached the cluster")
			}
		})
	}
}

// TestOnlyTheDirectBackendRunsSidecars checks that the Server states the sidecars of a template
// as running without the SaFE Workload client and as left out with it.
func TestOnlyTheDirectBackendRunsSidecars(t *testing.T) {
	s, _ := directServer(t, new([]*sandboxv1alpha1.Sandbox))
	var runner e2b.SidecarRunner = s
	if !runner.RunsSidecars() {
		t.Fatal("the direct backend states no sidecars")
	}
	s.workloads = &SafeWorkloadCreator{}
	if runner.RunsSidecars() {
		t.Fatal("the SaFE Workload backend states sidecars")
	}
}

// TestE2BCreateWithoutSafeHoldsATemplateToItsAdmittedVersion checks that a create that carries
// the UID and generation of its template builds a Sandbox only while the template has both.
func TestE2BCreateWithoutSafeHoldsATemplateToItsAdmittedVersion(t *testing.T) {
	for name, tc := range map[string]struct {
		uid        types.UID
		generation int64
		refused    bool
	}{
		"the admitted template":  {uid: "uid-1", generation: 4},
		"another generation":     {uid: "uid-1", generation: 3, refused: true},
		"another UID":            {uid: "uid-0", generation: 4, refused: true},
		"no template is carried": {},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			var created []*sandboxv1alpha1.Sandbox
			s, _ := directServer(t, &created)
			ci := &runtimev1alpha1.CodeInterpreter{}
			if err := s.k8s.client.Get(ctx, types.NamespacedName{Namespace: "agent-sandbox-system", Name: "tmpl"}, ci); err != nil {
				t.Fatal(err)
			}
			ci.UID, ci.Generation = "uid-1", 4
			if err := s.k8s.client.Update(ctx, ci); err != nil {
				t.Fatal(err)
			}
			_, err := s.Create(ctx, e2b.CreateRequest{
				SandboxID: "sbx-direct7", TemplateID: "tmpl", Namespace: "agent-sandbox-system", Workspace: "lab",
				TemplateUID: tc.uid, TemplateGeneration: tc.generation,
			})
			if tc.refused {
				if !errors.Is(err, e2b.ErrCreateRefused) || len(created) != 0 {
					t.Fatalf("create = %v with %d Sandboxes, want a refused create and none", err, len(created))
				}
				return
			}
			if !errors.Is(err, errStopAfterSandbox) || len(created) != 1 {
				t.Fatalf("create = %v with %d Sandboxes, want the Sandbox create to be attempted", err, len(created))
			}
		})
	}
}

// TestE2BCreateWithoutSafeOfASizedTemplateSkipsTheWarmPool checks that a create whose template
// size was compared with a max size builds its Sandbox from the template and claims no pod of
// the warm pool of the template, and that any other create claims one.
func TestE2BCreateWithoutSafeOfASizedTemplateSkipsTheWarmPool(t *testing.T) {
	pool := int32(1)
	cpu := resource.MustParse("1")
	for _, sized := range []bool{true, false} {
		ci := &runtimev1alpha1.CodeInterpreter{
			ObjectMeta: metav1.ObjectMeta{Name: "tmpl", Namespace: "agent-sandbox-system", UID: "uid-1", Generation: 4},
			Spec: runtimev1alpha1.CodeInterpreterSpec{
				AuthMode:     runtimev1alpha1.AuthModeNone,
				WarmPoolSize: &pool,
				Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{
					FromImage: "python:3.11",
					Resources: corev1.ResourceRequirements{Limits: corev1.ResourceList{corev1.ResourceCPU: cpu}},
				},
			},
		}
		var sandboxes []*sandboxv1alpha1.Sandbox
		claims := 0
		c := fake.NewClientBuilder().WithScheme(policyRollbackScheme(t)).WithObjects(ci).
			WithInterceptorFuncs(interceptor.Funcs{
				Create: func(ctx context.Context, cl ctrlclient.WithWatch, obj ctrlclient.Object, opts ...ctrlclient.CreateOption) error {
					switch o := obj.(type) {
					case *sandboxv1alpha1.Sandbox:
						sandboxes = append(sandboxes, o.DeepCopy())
						return errStopAfterSandbox
					case *extensionsv1alpha1.SandboxClaim:
						claims++
						return errStopAfterSandbox
					}
					return cl.Create(ctx, obj, opts...)
				},
			}).Build()
		s := New(DefaultConfig(), store.NewMemoryStore()).WithK8s(&K8sSandboxCreator{client: c})
		_, err := s.Create(context.Background(), e2b.CreateRequest{
			SandboxID: "sbx-direct8", TemplateID: "tmpl", Namespace: "agent-sandbox-system", Workspace: "agent-sandbox-system",
			TemplateUID: "uid-1", TemplateGeneration: 4, TemplateSized: sized,
		})
		if !errors.Is(err, errStopAfterSandbox) {
			t.Fatalf("sized %t: create err = %v, want a create to be attempted", sized, err)
		}
		if !sized {
			if claims != 1 || len(sandboxes) != 0 {
				t.Fatalf("not sized: %d claims and %d Sandboxes, want one claim", claims, len(sandboxes))
			}
			continue
		}
		if claims != 0 || len(sandboxes) != 1 {
			t.Fatalf("sized: %d claims and %d Sandboxes, want one Sandbox", claims, len(sandboxes))
		}
		if got := sandboxes[0].Spec.PodTemplate.Spec.Containers[0].Resources.Limits[corev1.ResourceCPU]; got.Cmp(cpu) != 0 {
			t.Fatalf("sized: cpu limit = %s, want that of the template", got.String())
		}
	}
}

// runningDirectServer returns a Server without the SaFE Workload client whose
// Kubernetes client starts a running, ready Pod for each Sandbox it creates.
func runningDirectServer(t *testing.T) (*Server, store.Store, ctrlclient.Client) {
	t.Helper()
	ci := &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "tmpl", Namespace: "agent-sandbox-system"},
		Spec: runtimev1alpha1.CodeInterpreterSpec{
			AuthMode: runtimev1alpha1.AuthModeNone,
			Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{FromImage: "python:3.11"},
		},
	}
	c := fake.NewClientBuilder().
		WithScheme(policyRollbackScheme(t)).
		WithObjects(ci).
		WithInterceptorFuncs(interceptor.Funcs{
			Create: func(ctx context.Context, cl ctrlclient.WithWatch, obj ctrlclient.Object, opts ...ctrlclient.CreateOption) error {
				if err := cl.Create(ctx, obj, opts...); err != nil {
					return err
				}
				sb, ok := obj.(*sandboxv1alpha1.Sandbox)
				if !ok {
					return nil
				}
				return cl.Create(ctx, &corev1.Pod{
					ObjectMeta: metav1.ObjectMeta{
						Name: sb.Name, Namespace: sb.Namespace,
						Labels: map[string]string{sandboxNameLabelKey: sb.Name},
					},
					Status: corev1.PodStatus{
						Phase: corev1.PodRunning, PodIP: "10.0.0.9",
						ContainerStatuses: []corev1.ContainerStatus{{Name: "main", Ready: true}},
					},
				})
			},
		}).
		Build()
	st := store.NewMemoryStore()
	return New(DefaultConfig(), st).WithK8s(&K8sSandboxCreator{client: c}), st, c
}

func TestE2BCreateWithoutSafeShutsDownAtTheRunningExpiry(t *testing.T) {
	s, st, c := runningDirectServer(t)
	ctx := context.Background()
	res, err := s.Create(ctx, e2b.CreateRequest{
		SandboxID: "sbx-direct3", TemplateID: "tmpl", Namespace: "agent-sandbox-system", Workspace: "lab",
		Timeout: 5 * time.Minute,
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if res.Namespace != "lab" {
		t.Fatalf("result namespace = %q, want the workspace namespace", res.Namespace)
	}
	info, err := st.GetSandboxBySessionID(ctx, "sbx-direct3")
	if err != nil {
		t.Fatalf("session record: %v", err)
	}
	if info.Namespace != "lab" {
		t.Fatalf("session namespace = %q, want the workspace namespace", info.Namespace)
	}
	sb := &sandboxv1alpha1.Sandbox{}
	if err := c.Get(ctx, ctrlclient.ObjectKey{Namespace: "lab", Name: res.SandboxName}, sb); err != nil {
		t.Fatalf("get sandbox: %v", err)
	}
	if sb.Spec.ShutdownTime == nil {
		t.Fatal("sandbox has no shutdown time")
	}
	if gap := info.ExpiresAt.Sub(sb.Spec.ShutdownTime.Time); gap > time.Second || gap < -time.Second {
		t.Fatalf("shutdown time %v is %v before the session expiry %v", sb.Spec.ShutdownTime.Time, gap, info.ExpiresAt)
	}
}

func TestE2BCreateWithoutSafeRequiresAWorkspace(t *testing.T) {
	var created []*sandboxv1alpha1.Sandbox
	s, _ := directServer(t, &created)
	_, err := s.Create(context.Background(), e2b.CreateRequest{
		SandboxID: "sbx-direct4", TemplateID: "tmpl", Namespace: "agent-sandbox-system",
	})
	var op *grant.OpError
	if !errors.As(err, &op) || op.Status != http.StatusBadRequest || op.Reason != "workspace_required" {
		t.Fatalf("err = %v, want 400 workspace_required", err)
	}
	if len(created) != 0 {
		t.Fatal("a refused create reached the cluster")
	}
}

func TestE2BCreateWithoutSafeChecksWorkspaceAdmission(t *testing.T) {
	cases := []struct {
		name, workspace string
		synced          bool
		status          int
		reason          string
	}{
		{"not admitted", "denied", true, http.StatusForbidden, "namespace_not_admitted"},
		{"cold cache", "admitted", false, http.StatusServiceUnavailable, "namespace_admission_unavailable"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var created []*sandboxv1alpha1.Sandbox
			s, _ := directServer(t, &created)
			s.cfg.Namespaces = wmAdmitter(t, tc.synced)
			_, err := s.Create(context.Background(), e2b.CreateRequest{
				SandboxID: "sbx-direct5", TemplateID: "tmpl", Namespace: "agent-sandbox-system", Workspace: tc.workspace,
			})
			var op *grant.OpError
			if !errors.As(err, &op) || op.Status != tc.status || op.Reason != tc.reason {
				t.Fatalf("err = %v, want %d %s", err, tc.status, tc.reason)
			}
			if len(created) != 0 {
				t.Fatal("a refused create reached the cluster")
			}
		})
	}
	var created []*sandboxv1alpha1.Sandbox
	s, _ := directServer(t, &created)
	s.cfg.Namespaces = wmAdmitter(t, true)
	_, _ = s.Create(context.Background(), e2b.CreateRequest{
		SandboxID: "sbx-direct6", TemplateID: "tmpl", Namespace: "agent-sandbox-system", Workspace: "admitted",
	})
	if len(created) != 1 || created[0].Namespace != "admitted" {
		t.Fatalf("created %d Sandboxes, want 1 in the admitted workspace", len(created))
	}
}
