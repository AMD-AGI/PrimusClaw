// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynfake "k8s.io/client-go/dynamic/fake"
	k8stesting "k8s.io/client-go/testing"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

func TestWorkloadObjectUsesTemplateResources(t *testing.T) {
	ci := testCodeInterpreter()
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	obj, err := workloadObject(sandboxID, e2b.CreateRequest{
		SandboxID:     sandboxID,
		TemplateID:    "ar-run-dev-g2",
		Role:          "dev",
		SessionID:     "s-8f2a",
		Workspace:     "pool-gpu-2",
		UserID:        "u-123",
		UserName:      "alice",
		GrantID:       "gr-01jb7m9k2x",
		Attestation:   "eyJ.test",
		SigningKeyPEM: "test-private-key",
		AvoidNodes:    "node-a node-b",
		Timeout:       60 * time.Second,
		Env:           map[string]string{"FOO": "1", platformInferenceKey: "secret"},
	}, ci)
	if err != nil {
		t.Fatal(err)
	}
	if _, found, _ := unstructured.NestedFieldNoCopy(obj.Object, "spec", "entryPoints"); found {
		t.Fatal("entryPoints must stay unset")
	}
	if obj.GetLabels()[safeDisplayNameLabel] != "dev" || obj.GetLabels()[ownerSessionIDLabel] != "s-8f2a" || obj.GetLabels()["primus-claw/session-id"] != "" || obj.GetLabels()[safeUserIDLabel] != "u-123" || obj.GetLabels()[grantIDLabel] != "gr-01jb7m9k2x" || obj.GetLabels()[sandboxIDLabel] != sandboxID {
		t.Fatalf("labels=%v", obj.GetLabels())
	}
	if obj.GetAnnotations()[safeUserNameAnnotation] != "alice" || obj.GetAnnotations()[grantAttestationAnnotation] != "eyJ.test" {
		t.Fatalf("annotations=%v", obj.GetAnnotations())
	}
	if _, ok := obj.GetAnnotations()["primus-safe.workload.use.workspace.storage"]; ok {
		t.Fatal("useWorkspaceStorage must stay unset")
	}
	gvk, _, _ := unstructured.NestedMap(obj.Object, "spec", "groupVersionKind")
	if gvk["kind"] != "Sandbox" || gvk["version"] != "v1" {
		t.Fatalf("gvk=%v", gvk)
	}
	priority, _, _ := unstructured.NestedInt64(obj.Object, "spec", "priority")
	ttl, _, _ := unstructured.NestedInt64(obj.Object, "spec", "ttlSecondsAfterFinished")
	retry, _, _ := unstructured.NestedInt64(obj.Object, "spec", "maxRetry")
	if priority != workloadPriority || ttl != workloadTTLSeconds || retry != 0 {
		t.Fatalf("priority=%d ttl=%d retry=%d", priority, ttl, retry)
	}
	resources, _, _ := unstructured.NestedSlice(obj.Object, "spec", "resources")
	res, _ := resources[0].(map[string]any)
	if res["cpu"] != "54" || res["memory"] != "500Gi" || res["gpu"] != "2" || res["sharedMemory"] != "250Gi" || res["ephemeralStorage"] != "50Gi" || res["replica"] != int64(1) {
		t.Fatalf("resources=%v", res)
	}
	env, _, _ := unstructured.NestedMap(obj.Object, "spec", "env")
	if env["FOO"] != "1" || env["HYPERLOOM_ACTIVE_IMAGE_DIGEST"] != "sha256:aa" || env["E2B_SANDBOX_ID"] != sandboxID || env["HYPERLOOM_SIGNING_KEY_FILE"] != "/run/signing-key/signing-key.pem" || env["ROCR_VISIBLE_DEVICES"] != "0,1" {
		t.Fatalf("env=%v", env)
	}
	if _, ok := env["HYPERLOOM_SIGNING_KEY_PEM"]; ok {
		t.Fatal("signing private key was copied into the workload env")
	}
	secrets, _, _ := unstructured.NestedSlice(obj.Object, "spec", "secrets")
	if len(secrets) != 1 {
		t.Fatalf("secrets=%v", secrets)
	}
	secretRef, _ := secrets[0].(map[string]any)
	if secretRef["id"] != sandboxID || secretRef["type"] != "general" {
		t.Fatalf("secret=%v", secretRef)
	}
	if _, ok := env[platformInferenceKey]; ok {
		t.Fatal("platform inference key was copied")
	}
	images, _, _ := unstructured.NestedStringSlice(obj.Object, "spec", "images")
	if len(images) != 1 || images[0] != "example@sha256:aa" {
		t.Fatalf("images=%v", images)
	}
	if timeout, _, _ := unstructured.NestedInt64(obj.Object, "spec", "timeout"); timeout != 60 {
		t.Fatalf("timeout=%d, want the sandbox timeout", timeout)
	}
	labels, _, _ := unstructured.NestedMap(obj.Object, "spec", "customerLabels")
	if labels["excluded-nodes"] != "node-a node-b" {
		t.Fatalf("customerLabels=%v", labels)
	}
	if obj.GetAnnotations()[nodesAffinityAnnotation] != nodesAffinityPreferred {
		t.Fatalf("annotations=%v", obj.GetAnnotations())
	}
}

