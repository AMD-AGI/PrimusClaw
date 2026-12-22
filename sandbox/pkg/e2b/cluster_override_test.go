// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/api/resource"
	"sigs.k8s.io/controller-runtime/pkg/client"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

const overrideSpec = `{"acceptedEnvs":["FOO"],"overrides":{
	"image":{"allowed":true,"registries":["harbor.example.com/team"]},
	"resources":{"max":{"cpu":"8","memory":"32Gi","ephemeral-storage":"100Gi"},"gpuCounts":[1,4]}}}`

const clusterSpec = `{"cluster":{"kind":"RayJob","acceptedEnvs":["MODEL"],"options":{},
	"service":{"port":8000},
	"roles":[
		{"name":"head","replicas":1,"gpus":8,"cpu":"16","memory":"64Gi","ssh":true,"entryPoint":"sleep infinity"},
		{"name":"worker","replicas":1,"maxReplicas":16,"gpus":8,"gpuCounts":[4],"cpu":"16","memory":"64Gi",
		 "max":{"cpu":"32","memory":"128Gi"},"acceptedEnvs":["NCCL_DEBUG"],"entryPoint":"sleep infinity"}]}}`

func int32p(n int32) *int32 { return &n }

// TestOverridesNeedTemplateOverrides checks a template without overrides refuses image and resources.
func TestOverridesNeedTemplateOverrides(t *testing.T) {
	svc, _, keys := testPlane(t, 600, []int32{1}, 4)
	for _, body := range []CreateBody{
		{TemplateID: "ar-01ja-runner-g1", Image: "harbor.example.com/team/img:1"},
		{TemplateID: "ar-01ja-runner-g1", Resources: &CreateResources{CPU: "2"}},
		{TemplateID: "ar-01ja-runner-g1", Metadata: map[string]string{imageMetadata: "harbor.example.com/team/img:1"}},
		{TemplateID: "ar-01ja-runner-g1", Metadata: map[string]string{resourcesMetadata: "cpu=2"}},
	} {
		if _, _, err := svc.Create(context.Background(), keys["measurement"], body); !grant.IsReason(err, "override_not_allowed") {
			t.Fatalf("body=%+v err=%v", body, err)
		}
	}
}

// TestOverridesWithinTemplateBounds checks image, resources and GPU overrides reach the runner and the quota.
func TestOverridesWithinTemplateBounds(t *testing.T) {
	svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, overrideSpec)
	key := keys["measurement"]
	resp, status, err := svc.Create(context.Background(), key, CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Image:      "harbor.example.com/team/img:1",
		Resources:  &CreateResources{CPU: "4", Memory: "16Gi", GPU: "4", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"},
	})
	if err != nil || status != http.StatusCreated {
		t.Fatalf("status=%d err=%v", status, err)
	}
	req := runner.created[0]
	if req.Image != "harbor.example.com/team/img:1" || req.CPU != "4" || req.Memory != "16Gi" ||
		req.EphemeralStorage != "10Gi" || req.EphemeralStorageLimit != "20Gi" || req.GPUs == nil || *req.GPUs != 4 {
		t.Fatalf("req=%+v", req)
	}
	ref, err := svc.grants.Sandbox(context.Background(), "gr-01jb7m9k2x", "measurement", resp.SandboxID)
	if err != nil || ref.GPUs != 4 {
		t.Fatalf("ref gpus=%d err=%v", ref.GPUs, err)
	}

	refused := []struct {
		name   string
		body   CreateBody
		reason string
	}{
		{"registry sibling", CreateBody{Image: "harbor.example.com/teamx/img:1"}, "override_not_allowed"},
		{"other registry", CreateBody{Image: "docker.io/team/img:1"}, "override_not_allowed"},
		{"blank in image", CreateBody{Image: "harbor.example.com/team/img 1"}, "invalid_sandbox"},
		{"cpu above max", CreateBody{Resources: &CreateResources{CPU: "16"}}, "override_not_allowed"},
		{"gpu not listed", CreateBody{Resources: &CreateResources{GPU: "2"}}, "override_not_allowed"},
		{"gpu fraction", CreateBody{Resources: &CreateResources{GPU: "1.5"}}, "invalid_sandbox"},
		{"gpu overflow", CreateBody{Resources: &CreateResources{GPU: "4294967297"}}, "invalid_sandbox"},
		{"limit without request", CreateBody{Resources: &CreateResources{EphemeralStorageLimit: "20Gi"}}, "invalid_sandbox"},
		{"limit below request", CreateBody{Resources: &CreateResources{EphemeralStorage: "20Gi", EphemeralStorageLimit: "10Gi"}}, "invalid_sandbox"},
		{"limit above max", CreateBody{Resources: &CreateResources{EphemeralStorage: "20Gi", EphemeralStorageLimit: "200Gi"}}, "override_not_allowed"},
		{"topology on a plain template", CreateBody{Topology: &CreateTopology{}}, "invalid_sandbox"},
	}
	for _, tc := range refused {
		tc.body.TemplateID = "ar-01ja-runner-g1"
		if _, _, err := svc.Create(context.Background(), key, tc.body); !grant.IsReason(err, tc.reason) {
			t.Errorf("%s: err=%v, want %s", tc.name, err, tc.reason)
		}
	}
}

