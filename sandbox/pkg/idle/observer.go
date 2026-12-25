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
	// EndReason and EndedAt are set once the sandbox has ended.
	EndReason string
	EndedAt   time.Time
}

// candidate is a sandbox the observer reported idle.
type candidate struct {
	userID, templateID string
	// since is when it became a candidate, and idleFor its idle time then.
	since      time.Time
	idleFor    time.Duration
	unreadable bool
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
	current  map[string]*candidate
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
	return &Observer{cfg: cfg, list: list, activity: activity, timeout: timeout, leader: leader, now: time.Now, started: time.Now(), streak: map[string]int{}, current: map[string]*candidate{}}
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
// returns their ids. It logs a sandbox when it becomes a candidate, when a
// candidate turns busy again, when a candidate cannot be read, and when a
// candidate ends, and one summary line per sweep.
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
		reports []e2b.SandboxActivity
		verdict Verdict
		err     error
	}
	var (
		mu       sync.Mutex
		results  []result
		optedOut int
		wg       sync.WaitGroup
		slots    = make(chan struct{}, readConcurrency)
	)
	byID := make(map[string]Sandbox, len(sandboxes))
	running, skippedManaged := 0, 0
	for _, sb := range sandboxes {
		if prev, ok := byID[sb.ID]; !ok || prev.State != runtimev1alpha1.SandboxRunning {
			byID[sb.ID] = sb
		}
		if sb.State != runtimev1alpha1.SandboxRunning || sb.RunningAt.IsZero() {
			continue
		}
		running++
		if managed(sb.Metadata) {
			skippedManaged++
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
				mu.Lock()
				optedOut++
				mu.Unlock()
				return
			case d != nil:
				r.timeout = *d
			}
			if r.err == nil {
				r.reports, r.err = o.activity(ctx, sb.ID)
				if r.err == nil {
					floor := sb.RunningAt
					if o.started.After(floor) {
						floor = o.started
					}
					r.verdict = judge(r.reports, floor, o.now(), r.timeout)
				}
			}
			mu.Lock()
			results = append(results, r)
			mu.Unlock()
		}(sb)
	}
	wg.Wait()

	now := o.now()
	o.mu.Lock()
	defer o.mu.Unlock()
	next := map[string]int{}
	judged := map[string]bool{}
	busy := map[string]int{}
	idleSeconds.Reset()
	var candidates []string
	failures, idle, added, resumed, ended := 0, 0, 0, 0, 0
	for _, r := range results {
		id := r.sb.ID
		judged[id] = true
		c := o.current[id]
		if r.err != nil {
			failures++
			if c != nil {
				next[id] = o.streak[id]
				candidates = append(candidates, id)
				if !c.unreadable {
					c.unreadable = true
					log.Info("idle candidate unreadable", "sandbox", id, "user", c.userID, "template", c.templateID,
						"candidateFor", now.Sub(c.since).Truncate(time.Second), "error", r.err)
				}
			}
			continue
		}
		idleSeconds.WithLabelValues(id, r.sb.UserID, r.sb.TemplateID).Set(r.verdict.IdleFor.Seconds())
		if !r.verdict.Idle {
			busy[r.verdict.Busy]++
			if c != nil {
				resumed++
				resumedTotal.WithLabelValues(r.verdict.Busy).Inc()
				log.Info("idle candidate resumed", "sandbox", id, "user", c.userID, "template", c.templateID,
					"reason", r.verdict.Busy, "candidateFor", now.Sub(c.since).Truncate(time.Second),
					"idleFor", r.verdict.IdleFor.Truncate(time.Second), "pods", podSignals(r.reports))
				delete(o.current, id)
			}
			continue
		}
		idle++
		n := o.streak[id] + 1
		next[id] = n
		if n < o.cfg.ConfirmSweeps {
			continue
		}
		candidates = append(candidates, id)
		if c != nil {
			c.unreadable = false
			continue
		}
		added++
		o.current[id] = &candidate{userID: r.sb.UserID, templateID: r.sb.TemplateID, since: now, idleFor: r.verdict.IdleFor}
		candidatesTotal.Inc()
		log.Info("idle reclaim candidate (observe only, not reclaimed)",
			"sandbox", id, "user", r.sb.UserID, "template", r.sb.TemplateID,
			"idleFor", r.verdict.IdleFor.Truncate(time.Second), "idleTimeout", r.timeout, "pods", podSignals(r.reports))
	}
	for id, c := range o.current {
		if judged[id] {
			continue
		}
		reason, endedAt := "gone", time.Time{}
		if sb, ok := byID[id]; ok {
			switch {
			case sb.State == runtimev1alpha1.SandboxRunning:
				reason = "not_judged"
			case sb.EndReason != "":
				reason, endedAt = sb.EndReason, sb.EndedAt
			default:
				reason, endedAt = sb.State, sb.EndedAt
			}
		}
		end, endedAtText := now, "unknown"
		if !endedAt.IsZero() {
			end, endedAtText = endedAt, endedAt.UTC().Format(time.RFC3339)
		}
		candidateFor := max(end.Sub(c.since), 0)
		ended++
		endedTotal.WithLabelValues(endReasonLabel(reason)).Inc()
		log.Info("idle candidate ended", "sandbox", id, "user", c.userID, "template", c.templateID,
			"reason", reason, "endedAt", endedAtText, "candidateFor", candidateFor.Truncate(time.Second),
			"idleFor", (c.idleFor + candidateFor).Truncate(time.Second))
		delete(o.current, id)
	}
	o.streak = next
	candidatesGauge.Set(float64(len(candidates)))
	readFailures.Set(float64(failures))
	log.Info("idle sweep", "running", running, "judged", len(results), "idle", idle, "candidates", len(candidates),
		"new", added, "resumed", resumed, "ended", ended, "readFailures", failures, "busy", countsString(busy),
		"skippedManaged", skippedManaged, "skippedOptedOut", optedOut)
	sort.Strings(candidates)
	return candidates
}