func TestCreateWorkloadWaitsForPod(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	prev := workloadPollInterval
	workloadPollInterval = time.Millisecond
	t.Cleanup(func() { workloadPollInterval = prev })

	ci := testCodeInterpreter()
	ci.Spec.Template.PreferredNodes = []string{"node-a", "node-b"}
	scheme := k8sruntime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	if err := corev1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "sandbox-pod",
			Namespace: "pool-gpu-2",
			Labels:    map[string]string{safeWorkloadIDLabel: sandboxID},
		},
		Spec:   corev1.PodSpec{NodeName: "node-b"},
		Status: corev1.PodStatus{PodIP: "10.2.0.4", Phase: corev1.PodRunning},
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithObjects(ci, pod).Build()
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	// The Workload started before it was running.
	started := time.Now().UTC().Add(-90 * time.Second)
	dc.PrependReactor("get", "workloads", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		get := action.(k8stesting.GetAction)
		stored, err := dc.Tracker().Get(workloadGVR, get.GetNamespace(), get.GetName())
		if err != nil {
			return true, nil, err
		}
		obj := stored.(*unstructured.Unstructured).DeepCopy()
		_ = unstructured.SetNestedField(obj.Object, "Running", "status", "phase")
		_ = unstructured.SetNestedField(obj.Object, started.Format(time.RFC3339), "status", "startTime")
		return true, obj, nil
	})
	creator := NewSafeWorkloadCreator(dc, cl)
	var call attestCall
	creator.SetAttestWorkloads(true)
	creator.SetIdentityAttester(staticAttester{token: "eyJ.identity", call: &call})
	result, err := creator.Create(context.Background(), e2b.CreateRequest{
		SandboxID:   sandboxID,
		TemplateID:  ci.Name,
		Namespace:   ci.Namespace,
		Role:        "dev",
		SessionID:   "s-8f2a",
		Workspace:   "pool-gpu-2",
		UserID:      "u-123",
		UserName:    "alice",
		GrantID:     "gr-01jb7m9k2x",
		Attestation: "eyJ.test",
		SubjectKey:  "ak-platform-key",
		Timeout:     time.Minute,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.SandboxName != sandboxID || result.Namespace != "pool-gpu-2" || result.PodIP != "10.2.0.4" ||
		result.PodPort != envdPort || result.NodeName != "node-b" || result.Kind != store.WorkloadKind || result.PreferredNodes != "node-a node-b" {
		t.Fatalf("result=%+v", result)
	}
	stored, err := dc.Tracker().Get(workloadGVR, "", sandboxID)
	if err != nil {
		t.Fatal(err)
	}
	obj := stored.(*unstructured.Unstructured)
	timeout, _, _ := unstructured.NestedInt64(obj.Object, "spec", "timeout")
	if timeout != 60 {
		t.Fatalf("timeout=%d", timeout)
	}
	for _, action := range dc.Actions() {
		if verb := action.GetVerb(); verb == "update" || verb == "patch" {
			t.Fatalf("the create sends a %s, want the timeout on the created Workload", verb)
		}
	}
	if obj.GetAnnotations()[identityAttestationAnnotation] != "eyJ.identity" || obj.GetAnnotations()[grantAttestationAnnotation] != "eyJ.test" {
		t.Fatalf("annotations=%v", obj.GetAnnotations())
	}
	if call.key != "ak-platform-key" || call.ws != "pool-gpu-2" {
		t.Fatalf("attest call=%+v", call)
	}
	if err := creator.Delete(context.Background(), result.SandboxName); err != nil {
		t.Fatal(err)
	}
	if _, err := dc.Tracker().Get(workloadGVR, "", result.SandboxName); err == nil {
		t.Fatal("workload still exists")
	}
}

func TestCreateDeletesFailedWorkload(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	prev := workloadPollInterval
	workloadPollInterval = time.Millisecond
	t.Cleanup(func() { workloadPollInterval = prev })

	scheme := k8sruntime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithObjects(testCodeInterpreter()).Build()
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	dc.PrependReactor("get", "workloads", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		get := action.(k8stesting.GetAction)
		stored, err := dc.Tracker().Get(workloadGVR, get.GetNamespace(), get.GetName())
		if err != nil {
			return true, nil, err
		}
		obj := stored.(*unstructured.Unstructured).DeepCopy()
		_ = unstructured.SetNestedField(obj.Object, "Failed", "status", "phase")
		_ = unstructured.SetNestedField(obj.Object, "Container codeinterpreter terminated: reason=Error exitCode=1, details: [{\"pod\":\"sbx-1\",\"node\":\"node-a\",\"message\":\"task ended Failed\",\"container\":{\"name\":\"codeinterpreter\",\"reason\":\"Error\",\"exitCode\":1}}]", "status", "message")
		return true, obj, nil
	})
	creator := NewSafeWorkloadCreator(dc, cl)
	creator.SetIdentityAttester(staticAttester{token: "eyJ.identity"})
	_, err := creator.Create(context.Background(), e2b.CreateRequest{
		SandboxID:   sandboxID,
		TemplateID:  "ar-run-dev-g2",
		Namespace:   "agent-sandbox-system",
		Role:        "dev",
		SessionID:   "s-8f2a",
		Workspace:   "pool-gpu-2",
		UserID:      "u-123",
		GrantID:     "gr-01jb7m9k2x",
		Attestation: "eyJ.test",
		SubjectKey:  "ak-platform-key",
		Timeout:     time.Minute,
	})
	if err == nil || !strings.Contains(err.Error(), "phase Failed") || !strings.Contains(err.Error(), "node node-a") || !strings.Contains(err.Error(), "exit 1") {
		t.Fatalf("err=%v", err)
	}
	if _, getErr := dc.Tracker().Get(workloadGVR, "", sandboxID); getErr == nil {
		t.Fatal("failed workload was not deleted")
	}
}

func TestWorkloadFailureTextKeepsWholeCharacters(t *testing.T) {
	obj := &unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{"message": "a" + strings.Repeat("\u00e9", workloadFailureLimit)},
	}}
	text := workloadFailureText(obj)
	if !utf8.ValidString(text) || len(text) > workloadFailureLimit || len(text) < workloadFailureLimit-1 {
		t.Fatalf("len=%d valid=%v", len(text), utf8.ValidString(text))
	}
}

func TestWorkloadFailureTextUsesTheConditionAndTheFirstPod(t *testing.T) {
	obj := &unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{
			"conditions": []any{
				map[string]any{"type": "K8sFailed", "status": "True", "message": "allocation generation is Lost, not Ready"},
			},
			"pods": []any{
				map[string]any{
					"podId": "sbx-1", "adminNodeName": "node-a", "phase": "Failed",
					"failedMessage": "capacity gone",
					"containers":    []any{map[string]any{"name": "codeinterpreter", "reason": "Error", "exitCode": float64(1)}},
				},
			},
		},
	}}
	text := workloadFailureText(obj)
	for _, want := range []string{"allocation generation is Lost", "pod sbx-1", "node node-a", "container codeinterpreter", "exit 1"} {
		if !strings.Contains(text, want) {
			t.Fatalf("text=%q missing %q", text, want)
		}
	}
	long := strings.Repeat("x", workloadFailureLimit+40)
	capped := workloadFailureText(&unstructured.Unstructured{Object: map[string]any{
		"status": map[string]any{"message": long},
	}})
	if len(capped) != workloadFailureLimit {
		t.Fatalf("len=%d", len(capped))
	}
}

func TestSigningSecretFollowsTheWorkload(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	prev := workloadPollInterval
	workloadPollInterval = time.Millisecond
	t.Cleanup(func() { workloadPollInterval = prev })

	creator, dc := signingWorkloadCreator(t, sandboxID, "Running")
	_, err := creator.Create(context.Background(), signingCreateRequest(sandboxID))
	if err != nil {
		t.Fatal(err)
	}
	stored, err := dc.Tracker().Get(secretGVR, signingSecretNamespace, sandboxID)
	if err != nil {
		t.Fatal(err)
	}
	secret := stored.(*unstructured.Unstructured)
	bound, _, _ := unstructured.NestedString(secret.Object, "metadata", "annotations", signingSecretWorkspaceAnnotation)
	if bound != `["pool-gpu-2"]` {
		t.Fatalf("workspace binding=%q", bound)
	}
	kind, _, _ := unstructured.NestedString(secret.Object, "metadata", "labels", signingSecretTypeLabel)
	if kind != signingSecretTypeGeneral {
		t.Fatalf("secret type=%q", kind)
	}
	finalizers, _, _ := unstructured.NestedStringSlice(secret.Object, "metadata", "finalizers")
	if len(finalizers) != 1 || finalizers[0] != signingSecretFinalizer {
		t.Fatalf("finalizers=%v", finalizers)
	}
	refs, _, _ := unstructured.NestedSlice(secret.Object, "metadata", "ownerReferences")
	if len(refs) != 1 {
		t.Fatalf("ownerReferences=%v", refs)
	}
	ref, _ := refs[0].(map[string]any)
	if ref["kind"] != "Workload" || ref["name"] != sandboxID || ref["apiVersion"] != workloadAPIVersion {
		t.Fatalf("owner=%v", ref)
	}
	data, _, _ := unstructured.NestedString(secret.Object, "data", signingSecretKey)
	if data == "" {
		t.Fatal("signing key data is empty")
	}
	wl, err := dc.Tracker().Get(workloadGVR, "", sandboxID)
	if err != nil {
		t.Fatal(err)
	}
	env, _, _ := unstructured.NestedMap(wl.(*unstructured.Unstructured).Object, "spec", "env")
	if _, ok := env["HYPERLOOM_SIGNING_KEY_PEM"]; ok {
		t.Fatal("signing private key was copied into the workload env")
	}
}

