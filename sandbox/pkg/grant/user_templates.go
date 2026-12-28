// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package grant

import (
	"context"
	"net/http"
	"strconv"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/sandboxlayer"
)

// Labels on a CodeInterpreter that a user created through the template API.
const (
	// TemplateWorkspaceLabel names the SaFE workspace a user template runs in.
	TemplateWorkspaceLabel = "runtime.agent-sandbox.io/workspace"
	// TemplateUserLabel is the user id of the template creator.
	TemplateUserLabel = "runtime.agent-sandbox.io/user.id"
	// TemplatePublicLabel is "true" on a template every user may use.
	TemplatePublicLabel = "runtime.agent-sandbox.io/public"
	// ReservedTemplatePrefix starts the names of owner policy templates.
	ReservedTemplatePrefix = "e2b-"
)

// UserTemplate is a workspace template created through the template API.
type UserTemplate struct {
	Name string
	// UID and Generation are those of the CodeInterpreter that was read.
	UID        types.UID
	Generation int64
	Workspace  string
	UserID     string
	Public     bool
	GPUs       int32
	// StorageOff reports a template that sets workspaceStorage off.
	StorageOff bool
	// HostPaths reports a template with a hostPath volume.
	HostPaths bool
	// EgressControl reports a template whose sandboxes can restrict their egress.
	EgressControl bool
	// MountPaths are the paths the template mounts into the sandbox: its
	// volume mounts and its layers.
	MountPaths []string
	// Overrides is the image and resources a create may replace; nil allows none.
	Overrides *TemplateOverrides
	// Missing is what no create can run without: the image, or a cpu or memory that the
	// template leaves out and its overrides do not let a create set. Empty when it has all.
	Missing string
}

// missingOf returns the Missing of a user template with spec.
func missingOf(spec runtimev1alpha1.CodeInterpreterSpec) string {
	if spec.Template == nil || spec.Template.FromImage == "" {
		return "image"
	}
	for _, name := range []corev1.ResourceName{corev1.ResourceCPU, corev1.ResourceMemory} {
		_, given := spec.Template.Resources.Limits[name]
		if !given {
			_, given = spec.Template.Resources.Requests[name]
		}
		if !given && spec.Overrides != nil && spec.Overrides.Resources != nil {
			_, given = spec.Overrides.Resources.Max[name]
		}
		if !given {
			return string(name)
		}
	}
	return ""
}

// TemplateMountPaths returns the paths tmpl mounts into the sandbox: its volume mounts and its layers.
func TemplateMountPaths(tmpl *runtimev1alpha1.CodeInterpreterSandboxTemplate) []string {
	out := sandboxlayer.TemplateMounts(tmpl)
	if tmpl != nil {
		for _, layer := range tmpl.Layers {
			out = append(out, layer.Mount)
		}
	}
	return out
}

// TemplateNotFound is the 404 error for a template id that names no usable template.
func TemplateNotFound(name string) error {
	return opErr(http.StatusNotFound, "template_not_found", "template "+strconv.Quote(name)+" not found")
}

// TemplateSize is the cpu, memory and ephemeral-storage of the containers of a
// template: the limit of each, else the request. A resource a container does not
// set, or sets to zero, is left out.
type TemplateSize struct {
	// UID and Generation are those of the CodeInterpreter that was read.
	UID        types.UID
	Generation int64
	// Sandbox is the size of the sandbox container.
	Sandbox corev1.ResourceList
	// Sidecars are the sizes of the sidecars, each on its own.
	Sidecars []SidecarSize
}

// SidecarSize is the size of the sidecar Name of a template.
type SidecarSize struct {
	Name string
	Size corev1.ResourceList
}

// TemplateSize returns the size of the template name. A missing template is 404.
func (s *Service) TemplateSize(ctx context.Context, name string) (TemplateSize, error) {
	ci := &runtimev1alpha1.CodeInterpreter{}
	err := s.reader.Get(ctx, types.NamespacedName{Namespace: s.namespace, Name: name}, ci)
	if apierrors.IsNotFound(err) {
		return TemplateSize{}, TemplateNotFound(name)
	}
	if err != nil {
		return TemplateSize{}, opWrap(http.StatusServiceUnavailable, "template_unavailable", "template is temporarily unreadable", err)
	}
	out := TemplateSize{UID: ci.UID, Generation: ci.Generation, Sandbox: corev1.ResourceList{}}
	if ci.Spec.Template == nil {
		return out, nil
	}
	out.Sandbox = containerSize(ci.Spec.Template.Resources)
	for _, sidecar := range ci.Spec.Template.Sidecars {
		out.Sidecars = append(out.Sidecars, SidecarSize{Name: sidecar.Name, Size: containerSize(sidecar.Resources)})
	}
	return out, nil
}

// containerSize returns the limit, else the request, of each of sizedResources res sets.
// A quantity that is not positive bounds nothing and counts as not set.
func containerSize(res corev1.ResourceRequirements) corev1.ResourceList {
	size := corev1.ResourceList{}
	for _, list := range []corev1.ResourceList{res.Requests, res.Limits} {
		for _, name := range sizedResources {
			if q, ok := list[name]; ok && q.Sign() > 0 {
				size[name] = q.DeepCopy()
			}
		}
	}
	return size
}

// AddResources adds each quantity of more to total.
func AddResources(total, more corev1.ResourceList) {
	for name, q := range more {
		sum := total[name].DeepCopy()
		sum.Add(q)
		total[name] = sum
	}
}

// UserTemplate reads the user template name from the grant namespace. A missing
// template, one without a workspace label, and one a grant owns are 404. The
// result carries a copy of the overrides of the template spec.
func (s *Service) UserTemplate(ctx context.Context, name string) (UserTemplate, error) {
	ci := &runtimev1alpha1.CodeInterpreter{}
	err := s.reader.Get(ctx, types.NamespacedName{Namespace: s.namespace, Name: name}, ci)
	if apierrors.IsNotFound(err) {
		return UserTemplate{}, TemplateNotFound(name)
	}
	if err != nil {
		return UserTemplate{}, opWrap(http.StatusServiceUnavailable, "template_unavailable", "template is temporarily unreadable", err)
	}
	workspace := ci.Labels[TemplateWorkspaceLabel]
	if workspace == "" || ci.Labels[grantIDKey] != "" {
		return UserTemplate{}, TemplateNotFound(name)
	}
	out := UserTemplate{
		Name:       ci.Name,
		UID:        ci.UID,
		Generation: ci.Generation,
		Workspace:  workspace,
		UserID:     ci.Labels[TemplateUserLabel],
		Public:     ci.Labels[TemplatePublicLabel] == "true",
		StorageOff: ci.Spec.Template.WorkspaceStorageMode() == runtimev1alpha1.WorkspaceStorageOff,
		MountPaths: TemplateMountPaths(ci.Spec.Template),
		Overrides:  ci.Spec.Overrides.DeepCopy(),
		Missing:    missingOf(ci.Spec),
	}
	if ci.Spec.Template != nil {
		out.EgressControl = ci.Spec.Template.EgressControl
		for _, vol := range ci.Spec.Template.Volumes {
			out.HostPaths = out.HostPaths || vol.HostPath != nil
		}
	}
	if ci.Spec.GPU != nil && ci.Spec.GPU.Count > 0 {
		out.GPUs = int32(ci.Spec.GPU.Count)
	}
	return out, nil
}