// endReasonCodes are the end reason codes kept as metric labels.
var endReasonCodes = map[string]bool{
	"killed": true, "missing": true, "reclaimed": true, "create_failed": true,
	"pending_timeout": true, "sandbox_create_failed": true, "sandbox_refused": true,
	"workload_finished": true, "expired": true, "gone": true, "not_judged": true,
}

// endReasonLabel returns the bounded metric label of an end reason: its code
// before the first colon when the code is known, otherwise "other".
func endReasonLabel(reason string) string {
	code, _, _ := strings.Cut(reason, ":")
	code = strings.TrimSpace(code)
	if endReasonCodes[code] {
		return code
	}
	return "other"
}

// podSignals formats each Pod's activity report as ages before its report time.
func podSignals(reports []e2b.SandboxActivity) string {
	parts := make([]string, 0, len(reports))
	for _, r := range reports {
		ago := func(at int64) string {
			if at <= 0 {
				return "never"
			}
			return (time.Duration(r.Now-at) * time.Second).String()
		}
		pod := r.Pod
		if pod == "" {
			pod = "-"
		}
		parts = append(parts, fmt.Sprintf("pod=%s envdUp=%s lastRequest=%s lastTmux=%s lastResource=%s inflight=%d userProcesses=%d tmuxPanes=%d tmuxBusy=%d processes=%d",
			pod, ago(r.StartedAt), ago(r.LastRequest), ago(r.LastTmuxActivity), ago(r.LastResourceActivity),
			r.InflightRequests, r.UserProcessCount, r.TmuxPanes, r.TmuxBusyPanes, r.ProcessCount))
	}
	return strings.Join(parts, "; ")
}

// countsString formats counts as sorted "key=n" pairs.
func countsString(counts map[string]int) string {
	keys := make([]string, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, fmt.Sprintf("%s=%d", k, counts[k]))
	}
	return strings.Join(parts, ",")
}

// reset forgets every streak and candidate and clears the exported series.
func (o *Observer) reset() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.streak = map[string]int{}
	o.current = map[string]*candidate{}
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
	resumedTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "sandbox_idle_candidates_resumed_total",
		Help: "Idle reclaim candidates that turned busy again, by the signal that made them busy.",
	}, []string{"reason"})
	endedTotal = prometheus.NewCounterVec(prometheus.CounterOpts{
		Name: "sandbox_idle_candidates_ended_total",
		Help: "Idle reclaim candidates that stopped running, by end reason.",
	}, []string{"reason"})
	readFailures = prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "sandbox_idle_read_failures",
		Help: "Running sandboxes whose activity could not be read in the last idle sweep.",
	})
)

func init() {
	prometheus.MustRegister(idleSeconds, candidatesGauge, candidatesTotal, resumedTotal, endedTotal, readFailures)
}