func TestSigningSecretIsDeletedWhenCreateFails(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	prev := workloadPollInterval
	workloadPollInterval = time.Millisecond
	t.Cleanup(func() { workloadPollInterval = prev })

	creator, dc := signingWorkloadCreator(t, sandboxID, "Failed")
	if _, err := creator.Create(context.Background(), signingCreateRequest(sandboxID)); err == nil {
		t.Fatal("expected failure")
	}
	if _, err := dc.Tracker().Get(workloadGVR, "", sandboxID); err == nil {
		t.Fatal("failed workload was not deleted")
	}
	if _, err := dc.Tracker().Get(secretGVR, signingSecretNamespace, sandboxID); err == nil {
		t.Fatal("signing secret was not deleted")
	}
}

func signingCreateRequest(sandboxID string) e2b.CreateRequest {
	return e2b.CreateRequest{
		SandboxID: sandboxID, TemplateID: "ar-run-dev-g2", Namespace: "agent-sandbox-system",
		Role: "dev", SessionID: "s-8f2a", Workspace: "pool-gpu-2",
		UserID: "u-123", GrantID: "gr-01jb7m9k2x", Attestation: "eyJ.test",
		SubjectKey: "ak-platform-key", SigningKeyPEM: "test-private-key", Timeout: time.Minute,
	}
}

func signingWorkloadCreator(t *testing.T, sandboxID, phase string) (*SafeWorkloadCreator, *dynfake.FakeDynamicClient) {
	t.Helper()
	scheme := k8sruntime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	if err := corev1.AddToScheme(scheme); err != nil {
		t.Fatal(err)
	}
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "sandbox-pod", Namespace: "pool-gpu-2",
			Labels: map[string]string{safeWorkloadIDLabel: sandboxID},
		},
		Spec:   corev1.PodSpec{NodeName: "node-b"},
		Status: corev1.PodStatus{PodIP: "10.2.0.4", Phase: corev1.PodRunning},
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithObjects(testCodeInterpreter(), pod).Build()
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
		secretGVR:   "SecretList",
	})
	dc.PrependReactor("get", "workloads", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		get := action.(k8stesting.GetAction)
		stored, err := dc.Tracker().Get(workloadGVR, get.GetNamespace(), get.GetName())
		if err != nil {
			return true, nil, err
		}
		obj := stored.(*unstructured.Unstructured).DeepCopy()
		_ = unstructured.SetNestedField(obj.Object, phase, "status", "phase")
		return true, obj, nil
	})
	creator := NewSafeWorkloadCreator(dc, cl)
	creator.SetIdentityAttester(staticAttester{token: "eyJ.identity"})
	return creator, dc
}

type staticAttester struct {
	token string
	err   error
	call  *attestCall
}

// attestCall records the arguments of the last Attest call.
type attestCall struct {
	called                 bool
	key, ws, kind, sandbox string
	gpus                   int
}

func (a staticAttester) Attest(_ context.Context, subjectKey, workspace, kind, sandbox string, maxGPUs int) (string, error) {
	if a.call != nil {
		*a.call = attestCall{called: true, key: subjectKey, ws: workspace, kind: kind, sandbox: sandbox, gpus: maxGPUs}
	}
	if a.err != nil {
		return "", a.err
	}
	return a.token, nil
}

// TestIdentityAttestationNamesTheWorkloadKind checks that the assertion names the kind of the Workload it is copied onto.
func TestIdentityAttestationNamesTheWorkloadKind(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	cluster := testClusterRequest(sandboxID)
	single := cluster
	single.Cluster = nil
	for _, tc := range []struct {
		name string
		req  e2b.CreateRequest
		kind string
	}{
		{"single pod", single, "Sandbox"},
		{"cluster", cluster, grant.ClusterKindRayJob},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var call attestCall
			creator := NewSafeWorkloadCreator(nil, nil)
			creator.SetIdentityAttester(staticAttester{token: "eyJ.identity", call: &call})
			tc.req.SubjectKey = "ak-caller-key"
			if _, err := creator.identityAttestation(context.Background(), tc.req, sandboxID, 20); err != nil {
				t.Fatal(err)
			}
			if call.kind != tc.kind || call.sandbox != sandboxID || call.gpus != 20 {
				t.Fatalf("call=%+v", call)
			}
		})
	}
}

// ownerCreateRequest is an identity-key create: no Claw attestation, and the caller's key.
func ownerCreateRequest(sandboxID string) e2b.CreateRequest {
	req := signingCreateRequest(sandboxID)
	req.Attestation, req.OwnerKey = "", true
	req.GrantID = "owner-c6c289e49e9c05b214586038"
	req.SubjectKey = "ak-caller-key"
	return req
}

func TestCreateRefusesWithoutIdentityAttester(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	creator, dc := signingWorkloadCreator(t, sandboxID, "Running")
	creator.SetIdentityAttester(nil)
	if _, err := creator.Create(context.Background(), ownerCreateRequest(sandboxID)); err == nil || !strings.Contains(err.Error(), "not configured") {
		t.Fatalf("err=%v", err)
	}
	if _, err := dc.Tracker().Get(workloadGVR, "", sandboxID); err == nil {
		t.Fatal("workload was created without an attestation")
	}
}

func TestGrantWorkloadIsNotAttestedUntilEnabled(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	creator, dc := signingWorkloadCreator(t, sandboxID, "Running")
	var call attestCall
	creator.SetIdentityAttester(staticAttester{token: "eyJ.identity", call: &call})
	if _, err := creator.Create(context.Background(), signingCreateRequest(sandboxID)); err != nil {
		t.Fatal(err)
	}
	if call.called {
		t.Fatal("attested a grant workload while workload assertion is off")
	}
	stored, err := dc.Tracker().Get(workloadGVR, "", sandboxID)
	if err != nil {
		t.Fatal(err)
	}
	if got := stored.(*unstructured.Unstructured).GetAnnotations()[identityAttestationAnnotation]; got != "" {
		t.Fatalf("identity annotation=%q", got)
	}
}

