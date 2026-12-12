// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	_ "k8s.io/client-go/plugin/pkg/client/auth"

	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/dynamic/dynamicinformer"
	"k8s.io/client-go/kubernetes"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	ctrl "sigs.k8s.io/controller-runtime"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/healthz"
	"sigs.k8s.io/controller-runtime/pkg/log/zap"

	sandboxv1alpha1 "sigs.k8s.io/agent-sandbox/api/v1alpha1"
	"sigs.k8s.io/agent-sandbox/controllers"
	extensionsv1alpha1 "sigs.k8s.io/agent-sandbox/extensions/api/v1alpha1"
	extensionscontrollers "sigs.k8s.io/agent-sandbox/extensions/controllers"
	asmetrics "sigs.k8s.io/agent-sandbox/internal/metrics"
	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/audit"
	"sigs.k8s.io/agent-sandbox/pkg/builder"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/identity"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/nsadmission"
	"sigs.k8s.io/agent-sandbox/pkg/router"
	"sigs.k8s.io/agent-sandbox/pkg/store"
	"sigs.k8s.io/agent-sandbox/pkg/workloadmanager"
)

var scheme = runtime.NewScheme()

// checkAuthPosture refuses to start in a configuration that exposes sandbox
// creation and in-sandbox command execution to unauthenticated callers.
//
// With EnableAuth=false neither the Router nor the Workload Manager registers
// any auth middleware (see pkg/router/server.go and
// pkg/workloadmanager/server.go), so every caller that can reach the service can
// create sandboxes and exec arbitrary commands inside them. There is no
// network-level backstop either: the reference deployment runs the Flannel CNI,
// which has no NetworkPolicy support. That posture is fine on a throwaway
// development cluster but must never be reached by accident, so it now requires
// an explicit ALLOW_INSECURE_NO_AUTH=true acknowledgement.
func checkAuthPosture(cfg *router.Config) error {
	if cfg.EnableAuth {
		if cfg.Identity == nil {
			return fmt.Errorf("ENABLE_AUTH=true requires IDENTITY_INTROSPECT_URL, " +
				"IDENTITY_CLIENT_ID and IDENTITY_CLIENT_SECRET to be set")
		}
		return nil
	}
	if os.Getenv("ALLOW_INSECURE_NO_AUTH") != "true" {
		return fmt.Errorf("authentication is disabled: set ENABLE_AUTH=true together with " +
			"the identity introspection client, or acknowledge the risk explicitly with ALLOW_INSECURE_NO_AUTH=true")
	}
	log.Warn("AUTHENTICATION IS DISABLED (ALLOW_INSECURE_NO_AUTH=true): any client that can " +
		"reach the Router or Workload Manager can create sandboxes and execute code inside them. " +
		"Never use this configuration outside an isolated development cluster.")
	return nil
}

// namespaceSelectorFromEnv returns the namespace selector to enforce: the
// NAMESPACE_SELECTOR environment variable (how the chart passes it) when set,
// otherwise the --namespace-selector flag value. An unparseable selector is an
// error, never "no selector", so a typo cannot fail open.
func namespaceSelectorFromEnv(flagValue string) (labels.Selector, error) {
	if v := os.Getenv(nsadmission.EnvVar); v != "" {
		flagValue = v
	}
	return nsadmission.ParseSelector(flagValue)
}

// wireNamespaceAdmission starts one Admitter for selector and hands it to both
// the Router and the Workload Manager. A nil selector leaves both unset, which
// admits every namespace.
func wireNamespaceAdmission(ctx context.Context, client kubernetes.Interface, selector labels.Selector,
	routerCfg *router.Config, wmCfg *workloadmanager.Config) *nsadmission.Admitter {
	admitter := nsadmission.New(client, selector)
	if admitter == nil {
		log.Info("namespace admission disabled: no namespace selector, every namespace is served")
		return nil
	}
	admitter.Start(ctx)
	routerCfg.Namespaces = admitter
	wmCfg.Namespaces = admitter
	log.Info("namespace admission enabled", "selector", admitter.Selector())
	return admitter
}

func init() {
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(sandboxv1alpha1.AddToScheme(scheme))
	utilruntime.Must(extensionsv1alpha1.AddToScheme(scheme))
	utilruntime.Must(runtimev1alpha1.AddToScheme(scheme))
}

