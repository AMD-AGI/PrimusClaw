// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

// Command e2bcontract serves the E2B control plane and the Router data plane on
// localhost for the Hyperloom sandbox contract suite. One grant is issued at
// start, and each sandbox is a local envd process in private mount and pid
// namespaces, so the command must run as root. It writes the harness env file
// once the router answers, and kills every envd on SIGINT or SIGTERM.
package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	log "sigs.k8s.io/agent-sandbox/pkg/logx"

	"github.com/gin-gonic/gin"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/router"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

const namespace = "agent-sandbox-system"

// contractTemplates are the sealed, dev and subrun template ids the grant below yields.
const contractTemplates = "ar-ci-runner-g1,ar-ci-dev,ar-ci-sub"

// config is the command line.
type config struct {
	envd         string
	workdir      string
	envOut       string
	listen       string
	wmListen     string
	reap         time.Duration
	waitSec      int
	readyTimeout time.Duration
}

// main runs the server until a signal and exits non-zero on a start failure.
func main() {
	var cfg config
	flag.StringVar(&cfg.envd, "envd", "", "envd binary run in every sandbox (required)")
	flag.StringVar(&cfg.workdir, "workdir", "", "directory holding the sandbox roots and logs (required)")
	flag.StringVar(&cfg.envOut, "env-out", "", "file the harness env is written to once the server is ready")
	flag.StringVar(&cfg.listen, "listen", "127.0.0.1:0", "router (API and data plane) listen address")
	flag.StringVar(&cfg.wmListen, "wm-listen", "127.0.0.1:0", "E2B control plane listen address")
	flag.DurationVar(&cfg.reap, "reap", 5*time.Second, "grant reap interval")
	flag.IntVar(&cfg.waitSec, "wait-sec", 60, "HYPERLOOM_E2B_CONTRACT_WAIT_SEC written to the env file")
	flag.DurationVar(&cfg.readyTimeout, "ready-timeout", 30*time.Second, "how long to wait for the router to answer")
	flag.Parse()
	if cfg.envd == "" || cfg.workdir == "" {
		fmt.Fprintln(os.Stderr, "e2bcontract: -envd and -workdir are required")
		os.Exit(2)
	}
	gin.SetMode(gin.ReleaseMode)
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx, cfg); err != nil {
		log.Error("e2bcontract", "error", err)
		os.Exit(1)
	}
}

// contractGrant is the grant the suite runs under: one role per harness key.
func contractGrant(now time.Time) grant.IssueRequest {
	return grant.IssueRequest{
		GrantID:     "gr-ci",
		Owner:       grant.OwnerRequest{UserID: ownerID, Workspaces: []string{workspace}},
		PlatformKey: "ak-ci",
		Issuer:      grant.IssuerRequest{SessionID: "s-ci", AppRunID: "ar-ci"},
		Roles: map[string]grant.RoleRequest{
			"measurement": {Templates: []string{"runner"}, MaxSandboxes: 64, MaxGPUs: 64},
			"dev":         {Templates: []string{"dev"}, MaxSandboxes: 64, MaxGPUs: 64},
			"subrun":      {Templates: []string{"sub"}, MaxSandboxes: 64, MaxGPUs: 64},
		},
		Templates: []grant.TemplateRequest{
			{Name: "runner", PerGPUCount: []int32{1}, Spec: json.RawMessage(`{"fromImage":"local/envd","sealed":true,"inputs":["/in"],"outputs":["/out"]}`)},
			{Name: "dev", Spec: json.RawMessage(`{"fromImage":"local/envd","acceptedEnvs":["GREETING"]}`)},
			{Name: "sub", Spec: json.RawMessage(`{"fromImage":"local/envd"}`)},
		},
		MaxSandboxSeconds: 3600,
		ExpiresAt:         now.Add(12 * time.Hour),
	}
}