func TestOwnerKeyCreateForwardsTheCallerKey(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	creator, dc := signingWorkloadCreator(t, sandboxID, "Running")
	var call attestCall
	creator.SetIdentityAttester(staticAttester{token: "eyJ.identity", call: &call})
	if _, err := creator.Create(context.Background(), ownerCreateRequest(sandboxID)); err != nil {
		t.Fatal(err)
	}
	if call.key != "ak-caller-key" || call.ws != "pool-gpu-2" || call.sandbox != sandboxID || call.gpus != 2 {
		t.Fatalf("attest call=%+v", call)
	}
	stored, err := dc.Tracker().Get(workloadGVR, "", sandboxID)
	if err != nil {
		t.Fatal(err)
	}
	if got := stored.(*unstructured.Unstructured).GetAnnotations()[identityAttestationAnnotation]; got != "eyJ.identity" {
		t.Fatalf("identity annotation=%q", got)
	}
}

func TestOwnerKeyCreateNeedsTheCallerKey(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	creator, dc := signingWorkloadCreator(t, sandboxID, "Running")
	req := ownerCreateRequest(sandboxID)
	req.SubjectKey = ""
	if _, err := creator.Create(context.Background(), req); err == nil {
		t.Fatal("an identity-key create without the caller's key was accepted")
	}
	if _, err := dc.Tracker().Get(workloadGVR, "", sandboxID); err == nil {
		t.Fatal("workload was created without an attestation")
	}
}

// TestCreateHoldsATemplateToItsAdmittedVersion checks that a create that
// carries the UID and generation of the template it was admitted with submits
// no Workload and is refused once the template has another UID or generation,
// and runs while the template has both, and that a create that carries none
// runs.
func TestCreateHoldsATemplateToItsAdmittedVersion(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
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
			creator, dc := signingWorkloadCreator(t, sandboxID, "Running")
			ci := &runtimev1alpha1.CodeInterpreter{}
			if err := creator.client.Get(ctx, types.NamespacedName{Namespace: "agent-sandbox-system", Name: "ar-run-dev-g2"}, ci); err != nil {
				t.Fatal(err)
			}
			ci.UID, ci.Generation = "uid-1", 4
			if err := creator.client.Update(ctx, ci); err != nil {
				t.Fatal(err)
			}
			req := ownerCreateRequest(sandboxID)
			req.TemplateUID, req.TemplateGeneration = tc.uid, tc.generation
			_, err := creator.Create(ctx, req)
			_, getErr := dc.Tracker().Get(workloadGVR, "", sandboxID)
			if !tc.refused {
				if err != nil || getErr != nil {
					t.Fatalf("create = %v, workload = %v", err, getErr)
				}
				return
			}
			if !errors.Is(err, e2b.ErrCreateRefused) || !strings.Contains(err.Error(), "changed") || getErr == nil {
				t.Fatalf("create = %v, workload lookup = %v, want a refused create and no Workload", err, getErr)
			}
		})
	}
}

func TestWorkloadNameMatchesSandboxID(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	if len(sandboxID) > safeGeneratedNameLength {
		t.Fatalf("sandbox id length %d exceeds %d", len(sandboxID), safeGeneratedNameLength)
	}
	req := e2b.CreateRequest{
		SandboxID: sandboxID, TemplateID: "tpl", Namespace: "ns",
		Role: "dev", SessionID: "s-8f2a", Workspace: "pool-gpu-2",
		GrantID: "gr-01jb7m9k2x", Attestation: "eyJ.test",
	}
	if err := validateWorkloadRequest(req); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{
		"SBX-7a9b9b693452f613877992145c818d29",
		"sbx_7a9b9b693452f613877992145c818d29",
		"sbx-" + strings.Repeat("a", safeGeneratedNameLength),
	} {
		req.SandboxID = id
		if err := validateWorkloadRequest(req); err == nil {
			t.Fatalf("accepted %q", id)
		}
	}
}

func TestWorkloadAttestationRequiredUnlessOwnerKey(t *testing.T) {
	req := e2b.CreateRequest{
		SandboxID: "sbx-7a9b9b693452f613877992145c818d29", TemplateID: "tpl", Namespace: "ns",
		Role: "e2b", SessionID: "owner-0123456789abcdef01234567", Workspace: "lab",
		GrantID: "owner-0123456789abcdef01234567",
	}
	if err := validateWorkloadRequest(req); err == nil {
		t.Fatal("accepted a grant sandbox without attestation")
	}
	req.OwnerKey = true
	if err := validateWorkloadRequest(req); err != nil {
		t.Fatalf("owner-key sandbox rejected: %v", err)
	}
}

func TestAlignTimeoutAddsElapsed(t *testing.T) {
	dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
		workloadGVR: "WorkloadList",
	})
	now := time.Date(2026, 10, 23, 9, 0, 0, 0, time.UTC)
	started := now.Add(-90 * time.Second)
	obj := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "amd.com/v1",
		"kind":       "Workload",
		"metadata": map[string]any{
			"name": "measurement-1",
			"labels": map[string]any{
				safeUserIDLabel: "u-123",
				grantIDLabel:    "gr-01jb7m9k2x",
			},
			"annotations": map[string]any{
				grantAttestationAnnotation: "eyJ.test",
			},
		},
		"spec":   map[string]any{"timeout": int64(120)},
		"status": map[string]any{"startTime": started.Format(time.RFC3339)},
	}}
	if _, err := dc.Resource(workloadGVR).Create(context.Background(), obj, metav1.CreateOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := NewSafeWorkloadCreator(dc, nil).AlignTimeout(context.Background(), "measurement-1", 300*time.Second, now); err != nil {
		t.Fatal(err)
	}
	got, err := dc.Resource(workloadGVR).Get(context.Background(), "measurement-1", metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	timeout, _, _ := unstructured.NestedInt64(got.Object, "spec", "timeout")
	if timeout != 390 {
		t.Fatalf("timeout=%d", timeout)
	}
	if got.GetLabels()[safeUserIDLabel] != "u-123" || got.GetLabels()[grantIDLabel] != "gr-01jb7m9k2x" || got.GetAnnotations()[grantAttestationAnnotation] != "eyJ.test" {
		t.Fatalf("metadata=%v %v", got.GetLabels(), got.GetAnnotations())
	}
}

// TestCapDeadlineOnlyShortens checks a Workload is shortened to end at the given
// time and not after it, that one that ends earlier is not written, and that a
// timeout shortened between the read and the write is kept.
func TestCapDeadlineOnlyShortens(t *testing.T) {
	started := time.Date(2026, 10, 23, 9, 0, 0, 0, time.UTC)
	for name, tc := range map[string]struct {
		timeout int64
		until   time.Duration
		// other is a timeout another writer sets after the first read.
		other, want int64
		updates     int
	}{
		"ends later":                         {timeout: 3600, until: 20 * time.Minute, want: 1200, updates: 1},
		"a part of a second":                 {timeout: 3600, until: 1200*time.Second + 900*time.Millisecond, want: 1200, updates: 1},
		"ends at the time":                   {timeout: 1200, until: 20 * time.Minute, want: 1200},
		"ends earlier":                       {timeout: 60, until: 20 * time.Minute, want: 60},
		"no timeout":                         {until: 20 * time.Minute, want: 1200, updates: 1},
		"less than a second after the start": {timeout: 3600, until: 500 * time.Millisecond, want: 1, updates: 1},
		"shortened by another writer":        {timeout: 3600, until: 20 * time.Minute, other: 60, want: 60, updates: 1},
		"extended by another writer":         {timeout: 3600, until: 20 * time.Minute, other: 7200, want: 1200, updates: 2},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			obj := e2bWorkload(e2bWorkloadID, "Running", e2bLabels())
			_ = unstructured.SetNestedField(obj.Object, started.Format(time.RFC3339), "status", "startTime")
			_ = unstructured.SetNestedField(obj.Object, tc.timeout, "spec", "timeout")
			dc := workloadStoreClient(obj)
			updates := 0
			dc.PrependReactor("update", "workloads", func(k8stesting.Action) (bool, k8sruntime.Object, error) {
				updates++
				if tc.other == 0 || updates > 1 {
					return false, nil, nil
				}
				_ = unstructured.SetNestedField(obj.Object, tc.other, "spec", "timeout")
				if err := dc.Tracker().Update(workloadGVR, obj, ""); err != nil {
					t.Fatal(err)
				}
				return true, nil, apierrors.NewConflict(workloadGVR.GroupResource(), e2bWorkloadID, errors.New("changed"))
			})
			deadline, err := NewSafeWorkloadCreator(dc, nil).CapDeadline(ctx, e2bWorkloadID, started.Add(tc.until))
			if want := started.Add(time.Duration(tc.want) * time.Second); err != nil || !deadline.Equal(want) {
				t.Fatalf("deadline = %s, %v, want %s", deadline, err, want)
			}
			got, err := dc.Resource(workloadGVR).Get(ctx, e2bWorkloadID, metav1.GetOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if seconds, _, _ := unstructured.NestedInt64(got.Object, "spec", "timeout"); seconds != tc.want || updates != tc.updates {
				t.Fatalf("spec.timeout = %d after %d updates, want %d after %d", seconds, updates, tc.want, tc.updates)
			}
		})
	}
	unstarted := e2bWorkload(e2bWorkloadID, "", e2bLabels())
	if _, err := NewSafeWorkloadCreator(workloadStoreClient(unstarted), nil).CapDeadline(context.Background(), e2bWorkloadID, started); err == nil {
		t.Fatal("a Workload without a start time was shortened")
	}
}