func main() {
	routerCfg := router.DefaultConfig()
	wmCfg := workloadmanager.DefaultConfig()

	var routerPort int
	var wmPort int
	var metricsAddr string
	var probeAddr string
	var enableLeaderElection bool
	var stopGrace time.Duration
	var enableExtensions bool
	// Accepted and ignored for one release. Sandbox idle reclaim is Brain's,
	// driven by EnvD's jobs roster, and nothing here reads this any more --
	// but an unknown argument ends flag.Parse in os.Exit(2), before a single
	// listener or controller starts. A Deployment that still carries this one
	// would take the whole control plane down on an image bump alone, so it is
	// parsed and reported rather than refused. Remove in the next release.
	var deprecatedSessionTimeout time.Duration
	var namespaceSelector string
	var deprecatedEnableIdleGC bool

	routerPort = 8080
	wmPort = 8081

	flag.IntVar(&routerPort, "router-port", routerPort, "HTTP listen port for the Router API")
	flag.IntVar(&wmPort, "wm-port", wmPort, "HTTP listen port for the internal Workload Manager API")
	flag.IntVar(&routerCfg.MaxConcurrentRequests, "max-concurrent-requests", routerCfg.MaxConcurrentRequests, "Max concurrent Router requests")
	flag.BoolVar(&routerCfg.EnableAuth, "enable-auth", routerCfg.EnableAuth,
		"Require an identity provider credential on /v1 (default true; IDENTITY_INTROSPECT_URL and client credentials)")
	flag.StringVar(&namespaceSelector, "namespace-selector", "",
		"Label selector (kubectl -l syntax) of the namespaces the Router and Workload Manager serve; "+
			"empty serves every namespace. Overridden by "+nsadmission.EnvVar)
	flag.StringVar(&wmCfg.Namespace, "namespace", wmCfg.Namespace, "K8s namespace for system components")
	flag.DurationVar(&wmCfg.GCInterval, "gc-interval", wmCfg.GCInterval, "GC scan interval")
	flag.DurationVar(&wmCfg.DefaultTTL, "default-ttl", wmCfg.DefaultTTL, "Default sandbox TTL")
	flag.StringVar(&metricsAddr, "metrics-bind-address", ":8082", "Metrics bind address for the controller manager")
	flag.StringVar(&probeAddr, "health-probe-bind-address", ":8083", "Health probe bind address for the controller manager")
	flag.BoolVar(&enableLeaderElection, "leader-elect", true, "Enable leader election for the unified controlplane")
	flag.BoolVar(&enableExtensions, "extensions", true, "Enable SandboxClaim and SandboxWarmPool controllers")
	flag.DurationVar(&deprecatedSessionTimeout, "session-timeout", 0,
		"Deprecated and ignored: sandbox idle reclaim is owned by Brain")
	// Accepted so manifests that still pass --enable-idle-gc=false (this PR's
	// earlier deployables) do not CrashLoop on flag.Parse. The controller is
	// not wired: LastActivity is not refreshed, and Brain owns idle reclaim.
	flag.BoolVar(&deprecatedEnableIdleGC, "enable-idle-gc", false,
		"Deprecated and ignored: sandbox idle reclaim is owned by Brain")
	flag.DurationVar(&routerCfg.ShutdownDelay, "shutdown-delay", 0,
		"After SIGTERM, keep accepting Router requests this long with /health/ready failing, "+
			"so endpoints and the gateway drop the replica before the listener closes")
	flag.DurationVar(&routerCfg.ShutdownTimeout, "shutdown-timeout", router.DefaultShutdownTimeout,
		"After the shutdown delay, how long in-flight Router requests may run before they are closed")
	flag.DurationVar(&routerCfg.MaxCreateWait, "max-create-wait", router.DefaultMaxCreateWait,
		"The longest the Router holds one synchronous sandbox create open while the sandbox is placed; "+
			"a create whose agent-sandbox.io/pending-timeout needs longer is refused. "+
			"At least 10m: a synchronous create is held open that long whatever it sets. "+
			"Keep it within the timeout of the ingress in front of the Router")
	flag.DurationVar(&stopGrace, "shutdown-stop-grace", defaultStopGrace,
		"After the Router has drained, how long the Workload Manager and controllers may take to stop. "+
			"terminationGracePeriodSeconds must cover preStop + shutdown-delay + shutdown-timeout + this")
	flag.Parse()

	if err := router.CheckMaxCreateWait(routerCfg.MaxCreateWait); err != nil {
		log.Error("invalid --max-create-wait", "error", err.Error())
		os.Exit(1)
	}

	// Said out loud, because the environment variable never failed at all: a
	// deployment that set it has been reading a lifetime nothing enforces.
	if deprecatedSessionTimeout != 0 || os.Getenv("SESSION_TIMEOUT") != "" {
		fmt.Fprintln(os.Stderr,
			"WARNING: session-timeout is ignored. Sandbox idle reclaim is owned by Brain "+
				"(EnvD GET /api/jobs); only the hard --default-ttl applies here.")
	}
	idleGCFlagSet := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "enable-idle-gc" {
			idleGCFlagSet = true
		}
	})
	if idleGCFlagSet || os.Getenv("ENABLE_SANDBOX_IDLE_GC") != "" {
		fmt.Fprintln(os.Stderr,
			"WARNING: enable-idle-gc is ignored. Sandbox idle reclaim is owned by Brain "+
				"(EnvD GET /api/jobs); the control-plane idle-GC controller is not wired.")
	}

	// controller-runtime keeps zap here, deliberately: switching it to the
	// shared handler changes the format of every line this binary emits, and
	// whatever ingests those lines was not part of this change. envd, which
	// has no such consumer, calls log.Install.
	//
	// This is about where records go. Escaping happens in logx before any
	// logger is called, so it is unaffected -- see pkg/log.
	ctrl.SetLogger(zap.New(zap.UseDevMode(true)))

	if v := os.Getenv("AGENT_SANDBOX_NAMESPACE"); v != "" {
		wmCfg.Namespace = v
	}
	// ENABLE_AUTH overrides --enable-auth when set. The flag defaults to on.
	switch os.Getenv("ENABLE_AUTH") {
	case "true":
		routerCfg.EnableAuth = true
	case "false":
		routerCfg.EnableAuth = false
	}
	callerIdentity, err := identity.FromEnv()
	if err != nil {
		log.Error("identity client config is invalid", "error", err)
		os.Exit(1)
	}
	routerCfg.Identity = callerIdentity
	// Parsed before anything starts: a selector that does not parse must stop
	// the process, not degrade to admitting every namespace.
	nsSelector, err := namespaceSelectorFromEnv(namespaceSelector)
	if err != nil {
		log.Error("namespace admission refused", "error", err)
		os.Exit(1)
	}
	if v := os.Getenv("GC_INTERVAL"); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			wmCfg.GCInterval = d
		}
	}
	if v := os.Getenv("DEFAULT_TTL"); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			wmCfg.DefaultTTL = d
		}
	}

	wmCfg.Audit.Enabled = os.Getenv("AUDIT_ENABLED") != "false"
	wmCfg.Audit.RetentionDays = 30
	if v := os.Getenv("AUDIT_RETENTION_DAYS"); v != "" {
		if d, err := strconv.Atoi(v); err == nil && d > 0 {
			wmCfg.Audit.RetentionDays = d
		}
	}
	wmCfg.Audit.ResourceFetchTimeout = 5 * time.Second
	if v := os.Getenv("AUDIT_RESOURCE_FETCH_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			wmCfg.Audit.ResourceFetchTimeout = d
		}
	}

	routerCfg.Port = routerPort
	routerCfg.Namespace = wmCfg.Namespace
	routerCfg.WorkloadManagerURL = fmt.Sprintf("http://127.0.0.1:%d", wmPort)
	wmCfg.Port = wmPort
	wmCfg.EnableAuth = routerCfg.EnableAuth
	wmCfg.Identity = routerCfg.Identity

	if err := checkAuthPosture(&routerCfg); err != nil {
		log.Error("insecure configuration refused", "error", err)
		os.Exit(1)
	}

	// sigCtx ends on the signal and drives only the Router's drain; ctx is the
	// lifetime of everything the Router depends on and ends after the drain
	// (see runUntilSignal). During startup a signal still aborts at once.
	sigCtx, sigCancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer sigCancel()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stopStartupAbort := context.AfterFunc(sigCtx, cancel)

	k8sCfg := ctrl.GetConfigOrDie()
	mgr, err := ctrl.NewManager(k8sCfg, managerOptions(metricsAddr, probeAddr, enableLeaderElection))
	if err != nil {
		log.Error("unable to create manager", "error", err)
		os.Exit(1)
	}

	// Audit events go to process logs (see audit.LogEvent). No durable store.
	if wmCfg.Audit.Enabled {
		audit.BackendUp.Set(1)
	} else {
		audit.BackendUp.Set(0)
	}

	clientset, err := kubernetes.NewForConfig(k8sCfg)
	if err != nil {
		log.Error("failed to create K8s clientset", "error", err)
		os.Exit(1)
	}
	workloadmanager.InitPublicKeyCache(ctx, clientset)

	// Shared by the Router and the Workload Manager. Not waited for here: until
	// it syncs every namespaced request is refused with 503 and the Router's
	// readiness probe fails, so the replica takes no traffic it cannot judge.
	// Only readiness waits for it; the startup and liveness probes do not, so a
	// cache that never syncs leaves the replica unready rather than restarting.
	wireNamespaceAdmission(ctx, clientset, nsSelector, &routerCfg, &wmCfg)

	dynamicClient, err := dynamic.NewForConfig(k8sCfg)
	if err != nil {
		log.Error("failed to create dynamic client", "error", err)
		os.Exit(1)
	}
	membership, reviewOwner := wireWorkspaceAuth(clientset, dynamicClient, &routerCfg, &wmCfg)
	dynamicFactory := dynamicinformer.NewDynamicSharedInformerFactory(dynamicClient, 0)
	crdInformers := workloadmanager.NewCRDInformers(dynamicFactory)
	if err := crdInformers.RunAndWaitForCacheSync(ctx); err != nil {
		log.Error("CRD informer cache sync failed", "error", err)
		os.Exit(1)
	}

	tracer := asmetrics.NewNoOp()

	if err := (&controllers.SandboxReconciler{
		Client:   mgr.GetClient(),
		Scheme:   mgr.GetScheme(),
		Tracer:   tracer,
		AuditLog: wmCfg.Audit.Enabled,
	}).SetupWithManager(mgr); err != nil {
		log.Error("unable to setup Sandbox controller", "error", err)
		os.Exit(1)
	}

	if enableExtensions {
		if err := (&extensionscontrollers.SandboxClaimReconciler{
			Client:   mgr.GetClient(),
			Scheme:   mgr.GetScheme(),
			Recorder: mgr.GetEventRecorderFor("sandboxclaim-controller"),
			Tracer:   tracer,
		}).SetupWithManager(mgr); err != nil {
			log.Error("unable to setup SandboxClaim controller", "error", err)
			os.Exit(1)
		}

		if err := (&extensionscontrollers.SandboxWarmPoolReconciler{
			Client: mgr.GetClient(),
		}).SetupWithManager(mgr); err != nil {
			log.Error("unable to setup SandboxWarmPool controller", "error", err)
			os.Exit(1)
		}
	}

	if err := (&workloadmanager.CodeInterpreterReconciler{
		Client: mgr.GetClient(),
		Scheme: mgr.GetScheme(),
	}).SetupWithManager(mgr); err != nil {
		log.Error("unable to setup CodeInterpreter controller", "error", err)
		os.Exit(1)
	}

	// Session routing reads Sandbox CRs (namespace/name). MemoryStore is only
	// for the rare path where the K8s client cannot be constructed.
	var (
		st  store.Store
		k8s *workloadmanager.K8sSandboxCreator
	)
	if creator, err := workloadmanager.NewK8sSandboxCreator(k8sCfg); err != nil {
		log.Warn("K8s sandbox creator init failed; using in-memory session store", "error", err)
		st = store.NewMemoryStore()
	} else {
		k8s = creator.WithInformers(crdInformers)
		if err := workloadmanager.IndexSandboxesBySessionID(ctx, mgr.GetFieldIndexer()); err != nil {
			log.Warn("session-id index unavailable; lookups will list sandboxes instead", "error", err)
		} else {
			k8s.WithCachedReader(mgr.GetClient())
		}
		crStore := workloadmanager.NewCRStore(k8s)
		if wmCfg.Namespaces != nil {
			crStore.WithNamespaceFilter(wmCfg.Namespaces.Filter)
		}
		st = crStore
	}
	direct, err := directBackend(os.Getenv(envSandboxBackend))
	if err != nil {
		log.Error("sandbox backend config is invalid", "error", err)
		os.Exit(1)
	}
	var workloads *workloadmanager.SafeWorkloadCreator
	if direct {
		log.Info("sandbox backend is direct: E2B creates Sandbox CRs, SaFE Workloads are not used")
	} else {
		workloads = workloadmanager.NewSafeWorkloadCreator(dynamicClient, mgr.GetClient())
	}
	attester, err := identity.AttesterFromEnv()
	if err != nil {
		log.Error("identity attestation config is invalid", "error", err)
		os.Exit(1)
	}
	if workloads != nil {
		wireWorkloadAssertion(workloads, attester)
		st = workloadmanager.NewWorkloadSessionStore(st, workloads)
	}
	defer st.Close()

	wmSandboxReconciler := &workloadmanager.SandboxReconciler{
		Client: mgr.GetClient(),
		Scheme: mgr.GetScheme(),
		Store:  st,
	}
	if err := wmSandboxReconciler.SetupWithManager(mgr); err != nil {
		log.Error("unable to setup session Sandbox controller", "error", err)
		os.Exit(1)
	}
	if k8s != nil {
		k8s.WithReconciler(wmSandboxReconciler)
	}

	// Sandbox idle-GC is not wired: Brain reclaim (GET /api/jobs + idle window)
	// owns sandbox lifetime. LastActivity is not refreshed for GC. The idle
	// observer judges the other E2B sandboxes from envd's activity reports.

	if err := mgr.AddHealthzCheck("healthz", healthz.Ping); err != nil {
		log.Error("unable to set up health check", "error", err)
		os.Exit(1)
	}
	if err := mgr.AddReadyzCheck("readyz", healthz.Ping); err != nil {
		log.Error("unable to set up ready check", "error", err)
		os.Exit(1)
	}

	apiServer := workloadmanager.New(wmCfg, st)
	if registry := os.Getenv("SANDBOX_IMAGE_REGISTRY"); registry != "" {
		builderCfg := builder.DefaultConfig()
		builderCfg.Registry = registry
		builderCfg.Namespace = wmCfg.Namespace
		if secret := os.Getenv("REGISTRY_SECRET"); secret != "" {
			builderCfg.RegistrySecret = secret
		}
		// Content-hash cache is optional (NopCache). Kaniko's --cache-repo
		// still applies when builderCfg.CacheRepo is set.
		apiServer.WithBuilder(builder.New(builderCfg, mgr.GetClient(), builder.NewNopCache()))
	}
	if k8s != nil {
		apiServer.WithK8s(k8s)
	}
	apiServer.WithSafeWorkloads(workloads)

	routerServer, err := router.New(ctx, routerCfg, st, clientset)
	if err != nil {
		log.Error("router init failed", "error", err)
		os.Exit(1)
	}
	podFinder := workloadmanager.NewPodAddressFinder(mgr.GetClient())
	if err := routerServer.ConfigureDataPlane(
		os.Getenv(router.EnvClusterID),
		os.Getenv(router.EnvClusterRoutes),
		os.Getenv(router.EnvUpstreamPublicKey),
		podFinder.PodAddress,
	); err != nil {
		log.Error("dataplane route config failed", "error", err)
		os.Exit(1)
	}
	var admitNamespace func(string) bool
	if wmCfg.Namespaces != nil {
		admitNamespace = wmCfg.Namespaces.Filter
	}
	routerServer.WithLocalSandboxes(localSandboxes(podFinder, st, admitNamespace))
	routerServer.WithEnvDPods(envdPods(podFinder))
	if workloads != nil {
		workloads.SetRemoteClusters(routerServer.RemoteClusterIDs())
		routerServer.WithWorkloadLocator(workloads.Locate)
		routerServer.WithEgress(workloads, router.ParseEgressHosts(os.Getenv(router.EnvEgressLLMHosts)))
		apiServer.WithEgress(routerServer, workloads.Locate)
	}
	if err := routerServer.ConfigureUpstreamOnly(os.Getenv(router.EnvUpstreamOnly)); err != nil {
		log.Error("dataplane upstream-only config failed", "error", err)
		os.Exit(1)
	}
	if err := routerServer.ConfigureManagingURL(os.Getenv(router.EnvManagingURL)); err != nil {
		log.Error("dataplane managing URL config failed", "error", err)
		os.Exit(1)
	}

	grants, err := startGrants(ctx, mgr.GetClient(), mgr.GetAPIReader(), clientset, callerIdentity, membership, reviewOwner, apiServer, st, workloads, wmCfg.Namespace)
	if err != nil {
		log.Error("grant service init failed", "error", err)
		os.Exit(1)
	}

	if grants != nil {
		routerServer.WithGrants(grants)
		policyStore := newOwnerPolicyStore(k8sCfg, mgr, wmCfg.Namespace, grants)
		idClient, policySupplied := ownerKeys(ctx, grants, policyStore)
		opts := e2b.Options{
			Grants:           grants,
			Runner:           apiServer,
			Namespace:        grant.Namespace(wmCfg.Namespace),
			LabelKeyPrefixes: labelKeyPrefixes(os.Getenv("E2B_LABEL_KEY_PREFIXES")),
			Egress:           routerServer,
			Metrics:          routerServer,
		}
		if idClient != nil {
			opts.Identity = idClient
			if attester == nil && policySupplied {
				log.Warn("identity-key sandbox creates are refused: IDENTITY_TOKEN_URL is not set")
			}
			if policyStore != nil {
				apiServer.WithOwnerPolicyStore(policyStore)
				go policyStore.Run(ctx, ownerPolicySyncInterval)
				log.Info("owner policy admin API enabled", "configmap", grant.OwnerPolicyConfigMapFromEnv())
			}
		}
		plane := e2b.New(opts)
		grants.SetPromoter(plane)
		apiServer.WithE2B(plane)
		apiServer.WithTemplateMembership(membership)
		if observer := newIdleObserver(grants, routerServer.SandboxActivity, mgr.GetClient(), leaderCheck(mgr.Elected())); observer != nil {
			go observer.Run(ctx)
		}
	}

	// Sandbox health watcher — exposes pod health as Prometheus metrics
	watcherCfg := workloadmanager.DefaultWatcherConfig()
	if v := os.Getenv("SANDBOX_WATCH_INTERVAL"); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			watcherCfg.Interval = d
		}
	}
	watcherCfg.Namespace = wmCfg.Namespace
	if watcher := workloadmanager.NewSandboxWatcher(watcherCfg, st, clientset); watcher != nil {
		go watcher.Run(ctx)
	}

	if !stopStartupAbort() {
		log.Info("controlplane stopped during startup")
		return
	}
	err = runUntilSignal(sigCtx, ctx, cancel,
		component{name: "router", run: routerServer.Run},
		[]component{
			{name: "workload-manager API", run: apiServer.Run},
			managerComponent(mgr.Start),
		},
		stopGrace)
	if err != nil {
		log.Error("controlplane exited with error", "error", err)
		os.Exit(1)
	}
	log.Info("controlplane shutdown complete")
}

