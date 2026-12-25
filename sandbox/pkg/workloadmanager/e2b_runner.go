// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/nsadmission"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

// WithE2B serves the E2B control plane on this Workload Manager.
func (s *Server) WithE2B(svc *e2b.Service) *Server {
	if svc == nil || s.router == nil {
		return s
	}
	e2b.NewHandler(svc).Mount(s.router)
	return s
}

// Create places a grant sandbox. The platform inference key is not stored:
// a grant sandbox must not receive OPENAI_API_KEY from this path.
func (s *Server) Create(ctx context.Context, req e2b.CreateRequest) (e2b.CreateResult, error) {
	if req.SandboxID == "" || req.Namespace == "" || req.TemplateID == "" {
		return e2b.CreateResult{}, fmt.Errorf("sandbox id, template, and namespace are required")
	}
	now := time.Now()
	ttl := s.cfg.DefaultTTL
	if req.Timeout > 0 {
		ttl = req.Timeout
	}
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}
	placeholder := &store.SandboxInfo{
		SessionID:    req.SandboxID,
		SandboxName:  req.TemplateID + "-pending",
		Namespace:    req.Namespace,
		PodPort:      8080,
		CreatedAt:    now,
		LastActivity: now,
		ExpiresAt:    now.Add(ttl),
		Status:       "creating",
		UserID:       req.UserID,
		UserName:     req.UserName,
	}
	if err := s.store.StoreSandbox(ctx, placeholder); err != nil {
		return e2b.CreateResult{}, err
	}

	podIP := "127.0.0.1"
	sandboxName := req.TemplateID
	sandboxKind := store.SandboxKind
	namespace := req.Namespace
	port := 8080
	nodeName := ""
	var policy *SandboxResult
	switch {
	case s.workloads != nil:
		result, err := s.workloads.Create(ctx, req)
		if err != nil {
			_ = s.store.DeleteSandboxBySessionID(context.WithoutCancel(ctx), req.SandboxID)
			if errors.Is(err, ErrTemplateNotFound) {
				return e2b.CreateResult{}, e2b.ErrTemplateMissing
			}
			return e2b.CreateResult{}, err
		}
		podIP = result.PodIP
		sandboxName = result.SandboxName
		sandboxKind = result.Kind
		if result.Namespace != "" {
			namespace = result.Namespace
		}
		if result.PodPort > 0 {
			port = result.PodPort
		}
		if result.MaxSessionDuration > 0 {
			ttl = result.MaxSessionDuration
		}
		nodeName = result.NodeName
		policy = result
	case s.k8s != nil:
		result, err := s.createDirect(ctx, req, ttl)
		if err != nil {
			_ = s.store.DeleteSandboxBySessionID(context.WithoutCancel(ctx), req.SandboxID)
			if errors.Is(err, ErrTemplateNotFound) {
				return e2b.CreateResult{}, e2b.ErrTemplateMissing
			}
			return e2b.CreateResult{}, err
		}
		podIP = result.PodIP
		sandboxName = result.SandboxName
		sandboxKind = result.Kind
		if result.Namespace != "" {
			namespace = result.Namespace
		}
		if result.PodPort > 0 {
			port = result.PodPort
		}
		policy = result
	}

	// The lifetime counts from the time the sandbox is running, not from the create.
	running := time.Now()
	if s.workloads == nil && s.k8s != nil {
		if err := s.k8s.SetShutdownTime(ctx, namespace, sandboxName, running.Add(ttl)); err != nil {
			_ = s.deleteSandboxAndSession(context.WithoutCancel(ctx), &store.SandboxInfo{
				Kind: sandboxKind, SessionID: req.SandboxID, SandboxName: sandboxName, Namespace: namespace,
			}, "e2b-create-failed")
			return e2b.CreateResult{}, err
		}
	}
	info := &store.SandboxInfo{
		Kind:         sandboxKind,
		SessionID:    req.SandboxID,
		SandboxName:  sandboxName,
		Namespace:    namespace,
		PodIP:        podIP,
		PodPort:      port,
		CreatedAt:    now,
		LastActivity: running,
		ExpiresAt:    running.Add(ttl),
		Status:       "running",
		UserID:       req.UserID,
		UserName:     req.UserName,
		EntryPoints:  map[string]string{"/": fmt.Sprintf("%s:%d", podIP, port)},
	}
	if policy != nil {
		info.RuntimePolicy = policy.RuntimePolicy
		info.PolicyMode = "enforce"
		info.AllowedEgressHosts = policy.AllowedEgressHosts
		info.AllowedInternalHosts = policy.AllowedInternalHosts
		info.PolicyVersion = 1
	}
	if err := s.store.UpdateSandbox(ctx, info); err != nil {
		_ = s.deleteSandboxAndSession(context.WithoutCancel(ctx), info, "e2b-create-failed")
		return e2b.CreateResult{}, err
	}
	cluster, preferred := "", ""
	if policy != nil {
		cluster = policy.Cluster
		preferred = policy.PreferredNodes
	}
	return e2b.CreateResult{
		SandboxName:    sandboxName,
		Namespace:      namespace,
		PodIP:          podIP,
		PodPort:        port,
		NodeName:       nodeName,
		Cluster:        cluster,
		PreferredNodes: preferred,
	}, nil
}