// TestOverridesInMetadata checks that image and resources in metadata have the
// effect of the body fields: the same request to the runner, the same recorded
// metadata and the same request digest. A field set in both forms and a
// malformed value are 400 invalid_sandbox.
func TestOverridesInMetadata(t *testing.T) {
	svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 8, overrideSpec)
	key := keys["measurement"]
	ctx := context.Background()
	const (
		tpl   = "ar-01ja-runner-g1"
		image = "harbor.example.com/team/img:1"
	)
	inBody := CreateBody{TemplateID: tpl, Image: image,
		Resources: &CreateResources{CPU: "4", Memory: "16Gi", GPU: "4", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"}}
	inMetadata := func(extra map[string]string) CreateBody {
		md := map[string]string{imageMetadata: image, resourcesMetadata: " memory=16Gi, ephemeralStorageLimit=20Gi,gpu=4 ,cpu=4,ephemeralStorage=10Gi"}
		for k, v := range extra {
			md[k] = v
		}
		return CreateBody{TemplateID: tpl, Metadata: md}
	}
	if a, b := requestDigest(inBody, workloadExtras{}), requestDigest(inMetadata(nil), workloadExtras{}); a != b {
		t.Fatalf("request digest of the body form %s, of the metadata form %s", a, b)
	}
	if a, b := requestDigest(inBody, workloadExtras{}), requestDigest(CreateBody{TemplateID: tpl, Image: image}, workloadExtras{}); a == b {
		t.Fatal("request digest ignores the resources")
	}

	for i, body := range []CreateBody{inBody, inMetadata(nil)} {
		resp, status, err := svc.Create(ctx, key, body)
		if err != nil || status != http.StatusCreated {
			t.Fatalf("create %d: %d %v", i, status, err)
		}
		req := runner.created[i]
		if req.Image != image || req.CPU != "4" || req.Memory != "16Gi" || req.EphemeralStorage != "10Gi" ||
			req.EphemeralStorageLimit != "20Gi" || req.GPUs == nil || *req.GPUs != 4 {
			t.Fatalf("create %d request = %+v", i, req)
		}
		detail, err := svc.Get(ctx, key, resp.SandboxID)
		if err != nil || detail.Metadata[imageMetadata] != body.Metadata[imageMetadata] ||
			detail.Metadata[resourcesMetadata] != body.Metadata[resourcesMetadata] ||
			detail.CPUCount != 4 || detail.MemoryMB != 16*1024 {
			t.Fatalf("create %d detail = %+v, err = %v", i, detail, err)
		}
		ref, err := svc.grants.Sandbox(ctx, "gr-01jb7m9k2x", "measurement", resp.SandboxID)
		if err != nil || ref.GPUs != 4 {
			t.Fatalf("create %d charged GPUs = %d, err = %v", i, ref.GPUs, err)
		}
	}

	// A replay in the other form is the same request; other resources are not.
	idem := map[string]string{idempotencyMetadataKey: "k1"}
	first := inBody
	first.Metadata = idem
	created, _, err := svc.Create(ctx, key, first)
	if err != nil {
		t.Fatal(err)
	}
	if again, _, err := svc.Create(ctx, key, inMetadata(idem)); err != nil || again.SandboxID != created.SandboxID {
		t.Fatalf("replay in the metadata form: id=%s err=%v", again.SandboxID, err)
	}
	other := inMetadata(idem)
	other.Metadata[resourcesMetadata] = "cpu=2"
	if _, _, err := svc.Create(ctx, key, other); !grant.IsReason(err, "idempotency_request_mismatch") {
		t.Fatalf("replay with other resources: err=%v", err)
	}

	// An image in one form and resources in the other are two fields.
	mixed := CreateBody{TemplateID: tpl, Image: image, Resources: &CreateResources{}, Metadata: map[string]string{resourcesMetadata: "cpu=2"}}
	if _, _, err := svc.Create(ctx, key, mixed); err != nil {
		t.Fatalf("image in the body and resources in metadata: %v", err)
	}
	if req := runner.created[len(runner.created)-1]; req.Image != image || req.CPU != "2" || req.GPUs != nil {
		t.Fatalf("mixed request = %+v", req)
	}

	started := len(runner.created)
	for _, tc := range []struct {
		name   string
		body   CreateBody
		status int
		reason string
	}{
		{"image in both forms", CreateBody{Image: image, Metadata: map[string]string{imageMetadata: image}}, http.StatusBadRequest, "invalid_sandbox"},
		{"resources in both forms", CreateBody{Resources: &CreateResources{CPU: "4"}, Metadata: map[string]string{resourcesMetadata: "cpu=4"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"other resources in both forms", CreateBody{Resources: &CreateResources{CPU: "4"}, Metadata: map[string]string{resourcesMetadata: "memory=16Gi"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"an entry without a value", CreateBody{Metadata: map[string]string{resourcesMetadata: "cpu"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"an empty value", CreateBody{Metadata: map[string]string{resourcesMetadata: "cpu="}}, http.StatusBadRequest, "invalid_sandbox"},
		{"an empty name", CreateBody{Metadata: map[string]string{resourcesMetadata: "=4"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"an unknown name", CreateBody{Metadata: map[string]string{resourcesMetadata: "cores=4"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"the Kubernetes resource name", CreateBody{Metadata: map[string]string{resourcesMetadata: "ephemeral-storage=10Gi"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"a name in another case", CreateBody{Metadata: map[string]string{resourcesMetadata: "CPU=4"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"a name twice", CreateBody{Metadata: map[string]string{resourcesMetadata: "cpu=4,cpu=2"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"an empty entry", CreateBody{Metadata: map[string]string{resourcesMetadata: "cpu=4,,memory=16Gi"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"a blank value", CreateBody{Metadata: map[string]string{resourcesMetadata: " "}}, http.StatusBadRequest, "invalid_sandbox"},
		{"another separator", CreateBody{Metadata: map[string]string{resourcesMetadata: "cpu=4;memory=16Gi"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"a quantity that is none", CreateBody{Metadata: map[string]string{resourcesMetadata: "cpu=lots"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"a negative quantity", CreateBody{Metadata: map[string]string{resourcesMetadata: "memory=-1Gi"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"a GPU fraction", CreateBody{Metadata: map[string]string{resourcesMetadata: "gpu=1.5"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"a limit without a request", CreateBody{Metadata: map[string]string{resourcesMetadata: "ephemeralStorageLimit=20Gi"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"a blank in the image", CreateBody{Metadata: map[string]string{imageMetadata: "harbor.example.com/team/img 1"}}, http.StatusBadRequest, "invalid_sandbox"},
		{"an image of another registry", CreateBody{Metadata: map[string]string{imageMetadata: "docker.io/team/img:1"}}, http.StatusForbidden, "override_not_allowed"},
		{"cpu above the max", CreateBody{Metadata: map[string]string{resourcesMetadata: "cpu=16"}}, http.StatusForbidden, "override_not_allowed"},
		{"a GPU count that is not listed", CreateBody{Metadata: map[string]string{resourcesMetadata: "gpu=2"}}, http.StatusForbidden, "override_not_allowed"},
		{"a limit above the max", CreateBody{Metadata: map[string]string{resourcesMetadata: "ephemeralStorage=20Gi,ephemeralStorageLimit=200Gi"}}, http.StatusForbidden, "override_not_allowed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.body.TemplateID = tpl
			_, _, err := svc.Create(ctx, key, tc.body)
			wantOp(t, err, tc.status, tc.reason)
		})
	}
	if len(runner.created) != started {
		t.Fatalf("refused creates started %d sandboxes", len(runner.created)-started)
	}
}

// TestRequestDigestOfEqualQuantities checks that resources written as
// different literals of one quantity have one request digest, in the body and
// in the metadata key, that the digest of resources in canonical form is the
// one of the resources as written, and that another quantity has another digest.
func TestRequestDigestOfEqualQuantities(t *testing.T) {
	digest := func(res CreateResources) string {
		return requestDigest(CreateBody{Resources: &res}, workloadExtras{})
	}
	want := digest(CreateResources{CPU: "4", Memory: "16Gi", GPU: "1", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"})
	for _, res := range []CreateResources{
		{CPU: "4000m", Memory: "16Gi", GPU: "1", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"},
		{CPU: "4.0", Memory: "16384Mi", GPU: "+1", EphemeralStorage: "10240Mi", EphemeralStorageLimit: "20480Mi"},
		{CPU: "4", Memory: "16Gi", GPU: "01", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"},
		{CPU: "4e0", Memory: "17179869184", GPU: "1", EphemeralStorage: "10737418240", EphemeralStorageLimit: "21474836480"},
		{CPU: "4E0", Memory: "17179869184000m", GPU: "1", EphemeralStorage: "10.73741824G", EphemeralStorageLimit: "0.01953125Ti"},
		{CPU: "0.004k", Memory: "16777216Ki", GPU: "1", EphemeralStorage: "1073741824e1", EphemeralStorageLimit: "20Gi"},
	} {
		if got := digest(res); got != want {
			t.Errorf("digest of %+v differs from the digest of the same quantities", res)
		}
	}
	for _, same := range [][]string{{"0", "0m", "0Gi", "0e3"}, {"1G", "1000M", "1e9", "1000000000"}, {"500m", "0.5", "5e-1"}} {
		for _, written := range same[1:] {
			if digest(CreateResources{Memory: written}) != digest(CreateResources{Memory: same[0]}) {
				t.Errorf("digest of %s differs from the digest of %s", written, same[0])
			}
		}
	}
	// Resources in the form their value decides have the digest of the resources as written.
	for _, res := range []CreateResources{
		{CPU: "4", Memory: "16Gi", GPU: "1", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"},
		{CPU: "500m", Memory: "1G", EphemeralStorage: "1536Mi"},
		{Memory: "125Ki"},
	} {
		if body := (CreateBody{Resources: &res}); requestDigest(body, workloadExtras{}) != writtenRequestDigest(body, workloadExtras{}) {
			t.Errorf("digest of %+v differs from the digest of the resources as written", res)
		}
	}
	inMetadata := CreateBody{Metadata: map[string]string{resourcesMetadata: "cpu=4000m,memory=16384Mi,gpu=1,ephemeralStorage=10Gi,ephemeralStorageLimit=20Gi"}}
	if got := requestDigest(inMetadata, workloadExtras{}); got != want {
		t.Error("digest of the metadata form differs from the digest of the same quantities")
	}
	for _, res := range []CreateResources{
		{CPU: "4001m", Memory: "16Gi", GPU: "1", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"},
		{CPU: "4", Memory: "16Gi", GPU: "2", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"},
		{CPU: "4", Memory: "16G", GPU: "1", EphemeralStorage: "10Gi", EphemeralStorageLimit: "20Gi"},
	} {
		if got := digest(res); got == want {
			t.Errorf("digest of %+v equals the digest of other quantities", res)
		}
	}
	// A value that is no quantity keeps its digest apart from every other value.
	if digest(CreateResources{CPU: "lots"}) == digest(CreateResources{CPU: "many"}) {
		t.Error("two values that are no quantity have one digest")
	}
}

// TestRequestDigestOfALargeQuantity checks that the digest of a quantity far
// past the int64 range takes the time of any other digest, that equal
// quantities of that size have one digest and different ones do not, and that
// a whole multiple of 1024 within the int64 range still reads as one quantity
// in its decimal and binary forms. A quantity past the largest decimal suffix
// reads with its exponent, so it does not have the digest of its mantissa.
func TestRequestDigestOfALargeQuantity(t *testing.T) {
	digest := func(memory string) string {
		t.Helper()
		done := make(chan string, 1)
		go func() {
			done <- requestDigest(CreateBody{Resources: &CreateResources{Memory: memory}}, workloadExtras{})
		}()
		select {
		case got := <-done:
			return got
		case <-time.After(5 * time.Second):
			t.Fatalf("the digest of %s took over 5s", memory)
			return ""
		}
	}
	for _, same := range [][]string{
		{"1e10000000", "1000e9999997"},
		{"1e1000000000", "1000e999999997"},
		{"1e30", "1000e27", "1000000000000000000000000000000"},
		{"1e21", "1000E", "1000e18"},
		{"4Ei", "4611686018427387904", "4611686018427387904000m"},
	} {
		for _, written := range same[1:] {
			if digest(written) != digest(same[0]) {
				t.Errorf("digest of %s differs from the digest of %s", written, same[0])
			}
		}
	}
	for _, other := range [][2]string{
		{"1e10000000", "1e10000001"}, {"1e30", "1e31"}, {"4Ei", "4E"},
		{"1", "1e30"}, {"1", "1e21"}, {"1e21", "1e30"}, {"10E", "1e21"}, {"1k", "1e21"},
	} {
		if digest(other[0]) == digest(other[1]) {
			t.Errorf("digest of %s equals the digest of %s", other[0], other[1])
		}
	}
	for written, want := range map[string]string{"1e30": "1e30", "1000E": "1e21", "1e19": "10E"} {
		if got := canonicalQuantity(resource.MustParse(written)); got != want {
			t.Errorf("%s reads %s, want %s", written, got, want)
		}
	}
	if got := canonicalQuantity(resource.MustParse("4611686018427387904")); got != "4Ei" {
		t.Errorf("4611686018427387904 reads %s, want 4Ei", got)
	}
}

// TestClusterTotalGPUsDoesNotWrap checks that the GPU total of a cluster stops
// at the top of the int32 range.
func TestClusterTotalGPUsDoesNotWrap(t *testing.T) {
	plan := &ClusterPlan{Roles: []RolePlan{{GPUs: math.MaxInt32, Replicas: 2}, {GPUs: 8, Replicas: 4}}}
	if got := plan.TotalGPUs(); got != math.MaxInt32 {
		t.Fatalf("total gpus = %d, want %d", got, math.MaxInt32)
	}
}

// TestRegistryAllowed checks a registry entry admits only images under it.
func TestRegistryAllowed(t *testing.T) {
	cases := []struct {
		image      string
		registries []string
		want       bool
	}{
		{"harbor.example.com/team/img:1", []string{"harbor.example.com/team"}, true},
		{"harbor.example.com/team:1", []string{"harbor.example.com/team"}, true},
		{"harbor.example.com/team@sha256:abc", []string{"harbor.example.com/team"}, true},
		{"harbor.example.com/teamx/img:1", []string{"harbor.example.com/team"}, false},
		{"harbor.example.com/img:1", []string{"harbor.example.com"}, true},
		{"harbor.example.com:5000/img:1", []string{"harbor.example.com"}, false},
		{"harbor.example.com.evil/img:1", []string{"harbor.example.com"}, false},
		{"harbor.example.com/team/img:1", nil, false},
		{"harbor.example.com/team/../other/img:1", []string{"harbor.example.com/team"}, false},
		{"harbor.example.com/team/..", []string{"harbor.example.com/team"}, false},
		{"harbor.example.com/../img:1", []string{"harbor.example.com"}, false},
		{"harbor.example.com/team/..img:1", []string{"harbor.example.com/team"}, true},
	}
	for _, tc := range cases {
		if got := registryAllowed(tc.image, tc.registries); got != tc.want {
			t.Errorf("registryAllowed(%q, %v) = %v, want %v", tc.image, tc.registries, got, tc.want)
		}
	}
}

// TestLabelPrefixAllowed checks a label prefix entry matches whole key segments.
func TestLabelPrefixAllowed(t *testing.T) {
	cases := []struct {
		name     string
		prefixes []string
		want     bool
	}{
		{"primus-claw/run", []string{"primus-claw/"}, true},
		{"primus-claw.evil/run", []string{"primus-claw/"}, false},
		{"team", []string{"team"}, true},
		{"team/a", []string{"team"}, true},
		{"teamx", []string{"team"}, false},
		{"team", nil, false},
	}
	for _, tc := range cases {
		if got := labelPrefixAllowed(tc.name, tc.prefixes); got != tc.want {
			t.Errorf("labelPrefixAllowed(%q, %v) = %v, want %v", tc.name, tc.prefixes, got, tc.want)
		}
	}
}

// TestWorkloadExtrasIgnoresInvalidValues checks an invalid or reserved label,
// node label, priority or async value is not applied and is not an error.
func TestWorkloadExtrasIgnoresInvalidValues(t *testing.T) {
	prefixes := []string{"primus-claw/", "team"}
	cases := []struct {
		name    string
		md      map[string]string
		owner   bool
		applied bool
	}{
		{"session label from a grant key", map[string]string{labelMetadataPrefix + sessionSandboxLabel: "s1"}, false, false},
		{"session label from an owner key", map[string]string{labelMetadataPrefix + sessionSandboxLabel: "s1"}, true, true},
		{"label outside prefixes", map[string]string{labelMetadataPrefix + "other": "x"}, false, false},
		{"platform label", map[string]string{labelMetadataPrefix + "primus-safe.workspace": "w"}, false, false},
		{"malformed label value", map[string]string{labelMetadataPrefix + "team": "a b"}, false, false},
		{"label under a prefix", map[string]string{labelMetadataPrefix + "team/a": "x"}, false, true},
		{"hostname node label", map[string]string{nodeLabelsMetadata: "kubernetes.io/hostname=n1"}, false, false},
		{"excluded nodes node label", map[string]string{nodeLabelsMetadata: "excluded-nodes=n1"}, false, false},
		{"safe node label prefix", map[string]string{nodeLabelsMetadata: "primus-safe.workspace=w"}, false, false},
		{"repeated node label", map[string]string{nodeLabelsMetadata: "a=1,a=2"}, false, false},
		{"node label", map[string]string{nodeLabelsMetadata: "amd.com/gpu.product=mi300x"}, false, true},
		{"node label with empty entries", map[string]string{nodeLabelsMetadata: "amd.com/gpu.product=mi300x, ,"}, false, true},
		{"priority", map[string]string{priorityMetadata: "2"}, false, true},
		{"bad priority", map[string]string{priorityMetadata: "high"}, false, false},
		{"async", map[string]string{asyncMetadata: "true"}, false, true},
		{"bad async", map[string]string{asyncMetadata: "yes"}, false, false},
	}
	for _, tc := range cases {
		got := parseWorkloadExtras(tc.md, prefixes, tc.owner)
		applied := len(got.labels) > 0 || len(got.nodeLabels) > 0 || got.priority != nil || got.async
		if applied != tc.applied {
			t.Errorf("%s: extras=%+v, applied=%v want %v", tc.name, got, applied, tc.applied)
		}
	}
}

// TestSealedTemplateIgnoresWorkloadExtras checks a sealed template creates
// without applying labels, node labels and priority.
func TestSealedTemplateIgnoresWorkloadExtras(t *testing.T) {
	svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, `{"sealed":true,"inputs":["/in"],"outputs":["/out"]}`)
	svc.labelKeyPrefixes = []string{"team"}
	md := map[string]string{labelMetadataPrefix + "team": "a", nodeLabelsMetadata: "amd.com/gpu.product=mi300x", priorityMetadata: "2"}
	if _, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: md}); err != nil {
		t.Fatal(err)
	}
	req := runner.created[len(runner.created)-1]
	if len(req.Labels) > 0 || len(req.NodeLabels) > 0 || req.Priority != nil {
		t.Fatalf("applied labels=%v nodeLabels=%v priority=%v", req.Labels, req.NodeLabels, req.Priority)
	}
}

// TestTemplatePriority checks the Workload priority: the create metadata on a
// template that is not sealed, at most the template priority (else 1), else
// the template priority, else the default.
func TestTemplatePriority(t *testing.T) {
	cases := []struct {
		name     string
		spec     string
		metadata string
		want     int64 // -1 is no priority, so the Workload default applies
	}{
		{"template", `{"priority":2}`, "", 2},
		{"metadata over template", `{"priority":2}`, "0", 0},
		{"metadata capped by template", `{"priority":1}`, "2", 1},
		{"metadata capped by default", `{}`, "2", 1},
		{"metadata below default", `{}`, "0", 0},
		{"sealed template", `{"sealed":true,"inputs":["/in"],"outputs":["/out"],"priority":2}`, "0", 2},
		{"default", `{}`, "", -1},
	}
	for _, tc := range cases {
		svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, tc.spec)
		md := map[string]string{}
		if tc.metadata != "" {
			md[priorityMetadata] = tc.metadata
		}
		if _, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: md}); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		got := int64(-1)
		if p := runner.created[len(runner.created)-1].Priority; p != nil {
			got = *p
		}
		if got != tc.want {
			t.Errorf("%s: priority=%d want %d", tc.name, got, tc.want)
		}
	}
}

// TestTemplatePriorityOutOfRange checks a template priority outside 0 to 2 refuses the create.
func TestTemplatePriorityOutOfRange(t *testing.T) {
	svc, _, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, `{"priority":3}`)
	_, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "ar-01ja-runner-g1"})
	if err == nil || !strings.Contains(err.Error(), "priority") {
		t.Fatalf("err=%v, want a template priority error", err)
	}
}

// TestClusterCreatePlansRolesAndKeepsTheSSHKeySealed checks a cluster create
// plans its roles, charges the cluster GPU total and never stores the SSH key in clear.
func TestClusterCreatePlansRolesAndKeepsTheSSHKeySealed(t *testing.T) {
	svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, clusterSpec)
	key := keys["measurement"]
	body := CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Metadata:   map[string]string{"agent-sandbox.io/idempotency-key": "c1"},
		Topology: &CreateTopology{
			Roles: map[string]RoleRequest{"worker": {Replicas: int32p(3), GPUs: int32p(4), CPU: "24", Env: map[string]string{"NCCL_DEBUG": "INFO"}}},
			Env:   map[string]string{"MODEL": "m"},
		},
	}
	resp, status, err := svc.Create(context.Background(), key, body)
	if err != nil || status != http.StatusCreated {
		t.Fatalf("status=%d err=%v", status, err)
	}
	plan := runner.created[0].Cluster
	if plan == nil || plan.Kind != "RayJob" || len(plan.Roles) != 2 || plan.ServicePort != 8000 || plan.Env["MODEL"] != "m" {
		t.Fatalf("plan=%+v", plan)
	}
	worker := plan.Roles[1]
	if worker.Replicas != 3 || worker.GPUs != 4 || worker.CPU != "24" || worker.Multinode || worker.Env["NCCL_DEBUG"] != "INFO" || worker.Memory != "64Gi" {
		t.Fatalf("worker=%+v", worker)
	}
	if plan.TotalGPUs() != 8+3*4 {
		t.Fatalf("total gpus=%d", plan.TotalGPUs())
	}
	if !strings.Contains(resp.SSHPrivateKey, "PRIVATE KEY") || !strings.HasPrefix(runner.created[0].SSHAuthorizedKey, "ssh-ed25519 ") {
		t.Fatalf("private=%t authorized=%q", resp.SSHPrivateKey != "", runner.created[0].SSHAuthorizedKey)
	}
	ref, err := svc.grants.Sandbox(context.Background(), "gr-01jb7m9k2x", "measurement", resp.SandboxID)
	if err != nil || ref.GPUs != 20 || ref.Metadata[clusterKindMetadata] != "RayJob" {
		t.Fatalf("ref=%+v err=%v", ref, err)
	}
	sealed := ref.Metadata[sshKeyMetadata]
	if sealed == "" || strings.Contains(sealed, "PRIVATE KEY") {
		t.Fatalf("ssh key metadata=%q", sealed)
	}
	detail, err := svc.Get(context.Background(), key, resp.SandboxID)
	if err != nil || detail.Metadata[sshKeyMetadata] != "" || detail.Metadata[clusterKindMetadata] != "RayJob" {
		t.Fatalf("visible metadata=%v err=%v", detail.Metadata, err)
	}
	view, err := svc.grants.Get(context.Background(), "gr-01jb7m9k2x")
	if err != nil || len(view.Sandboxes) != 1 || view.Sandboxes[0].Metadata[sshKeyMetadata] != "" {
		t.Fatalf("grant view metadata=%v err=%v", view.Sandboxes, err)
	}
	if listed, err := svc.List(context.Background(), key, url.Values{sshKeyMetadata: {sealed}}.Encode(), "", "", 0); err != nil || len(listed.Sandboxes) != 0 {
		t.Fatalf("list by sealed key=%d err=%v", len(listed.Sandboxes), err)
	}
	replayed, status, err := svc.Create(context.Background(), key, body)
	if err != nil || status != http.StatusCreated || replayed.SSHPrivateKey != resp.SSHPrivateKey {
		t.Fatalf("replay status=%d err=%v same key=%t", status, err, replayed.SSHPrivateKey == resp.SSHPrivateKey)
	}
	connected, err := svc.Connect(context.Background(), key, resp.SandboxID)
	if err != nil || connected.SSHPrivateKey != "" {
		t.Fatalf("connect err=%v returned key=%t", err, connected.SSHPrivateKey != "")
	}
	if len(runner.created) != 1 {
		t.Fatalf("created=%d", len(runner.created))
	}
}

// TestClusterCreateRefusals checks the topology bounds of a cluster template and the GPU quota on the cluster total.
func TestClusterCreateRefusals(t *testing.T) {
	svc, _, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, clusterSpec)
	cases := []struct {
		name   string
		body   CreateBody
		reason string
	}{
		{"unknown role", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"x": {}}}}, "invalid_sandbox"},
		{"replicas above max", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"head": {Replicas: int32p(2)}}}}, "override_not_allowed"},
		{"replicas zero", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"worker": {Replicas: int32p(0)}}}}, "override_not_allowed"},
		{"gpus not listed", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"worker": {GPUs: int32p(2)}}}}, "override_not_allowed"},
		{"cpu without max", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"head": {CPU: "8"}}}}, "override_not_allowed"},
		{"cpu above max", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"worker": {CPU: "64"}}}}, "override_not_allowed"},
		{"shared memory above memory", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"worker": {SharedMemory: "128Gi"}}}}, "override_not_allowed"},
		{"role env not accepted", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"worker": {Env: map[string]string{"FOO": "1"}}}}}, "env_not_allowed"},
		{"cluster env not accepted", CreateBody{Topology: &CreateTopology{Env: map[string]string{"FOO": "1"}}}, "env_not_allowed"},
		{"option not in template", CreateBody{Topology: &CreateTopology{Options: map[string]string{"x": "1"}}}, "override_not_allowed"},
		{"multinode outside InferaDeployment", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"worker": {Multinode: true}}}}, "invalid_sandbox"},
		{"resources on a cluster", CreateBody{Resources: &CreateResources{CPU: "2"}}, "invalid_sandbox"},
		{"resources metadata on a cluster", CreateBody{Metadata: map[string]string{resourcesMetadata: "cpu=2"}}, "invalid_sandbox"},
		{"gpu quota on the total", CreateBody{Topology: &CreateTopology{Roles: map[string]RoleRequest{"worker": {Replicas: int32p(16)}}}}, "grant_quota_exceeded"},
	}
	for _, tc := range cases {
		tc.body.TemplateID = "ar-01ja-runner-g1"
		if _, _, err := svc.Create(context.Background(), keys["measurement"], tc.body); !grant.IsReason(err, tc.reason) {
			t.Errorf("%s: err=%v, want %s", tc.name, err, tc.reason)
		}
	}
}

