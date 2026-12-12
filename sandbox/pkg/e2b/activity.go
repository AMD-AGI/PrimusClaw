// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

// SandboxActivity is the activity report of one envd Pod. Times are Unix
// seconds on the Pod's clock; zero means never.
type SandboxActivity struct {
	// Now is the time the report was made.
	Now int64 `json:"now"`
	// StartedAt is the time this envd process started.
	StartedAt int64 `json:"startedAt"`
	// LastRequest is the time the last API request, other than an activity,
	// metrics, jobs or egress read, started or ended.
	LastRequest int64 `json:"lastRequest,omitempty"`
	// InflightRequests is the number of such requests still being served.
	InflightRequests int `json:"inflightRequests"`
	// UserProcessCount is the number of live user processes envd tracks.
	UserProcessCount int `json:"userProcessCount"`
	// TrackingLost reports that envd lost track of some user processes.
	TrackingLost bool `json:"trackingLost"`
	// TmuxPanes is the number of panes on envd's tmux server.
	TmuxPanes int `json:"tmuxPanes"`
	// TmuxBusyPanes is the number of those panes running something other than a shell.
	TmuxBusyPanes int `json:"tmuxBusyPanes"`
	// TmuxUnknown reports that the tmux server could not be inspected.
	TmuxUnknown bool `json:"tmuxUnknown,omitempty"`
	// LastTmuxActivity is the time of the last output on envd's tmux server.
	LastTmuxActivity int64 `json:"lastTmuxActivity,omitempty"`
	// LastResourceActivity is the time of the last resource sample whose CPU,
	// GPU or network use was above the activity thresholds.
	LastResourceActivity int64 `json:"lastResourceActivity,omitempty"`
	// ProcessCount is the number of processes in the container other than envd.
	ProcessCount int `json:"processCount"`
	// InstanceID identifies the envd process.
	InstanceID string `json:"instanceId"`
	// Pod names the Pod of a multi-node sandbox the report came from.
	Pod string `json:"pod,omitempty"`
}
