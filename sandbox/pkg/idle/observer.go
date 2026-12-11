// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

// Package idle finds running sandboxes that have been idle for their
// template's idle duration. A sandbox counts as idle only when every signal
// of every one of its envd Pods agrees; any doubt counts as busy.
package idle

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/e2b"
	log "sigs.k8s.io/agent-sandbox/pkg/logx"
)

// Mode selects what the observer does with an idle sandbox.
type Mode string

const (
	// ModeOff runs no observer.
	ModeOff Mode = "off"
	// ModeObserve logs and counts idle sandboxes and reclaims none.
	ModeObserve Mode = "observe"
)

// ParseMode parses a mode name. Empty is ModeObserve.
func ParseMode(v string) (Mode, error) {
	switch Mode(strings.ToLower(strings.TrimSpace(v))) {
	case "", ModeObserve:
		return ModeObserve, nil
	case ModeOff:
		return ModeOff, nil
	}
	return "", fmt.Errorf("unknown idle reclaim mode %q (want off or observe)", v)
}

const (
	// DefaultInterval is the time between two sweeps.
	DefaultInterval = time.Minute
	// DefaultIdleTimeout is the idle duration of a template that sets none.
	DefaultIdleTimeout = 30 * time.Minute
	// DefaultConfirmSweeps is the number of consecutive idle sweeps that make a candidate.
	DefaultConfirmSweeps = 3
	// readConcurrency is the number of sandboxes read at once.
	readConcurrency = 8
)

// managedPrefixes are metadata key prefixes of sandboxes whose idle
// lifetime another component manages.
var managedPrefixes = []string{"primus-claw/"}

// Sandbox is one recorded sandbox the observer may judge.
type Sandbox struct {
	ID         string
	UserID     string
	Namespace  string
	TemplateID string
	State      string
	RunningAt  time.Time
	Metadata   map[string]string
}

// Lister lists the recorded sandboxes.
type Lister func(ctx context.Context) ([]Sandbox, error)

// ActivityReader reads the activity report of every envd Pod of a sandbox.
type ActivityReader func(ctx context.Context, sandboxID string) ([]e2b.SandboxActivity, error)

// TimeoutLookup returns a template's idle duration; nil means unset and zero
// turns idle reclaim off for the template.
type TimeoutLookup func(ctx context.Context, namespace, templateID string) (*time.Duration, error)

// Config tunes the observer. Zero fields take the defaults.
type Config struct {
	Interval      time.Duration
	IdleTimeout   time.Duration
	ConfirmSweeps int
}

// Observer sweeps the running sandboxes and reports the idle ones.
type Observer struct {
	cfg      Config
	list     Lister
	activity ActivityReader
	timeout  TimeoutLookup
	leader   func() bool
	now      func() time.Time
	started  time.Time
	mu       sync.Mutex
	streak   map[string]int
}

// New returns an observer. leader reports whether this replica may sweep.
func New(cfg Config, list Lister, activity ActivityReader, timeout TimeoutLookup, leader func() bool) *Observer {
	if cfg.Interval <= 0 {
		cfg.Interval = DefaultInterval
	}
	if cfg.IdleTimeout <= 0 {
		cfg.IdleTimeout = DefaultIdleTimeout
	}
	if cfg.ConfirmSweeps <= 0 {
		cfg.ConfirmSweeps = DefaultConfirmSweeps
	}
	return &Observer{cfg: cfg, list: list, activity: activity, timeout: timeout, leader: leader, now: time.Now, started: time.Now(), streak: map[string]int{}}
}

// Run sweeps every interval until ctx is done.
func (o *Observer) Run(ctx context.Context) {
	log.Info("idle observer started", "mode", ModeObserve, "interval", o.cfg.Interval, "idleTimeout", o.cfg.IdleTimeout, "confirmSweeps", o.cfg.ConfirmSweeps)
	t := time.NewTicker(o.cfg.Interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			o.Sweep(ctx)
		}
	}
}

// Verdict is the judgement of one sandbox.
type Verdict struct {
	Idle    bool
	IdleFor time.Duration
	// Busy names the first signal that kept the sandbox busy, empty when idle.
	Busy string
}

// judge decides whether the reports of a sandbox's Pods show it idle for at
// least timeout. Idle time is measured on each Pod's clock from its latest
// activity and is capped by the time since floor on the observer's clock.
func judge(reports []e2b.SandboxActivity, floor, now time.Time, timeout time.Duration) Verdict {
	if len(reports) == 0 {
		return Verdict{Busy: "no_report"}
	}
	idleFor := now.Sub(floor)
	for _, r := range reports {
		switch {
		case r.InflightRequests > 0:
			return Verdict{Busy: "inflight_requests"}
		case r.TrackingLost:
			return Verdict{Busy: "tracking_lost"}
		case r.UserProcessCount > 0:
			return Verdict{Busy: "user_processes"}
		case r.TmuxUnknown:
			return Verdict{Busy: "tmux_unknown"}
		case r.TmuxBusyPanes > 0:
			return Verdict{Busy: "tmux_busy"}
		case r.Now <= 0 || r.StartedAt <= 0:
			return Verdict{Busy: "no_clock"}
		}
		last := max(r.StartedAt, r.LastRequest, r.LastTmuxActivity, r.LastResourceActivity)
		idleFor = min(idleFor, time.Duration(r.Now-last)*time.Second)
	}
	if idleFor < timeout {
		return Verdict{IdleFor: max(idleFor, 0), Busy: "recent_activity"}
	}
	return Verdict{Idle: true, IdleFor: idleFor}
}

