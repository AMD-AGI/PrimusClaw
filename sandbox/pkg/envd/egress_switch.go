// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package envd

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"

	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
	"sigs.k8s.io/agent-sandbox/pkg/policy"
)

const (
	egressOpRestrict = "restrict"
	egressOpOpen     = "open"
)

var errEgressUnsupported = errors.New("egress control is not available in this sandbox")

// egressCommander changes the sandbox egress rules.
type egressCommander interface {
	Restrict(hosts []string) error
	Open() error
}

// egressStatus is the egress state GET /egress reports.
type egressStatus struct {
	Supported bool   `json:"supported"`
	Mode      string `json:"mode"`
	Version   int64  `json:"version"`
}

// egressSwitch applies the egress policy carried by verified Router tokens.
type egressSwitch struct {
	mu      sync.Mutex
	rules   egressCommander
	mode    string
	version int64
}

// newEgressSwitch returns a switch in the default mode. A nil rules commander
// means the sandbox cannot restrict egress.
func newEgressSwitch(rules egressCommander) *egressSwitch {
	return &egressSwitch{rules: rules, mode: e2b.EgressDefault}
}

// apply moves to p when its version is newer than the applied one. On error
// the applied mode and version are unchanged.
func (w *egressSwitch) apply(p e2b.EgressPolicy) error {
	if p.Version <= 0 {
		return nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if p.Version <= w.version {
		return nil
	}
	switch p.Mode {
	case e2b.EgressLLMOnly:
		if w.rules == nil {
			return errEgressUnsupported
		}
		if err := w.rules.Restrict(p.Hosts); err != nil {
			return err
		}
	case e2b.EgressDefault:
		if w.rules != nil {
			if err := w.rules.Open(); err != nil {
				return err
			}
		}
	default:
		return fmt.Errorf("unknown egress mode %q", p.Mode)
	}
	w.mode, w.version = p.Mode, p.Version
	log.Info("egress: policy applied", "mode", p.Mode, "version", p.Version)
	return nil
}

// status reports the applied egress state.
func (w *egressSwitch) status() egressStatus {
	w.mu.Lock()
	defer w.mu.Unlock()
	return egressStatus{Supported: w.rules != nil, Mode: w.mode, Version: w.version}
}

// defaultEgressConfig is the engine configuration outside llm-only.
func defaultEgressConfig() *policy.PolicyConfig {
	return &policy.PolicyConfig{RuntimePolicy: "agent-default", Mode: "enforce"}
}

// egressMiddleware applies the egress policy of the verified token before the
// request is served, and refuses the request when it cannot be applied.
func (s *Server) egressMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.egress != nil {
			if p, ok := e2b.PolicyFrom(r.Context()); ok {
				token, _ := bearerToken(r)
				if err := s.egress.applyToken(p.Egress, token); err != nil {
					log.Warn("egress: policy not applied", "mode", p.Egress.Mode, "version", p.Egress.Version, "error", err)
					http.Error(w, `{"error":"egress policy could not be applied"}`, http.StatusServiceUnavailable)
					return
				}
			}
		}
		next.ServeHTTP(w, r)
	})
}

// handleEgress reports the applied egress state.
func (s *Server) handleEgress(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, `{"error":"method not allowed"}`, http.StatusMethodNotAllowed)
		return
	}
	st := egressStatus{Mode: e2b.EgressDefault}
	if s.egress != nil {
		var err error
		if st, err = s.egress.report(); err != nil {
			log.Warn("egress: state unavailable", "error", err)
			http.Error(w, `{"error":"egress state unavailable"}`, http.StatusServiceUnavailable)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(st)
}