func TestWorkloadTimeoutSeconds(t *testing.T) {
	now := time.Date(2026, 10, 23, 9, 0, 0, 0, time.UTC)
	if got := workloadTimeoutSeconds(time.Time{}, now, 300*time.Second); got != 300 {
		t.Fatalf("unset start=%d", got)
	}
	if got := workloadTimeoutSeconds(now.Add(-90*time.Second), now, 300*time.Second); got != 390 {
		t.Fatalf("elapsed=%d", got)
	}
	if got := workloadTimeoutSeconds(now.Add(-1500*time.Millisecond), now, 2*time.Second); got != 4 {
		t.Fatalf("rounded=%d", got)
	}
}

func TestWorkloadObjectCarriesStepsAndHostPaths(t *testing.T) {
	ci := testCodeInterpreter()
	ci.Spec.Template.Steps = []runtimev1alpha1.SandboxBuildStep{
		{Type: "env", Args: []string{"RUNNER_CACHE=1"}},
		{Type: "workdir", Args: []string{"/opt/runner"}},
		{Type: "run", Args: []string{"install-runner"}},
	}
	ci.Spec.Template.Volumes = []corev1.Volume{{
		Name:         "cache",
		VolumeSource: corev1.VolumeSource{HostPath: &corev1.HostPathVolumeSource{Path: "/data/runner-cache"}},
	}}
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	obj, err := workloadObject(sandboxID, e2b.CreateRequest{
		SandboxID: sandboxID, TemplateID: ci.Name, Role: "dev", SessionID: "s-8f2a",
		Workspace: "pool-gpu-2", GrantID: "gr-01jb7m9k2x", Attestation: "eyJ.test",
	}, ci)
	if err != nil {
		t.Fatal(err)
	}
	env, _, _ := unstructured.NestedMap(obj.Object, "spec", "env")
	if env["RUNNER_CACHE"] != "1" || env[startupEnv] != "cd '/opt/runner' && install-runner" {
		t.Fatalf("env=%v", env)
	}
	paths, _, _ := unstructured.NestedStringSlice(obj.Object, "spec", "hostpath")
	if len(paths) != 1 || paths[0] != "/data/runner-cache" {
		t.Fatalf("hostpath=%v", paths)
	}
}

// A template's workspaceStorage reaches SaFE as its Workload annotations: off
// turns the workspace's storage off, readOnly asks SaFE to mount it read-only,
// and on or left out leaves the choice to SaFE, which mounts it. A mode that is
// none of the three is refused.
func TestWorkloadObjectCarriesTheWorkspaceStorageMode(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := e2b.CreateRequest{SandboxID: sandboxID, TemplateID: "ar-run-measurement-g1", Role: "measurement", SessionID: "s-8f2a",
		Workspace: "pool-gpu-2", GrantID: "gr-1", Attestation: "eyJ.test"}
	for mode, want := range map[runtimev1alpha1.WorkspaceStorageMode]map[string]string{
		runtimev1alpha1.WorkspaceStorageOff:      {useWorkspaceStorageAnnotation: "false"},
		runtimev1alpha1.WorkspaceStorageReadOnly: {workspaceStorageReadOnlyAnnotation: "true"},
		runtimev1alpha1.WorkspaceStorageOn:       {},
		"":                                       {},
	} {
		ci := testCodeInterpreter()
		ci.Spec.Template.WorkspaceStorage = mode
		obj, err := workloadObject(sandboxID, req, ci)
		if err != nil {
			t.Fatalf("%q: %v", mode, err)
		}
		got := map[string]string{}
		for _, key := range []string{useWorkspaceStorageAnnotation, workspaceStorageReadOnlyAnnotation} {
			if v, ok := obj.GetAnnotations()[key]; ok {
				got[key] = v
			}
		}
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("%q: storage annotations %v, want %v", mode, got, want)
		}
	}
	if workspaceStorageReadOnlyAnnotation != "primus-safe.workload.workspace.storage.readonly" {
		t.Fatalf("the read-only annotation is SaFE's name and must match it: %s", workspaceStorageReadOnlyAnnotation)
	}
	ci := testCodeInterpreter()
	ci.Spec.Template.WorkspaceStorage = "readonly"
	if _, err := workloadObject(sandboxID, req, ci); err == nil || !strings.Contains(err.Error(), "none of on, off and readOnly") {
		t.Fatalf("misspelt mode: err=%v", err)
	}
}