// TestReplayWithOtherInputsIsAMismatch checks a create that reuses an
// idempotency key with other image, resources or extras is 409, and the same
// request replays the first sandbox.
func TestReplayWithOtherInputsIsAMismatch(t *testing.T) {
	svc, _, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, overrideSpec)
	key := keys["measurement"]
	first := CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Metadata:   map[string]string{"agent-sandbox.io/idempotency-key": "k1"},
		Resources:  &CreateResources{GPU: "1"},
	}
	resp, _, err := svc.Create(context.Background(), key, first)
	if err != nil {
		t.Fatal(err)
	}
	if again, _, err := svc.Create(context.Background(), key, first); err != nil || again.SandboxID != resp.SandboxID {
		t.Fatalf("same request: id=%s err=%v", again.SandboxID, err)
	}
	changed := []CreateBody{
		{Resources: &CreateResources{GPU: "4"}},
		{Resources: &CreateResources{GPU: "1"}, Image: "harbor.example.com/team/img:2"},
		{Resources: &CreateResources{GPU: "1"}, Metadata: map[string]string{"agent-sandbox.io/priority": "2"}},
	}
	for i, body := range changed {
		body.TemplateID = first.TemplateID
		md := map[string]string{"agent-sandbox.io/idempotency-key": "k1"}
		for k, v := range body.Metadata {
			md[k] = v
		}
		body.Metadata = md
		if _, _, err := svc.Create(context.Background(), key, body); !grant.IsReason(err, "idempotency_request_mismatch") {
			t.Errorf("case %d: err=%v, want idempotency_request_mismatch", i, err)
		}
	}
}