// ownerPolicyRetry is the first delay between owner policy attempts. It doubles up to a minute.
var ownerPolicyRetry = time.Second

// ownerPolicySyncInterval is the backup resync period for the owner policy
// ConfigMap watch (and the poll interval when watch is unavailable).
const ownerPolicySyncInterval = 15 * time.Second

// leaderCheck reports whether this replica holds the manager's leader lease.
// The manager exits when it loses the lease, so the answer never goes back to false.
func leaderCheck(elected <-chan struct{}) func() bool {
	return func() bool {
		select {
		case <-elected:
			return true
		default:
			return false
		}
	}
}

// newOwnerPolicyStore builds the ConfigMap-backed store and its watch client.
func newOwnerPolicyStore(k8sCfg *rest.Config, mgr ctrl.Manager, namespace string, grants *grant.Service) *grant.OwnerPolicyStore {
	name := grant.OwnerPolicyConfigMapFromEnv()
	if name == "" {
		return nil
	}
	store := grant.NewOwnerPolicyStore(mgr.GetClient(), mgr.GetAPIReader(), namespace, name, grants, leaderCheck(mgr.Elected()))
	watchClient, err := ctrlclient.NewWithWatch(k8sCfg, ctrlclient.Options{
		HTTPClient: mgr.GetHTTPClient(),
		Scheme:     mgr.GetScheme(),
		Mapper:     mgr.GetRESTMapper(),
	})
	if err != nil {
		log.Warn("owner policy ConfigMap watch disabled", "error", err)
		return store
	}
	return store.WithWatcher(watchClient)
}