// The mounts of a create become the Workload's host paths, and the read-write
// ones are listed in SaFE's annotation. A create with read-only mounts only
// sets no annotation, and mounts on a template whose workspace storage is not
// off, or that has hostPath volumes of its own, are refused.
func TestWorkloadObjectCarriesTheMountsOfACreate(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := e2b.CreateRequest{SandboxID: sandboxID, TemplateID: "dc-dev-cpu", Role: "e2b", SessionID: "s-8f2a",
		Workspace: "pool-gpu-2", GrantID: "gr-1", OwnerKey: true,
		Mounts: []e2b.Mount{{Path: "/shared/models"}, {Path: "/shared/tickets/t-1", ReadWrite: true}}}
	storageOff := func() *runtimev1alpha1.CodeInterpreter {
		ci := testCodeInterpreter()
		ci.Spec.Template.WorkspaceStorage = runtimev1alpha1.WorkspaceStorageOff
		return ci
	}
	obj, err := workloadObject(sandboxID, req, storageOff())
	if err != nil {
		t.Fatal(err)
	}
	paths, _, _ := unstructured.NestedStringSlice(obj.Object, "spec", "hostpath")
	if !reflect.DeepEqual(paths, []string{"/shared/models", "/shared/tickets/t-1"}) {
		t.Fatalf("hostpath = %v", paths)
	}
	annotations := obj.GetAnnotations()
	if annotations[hostPathReadWriteAnnotation] != `["/shared/tickets/t-1"]` || annotations[useWorkspaceStorageAnnotation] != "false" {
		t.Fatalf("annotations = %v", annotations)
	}
	if hostPathReadWriteAnnotation != "primus-safe.workload.hostpath.readwrite" {
		t.Fatalf("the read-write annotation is SaFE's name and must match it: %s", hostPathReadWriteAnnotation)
	}

	readOnly := req
	readOnly.Mounts = []e2b.Mount{{Path: "/shared/models"}}
	obj, err = workloadObject(sandboxID, readOnly, storageOff())
	if err != nil {
		t.Fatal(err)
	}
	if _, found := obj.GetAnnotations()[hostPathReadWriteAnnotation]; found {
		t.Fatalf("read-only mounts set %s", hostPathReadWriteAnnotation)
	}

	for _, mode := range []runtimev1alpha1.WorkspaceStorageMode{"", runtimev1alpha1.WorkspaceStorageOn, runtimev1alpha1.WorkspaceStorageReadOnly} {
		ci := testCodeInterpreter()
		ci.Spec.Template.WorkspaceStorage = mode
		if _, err := workloadObject(sandboxID, req, ci); err == nil || !strings.Contains(err.Error(), "mounts need a template with workspaceStorage off") {
			t.Fatalf("storage %q: err=%v", mode, err)
		}
	}
	withVolume := storageOff()
	withVolume.Spec.Template.Volumes = []corev1.Volume{{Name: "template-mount-0",
		VolumeSource: corev1.VolumeSource{HostPath: &corev1.HostPathVolumeSource{Path: "/shared/team/jit-cache"}}}}
	if _, err := workloadObject(sandboxID, req, withVolume); err == nil || !strings.Contains(err.Error(), "no hostPath volumes") {
		t.Fatalf("template with a hostPath volume: err=%v", err)
	}

	withMount := storageOff()
	withMount.Spec.Template.Volumes = []corev1.Volume{{Name: "scratch", VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}}}}
	withMount.Spec.Template.VolumeMounts = []runtimev1alpha1.CodeInterpreterVolumeMount{{Name: "scratch", MountPath: "shared/models/cache"}}
	if _, err := workloadObject(sandboxID, req, withMount); err == nil || !strings.Contains(err.Error(), "mount /shared/models overlaps the template's mount shared/models/cache") {
		t.Fatalf("template with a volume mount under a mount of the create: err=%v", err)
	}
	withLayer := storageOff()
	withLayer.Spec.Template.Layers = []runtimev1alpha1.SandboxLayer{{Image: "example@sha256:" + strings.Repeat("0", 64), From: "/opt/tools", Mount: "/data/tools"}}
	underLayer := req
	underLayer.Mounts = []e2b.Mount{{Path: "/data/tools/bin"}}
	if _, err := workloadObject(sandboxID, underLayer, withLayer); err == nil || !strings.Contains(err.Error(), "mount /data/tools/bin overlaps the template's mount /data/tools") {
		t.Fatalf("template with a layer above a mount of the create: err=%v", err)
	}
	if _, err := workloadObject(sandboxID, req, withLayer); err != nil {
		t.Fatalf("template with a layer beside the mounts of the create: %v", err)
	}
}

// A create with a sandbox key builds a Workload only on a template with
// workspaceStorage off and without hostPath volumes, also when it has no mounts.
func TestWorkloadObjectHoldsASandboxKeyToItsTemplateRule(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := e2b.CreateRequest{SandboxID: sandboxID, TemplateID: "dc-dev-cpu", Role: "e2b", SessionID: "s-8f2a",
		Workspace: "pool-gpu-2", GrantID: "key-1", OwnerKey: true, SandboxKey: true}
	storageOff := testCodeInterpreter()
	storageOff.Spec.Template.WorkspaceStorage = runtimev1alpha1.WorkspaceStorageOff
	obj, err := workloadObject(sandboxID, req, storageOff)
	if err != nil {
		t.Fatal(err)
	}
	if _, found, _ := unstructured.NestedFieldNoCopy(obj.Object, "spec", "hostpath"); found || obj.GetAnnotations()[useWorkspaceStorageAnnotation] != "false" {
		t.Fatalf("spec = %v, annotations = %v", obj.Object["spec"], obj.GetAnnotations())
	}
	for _, mode := range []runtimev1alpha1.WorkspaceStorageMode{"", runtimev1alpha1.WorkspaceStorageOn, runtimev1alpha1.WorkspaceStorageReadOnly} {
		ci := testCodeInterpreter()
		ci.Spec.Template.WorkspaceStorage = mode
		if _, err := workloadObject(sandboxID, req, ci); err == nil || !strings.Contains(err.Error(), "a sandbox key needs a template with workspaceStorage off") {
			t.Fatalf("storage %q: err=%v", mode, err)
		}
	}
	withVolume := testCodeInterpreter()
	withVolume.Spec.Template.WorkspaceStorage = runtimev1alpha1.WorkspaceStorageOff
	withVolume.Spec.Template.Volumes = []corev1.Volume{{Name: "template-mount-0",
		VolumeSource: corev1.VolumeSource{HostPath: &corev1.HostPathVolumeSource{Path: "/shared/team/jit-cache"}}}}
	if _, err := workloadObject(sandboxID, req, withVolume); err == nil || !strings.Contains(err.Error(), "a sandbox key needs a template with workspaceStorage off and no hostPath volumes") {
		t.Fatalf("template with a hostPath volume: err=%v", err)
	}
	account := req
	account.SandboxKey = false
	obj, err = workloadObject(sandboxID, account, withVolume)
	if err != nil {
		t.Fatal(err)
	}
	if paths, _, _ := unstructured.NestedStringSlice(obj.Object, "spec", "hostpath"); !reflect.DeepEqual(paths, []string{"/shared/team/jit-cache"}) {
		t.Fatalf("hostpath of a create of the account = %v", paths)
	}
}

