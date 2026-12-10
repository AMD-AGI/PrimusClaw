// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

func TestPendingWait(t *testing.T) {
	template := 15 * time.Minute
	cases := []struct {
		raw  string
		want time.Duration
		bad  bool
	}{
		{want: template},
		{raw: "   ", want: template},
		{raw: " 30 ", want: 30 * time.Second},
		{raw: "1", want: time.Second},
		{raw: "86400", want: 24 * time.Hour},
		{raw: "0", bad: true},
		{raw: "-1", bad: true},
		{raw: "86401", bad: true},
		{raw: "1.5", bad: true},
		{raw: "abc", bad: true},
		{raw: "1e3", bad: true},
	}
	for _, tc := range cases {
		t.Run(tc.raw, func(t *testing.T) {
			got, err := pendingWait(template, tc.raw)
			if tc.bad {
				var op *grant.OpError
				if !errors.As(err, &op) || op.Status != 400 || op.Reason != "invalid_sandbox" {
					t.Fatalf("err=%v", err)
				}
				return
			}
			if err != nil || got != tc.want {
				t.Fatalf("got=%s err=%v", got, err)
			}
		})
	}
}

// The Router sizes the wait of a synchronous create from RequestedPendingWait;
// it must read the metadata the way pendingWait does, or the Router holds the
// call open for a wait other than the one the create runs.
func TestRequestedPendingWaitReadsWhatPendingWaitReads(t *testing.T) {
	const template = 15 * time.Minute
	for _, raw := range []string{"", "   ", " 30 ", "1", "900", "3540", "86400", "+60", "0060",
		"0", "-1", "86401", "1.5", "abc", "1e3", "9223372036854775808"} {
		t.Run(raw, func(t *testing.T) {
			want, err := pendingWait(template, raw)
			got, ok := RequestedPendingWait(map[string]string{pendingTimeoutMetadata: raw})
			// A value pendingWait takes is the request's own wait when it is not
			// the template's; one it refuses, or leaves to the template, is none.
			if wantOK := err == nil && strings.TrimSpace(raw) != ""; ok != wantOK || (ok && got != want) {
				t.Fatalf("RequestedPendingWait=(%s, %v), pendingWait=(%s, %v)", got, ok, want, err)
			}
		})
	}
	if _, ok := RequestedPendingWait(nil); ok {
		t.Fatal("a create without metadata asks for no pending wait")
	}
}

// The Router holds a create that carries an idempotency key open up to its
// maximum, since it may replay a sandbox still being placed; it must find the
// key where Create does, in the Idempotency-Key header or the metadata key, or a
// replay is held for a wait that is not the sandbox's.
func TestHasIdempotencyKeyReadsWhatCreateReads(t *testing.T) {
	headers := []string{"", "   ", "key-1", " key-1 ", "Key_1", strings.Repeat("a", 256)}
	metadatas := []map[string]string{
		nil,
		{},
		{idempotencyMetadataKey: ""},
		{idempotencyMetadataKey: "key-1"},
		{idempotencyMetadataKey: "key-2"},
		{pendingTimeoutMetadata: "60"},
	}
	for _, header := range headers {
		for _, md := range metadatas {
			body := CreateBody{Metadata: md}
			if err := applyIdempotencyHeader(&body, header); err != nil {
				continue // refused before any sandbox: the key is not read
			}
			want := body.Metadata[idempotencyMetadataKey] != ""
			if got := HasIdempotencyKey(header, md); got != want {
				t.Errorf("HasIdempotencyKey(%q, %v)=%v, Create takes a key: %v", header, md, got, want)
			}
		}
	}
	if HasIdempotencyKey("", nil) {
		t.Fatal("a create without a header or metadata has no key")
	}
}

func TestCreateMetadataOverridesPendingTimeout(t *testing.T) {
	svc, runner, keys := testPlaneWithSpec(t, 600, []int32{1}, 1, `{"pendingTimeoutSec":120}`)
	runner.hold = make(chan struct{})
	_, _, err := svc.Create(context.Background(), keys["measurement"], CreateBody{
		TemplateID: "runner", Timeout: 60,
		Metadata: map[string]string{pendingTimeoutMetadata: "1"},
	})
	var op *grant.OpError
	if !errors.As(err, &op) || op.Status != 503 || op.Reason != "pending_timeout" || !strings.Contains(op.Detail, "pendingTimeoutSec=1") {
		t.Fatalf("create=%v", err)
	}
	refs, err := svc.grants.ListRoleSandboxes(context.Background(), "gr-01jb7m9k2x", "measurement")
	if err != nil || len(refs) != 1 || refs[0].PendingTimeoutSec != 1 {
		t.Fatalf("refs=%+v err=%v", refs, err)
	}
}