// TestReplayOfARequestRecordedAsWritten checks a replay of a sandbox whose request digest an
// earlier control plane recorded with the resources as written: the same request replays the
// sandbox and other resources are 409.
func TestReplayOfARequestRecordedAsWritten(t *testing.T) {
	ctx := context.Background()
	svc, _, keys, cl := testPlaneWithClient(t, 600, []int32{1}, 4, overrideSpec, []string{"pool-gpu-2"})
	key := keys["measurement"]
	body := func(res CreateResources) CreateBody {
		return CreateBody{TemplateID: "ar-01ja-runner-g1", Resources: &res, Metadata: map[string]string{idempotencyMetadataKey: "k1"}}
	}
	first := body(CreateResources{CPU: "4000m", GPU: "+1"})
	resp, _, err := svc.Create(ctx, key, first)
	if err != nil {
		t.Fatal(err)
	}
	written := sha256.Sum256([]byte(`{"resources":{"cpu":"4000m","gpu":"+1"}}`))
	var g runtimev1alpha1.SandboxGrant
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "agent-sandbox-system", Name: "gr-01jb7m9k2x"}, &g); err != nil {
		t.Fatal(err)
	}
	recorded := false
	for i := range g.Status.Sandboxes {
		if g.Status.Sandboxes[i].ID == resp.SandboxID {
			g.Status.Sandboxes[i].RequestDigest = hex.EncodeToString(written[:])
			recorded = true
		}
	}
	if !recorded {
		t.Fatalf("the record has no sandbox %s", resp.SandboxID)
	}
	if err := cl.Status().Update(ctx, &g); err != nil {
		t.Fatal(err)
	}
	if again, _, err := svc.Create(ctx, key, first); err != nil || again.SandboxID != resp.SandboxID {
		t.Fatalf("same request: id=%s err=%v", again.SandboxID, err)
	}
	for _, other := range []CreateResources{{CPU: "2000m", GPU: "+1"}, {CPU: "4000m", GPU: "4"}, {GPU: "+1"}} {
		if _, _, err := svc.Create(ctx, key, body(other)); !grant.IsReason(err, "idempotency_request_mismatch") {
			t.Errorf("replay with %+v: err=%v, want idempotency_request_mismatch", other, err)
		}
	}
}

