// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"testing"
	"time"
)

// TestTemplateSessionTimeout checks that sessionTimeout at the top of either
// spec form reaches the CodeInterpreter, that zero is kept, and that a
// negative duration is refused.
func TestTemplateSessionTimeout(t *testing.T) {
	for _, tc := range []struct {
		name string
		spec string
		want *time.Duration
	}{
		{"unset", `{"fromImage":"img"}`, nil},
		{"flat", `{"fromImage":"img","sessionTimeout":"45m"}`, ptr(45 * time.Minute)},
		{"nested", `{"template":{"fromImage":"img"},"sessionTimeout":"2h"}`, ptr(2 * time.Hour)},
		{"off", `{"fromImage":"img","sessionTimeout":"0s"}`, ptr(time.Duration(0))},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base, ok, err := templateFromSpec(tc.spec)
			if err != nil || !ok {
				t.Fatalf("templateFromSpec: ok=%v err=%v", ok, err)
			}
			ci, err := codeInterpreter("grant", "tpl", base, 0, "ns")
			if err != nil {
				t.Fatal(err)
			}
			got := ci.Spec.SessionTimeout
			if (got == nil) != (tc.want == nil) || (got != nil && got.Duration != *tc.want) {
				t.Fatalf("sessionTimeout = %v, want %v", got, tc.want)
			}
		})
	}
	if _, _, err := templateFromSpec(`{"fromImage":"img","sessionTimeout":"-1m"}`); err == nil {
		t.Fatal("negative sessionTimeout: want an error")
	}
}

// ptr returns a pointer to d.
func ptr(d time.Duration) *time.Duration { return &d }