// ownerKeys returns the identity client when the introspection client is configured,
// so identity keys are checked by introspection. The second result is true when an
// owner policy was supplied. A missing policy answers identity keys with 503
// owner_policy_not_applied; a rejected policy answers 500 owner_policy_invalid.
// Grant keys keep working. A policy that fails for a transient reason is retried
// in the background. With a policy store the ConfigMap is the only source and is
// registered at startup so identity keys are not accepted before their templates exist.
func ownerKeys(ctx context.Context, grants *grant.Service, store *grant.OwnerPolicyStore) (*identity.Client, bool) {
	client, err := identity.FromEnv()
	if err != nil {
		log.Error("identity keys disabled: identity client config is invalid", "error", err)
		return nil, false
	}
	if client == nil {
		return nil, false
	}
	if store != nil {
		if err := store.ApplyStored(ctx); err != nil {
			if !transientPolicyError(err) {
				log.Error("identity keys await owner policy: owner policy was not applied", "error", err)
			} else {
				log.Warn("owner policy was not applied; the policy store retries", "error", err)
			}
			return client, true
		}
		log.Info("identity keys enabled", "role", grants.OwnerRole())
		return client, true
	}
	policy, _, err := grant.OwnerPolicyRawFromEnv()
	supplied := policy != nil || err != nil
	if err != nil {
		log.Error("identity keys await owner policy: owner policy is invalid", "error", err)
		grants.SetOwnerPolicyFault(err)
		return client, supplied
	}
	if policy == nil {
		log.Warn("identity keys await owner policy: owner policy is not configured")
		return client, false
	}
	err = grants.SetOwnerPolicy(ctx, *policy)
	if err == nil {
		log.Info("identity keys enabled", "role", grants.OwnerRole())
		return client, true
	}
	if !transientPolicyError(err) {
		log.Error("identity keys await owner policy: owner policy was not applied", "error", err)
		grants.SetOwnerPolicyFault(err)
		return client, true
	}
	log.Warn("owner policy was not applied, retrying", "error", err)
	go retryOwnerPolicy(ctx, grants, *policy)
	return client, true
}

