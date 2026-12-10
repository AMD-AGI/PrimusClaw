// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

const (
	// maxMetricsSandboxes is the most sandbox ids one batch metrics call names.
	maxMetricsSandboxes = 100
	// batchMetricsConcurrency is the number of sandboxes one batch call reads at once.
	batchMetricsConcurrency = 10
)

// batchMetricsTimeout bounds one batch metrics call.
var batchMetricsTimeout = 15 * time.Second

// SandboxMetric is one resource sample of a sandbox in the E2B metrics shape.
// GPUs extends the E2B shape with the sandbox's GPUs. PodCount and
// PodsReported extend it for a multi-node sandbox: the number of its envd Pods
// and the number whose samples the sample adds up.
type SandboxMetric struct {
	Timestamp     string      `json:"timestamp"`
	TimestampUnix int64       `json:"timestampUnix"`
	CPUCount      int         `json:"cpuCount"`
	CPUUsedPct    float64     `json:"cpuUsedPct"`
	MemUsed       int64       `json:"memUsed"`
	MemTotal      int64       `json:"memTotal"`
	MemCache      int64       `json:"memCache"`
	DiskUsed      int64       `json:"diskUsed"`
	DiskTotal     int64       `json:"diskTotal"`
	GPUs          []GPUMetric `json:"gpus,omitempty"`
	PodCount      int         `json:"podCount,omitempty"`
	PodsReported  int         `json:"podsReported,omitempty"`
}

// GPUMetric is the usage of one GPU of a sandbox.
type GPUMetric struct {
	Index     int     `json:"index"`
	BusyPct   float64 `json:"busyPct"`
	VRAMUsed  int64   `json:"vramUsed"`
	VRAMTotal int64   `json:"vramTotal"`
	// Pod names the Pod of a multi-node sandbox that holds the GPU.
	Pod string `json:"pod,omitempty"`
}

// ErrMetricsUnavailable reports a sandbox whose metrics could not be read.
var ErrMetricsUnavailable = errors.New("sandbox metrics could not be read")

// MetricsReader reads the resource samples of a running sandbox within
// [start, end] in Unix seconds, where a zero bound is open, and its newest
// sample, where ok is false when the sandbox has none.
type MetricsReader interface {
	SandboxMetrics(ctx context.Context, sandboxID string, start, end int64) ([]SandboxMetric, error)
	LatestSandboxMetric(ctx context.Context, sandboxID string) (point SandboxMetric, ok bool, err error)
}

// Metrics returns the resource samples of a sandbox the key may read. Without
// a reader the series is empty.
func (s *Service) Metrics(ctx context.Context, apiKey, sandboxID string, start, end int64) ([]SandboxMetric, error) {
	if _, err := s.Get(ctx, apiKey, sandboxID); err != nil {
		return nil, err
	}
	if s.metrics == nil {
		return []SandboxMetric{}, nil
	}
	points, err := s.metrics.SandboxMetrics(ctx, sandboxID, start, end)
	if err != nil {
		log.Warn("sandbox metrics read failed", "sandboxId", sandboxID, "error", err)
		return nil, grant.Op(http.StatusServiceUnavailable, "metrics_unavailable", "sandbox metrics could not be read")
	}
	if points == nil {
		points = []SandboxMetric{}
	}
	return points, nil
}

// BatchMetrics returns the newest resource sample of each named running
// sandbox the key may read, by sandbox id. A sandbox the key cannot read, that
// is not running, or whose sample cannot be read within batchMetricsTimeout
// is left out.
func (s *Service) BatchMetrics(ctx context.Context, apiKey string, sandboxIDs []string) (map[string]SandboxMetric, error) {
	who, err := s.lookup(ctx, apiKey, false)
	if err != nil {
		return nil, err
	}
	out := map[string]SandboxMetric{}
	if s.metrics == nil {
		return out, nil
	}
	ctx, cancel := context.WithTimeout(ctx, batchMetricsTimeout)
	defer cancel()
	var (
		mu    sync.Mutex
		wg    sync.WaitGroup
		slots = make(chan struct{}, batchMetricsConcurrency)
	)
	for _, id := range sandboxIDs {
		if _, ref, err := s.target(ctx, who, id); err != nil || ref.State != runtimev1alpha1.SandboxRunning {
			continue
		}
		wg.Add(1)
		slots <- struct{}{}
		go func(id string) {
			defer func() { <-slots; wg.Done() }()
			point, ok, err := s.metrics.LatestSandboxMetric(ctx, id)
			if err != nil {
				log.Warn("sandbox metrics read failed", "sandboxId", id, "error", err)
				return
			}
			if ok {
				mu.Lock()
				out[id] = point
				mu.Unlock()
			}
		}(id)
	}
	wg.Wait()
	return out, nil
}

// parseSandboxIDs parses a comma-separated sandbox_ids query: at least one and
// at most maxMetricsSandboxes ids, none empty or repeated.
func parseSandboxIDs(raw string) ([]string, error) {
	if raw == "" {
		return nil, grant.Op(http.StatusBadRequest, "invalid_query", "sandbox_ids is required")
	}
	ids := strings.Split(raw, ",")
	if len(ids) > maxMetricsSandboxes {
		return nil, grant.Op(http.StatusBadRequest, "invalid_query", "sandbox_ids names more than 100 sandboxes")
	}
	seen := make(map[string]bool, len(ids))
	for i, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return nil, grant.Op(http.StatusBadRequest, "invalid_query", "sandbox_ids must name distinct, non-empty ids")
		}
		seen[id] = true
		ids[i] = id
	}
	return ids, nil
}