// RunsSidecars reports whether a sandbox pod runs the sidecars of its template:
// the direct backend runs them, a SaFE Workload does not.
func (s *Server) RunsSidecars() bool {
	return s.workloads == nil && s.k8s != nil
}

// checkTemplateVersion refuses the create req when it carries the UID of its
// template and ci has another UID or generation.
func checkTemplateVersion(ci *runtimev1alpha1.CodeInterpreter, req e2b.CreateRequest) error {
	if req.TemplateUID != "" && (ci.UID != req.TemplateUID || ci.Generation != req.TemplateGeneration) {
		return fmt.Errorf("%w: template %s changed after the create was admitted", e2b.ErrCreateRefused, req.TemplateID)
	}
	return nil
}

// safeOnlyField names the first field of req only the SaFE Workload backend
// serves, or returns "" when req has none.
func safeOnlyField(req e2b.CreateRequest) string {
	switch {
	case req.SandboxKey:
		return "a sandbox key"
	case req.Cluster != nil:
		return "topology"
	case req.SigningKeyPEM != "":
		return "a sealed template"
	case req.Privileged:
		return "a privileged sandbox"
	case len(req.Mounts) > 0:
		return "mounts"
	case req.DockerInPod:
		return "Docker in Pod"
	case req.Image != "":
		return "image"
	case req.CPU != "" || req.Memory != "" || req.EphemeralStorage != "" ||
		req.EphemeralStorageLimit != "" || req.GPUs != nil:
		return "resources"
	}
	return ""
}

// createDirect builds a Sandbox CR in the workspace namespace of req from the
// template in req.Namespace when no SaFE Workload client is configured. The
// session-id annotation is the E2B sandbox id. Priority and node labels are
// not applied.
func (s *Server) createDirect(ctx context.Context, req e2b.CreateRequest, ttl time.Duration) (*SandboxResult, error) {
	if field := safeOnlyField(req); field != "" {
		return nil, grant.Op(http.StatusBadRequest, "safe_backend_required", field+" needs the SaFE Workload backend")
	}
	if req.Workspace == "" {
		return nil, grant.Op(http.StatusBadRequest, "workspace_required", "the direct backend runs a sandbox in its workspace namespace")
	}
	switch s.cfg.Namespaces.Admit(req.Workspace) {
	case nsadmission.Admitted:
	case nsadmission.NotAdmitted:
		return nil, grant.Op(http.StatusForbidden, "namespace_not_admitted",
			fmt.Sprintf("namespace %q is not served by this deployment", req.Workspace))
	default:
		return nil, grant.Op(http.StatusServiceUnavailable, "namespace_admission_unavailable", "namespace admission is not ready, retry later")
	}
	overrides := &SandboxOverrides{
		Environment:        req.Env,
		Labels:             req.Labels,
		MaxSessionDuration: ttl.String(),
	}
	user := &UserIdentity{UserID: req.UserID, UserName: req.UserName}
	use := templateUse{
		accept:       func(ci *runtimev1alpha1.CodeInterpreter) error { return checkTemplateVersion(ci, req) },
		skipWarmPool: req.TemplateSized,
	}
	result, err := s.k8s.CreateSandboxIn(ctx, req.TemplateID, req.Namespace, req.Workspace, req.SandboxID, user, overrides, use)
	status := "success"
	if err != nil {
		status = "failed"
	}
	sandboxCreateTotal.WithLabelValues(req.TemplateID, status).Inc()
	return result, err
}