// labelKeyPrefixes splits a comma-separated list of label key prefixes,
// dropping blank entries.
func labelKeyPrefixes(raw string) []string {
	var out []string
	for _, item := range strings.Split(raw, ",") {
		if item = strings.TrimSpace(item); item != "" {
			out = append(out, item)
		}
	}
	return out
}

// envSandboxBackend selects where E2B sandboxes run: "safe" (default) creates
// SaFE Workloads, "direct" creates Sandbox CRs in this cluster.
const envSandboxBackend = "SANDBOX_BACKEND"

// directBackend reports whether raw selects the direct Sandbox CR backend.
func directBackend(raw string) (bool, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "safe":
		return false, nil
	case "direct":
		return true, nil
	}
	return false, fmt.Errorf("%s=%q: want safe or direct", envSandboxBackend, raw)
}

// transientPolicyError reports whether an owner policy error may clear on retry.
// A rejected policy, such as an invalid quota or a name conflict, is not retried.
func transientPolicyError(err error) bool {
	var op *grant.OpError
	return !errors.As(err, &op) || op.Status >= http.StatusInternalServerError
}

// retryOwnerPolicy applies the owner policy until it succeeds, fails permanently, or ctx ends.
func retryOwnerPolicy(ctx context.Context, grants *grant.Service, policy grant.OwnerPolicy) {
	delay := ownerPolicyRetry
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		err := grants.SetOwnerPolicy(ctx, policy)
		if err == nil {
			log.Info("identity keys enabled", "role", grants.OwnerRole())
			return
		}
		if !transientPolicyError(err) {
			log.Error("identity keys await owner policy: owner policy was not applied", "error", err)
			grants.SetOwnerPolicyFault(err)
			return
		}
		log.Warn("owner policy was not applied, retrying", "error", err, "delay", delay)
		if delay *= 2; delay > time.Minute {
			delay = time.Minute
		}
	}
}

