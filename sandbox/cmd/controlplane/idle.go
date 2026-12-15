// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package main

import (
	"context"
	"os"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/idle"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

// newIdleObserver builds the idle observer from SANDBOX_IDLE_RECLAIM and
// SANDBOX_IDLE_TIMEOUT. It returns nil when the mode is off or invalid.
func newIdleObserver(grants *grant.Service, activity idle.ActivityReader, c ctrlclient.Reader, leader func() bool) *idle.Observer {
	mode, err := idle.ParseMode(os.Getenv("SANDBOX_IDLE_RECLAIM"))
	if err != nil {
		log.Error("idle observer disabled", "error", err)
		return nil
	}
	if mode == idle.ModeOff {
		return nil
	}
	var cfg idle.Config
	if v := os.Getenv("SANDBOX_IDLE_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			cfg.IdleTimeout = d
		} else {
			log.Warn("SANDBOX_IDLE_TIMEOUT is not a positive duration; using the default", "value", v)
		}
	}
	return idle.New(cfg, grantSandboxes(grants), activity, templateIdleTimeout(c), leader)
}

// grantSandboxes lists the sandboxes recorded on every grant.
func grantSandboxes(grants *grant.Service) idle.Lister {
	return func(ctx context.Context) ([]idle.Sandbox, error) {
		owned, err := grants.ListAllSandboxes(ctx)
		if err != nil {
			return nil, err
		}
		out := make([]idle.Sandbox, 0, len(owned))
		for _, sb := range owned {
			out = append(out, idle.Sandbox{
				ID:         sb.Ref.ID,
				UserID:     sb.UserID,
				Namespace:  sb.Ref.Namespace,
				TemplateID: sb.Ref.TemplateID,
				State:      sb.Ref.State,
				RunningAt:  sb.Ref.RunningAt.Time,
				Metadata:   sb.Ref.Metadata,
				EndReason:  sb.Ref.EndReason,
				EndedAt:    sb.Ref.EndedAt.Time,
			})
		}
		return out, nil
	}
}

// templateIdleTimeout reads spec.sessionTimeout of the template's
// CodeInterpreter. A missing template has no idle duration set.
func templateIdleTimeout(c ctrlclient.Reader) idle.TimeoutLookup {
	return func(ctx context.Context, namespace, templateID string) (*time.Duration, error) {
		if templateID == "" {
			return nil, nil
		}
		ci := &runtimev1alpha1.CodeInterpreter{}
		if err := c.Get(ctx, types.NamespacedName{Namespace: namespace, Name: templateID}, ci); err != nil {
			if apierrors.IsNotFound(err) {
				return nil, nil
			}
			return nil, err
		}
		if ci.Spec.SessionTimeout == nil {
			return nil, nil
		}
		d := ci.Spec.SessionTimeout.Duration
		return &d, nil
	}
}
