// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"testing"

	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
)

// privilegedAuthz adds the privileged review to fakeAuthz. holders are
// "<subject>/<workspace>" pairs that hold the privileged verb; everyone makes
// every subject a holder.
type privilegedAuthz struct {
	*fakeAuthz
	holders  map[string]bool
	everyone bool
	err      error
	asked    int
}

func (p *privilegedAuthz) CanUsePrivileged(_ context.Context, tok identity.Token, ws string) (bool, error) {
	p.asked++
	if p.err != nil {
		return false, p.err
	}
	return p.everyone || p.holders[tok.Subject+"/"+ws], nil
}

// dockerPlane builds an identity-key plane for alice (u-1, workspace lab) with the given privileged review.
func dockerPlane(t *testing.T, az *privilegedAuthz) (*Service, *fakeRunner) {
	t.Helper()
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-alice": {Subject: "u-1", Email: "alice@example.com"}}}
	plane, runner, _ := ownerPlaneOptions(t, ids, samplePolicy(), grant.Options{Authz: az, ReviewOwner: true})
	return plane, runner
}

// A create asks for Docker in Pod in the body or in metadata, and the request
// the runner gets says whether the caller holds the privileged verb.
func TestDockerInPodReachesTheRunner(t *testing.T) {
	cases := map[string]struct {
		body       CreateBody
		holder     bool
		want, auth bool
	}{
		"body":            {body: CreateBody{TemplateID: "runner", DockerInPod: true}, want: true},
		"metadata":        {body: CreateBody{TemplateID: "runner", Metadata: map[string]string{"agent-sandbox.io/docker-in-pod": "true"}}, want: true},
		"holder":          {body: CreateBody{TemplateID: "runner", DockerInPod: true}, holder: true, want: true, auth: true},
		"not requested":   {body: CreateBody{TemplateID: "runner"}, holder: true},
		"metadata not on": {body: CreateBody{TemplateID: "runner", Metadata: map[string]string{"agent-sandbox.io/docker-in-pod": "false"}}, holder: true},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			az := &privilegedAuthz{fakeAuthz: defaultAuthz(), holders: map[string]bool{"u-1/lab": tc.holder}}
			plane, runner := dockerPlane(t, az)
			if _, _, err := plane.Create(context.Background(), "ak-alice", tc.body); err != nil {
				t.Fatalf("create: %v", err)
			}
			if len(runner.created) != 1 {
				t.Fatalf("runner calls = %d", len(runner.created))
			}
			req := runner.created[0]
			if req.DockerInPod != tc.want || req.DockerDaemonAllowed != tc.auth {
				t.Fatalf("dockerInPod=%v authorized=%v, want %v %v", req.DockerInPod, req.DockerDaemonAllowed, tc.want, tc.auth)
			}
			if !tc.want && az.asked != 0 {
				t.Fatalf("privileged reviews = %d for a create without Docker in Pod", az.asked)
			}
		})
	}
}

// A grant key's create carries the Docker in Pod request without the daemon mark,
// and without a privileged review, even where every review would allow.
func TestDockerInPodOfAGrantKeyIsNotMarked(t *testing.T) {
	az := &privilegedAuthz{fakeAuthz: defaultAuthz(), everyone: true}
	svc, runner, keys := testPlaneConfigured(t, 600, []int32{1}, 4, `{"acceptedEnvs":["FOO"],"inputs":["/in"],"outputs":["/out"]}`,
		[]string{"pool-gpu-2"}, func(o *grant.Options) {
			o.Authz = az
			o.ReviewOwner = true
		})
	if _, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{TemplateID: "ar-01ja-runner-g1", DockerInPod: true}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if len(runner.created) != 1 {
		t.Fatalf("runner calls = %d", len(runner.created))
	}
	if req := runner.created[0]; !req.DockerInPod || req.DockerDaemonAllowed || az.asked != 0 {
		t.Fatalf("dockerInPod=%v authorized=%v reviews=%d, want true false 0", req.DockerInPod, req.DockerDaemonAllowed, az.asked)
	}
}

// A create the other checks refuse is refused without a privileged review.
func TestDockerInPodReviewFollowsTheOtherChecks(t *testing.T) {
	az := &privilegedAuthz{fakeAuthz: defaultAuthz(), holders: map[string]bool{"u-1/lab": true}}
	plane, runner := dockerPlane(t, az)
	if _, _, err := plane.Create(context.Background(), "ak-alice", CreateBody{TemplateID: "runner", DockerInPod: true, Timeout: -1}); err == nil {
		t.Fatal("create succeeded with a negative timeout")
	}
	if az.asked != 0 || len(runner.created) != 0 {
		t.Fatalf("reviews = %d, runner calls = %d, want 0 0", az.asked, len(runner.created))
	}
}