// managed reports whether another component manages the sandbox's idle lifetime.
func managed(metadata map[string]string) bool {
	for k := range metadata {
		for _, p := range managedPrefixes {
			if strings.HasPrefix(k, p) {
				return true
			}
		}
	}
	return false
}

// Sweep judges every running sandbox once, reports the candidates and
// returns their ids.
func (o *Observer) Sweep(ctx context.Context) []string {
	if o.leader != nil && !o.leader() {
		o.reset()
		return nil
	}
	sandboxes, err := o.list(ctx)
	if err != nil {
		log.Warn("idle observer: listing sandboxes failed", "error", err)
		return nil
	}
	type result struct {
		sb      Sandbox
		timeout time.Duration
		verdict Verdict
		err     error
	}
	var (
		mu      sync.Mutex
		results []result
		wg      sync.WaitGroup
		slots   = make(chan struct{}, readConcurrency)
	)
	for _, sb := range sandboxes {
		if sb.State != runtimev1alpha1.SandboxRunning || sb.RunningAt.IsZero() || managed(sb.Metadata) {
			continue
		}
		wg.Add(1)
		slots <- struct{}{}
		go func(sb Sandbox) {
			defer func() { <-slots; wg.Done() }()
			r := result{sb: sb, timeout: o.cfg.IdleTimeout}
			d, err := o.timeout(ctx, sb.Namespace, sb.TemplateID)
			switch {
			case err != nil:
				r.err = fmt.Errorf("template idle timeout: %w", err)
			case d != nil && *d == 0:
				return
			case d != nil:
				r.timeout = *d
			}
			if r.err == nil {
				reports, err := o.activity(ctx, sb.ID)
				if err != nil {
					r.err = err
				} else {
					now := o.now()
					floor := sb.RunningAt
					if o.started.After(floor) {
						floor = o.started
					}
					r.verdict = judge(reports, floor, now, r.timeout)
				}
			}
			mu.Lock()
			results = append(results, r)
			mu.Unlock()
		}(sb)
	}
	wg.Wait()

	o.mu.Lock()
	defer o.mu.Unlock()
	next := map[string]int{}
	idleSeconds.Reset()
	var candidates []string
	failures := 0
	for _, r := range results {
		if r.err != nil {
			failures++
			log.Debug("idle observer: sandbox counted busy", "sandbox", r.sb.ID, "error", r.err)
			continue
		}
		idleSeconds.WithLabelValues(r.sb.ID, r.sb.UserID, r.sb.TemplateID).Set(r.verdict.IdleFor.Seconds())
		if !r.verdict.Idle {
			continue
		}
		n := o.streak[r.sb.ID] + 1
		next[r.sb.ID] = n
		if n < o.cfg.ConfirmSweeps {
			continue
		}
		candidates = append(candidates, r.sb.ID)
		if n == o.cfg.ConfirmSweeps {
			candidatesTotal.Inc()
			log.Info("idle reclaim candidate (observe only, not reclaimed)",
				"sandbox", r.sb.ID, "user", r.sb.UserID, "template", r.sb.TemplateID,
				"idleFor", r.verdict.IdleFor.Truncate(time.Second), "idleTimeout", r.timeout)
		}
	}
	o.streak = next
	candidatesGauge.Set(float64(len(candidates)))
	readFailures.Set(float64(failures))
	sort.Strings(candidates)
	return candidates
}

// reset forgets every streak and clears the exported series.
func (o *Observer) reset() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.streak = map[string]int{}
	idleSeconds.Reset()
	candidatesGauge.Set(0)
	readFailures.Set(0)
}

var (
	idleSeconds = prometheus.NewGaugeVec(prometheus.GaugeOpts{
		Name: "sandbox_idle_seconds",
		Help: "Seconds since the last activity of a running sandbox, as of the last idle sweep.",
	}, []string{"sandbox_id", "user_id", "template"})
	candidatesGauge = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "sandbox_idle_candidates",
		Help: "Running sandboxes idle for their idle timeout in the last idle sweep.",
	})
	candidatesTotal = prometheus.NewCounter(prometheus.CounterOpts{
		Name: "sandbox_idle_candidates_total",
		Help: "Sandboxes that became idle reclaim candidates.",
	})
	readFailures = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "sandbox_idle_read_failures",
		Help: "Running sandboxes whose activity could not be read in the last idle sweep.",
	})
)

func init() {
	prometheus.MustRegister(idleSeconds, candidatesGauge, candidatesTotal, readFailures)
}