// startGrants serves the grant admin API from SandboxGrant CRs and reaps
// expired grants. Claw remains the authority; this process keeps the
// execution copy.
func startGrants(ctx context.Context, cl ctrlclient.Client, reader ctrlclient.Reader, clientset kubernetes.Interface, ids *identity.Client, authorizer grant.Authorizer, reviewOwner bool, api *workloadmanager.Server, st store.Store, workloads *workloadmanager.SafeWorkloadCreator, namespace string) (*grant.Service, error) {
	dataKey, err := grant.DataKeyFromEnv()
	if err != nil {
		return nil, fmt.Errorf("GRANT_DATA_KEY: %w", err)
	}
	jwks, err := grant.JWKSFromEnv()
	if err != nil {
		return nil, fmt.Errorf("grant JWKS: %w", err)
	}
	var attest grant.AttestationChecker
	if len(jwks) > 0 {
		attest, err = grant.NewJWKSChecker(jwks)
		if err != nil {
			return nil, fmt.Errorf("grant JWKS: %w", err)
		}
	}
	var introspector grant.Introspector
	if ids != nil {
		introspector = ids
	}
	ns := grant.Namespace(namespace)
	svc := grant.New(grant.Options{
		Client:    cl,
		Reader:    reader,
		Namespace: ns,
		DataKey:   dataKey,
		Authn:     grant.NewTokenReviewAuthenticator(clientset, grant.AllowedCallersFromEnv()),
		Attest:    attest,
		Identity:  introspector,
		Authz:     authorizer,
		Reclaimer: workloadmanager.NewGrantReclaimer(api),
		Exists:    workloadmanager.NewGrantExists(st, workloads),
		Record:    api,

		AttestWorkloads: workloads.AttestWorkloads(),
		ReviewOwner:     reviewOwner,
	})
	api.WithGrants(svc)
	go svc.Run(ctx, 30*time.Second)
	log.Info("grant service started", "namespace", ns)
	return svc, nil
}

