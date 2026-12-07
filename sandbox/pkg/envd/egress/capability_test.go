// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build linux

package egress

import (
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

const dropAndExecEnv = "EGRESS_TEST_DROP_AND_EXEC"

// TestDropNetCapabilitiesForExecHoldsAcrossExec checks a program executed after
// the drop holds neither network capability and runs with no_new_privs. Run as
// root it also checks capabilities the process held are gone.
func TestDropNetCapabilitiesForExecHoldsAcrossExec(t *testing.T) {
	if os.Getenv(dropAndExecEnv) == "1" {
		runtime.LockOSThread()
		if err := DropNetCapabilitiesForExec(); err != nil {
			os.Stderr.WriteString(err.Error())
			os.Exit(3)
		}
		_ = syscall.Exec("/bin/cat", []string{"cat", "/proc/self/status"}, os.Environ())
		os.Exit(4)
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestDropNetCapabilitiesForExecHoldsAcrossExec$")
	cmd.Env = append(os.Environ(), dropAndExecEnv+"=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("child: %v %s", err, out)
	}
	fields := map[string]string{}
	for _, line := range strings.Split(string(out), "\n") {
		if k, v, ok := strings.Cut(line, ":"); ok {
			fields[k] = strings.TrimSpace(v)
		}
	}
	if fields["NoNewPrivs"] != "1" {
		t.Fatalf("NoNewPrivs=%q", fields["NoNewPrivs"])
	}
	for _, set := range []string{"CapInh", "CapPrm", "CapEff", "CapAmb"} {
		bits, err := strconv.ParseUint(fields[set], 16, 64)
		if err != nil {
			t.Fatalf("%s=%q", set, fields[set])
		}
		if bits&(1<<capNetAdmin|1<<capNetRaw) != 0 {
			t.Errorf("%s=%s still holds a network capability", set, fields[set])
		}
		if os.Geteuid() == 0 && set == "CapPrm" && bits&(1<<capSetgid) == 0 {
			t.Errorf("CapPrm=%s lost CAP_SETGID", fields[set])
		}
	}
}
