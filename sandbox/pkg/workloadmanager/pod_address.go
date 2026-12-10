// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package workloadmanager

import (
	"context"
	"fmt"
	"sort"
	"strings"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	ctrlclient "sigs.k8s.io/controller-runtime/pkg/client"

	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

// PodAddressFinder lists pods for a SaFE Workload in this cluster.
type PodAddressFinder struct {
	client ctrlclient.Client
}

// NewPodAddressFinder uses the controller client of the cluster this process runs in.
func NewPodAddressFinder(client ctrlclient.Client) *PodAddressFinder {
	return &PodAddressFinder{client: client}
}

// PodAddress returns the envd address of the Workload named sandboxID.
// The lookup stays in namespace. Several pods use the master pod. A single pod uses that pod.
func (f *PodAddressFinder) PodAddress(ctx context.Context, namespace, sandboxID string) (string, int, error) {
	if f == nil || f.client == nil || namespace == "" || sandboxID == "" {
		return "", 0, fmt.Errorf("pod address client is not configured")
	}
	var pods corev1.PodList
	err := f.client.List(ctx, &pods,
		ctrlclient.InNamespace(namespace),
		ctrlclient.MatchingLabels{safeWorkloadIDLabel: sandboxID},
	)
	if err != nil {
		return "", 0, err
	}
	pod := pickEnvDPod(pods.Items)
	if pod == nil {
		return "", 0, fmt.Errorf("no pod for workload %s", sandboxID)
	}
	return pod.Status.PodIP, envdPort, nil
}

// pickEnvDPod prefers the PyTorchJob master and otherwise the first pod with an IP.
func pickEnvDPod(pods []corev1.Pod) *corev1.Pod {
	var first *corev1.Pod
	for i := range pods {
		pod := &pods[i]
		if pod.DeletionTimestamp != nil || pod.Status.PodIP == "" {
			continue
		}
		if strings.HasSuffix(pod.Name, "-master-0") {
			return pod
		}
		if first == nil {
			first = pod
		}
	}
	return first
}

// PodReady reports whether the Pod namespace/name is running and ready with an
// IP and is not being deleted. A missing Pod is not ready.
func (f *PodAddressFinder) PodReady(ctx context.Context, namespace, name string) (bool, error) {
	if f == nil || f.client == nil {
		return false, fmt.Errorf("pod address client is not configured")
	}
	var pod corev1.Pod
	if err := f.client.Get(ctx, ctrlclient.ObjectKey{Namespace: namespace, Name: name}, &pod); err != nil {
		if apierrors.IsNotFound(err) {
			return false, nil
		}
		return false, err
	}
	if pod.Status.Phase != corev1.PodRunning || pod.DeletionTimestamp != nil || pod.Status.PodIP == "" {
		return false, nil
	}
	for _, c := range pod.Status.Conditions {
		if c.Type == corev1.PodReady {
			return c.Status == corev1.ConditionTrue, nil
		}
	}
	return false, nil
}

// SandboxPod is one envd Pod of a running sandbox in this cluster.
type SandboxPod struct {
	SessionID string
	Namespace string
	PodName   string
	PodIP     string
	Port      int
	UserID    string
}

// SandboxPods lists every envd Pod of the running sandbox Workloads in this
// cluster: running Pods in an admitted namespace whose Workload id label equals
// their session id annotation. A nil admit admits every namespace.
func (f *PodAddressFinder) SandboxPods(ctx context.Context, admit func(namespace string) bool) ([]SandboxPod, error) {
	if f == nil || f.client == nil {
		return nil, fmt.Errorf("pod address client is not configured")
	}
	var pods corev1.PodList
	if err := f.client.List(ctx, &pods, ctrlclient.HasLabels{safeWorkloadIDLabel}); err != nil {
		return nil, err
	}
	return sandboxPodsOf(pods.Items, admit), nil
}

// EnvDPods lists every envd Pod of the sandbox Workload sandboxID in namespace,
// the master Pod first.
func (f *PodAddressFinder) EnvDPods(ctx context.Context, namespace, sandboxID string) ([]SandboxPod, error) {
	if f == nil || f.client == nil || namespace == "" || sandboxID == "" {
		return nil, fmt.Errorf("pod address client is not configured")
	}
	var pods corev1.PodList
	if err := f.client.List(ctx, &pods,
		ctrlclient.InNamespace(namespace),
		ctrlclient.MatchingLabels{safeWorkloadIDLabel: sandboxID},
	); err != nil {
		return nil, err
	}
	return sandboxPodsOf(pods.Items, nil), nil
}

// sandboxPodsOf keeps the running Pods with an IP whose Workload id label
// equals their session id annotation, in admitted namespaces, ordered by
// session with each session's master Pod first.
func sandboxPodsOf(pods []corev1.Pod, admit func(namespace string) bool) []SandboxPod {
	var out []SandboxPod
	for _, pod := range pods {
		id := pod.Annotations[sessionIDAnnotationKey]
		if id == "" || id != pod.Labels[safeWorkloadIDLabel] || pod.Status.Phase != corev1.PodRunning ||
			pod.DeletionTimestamp != nil || pod.Status.PodIP == "" {
			continue
		}
		if admit != nil && !admit(pod.Namespace) {
			continue
		}
		user := pod.Labels[safeUserIDLabel]
		if user == "" {
			user = pod.Labels[grant.TemplateUserLabel]
		}
		out = append(out, SandboxPod{SessionID: id, Namespace: pod.Namespace, PodName: pod.Name, PodIP: pod.Status.PodIP, Port: envdPort, UserID: user})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].SessionID != out[j].SessionID {
			return out[i].SessionID < out[j].SessionID
		}
		mi, mj := strings.HasSuffix(out[i].PodName, "-master-0"), strings.HasSuffix(out[j].PodName, "-master-0")
		if mi != mj {
			return mi
		}
		return out[i].PodName < out[j].PodName
	})
	return out
}