// TestClusterCreateRefusesMemoryBelowTemplateSharedMemory checks a topology
// memory below the role's template sharedMemory is refused.
func TestClusterCreateRefusesMemoryBelowTemplateSharedMemory(t *testing.T) {
	spec := strings.Replace(clusterSpec, `"memory":"64Gi",
		 "max"`, `"memory":"64Gi","sharedMemory":"48Gi",
		 "max"`, 1)
	if spec == clusterSpec {
		t.Fatal("spec not edited")
	}
	svc, _, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, spec)
	body := CreateBody{TemplateID: "ar-01ja-runner-g1", Topology: &CreateTopology{Roles: map[string]RoleRequest{"worker": {Memory: "32Gi"}}}}
	if _, _, err := svc.Create(context.Background(), keys["measurement"], body); !grant.IsReason(err, "override_not_allowed") {
		t.Fatalf("err=%v, want override_not_allowed", err)
	}
}

// TestAsyncCreateReportsPendingDetailAndKill checks an async create returns
// 202, GET reports the Workload pending detail, a replay stays 202 and a kill
// ends the pending sandbox.
func TestAsyncCreateReportsPendingDetailAndKill(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	runner.pending = CreateResult{
		QueuePosition: 3,
		PendingReason: "0/4 nodes are available; pod triggered scale-up",
		WorkloadPhase: "Pending",
		PendingPods:   []PendingPod{{Name: "p-0", Phase: "Pending"}},
	}
	key := keys["measurement"]
	body := CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Metadata:   map[string]string{asyncMetadata: "true", "agent-sandbox.io/idempotency-key": "a1"},
	}
	resp, status, err := svc.Create(context.Background(), key, body)
	if err != nil || status != http.StatusAccepted || resp.State != runtimev1alpha1.SandboxPending {
		t.Fatalf("status=%d state=%s err=%v", status, resp.State, err)
	}
	awaitStarted(t, runner.started, make(chan error))
	detail, err := svc.Detail(context.Background(), key, resp.SandboxID)
	if err != nil || detail.State != runtimev1alpha1.SandboxPending || detail.QueuePosition != 3 ||
		detail.WorkloadPhase != "Pending" || len(detail.PendingPods) != 1 || !strings.HasSuffix(detail.PendingReason, "scale-up") {
		t.Fatalf("detail=%+v err=%v", detail, err)
	}
	replayed, status, err := svc.Create(context.Background(), key, body)
	if err != nil || status != http.StatusAccepted || replayed.SandboxID != resp.SandboxID {
		t.Fatalf("replay status=%d err=%v", status, err)
	}
	if err := svc.Kill(context.Background(), key, resp.SandboxID); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		if _, running := svc.placements.Load(resp.SandboxID); !running {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("placement did not stop after kill")
		}
		time.Sleep(10 * time.Millisecond)
	}
	ended, err := svc.Detail(context.Background(), key, resp.SandboxID)
	if err != nil || ended.State != runtimev1alpha1.SandboxEnded || ended.EndReason != "killed" {
		t.Fatalf("ended=%+v err=%v", ended, err)
	}
	if _, _, err := svc.Create(context.Background(), key, body); !grant.IsReason(err, "idempotency_key_spent") {
		t.Fatalf("spent err=%v", err)
	}
}