// The image, cpu, memory, ephemeral storage and GPU count a create sets
// replace the template's in the Workload, next to the mounts of the create. A
// template without a gpu section takes the GPU count of the create and no
// shared memory; a create without them keeps the template's values; a GPU
// count of zero removes the template's GPUs.
func TestWorkloadObjectCarriesTheOverridesOfACreate(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	userTemplate := func(gpu *runtimev1alpha1.GPUConfig) *runtimev1alpha1.CodeInterpreter {
		ci := testCodeInterpreter()
		ci.Spec.Template.WorkspaceStorage = runtimev1alpha1.WorkspaceStorageOff
		ci.Spec.GPU = gpu
		ci.Spec.Overrides = &runtimev1alpha1.TemplateOverrides{
			Image:     &runtimev1alpha1.ImageOverride{Allowed: true, Registries: []string{"harbor.example.com/team"}},
			Resources: &runtimev1alpha1.ResourceOverride{GPUCounts: []int32{0, 1, 4}},
		}
		return ci
	}
	base := e2b.CreateRequest{SandboxID: sandboxID, TemplateID: "ar-run-dev-g2", Role: "e2b", SessionID: "s-8f2a",
		Workspace: "pool-gpu-2", GrantID: "gr-1", OwnerKey: true}
	four, zero := 4, 0
	overridden := base
	overridden.Image = "harbor.example.com/team/img:1"
	overridden.CPU, overridden.Memory = "4", "16Gi"
	overridden.EphemeralStorage, overridden.EphemeralStorageLimit = "10Gi", "20Gi"
	overridden.GPUs = &four
	overridden.Mounts = []e2b.Mount{{Path: "/shared/tickets/t-1", ReadWrite: true}}
	noGPUs := base
	noGPUs.GPUs = &zero

	for _, tc := range []struct {
		name      string
		req       e2b.CreateRequest
		gpu       *runtimev1alpha1.GPUConfig
		image     string
		resources map[string]any
		devices   any
	}{
		{"overrides on a template without a gpu section", overridden, nil, "harbor.example.com/team/img:1",
			map[string]any{"replica": int64(1), "cpu": "4", "memory": "16Gi", "ephemeralStorage": "10Gi", "ephemeralStorageLimit": "20Gi", "gpu": "4"}, "0,1,2,3"},
		{"overrides on a template with a gpu section", overridden, &runtimev1alpha1.GPUConfig{Count: 2, SharedMemory: "250Gi", ResourceName: "amd.com/gpu"}, "harbor.example.com/team/img:1",
			map[string]any{"replica": int64(1), "cpu": "4", "memory": "16Gi", "ephemeralStorage": "10Gi", "ephemeralStorageLimit": "20Gi", "gpu": "4", "sharedMemory": "250Gi"}, "0,1,2,3"},
		{"no overrides", base, &runtimev1alpha1.GPUConfig{Count: 2, ResourceName: "amd.com/gpu"}, "example@sha256:aa",
			map[string]any{"replica": int64(1), "cpu": "54", "memory": "500Gi", "ephemeralStorage": "50Gi", "gpu": "2"}, "0,1"},
		{"a GPU count of zero", noGPUs, &runtimev1alpha1.GPUConfig{Count: 2, SharedMemory: "250Gi", ResourceName: "amd.com/gpu"}, "example@sha256:aa",
			map[string]any{"replica": int64(1), "cpu": "54", "memory": "500Gi", "ephemeralStorage": "50Gi"}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			obj, err := workloadObject(sandboxID, tc.req, userTemplate(tc.gpu))
			if err != nil {
				t.Fatal(err)
			}
			images, _, _ := unstructured.NestedStringSlice(obj.Object, "spec", "images")
			if !reflect.DeepEqual(images, []string{tc.image}) {
				t.Fatalf("images = %v", images)
			}
			resources, _, _ := unstructured.NestedSlice(obj.Object, "spec", "resources")
			if len(resources) != 1 || !reflect.DeepEqual(resources[0], tc.resources) {
				t.Fatalf("resources = %v, want %v", resources, tc.resources)
			}
			env, _, _ := unstructured.NestedMap(obj.Object, "spec", "env")
			if env["ROCR_VISIBLE_DEVICES"] != tc.devices {
				t.Fatalf("ROCR_VISIBLE_DEVICES = %v, want %v", env["ROCR_VISIBLE_DEVICES"], tc.devices)
			}
			paths, _, _ := unstructured.NestedStringSlice(obj.Object, "spec", "hostpath")
			if len(paths) != len(tc.req.Mounts) || obj.GetAnnotations()[useWorkspaceStorageAnnotation] != "false" {
				t.Fatalf("hostpath = %v, annotations = %v", paths, obj.GetAnnotations())
			}
		})
	}
}

// A template with egressControl asks SaFE for the egress sidecar through the
// Workload annotation; without it the Workload has no such annotation.
func TestWorkloadObjectCarriesEgressControl(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := e2b.CreateRequest{SandboxID: sandboxID, TemplateID: "ar-run-measurement-g1", Role: "measurement", SessionID: "s-8f2a",
		Workspace: "pool-gpu-2", GrantID: "gr-1", Attestation: "eyJ.test"}
	for _, on := range []bool{true, false} {
		ci := testCodeInterpreter()
		ci.Spec.Template.EgressControl = on
		obj, err := workloadObject(sandboxID, req, ci)
		if err != nil {
			t.Fatal(err)
		}
		got, found := obj.GetAnnotations()[egressControlAnnotation]
		if found != on || (on && got != "true") {
			t.Fatalf("egressControl=%v: annotation %q found=%v", on, got, found)
		}
	}
}