// Observe reads a sandbox Workload without creating one. Without the SaFE
// Workload client it reads the Sandbox CR: running once its pod has an
// address, missing when no Sandbox holds the session.
func (s *Server) Observe(ctx context.Context, sandboxID string) (e2b.CreateResult, string, error) {
	if s == nil {
		return e2b.CreateResult{}, e2b.WorkloadPending, nil
	}
	if s.workloads != nil {
		return s.workloads.Observe(ctx, sandboxID)
	}
	if s.k8s == nil {
		return e2b.CreateResult{}, e2b.WorkloadPending, nil
	}
	info, err := s.store.GetSandboxBySessionID(ctx, sandboxID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return e2b.CreateResult{}, e2b.WorkloadMissing, nil
	case err != nil || info.PodIP == "":
		return e2b.CreateResult{}, e2b.WorkloadPending, nil
	}
	return e2b.CreateResult{
		SandboxName: info.SandboxName,
		Namespace:   info.Namespace,
		PodIP:       info.PodIP,
		PodPort:     info.PodPort,
	}, e2b.WorkloadRunning, nil
}

// ConfirmPlaced confirms a sandbox that place just returned when Observe
// reported it missing. On the direct backend it reads the Sandbox from the API
// server by the placement namespace and name, so a warm-pool session
// annotation that is not in the cache yet does not fail the create; a read
// that fails is pending. With the SaFE Workload client it re-reads the
// Workload by name; a missing Workload stays missing.
func (s *Server) ConfirmPlaced(ctx context.Context, placed e2b.CreateResult) (e2b.CreateResult, string, error) {
	if s == nil {
		return e2b.CreateResult{}, e2b.WorkloadMissing, nil
	}
	name := placed.SandboxName
	if name == "" {
		return e2b.CreateResult{}, e2b.WorkloadMissing, nil
	}
	if s.workloads != nil {
		return s.workloads.Observe(ctx, name)
	}
	if s.k8s == nil || placed.Namespace == "" {
		return e2b.CreateResult{}, e2b.WorkloadMissing, nil
	}
	sb, err := s.k8s.getSandboxLive(ctx, placed.Namespace, name)
	switch {
	case apierrors.IsNotFound(err):
		return e2b.CreateResult{}, e2b.WorkloadMissing, nil
	case err != nil:
		return e2b.CreateResult{}, e2b.WorkloadPending, nil
	case sb.GetDeletionTimestamp() != nil:
		return e2b.CreateResult{}, e2b.WorkloadMissing, nil
	}
	port := placed.PodPort
	if port == 0 {
		port = 8080
	}
	return e2b.CreateResult{
		SandboxName: name,
		Namespace:   placed.Namespace,
		PodIP:       placed.PodIP,
		PodPort:     port,
		NodeName:    placed.NodeName,
		Cluster:     placed.Cluster,
	}, e2b.WorkloadRunning, nil
}

// Cluster reads the role pods of a running cluster sandbox.
func (s *Server) Cluster(ctx context.Context, sandboxID string) (*e2b.ClusterInfo, error) {
	if s == nil || s.workloads == nil {
		return nil, fmt.Errorf("safe workload client is not configured")
	}
	return s.workloads.Cluster(ctx, sandboxID)
}