// TestListPendingByMetadata checks a pending sandbox is listed only when the
// state filter names pending, and matches on caller label metadata.
func TestListPendingByMetadata(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	svc.labelKeyPrefixes = []string{"primus-claw/"}
	runner.started = make(chan struct{})
	runner.hold = make(chan struct{})
	runner.pending = CreateResult{WorkloadPhase: "Pending"}
	key := keys["measurement"]
	body := CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Metadata:   map[string]string{asyncMetadata: "true", labelMetadataPrefix + "primus-claw/session": "s1"},
	}
	resp, _, err := svc.Create(context.Background(), key, body)
	if err != nil {
		t.Fatal(err)
	}
	awaitStarted(t, runner.started, make(chan error))
	defer func() { _ = svc.Kill(context.Background(), key, resp.SandboxID) }()

	match := url.Values{labelMetadataPrefix + "primus-claw/session": {"s1"}}.Encode()
	other := url.Values{labelMetadataPrefix + "primus-claw/session": {"s2"}}.Encode()
	cases := []struct {
		state, metadata string
		want            int
	}{
		{"", match, 0},
		{"running", match, 0},
		{"pending", match, 1},
		{"running,pending", match, 1},
		{"pending", other, 0},
	}
	for _, tc := range cases {
		list, err := svc.ListExtended(context.Background(), key, tc.metadata, tc.state, "", 0)
		if err != nil || len(list.Sandboxes) != tc.want {
			t.Fatalf("state=%q metadata=%q: got %d err=%v, want %d", tc.state, tc.metadata, len(list.Sandboxes), err, tc.want)
		}
		if tc.want == 1 && (list.Sandboxes[0].SandboxID != resp.SandboxID || list.Sandboxes[0].State != runtimev1alpha1.SandboxPending) {
			t.Fatalf("state=%q: listed %+v", tc.state, list.Sandboxes[0])
		}
	}
	if _, err := svc.List(context.Background(), key, match, "ended", "", 0); !grant.IsReason(err, "invalid_sandbox") {
		t.Fatalf("ended state err=%v", err)
	}
}