// localSandboxes lists the sandboxes whose envd Pod runs in this cluster: the
// Sandbox CRs of the session store whose Pod, PodName or else SandboxName, is
// running and ready, then the sandbox Workload Pods in the namespaces admit
// accepts.
func localSandboxes(f *workloadmanager.PodAddressFinder, st store.Store, admit func(string) bool) router.LocalSandboxLister {
	return func(ctx context.Context) ([]router.LocalSandbox, error) {
		var out []router.LocalSandbox
		seen := map[string]bool{}
		if st != nil {
			infos, err := st.ListAllSandboxes(ctx, 0)
			if err != nil {
				return nil, err
			}
			for _, info := range infos {
				if info.SessionID == "" || info.PodIP == "" || seen[info.SessionID] {
					continue
				}
				pod := info.PodName
				if pod == "" {
					pod = info.SandboxName
				}
				if pod == "" {
					continue
				}
				ready, err := f.PodReady(ctx, info.Namespace, pod)
				if err != nil {
					return nil, err
				}
				if !ready {
					continue
				}
				seen[info.SessionID] = true
				out = append(out, router.LocalSandbox{ID: info.SessionID, Namespace: info.Namespace, Pod: pod, PodIP: info.PodIP, Port: info.PodPort, UserID: info.UserID})
			}
		}
		pods, err := f.SandboxPods(ctx, admit)
		if err != nil {
			return nil, err
		}
		for _, p := range pods {
			if seen[p.SessionID] {
				continue
			}
			out = append(out, router.LocalSandbox{ID: p.SessionID, Namespace: p.Namespace, Pod: p.PodName, PodIP: p.PodIP, Port: p.Port, UserID: p.UserID})
		}
		return out, nil
	}
}

// envdPods lists every envd Pod of a sandbox Workload in this cluster.
func envdPods(f *workloadmanager.PodAddressFinder) router.EnvDPodsFunc {
	return func(ctx context.Context, namespace, sandboxID string) ([]router.EnvDPod, error) {
		pods, err := f.EnvDPods(ctx, namespace, sandboxID)
		if err != nil {
			return nil, err
		}
		out := make([]router.EnvDPod, 0, len(pods))
		for _, p := range pods {
			out = append(out, router.EnvDPod{Name: p.PodName, IP: p.PodIP, Port: p.Port})
		}
		return out, nil
	}
}
