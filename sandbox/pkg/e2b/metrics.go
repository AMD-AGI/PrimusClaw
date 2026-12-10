// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"context"
	"errors"
	"net/http"

	"sigs.k8s.io/agent-sandbox/pkg/grant"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

// SandboxMetric is one resource sample of a sandbox in the E2B metrics shape.
// GPUs extends the E2B shape with the sandbox's GPUs.
type SandboxMetric struct {
	Timestamp     string      `json:"timestamp"`
	TimestampUnix int64       `json:"timestampUnix"`
	CPUCount      int         `json:"cpuCount"`
	CPUUsedPct    float64     `json:"cpuUsedPct"`
	MemUsed       int64       `json:"memUsed"`
	MemTotal      int64       `json:"memTotal"`
	DiskUsed      int64       `json:"diskUsed"`
	DiskTotal     int64       `json:"diskTotal"`
	GPUs          []GPUMetric `json:"gpus,omitempty"`
}

// GPUMetric is the usage of one GPU of a sandbox.
type GPUMetric struct {
	Index     int     `json:"index"`
	BusyPct   float64 `json:"busyPct"`
	VRAMUsed  int64   `json:"vramUsed"`
	VRAMTotal int64   `json:"vramTotal"`
}

// ErrMetricsUnavailable reports a sandbox whose metrics could not be read.
var ErrMetricsUnavailable = errors.New("sandbox metrics could not be read")

// MetricsReader reads the resource samples of a running sandbox within
// [start, end] in Unix seconds; a zero bound is open.
type MetricsReader interface {
	SandboxMetrics(ctx context.Context, sandboxID string, start, end int64) ([]SandboxMetric, error)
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