// TestRunningSandboxEndsWhenWorkloadFinishes checks a running sandbox whose
// Workload finished is ended as workload_finished with the pod it ended with,
// and its Workload deleted.
func TestRunningSandboxEndsWhenWorkloadFinishes(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	body := CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: map[string]string{asyncMetadata: "true"}}
	resp, _, err := svc.Create(context.Background(), key, body)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		if d, err := svc.Get(context.Background(), key, resp.SandboxID); err == nil && d.State == runtimev1alpha1.SandboxRunning {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("sandbox did not run")
		}
		time.Sleep(10 * time.Millisecond)
	}

	exit := int32(137)
	runner.observed = WorkloadRunning
	runner.pods = []WorkloadPod{{Name: "p-0", Phase: "Running", Node: "n1"}}
	running, err := svc.Get(context.Background(), key, resp.SandboxID)
	if err != nil || running.State != runtimev1alpha1.SandboxRunning || len(running.Pods) != 1 || running.Pods[0].Node != "n1" {
		t.Fatalf("running=%+v err=%v", running, err)
	}

	runner.observed = WorkloadFinished
	runner.failure = "workload " + resp.SandboxID + " phase Failed: OOMKilled"
	runner.pods = []WorkloadPod{
		{Name: "p-0", Phase: "Succeeded", Node: "n0", EndTime: "2026-01-01T00:00:09Z"},
		{Name: "p-1", Phase: "Failed", Node: "n1", EndTime: "2026-01-01T00:00:05Z", Message: "OOM",
			Containers: []PodContainer{{Name: "main", ExitCode: &exit, Reason: "OOMKilled"}}},
	}
	if _, err := svc.Get(context.Background(), key, resp.SandboxID); !grant.IsReason(err, "sandbox_not_found") {
		t.Fatalf("ended get err=%v", err)
	}
	ended, err := svc.Detail(context.Background(), key, resp.SandboxID)
	if err != nil || ended.State != runtimev1alpha1.SandboxEnded || !strings.HasPrefix(ended.EndReason, "workload_finished: workload ") {
		t.Fatalf("ended=%+v err=%v", ended, err)
	}
	pod := ended.EndPod
	if pod == nil || pod.Name != "p-1" || pod.Node != "n1" || pod.ExitCode == nil || *pod.ExitCode != 137 || pod.Reason != "OOMKilled" || pod.Message != "OOM" {
		t.Fatalf("endPod=%+v", pod)
	}
	if !slices.Contains(runner.deleted, resp.SandboxID) {
		t.Fatalf("deleted=%v", runner.deleted)
	}
}

