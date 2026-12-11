// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
)

// activityEnvd serves GET /api/activity to sealed tokens of jm with a report
// of processes user processes, or answers status when it is not 0.
func activityEnvd(t *testing.T, jm *JWTManager, name string, processes, status int) EnvDPod {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parsed, err := jwt.Parse(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "), func(*jwt.Token) (any, error) {
			return jm.PublicKey(), nil
		})
		var claims jwt.MapClaims
		if err == nil {
			claims, _ = parsed.Claims.(jwt.MapClaims)
		}
		if err != nil || claims["sealed"] != true || r.URL.Path != envdActivityPath {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if status != 0 {
			w.WriteHeader(status)
			return
		}
		_ = json.NewEncoder(w).Encode(e2b.SandboxActivity{Now: 100, StartedAt: 10, UserProcessCount: processes})
	}))
	t.Cleanup(srv.Close)
	host, port, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	p, _ := strconv.Atoi(port)
	return EnvDPod{Name: name, IP: host, Port: p}
}

// TestLocalActivityReadsEveryPod checks that every envd Pod reports, tagged
// with its Pod name.
func TestLocalActivityReadsEveryPod(t *testing.T) {
	jm := mustJWT(t)
	s := metricsServer(t, jm, activityEnvd(t, jm, "pod-a", 0, 0), activityEnvd(t, jm, "pod-b", 2, 0))
	got, err := s.localActivity(context.Background(), "ws", "sbx-1")
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Pod != "pod-a" || got[1].Pod != "pod-b" || got[1].UserProcessCount != 2 {
		t.Fatalf("localActivity = %+v", got)
	}
}

// TestLocalActivityFailsOnAnyPod checks that one failing Pod, or an envd
// without the endpoint, fails the whole read.
func TestLocalActivityFailsOnAnyPod(t *testing.T) {
	jm := mustJWT(t)
	for _, status := range []int{http.StatusInternalServerError, http.StatusNotFound, http.StatusForbidden} {
		s := metricsServer(t, jm, activityEnvd(t, jm, "pod-a", 0, 0), activityEnvd(t, jm, "pod-b", 0, status))
		if _, err := s.localActivity(context.Background(), "ws", "sbx-1"); !errors.Is(err, ErrActivityUnavailable) {
			t.Errorf("status %d: err=%v, want ErrActivityUnavailable", status, err)
		}
	}
}

// TestSealedHopReachesActivity checks a sealed hop may read the activity report.
func TestSealedHopReachesActivity(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		method string
		want   bool
	}{{http.MethodGet, true}, {http.MethodPost, false}} {
		c, _ := gin.CreateTestContext(httptest.NewRecorder())
		c.Request = httptest.NewRequest(tc.method, envdActivityPath, nil)
		if got := hopSealedAllows(c, envdActivityPath, runtimev1alpha1.GrantSandboxRef{Sealed: true}); got != tc.want {
			t.Errorf("%s allowed=%v want %v", tc.method, got, tc.want)
		}
	}
}

// TestDataPlaneHopListsActivity checks that the Router of the cluster a
// multi-node sandbox runs in answers an activity hop with every Pod's report.
func TestDataPlaneHopListsActivity(t *testing.T) {
	gin.SetMode(gin.TestMode)
	globalJWT := mustJWT(t)
	remoteJWT := mustJWT(t)
	remote := metricsServer(t, remoteJWT, activityEnvd(t, remoteJWT, "pod-a", 0, 0), activityEnvd(t, remoteJWT, "pod-b", 1, 0))
	remote.engine = gin.New()
	remote.engine.Any("/internal/v1/dataplane/:sandboxID/*proxyPath", remote.handleDataPlaneHop)
	if err := remote.ConfigureDataPlane("cluster-b", "", string(mustPEM(t, globalJWT)), nil); err != nil {
		t.Fatal(err)
	}
	token, err := globalJWT.generateHopToken("sbx-1", "cluster-b", "ws", true, nil, nil, e2b.EgressPolicy{})
	if err != nil {
		t.Fatal(err)
	}
	front := httptest.NewServer(remote.engine)
	defer front.Close()
	req, _ := http.NewRequest(http.MethodGet, front.URL+"/internal/v1/dataplane/sbx-1"+envdActivityPath, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := front.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var got []e2b.SandboxActivity
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d err=%v", resp.StatusCode, err)
	}
	if len(got) != 2 || got[1].Pod != "pod-b" || got[1].UserProcessCount != 1 {
		t.Fatalf("hop activity = %+v", got)
	}
}