// run wires the grant store, the control plane and the router, then serves until ctx ends.
func run(ctx context.Context, cfg config) error {
	envd, err := filepath.Abs(cfg.envd)
	if err != nil {
		return err
	}
	if _, err := os.Stat(envd); err != nil {
		return fmt.Errorf("envd: %w", err)
	}
	if err := os.MkdirAll(cfg.workdir, 0o755); err != nil {
		return err
	}

	scheme := runtime.NewScheme()
	if err := runtimev1alpha1.AddToScheme(scheme); err != nil {
		return err
	}
	cl := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&runtimev1alpha1.SandboxGrant{}).Build()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return err
	}
	jwks, err := jwksFor(&priv.PublicKey)
	if err != nil {
		return err
	}
	checker, err := grant.NewJWKSChecker(jwks)
	if err != nil {
		return err
	}
	dataKey := make([]byte, 32)
	if _, err := rand.Read(dataKey); err != nil {
		return err
	}
	mem := store.NewMemoryStore()
	runner := newLocalRunner(envd, cfg.workdir, mem)
	defer runner.stopAll()
	gs := grant.New(grant.Options{
		Client: cl, Namespace: namespace, DataKey: dataKey,
		Authn: allowAuth{}, Attest: checker, Identity: fixedIdentity{}, Authz: workspaceAuthz{}, ReviewOwner: true,
		Reclaimer: runner, Exists: runner,
	})

	now := time.Now().UTC().Truncate(time.Second)
	req := contractGrant(now)
	if req.Attestation, err = signAttestation(priv, req, now); err != nil {
		return err
	}
	issued, _, err := gs.Issue(ctx, req)
	if err != nil {
		return fmt.Errorf("issue grant: %w", err)
	}

	plane := e2b.New(e2b.Options{Grants: gs, Runner: runner, Namespace: namespace})
	gs.SetPromoter(plane)
	go gs.Run(ctx, cfg.reap)

	wm := gin.New()
	wm.GET("/health", func(c *gin.Context) { c.Status(http.StatusOK) })
	e2b.NewHandler(plane).Mount(wm)
	wmLn, err := net.Listen("tcp", cfg.wmListen)
	if err != nil {
		return err
	}
	wmSrv := &http.Server{Handler: wm, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = wmSrv.Serve(wmLn) }()
	defer wmSrv.Close()

	clientset := k8sfake.NewSimpleClientset()
	rcfg := router.DefaultConfig()
	rcfg.EnableAuth = false
	rcfg.WorkloadManagerURL = "http://" + wmLn.Addr().String()
	rcfg.Namespace = namespace
	rs, err := router.New(ctx, rcfg, mem, clientset)
	if err != nil {
		return fmt.Errorf("router: %w", err)
	}
	rs.WithGrants(gs)
	if err := rs.ConfigureDataPlane("", "", "", nil); err != nil {
		return err
	}
	secret, err := clientset.CoreV1().Secrets(router.IdentityNamespace).Get(ctx, router.IdentitySecretName, metav1.GetOptions{})
	if err != nil {
		return fmt.Errorf("router identity: %w", err)
	}
	runner.publicKey = string(secret.Data[router.PublicKeyDataKey])

	rLn, err := net.Listen("tcp", cfg.listen)
	if err != nil {
		return err
	}
	rURL := "http://" + rLn.Addr().String()
	served := make(chan error, 1)
	go func() { served <- rs.Serve(ctx, rLn) }()
	go func() {
		<-ctx.Done()
		runner.stopAll()
	}()

	if err := waitReady(ctx, rURL+"/health/ready", cfg.readyTimeout); err != nil {
		return err
	}
	env := fmt.Sprintf("HYPERLOOM_E2B_CONTRACT_API_URL=%s\nHYPERLOOM_E2B_CONTRACT_SANDBOX_URL=%s\n"+
		"HYPERLOOM_SANDBOX_KEY_MEASUREMENT=%s\nHYPERLOOM_SANDBOX_KEY_DEV=%s\nHYPERLOOM_SANDBOX_KEY_SUBRUN=%s\n"+
		"HYPERLOOM_E2B_CONTRACT_TEMPLATES=%s\nHYPERLOOM_E2B_CONTRACT_WAIT_SEC=%d\n",
		rURL, rURL, issued.Keys["measurement"], issued.Keys["dev"], issued.Keys["subrun"], contractTemplates, cfg.waitSec)
	if cfg.envOut != "" {
		if err := writeAtomic(cfg.envOut, []byte(env)); err != nil {
			return err
		}
	}
	log.Info("e2bcontract ready", "router", rURL, "controlPlane", rcfg.WorkloadManagerURL, "envOut", cfg.envOut)

	if err := <-served; err != nil && !errors.Is(err, http.ErrServerClosed) {
		return fmt.Errorf("router: %w", err)
	}
	return nil
}

// waitReady polls url until it answers 200, ctx ends or timeout passes.
func waitReady(ctx context.Context, url string, timeout time.Duration) error {
	c := http.Client{Timeout: time.Second}
	deadline := time.Now().Add(timeout)
	for {
		if resp, err := c.Get(url); err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("router not ready at %s after %s", url, timeout)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// writeAtomic writes data to path through a rename, so a reader never sees a partial file.
func writeAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}