// A grant template's host directories are read-only only with the workspace's
// storage off or read-only. One that reaches the Workload with them and the
// storage on (a CodeInterpreter schema without workspaceStorage drops the
// field) is refused rather than created with a read-write parent over them; a
// template that is not a grant's keeps its host paths as before.
func TestWorkloadObjectRefusesAGrantHostPathWithTheWorkspaceStorageOn(t *testing.T) {
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := e2b.CreateRequest{SandboxID: sandboxID, TemplateID: "ar-run-measurement-g1", Role: "measurement", SessionID: "s-8f2a",
		Workspace: "pool-gpu-2", GrantID: "gr-1", Attestation: "eyJ.test"}
	withCache := func(grantID string, storage runtimev1alpha1.WorkspaceStorageMode) *runtimev1alpha1.CodeInterpreter {
		ci := testCodeInterpreter()
		if grantID != "" {
			ci.Labels = map[string]string{grantIDLabel: grantID}
		}
		ci.Spec.Template.WorkspaceStorage = storage
		ci.Spec.Template.Volumes = []corev1.Volume{{Name: "template-mount-0",
			VolumeSource: corev1.VolumeSource{HostPath: &corev1.HostPathVolumeSource{Path: "/shared/team/jit-cache"}}}}
		return ci
	}
	for _, storage := range []runtimev1alpha1.WorkspaceStorageMode{"", runtimev1alpha1.WorkspaceStorageOn} {
		_, err := workloadObject(sandboxID, req, withCache("gr-1", storage))
		if err == nil || !strings.Contains(err.Error(), "workspaceStorage off or readOnly") {
			t.Fatalf("grant template, storage %q: err=%v", storage, err)
		}
	}
	for storage, annotation := range map[runtimev1alpha1.WorkspaceStorageMode]string{
		runtimev1alpha1.WorkspaceStorageOff:      useWorkspaceStorageAnnotation,
		runtimev1alpha1.WorkspaceStorageReadOnly: workspaceStorageReadOnlyAnnotation,
	} {
		obj, err := workloadObject(sandboxID, req, withCache("gr-1", storage))
		if err != nil {
			t.Fatalf("%q: %v", storage, err)
		}
		paths, _, _ := unstructured.NestedStringSlice(obj.Object, "spec", "hostpath")
		if _, set := obj.GetAnnotations()[annotation]; len(paths) != 1 || paths[0] != "/shared/team/jit-cache" || !set {
			t.Fatalf("%q: hostpath=%v annotations=%v", storage, paths, obj.GetAnnotations())
		}
	}
	for _, id := range []string{"", grant.OwnerTemplatesID} {
		if _, err := workloadObject(sandboxID, req, withCache(id, "")); err != nil {
			t.Fatalf("template of grant id %q: %v", id, err)
		}
	}
}

func TestROCRVisibleDevices(t *testing.T) {
	if rocrVisibleDevices(0) != "" || rocrVisibleDevices(1) != "0" || rocrVisibleDevices(2) != "0,1" {
		t.Fatalf("0=%q 1=%q 2=%q", rocrVisibleDevices(0), rocrVisibleDevices(1), rocrVisibleDevices(2))
	}
}

func testCodeInterpreter() *runtimev1alpha1.CodeInterpreter {
	return &runtimev1alpha1.CodeInterpreter{
		ObjectMeta: metav1.ObjectMeta{Name: "ar-run-dev-g2", Namespace: "agent-sandbox-system"},
		Spec: runtimev1alpha1.CodeInterpreterSpec{
			Template: &runtimev1alpha1.CodeInterpreterSandboxTemplate{
				FromImage: "example@sha256:aa",
				Environment: []corev1.EnvVar{
					{Name: "HYPERLOOM_ACTIVE_IMAGE_DIGEST", Value: "sha256:aa"},
					{Name: platformInferenceKey, Value: "secret"},
				},
				Resources: corev1.ResourceRequirements{
					Limits: corev1.ResourceList{
						corev1.ResourceCPU:    resource.MustParse("54"),
						corev1.ResourceMemory: resource.MustParse("500Gi"),
					},
				},
			},
			GPU: &runtimev1alpha1.GPUConfig{Count: 2, SharedMemory: "250Gi", ResourceName: "amd.com/gpu"},
		},
	}
}

func TestWorkloadObjectCarriesLayersAnnotation(t *testing.T) {
	const image = "registry.example/layer@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	ci := testCodeInterpreter()
	ci.Spec.Template.Layers = []runtimev1alpha1.SandboxLayer{{Image: image, From: "/layer", Mount: "/opt/host"}}
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := e2b.CreateRequest{SandboxID: sandboxID, TemplateID: "ar-run-dev-g2", Role: "dev", SessionID: "s-8f2a", Workspace: "pool-gpu-2", GrantID: "gr-1", Attestation: "eyJ.test"}
	obj, err := workloadObject(sandboxID, req, ci)
	if err != nil {
		t.Fatal(err)
	}
	want := `[{"image":"` + image + `","from":"/layer","mount":"/opt/host","readOnly":true}]`
	if got := obj.GetAnnotations()["agent-sandbox.io/layers"]; got != want {
		t.Fatalf("layers annotation = %s", got)
	}
	images, _, _ := unstructured.NestedSlice(obj.Object, "spec", "images")
	if len(images) != 1 {
		t.Fatalf("images = %v", images)
	}

	ci.Spec.Template.Layers[0].Mount = "/run/signing-key"
	if _, err := workloadObject(sandboxID, req, ci); err == nil {
		t.Fatal("reserved layer mount must be rejected")
	}
}

func TestWorkloadObjectMarksOwnerKeyWorkload(t *testing.T) {
	ci := testCodeInterpreter()
	const sandboxID = "sbx-7a9b9b693452f613877992145c818d29"
	req := e2b.CreateRequest{SandboxID: sandboxID, TemplateID: "e2b-runner-g1", Role: "e2b", SessionID: "owner-c6c289e49e9c05b214586038",
		Workspace: "lab", UserID: "user-1", GrantID: "owner-c6c289e49e9c05b214586038", OwnerKey: true}
	obj, err := workloadObject(sandboxID, req, ci)
	if err != nil {
		t.Fatal(err)
	}
	if obj.GetLabels()["agent-sandbox.io/owner-key"] != "true" || obj.GetLabels()[grantIDLabel] != req.GrantID {
		t.Fatalf("labels = %v", obj.GetLabels())
	}
	req.OwnerKey, req.Attestation = false, "eyJ.test"
	obj, err = workloadObject(sandboxID, req, ci)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := obj.GetLabels()["agent-sandbox.io/owner-key"]; ok {
		t.Fatal("grant workload must not carry the owner-key label")
	}
}

func TestWaitRunningNamesTheLastWorkloadStatus(t *testing.T) {
	prev := workloadPollInterval
	workloadPollInterval = time.Millisecond
	t.Cleanup(func() { workloadPollInterval = prev })
	const name = "sbx-7a9b9b693452f613877992145c818d29"
	queued := "In queue - insufficient resources, no cpu available"
	cases := []struct {
		name   string
		remove bool
		want   []string
	}{
		{name: "still pending", want: []string{"phase Pending", queued}},
		{name: "removed", remove: true, want: []string{"removed while pending", queued}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dc := dynfake.NewSimpleDynamicClientWithCustomListKinds(k8sruntime.NewScheme(), map[schema.GroupVersionResource]string{
				workloadGVR: "WorkloadList",
			})
			calls := 0
			dc.PrependReactor("get", "workloads", func(k8stesting.Action) (bool, k8sruntime.Object, error) {
				calls++
				if tc.remove && calls > 2 {
					return true, nil, apierrors.NewNotFound(workloadGVR.GroupResource(), name)
				}
				obj := &unstructured.Unstructured{Object: map[string]any{
					"apiVersion": "amd.com/v1", "kind": "Workload",
					"metadata": map[string]any{"name": name},
					"status":   map[string]any{"phase": "Pending", "message": queued},
				}}
				return true, obj, nil
			})
			creator := NewSafeWorkloadCreator(dc, fake.NewClientBuilder().Build())
			ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
			defer cancel()
			_, _, _, err := creator.waitRunning(ctx, name, "pool-cpu")
			if err == nil {
				t.Fatal("waitRunning returned no error")
			}
			for _, want := range tc.want {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("err=%q missing %q", err, want)
				}
			}
		})
	}
}