// With workspace SAR off the control plane cannot review the verb, so the
// request goes to SaFE without the daemon mark.
func TestDockerInPodWithoutReviewIsNotMarked(t *testing.T) {
	az := &privilegedAuthz{fakeAuthz: defaultAuthz(), holders: map[string]bool{"u-1/lab": true}}
	ids := &fakeIntrospector{tokens: map[string]identity.Token{"ak-alice": {Subject: "u-1", Email: "alice@example.com"}}}
	plane, runner, _ := ownerPlaneOptions(t, ids, samplePolicy(), grant.Options{Authz: az})
	if _, _, err := plane.Create(context.Background(), "ak-alice", CreateBody{TemplateID: "runner", DockerInPod: true}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if len(runner.created) != 1 {
		t.Fatalf("runner calls = %d", len(runner.created))
	}
	if req := runner.created[0]; !req.DockerInPod || req.DockerDaemonAllowed || az.asked != 0 {
		t.Fatalf("dockerInPod=%v authorized=%v reviews=%d, want true false 0", req.DockerInPod, req.DockerDaemonAllowed, az.asked)
	}
}

// A privileged review that fails refuses the create before it reaches the runner.
func TestDockerInPodReviewErrorRefusesTheCreate(t *testing.T) {
	az := &privilegedAuthz{fakeAuthz: defaultAuthz(), err: errors.New("review unavailable")}
	plane, runner := dockerPlane(t, az)
	if _, _, err := plane.Create(context.Background(), "ak-alice", CreateBody{TemplateID: "runner", DockerInPod: true}); err == nil {
		t.Fatal("create succeeded with a failed privileged review")
	}
	if len(runner.created) != 0 {
		t.Fatalf("runner calls = %d", len(runner.created))
	}
}

// A create without Docker in Pod has the request digest of the fields it had
// before the option existed; the digests of earlier sandboxes are stored.
func TestRequestDigestWithoutDockerInPodIsUnchanged(t *testing.T) {
	priority := int64(1)
	full := CreateBody{
		Image: "registry.example/runner:1", Resources: &CreateResources{CPU: "2"}, Privileged: true,
		EnvVars: map[string]string{"B": "2", "A": "1"},
	}
	extras := workloadExtras{labels: map[string]string{"team": "a"}, nodeLabels: map[string]string{"zone": "z1"}, priority: &priority, async: true}
	const fullJSON = `{"image":"registry.example/runner:1","resources":{"cpu":"2"},"labels":{"team":"a"},"nodeLabels":{"zone":"z1"},"priority":1,"async":true,"privileged":true,"envNames":["A","B"]}`
	cases := map[string]struct {
		body   CreateBody
		extras workloadExtras
		json   string
	}{
		"empty":        {json: `{}`},
		"full":         {body: full, extras: extras, json: fullJSON},
		"metadata off": {body: CreateBody{Metadata: map[string]string{dockerInPodMetadata: "false"}}, json: `{}`},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			sum := sha256.Sum256([]byte(tc.json))
			if got := requestDigest(tc.body, tc.extras); got != hex.EncodeToString(sum[:]) {
				t.Fatalf("digest=%s, want the digest of %s", got, tc.json)
			}
		})
	}
	withDocker := full
	withDocker.DockerInPod = true
	if requestDigest(withDocker, extras) == requestDigest(full, extras) {
		t.Fatal("Docker in Pod is not part of the digest")
	}
}

// A replay of an idempotency key must repeat the Docker in Pod request of the first create.
func TestReplayDigestCoversDockerInPod(t *testing.T) {
	svc, _, keys := testPlane(t, 600, []int32{1}, 4)
	key := keys["measurement"]
	md := map[string]string{"agent-sandbox.io/idempotency-key": "d-docker"}
	first, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: md, DockerInPod: true})
	if err != nil {
		t.Fatal(err)
	}
	again, _, err := svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: md, DockerInPod: true})
	if err != nil || again.SandboxID != first.SandboxID {
		t.Fatalf("replay: id=%s err=%v", again.SandboxID, err)
	}
	if _, _, err = svc.Create(context.Background(), key, CreateBody{TemplateID: "ar-01ja-runner-g1", Metadata: md}); !grant.IsReason(err, "idempotency_request_mismatch") {
		t.Fatalf("replay without Docker in Pod: err=%v", err)
	}
}