// Adopt finishes a running sandbox whose create call no longer runs, such as
// after a control-plane restart. It stores the timeout on the Workload,
// counted from the start time of the Workload, and writes the running session record.
// Without the SaFE Workload client the Sandbox CR is the record and only its
// shutdown time is set.
func (s *Server) Adopt(ctx context.Context, sandboxID string, result e2b.CreateResult, timeout time.Duration) error {
	if s != nil && s.workloads == nil && s.k8s != nil {
		if timeout <= 0 {
			return nil
		}
		return s.k8s.SetShutdownTime(ctx, result.Namespace, result.SandboxName, time.Now().Add(timeout))
	}
	if s == nil || s.workloads == nil {
		return fmt.Errorf("safe workload client is not configured")
	}
	name := result.SandboxName
	if name == "" {
		name = sandboxID
	}
	now := time.Now()
	if timeout > 0 {
		if err := s.workloads.StartTimeout(ctx, name, timeout); err != nil {
			return err
		}
	}
	ttl := timeout
	if ttl <= 0 {
		ttl = s.cfg.DefaultTTL
	}
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}
	info, err := s.store.GetSandboxBySessionID(ctx, sandboxID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return err
	}
	if info == nil {
		info = &store.SandboxInfo{SessionID: sandboxID, CreatedAt: now}
	}
	port := result.PodPort
	if port == 0 {
		port = 8080
	}
	info.Kind = store.WorkloadKind
	info.SandboxName = name
	if result.Namespace != "" {
		info.Namespace = result.Namespace
	}
	info.PodIP = result.PodIP
	info.PodPort = port
	info.EntryPoints = map[string]string{"/": fmt.Sprintf("%s:%d", result.PodIP, port)}
	info.LastActivity = now
	info.ExpiresAt = now.Add(ttl)
	info.Status = "running"
	return s.store.StoreSandbox(ctx, info)
}

// Delete removes the sandbox session charged to a grant.
func (s *Server) Delete(ctx context.Context, sandboxID string) error {
	return s.ReclaimSession(ctx, sandboxID)
}

// MarkStopped records the stop reason on the Workload of an E2B sandbox.
func (s *Server) MarkStopped(ctx context.Context, sandboxID, reason string) error {
	if s.workloads == nil || !strings.HasPrefix(sandboxID, e2bSandboxPrefix) {
		return nil
	}
	if err := s.workloads.MarkStopReason(ctx, sandboxID, reason); err != nil {
		log.Warn("failed to record the workload stop reason", "workload", sandboxID, "error", err)
		return err
	}
	return nil
}

// CapDeadline shortens the timeout of the SaFE Workload of a sandbox so that it
// ends at until at the latest, and returns the deadline the Workload then has.
func (s *Server) CapDeadline(ctx context.Context, sandboxID string, until time.Time) (time.Time, error) {
	if s.workloads == nil {
		return time.Time{}, fmt.Errorf("safe workload client is not configured")
	}
	return s.workloads.CapDeadline(ctx, sandboxID, until)
}

// SetTimeout moves the session expiry to now plus timeout.
// The caller only reaches this after the grant accepts the new duration.
// A SaFE Workload stores that same lifetime as a duration from its start time.
// A Workload without a session record, such as one on a remote cluster, is
// updated by its sandbox id. A session that resolves to the Sandbox of a SaFE
// Workload updates the Workload, and the shutdown time of the Sandbox when it
// has one.
func (s *Server) SetTimeout(ctx context.Context, sandboxID string, timeout time.Duration) error {
	if timeout <= 0 {
		return fmt.Errorf("timeout must be > 0")
	}
	now := time.Now()
	info, err := s.store.GetSandboxBySessionID(ctx, sandboxID)
	if errors.Is(err, store.ErrNotFound) && s.workloads != nil {
		if err := s.workloads.AlignTimeout(ctx, sandboxID, timeout, now); err != nil {
			if apierrors.IsNotFound(err) {
				return store.ErrNotFound
			}
			return err
		}
		return nil
	}
	if err != nil {
		return err
	}
	switch {
	case info.Kind == store.WorkloadKind:
		if s.workloads == nil {
			return fmt.Errorf("safe workload client is not configured")
		}
		if err := s.workloads.AlignTimeout(ctx, info.SandboxName, timeout, now); err != nil {
			return err
		}
	case s.k8s != nil && (info.Kind == store.SandboxKind || info.Kind == store.SandboxClaimKind):
		if s.workloads != nil {
			switch err := s.workloads.AlignTimeout(ctx, sandboxID, timeout, now); {
			case err == nil:
				return s.k8s.MoveShutdownTime(ctx, info.Namespace, info.SandboxName, now.Add(timeout))
			case !apierrors.IsNotFound(err):
				return err
			}
		}
		if err := s.k8s.SetShutdownTime(ctx, info.Namespace, info.SandboxName, now.Add(timeout)); err != nil {
			return err
		}
	}
	info.ExpiresAt = now.Add(timeout)
	return s.store.UpdateSandbox(ctx, info)
}