// TestFailedCreateRecordsEndPod checks a create whose Workload finished
// records the pod it ended with.
func TestFailedCreateRecordsEndPod(t *testing.T) {
	svc, runner, keys := testPlane(t, 600, []int32{1}, 4)
	exit := int32(1)
	runner.fail = &WorkloadFinishedError{
		Text: "workload x phase Failed: container main terminated, exitCode=1",
		Pods: []WorkloadPod{{Name: "p-0", Phase: "Failed", Node: "n2", Containers: []PodContainer{{ExitCode: &exit, Reason: "Error"}}}},
	}
	key := keys["measurement"]
	body := CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: map[string]string{asyncMetadata: "true"}}
	resp, _, err := svc.Create(context.Background(), key, body)
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		d, err := svc.Detail(context.Background(), key, resp.SandboxID)
		if err == nil && d.State == runtimev1alpha1.SandboxEnded {
			if !strings.HasPrefix(d.EndReason, "sandbox_create_failed: ") || d.EndPod == nil || d.EndPod.Node != "n2" || d.EndPod.Reason != "Error" {
				t.Fatalf("ended=%+v endPod=%+v", d, d.EndPod)
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("sandbox did not end")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// TestEndedPodOf checks the failed pod that ended last is picked.
func TestEndedPodOf(t *testing.T) {
	exit := int32(2)
	pods := []WorkloadPod{
		{Name: "a", Phase: "Failed", EndTime: "2026-01-01T00:00:01Z"},
		{Name: "b", Phase: "Failed", EndTime: "2026-01-01T00:00:03Z", Containers: []PodContainer{{Name: "side"}, {Name: "main", ExitCode: &exit, Reason: "Error"}}},
		{Name: "c", Phase: "Succeeded", EndTime: "2026-01-01T00:00:09Z"},
	}
	got := EndedPodOf(pods)
	if got == nil || got.Name != "b" || got.ExitCode == nil || *got.ExitCode != 2 || got.Reason != "Error" {
		t.Fatalf("got %+v", got)
	}
	if EndedPodOf(nil) != nil {
		t.Fatal("no pods must be nil")
	}
}

// TestEndedPodOfPrefersTheFailedContainer checks a non-zero exit code wins
// over a sidecar that exited 0.
func TestEndedPodOfPrefersTheFailedContainer(t *testing.T) {
	zero, killed := int32(0), int32(137)
	got := EndedPodOf([]WorkloadPod{{Name: "p", Phase: "Failed", Containers: []PodContainer{
		{Name: "side", ExitCode: &zero, Reason: "Completed"},
		{Name: "main", ExitCode: &killed, Reason: "OOMKilled"},
	}}})
	if got == nil || got.ExitCode == nil || *got.ExitCode != 137 || got.Reason != "OOMKilled" {
		t.Fatalf("got %+v", got)
	}
}

// TestDetailReportsOverriddenResources checks the detail and the list report
// the size a create overrode, and the grant records it.
func TestDetailReportsOverriddenResources(t *testing.T) {
	svc, _, keys := testPlaneWithSpec(t, 600, []int32{1}, 4, overrideSpec)
	key := keys["measurement"]
	resp, _, err := svc.Create(context.Background(), key, CreateBody{
		TemplateID: "ar-01ja-runner-g1",
		Resources:  &CreateResources{CPU: "6", Memory: "16Gi", EphemeralStorage: "20Gi"},
	})
	if err != nil {
		t.Fatal(err)
	}
	got, err := svc.Get(context.Background(), key, resp.SandboxID)
	if err != nil || got.CPUCount != 6 || got.MemoryMB != 16*1024 || got.DiskSizeMB != 20*1024 {
		t.Fatalf("detail cpu=%d mem=%d disk=%d err=%v", got.CPUCount, got.MemoryMB, got.DiskSizeMB, err)
	}
	listed, err := svc.List(context.Background(), key, "", "", "", 0)
	if err != nil || len(listed.Sandboxes) != 1 || listed.Sandboxes[0].CPUCount != 6 {
		t.Fatalf("listed=%+v err=%v", listed, err)
	}
	ref, err := svc.grants.Sandbox(context.Background(), "gr-01jb7m9k2x", "measurement", resp.SandboxID)
	if err != nil || ref.Resources == nil || ref.Resources.CPU != "6" || ref.Resources.Memory != "16Gi" || ref.Resources.EphemeralStorage != "20Gi" {
		t.Fatalf("ref resources=%+v err=%v", ref.Resources, err)
	}
}
