// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"sync"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	"sigs.k8s.io/agent-sandbox/pkg/store"
)

const envdActivityPath = "/api/activity"

// ErrActivityUnavailable reports a sandbox whose activity could not be read
// from every one of its envd Pods.
var ErrActivityUnavailable = errors.New("sandbox activity could not be read")

// SandboxActivity reads the activity report of every envd Pod of a sandbox,
// in this cluster or through the data-plane hop. It fails when any Pod cannot
// be read or has no activity endpoint.
func (s *Server) SandboxActivity(ctx context.Context, sandboxID string) ([]e2b.SandboxActivity, error) {
	var cluster, namespace string
	if s.locator != nil {
		c, ns, _, err := s.locator(ctx, sandboxID)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return nil, err
		}
		cluster, namespace = c, ns
	}
	ctx, cancel := context.WithTimeout(ctx, metricsQueryTimeout)
	defer cancel()
	if _, remote := s.forwardTarget(cluster); !remote {
		return s.localActivity(ctx, namespace, sandboxID)
	}
	resp, err := s.envdGet(ctx, sandboxID, cluster, namespace, metricsReadPolicy, envdActivityPath, "")
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrActivityUnavailable, err)
	}
	defer resp.Body.Close()
	var reports []e2b.SandboxActivity
	if err := decodeEnvdActivity(resp, &reports); err != nil {
		return nil, err
	}
	if len(reports) == 0 {
		return nil, fmt.Errorf("%w: no envd Pod reported", ErrActivityUnavailable)
	}
	return reports, nil
}

// localActivity reads GET /api/activity from every envd Pod of a sandbox in
// this cluster. It fails when any Pod cannot be read.
func (s *Server) localActivity(ctx context.Context, namespace, sandboxID string) ([]e2b.SandboxActivity, error) {
	if s.jwt == nil {
		return nil, fmt.Errorf("%w: sandbox authentication unavailable", ErrActivityUnavailable)
	}
	pods, err := s.metricsPods(ctx, namespace, sandboxID)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrActivityUnavailable, err)
	}
	token, err := s.jwt.GenerateScopedToken(sandboxID, metricsReadPolicy)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrActivityUnavailable, err)
	}
	reports := make([]e2b.SandboxActivity, len(pods))
	errs := make([]error, len(pods))
	var wg sync.WaitGroup
	slots := make(chan struct{}, usageFetchConcurrency)
	for i, pod := range pods {
		wg.Add(1)
		slots <- struct{}{}
		go func(i int, pod EnvDPod) {
			defer func() { <-slots; wg.Done() }()
			target := "http://" + net.JoinHostPort(pod.IP, strconv.Itoa(pod.Port)) + envdActivityPath
			ctx, cancel := context.WithTimeout(ctx, usageFetchTimeout)
			defer cancel()
			resp, err := envdDo(ctx, target, token, sandboxID)
			if err != nil {
				errs[i] = fmt.Errorf("%w: pod %s: %v", ErrActivityUnavailable, pod.Name, err)
				return
			}
			defer resp.Body.Close()
			if err := decodeEnvdActivity(resp, &reports[i]); err != nil {
				errs[i] = fmt.Errorf("pod %s: %w", pod.Name, err)
				return
			}
			reports[i].Pod = pod.Name
		}(i, pod)
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	return reports, nil
}

// decodeEnvdActivity decodes an envd activity answer into out. Any status but
// 200 fails, an envd without the endpoint included.
func decodeEnvdActivity(resp *http.Response, out any) error {
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%w: envd answered %d", ErrActivityUnavailable, resp.StatusCode)
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return fmt.Errorf("%w: %v", ErrActivityUnavailable, err)
	}
	return nil
}
