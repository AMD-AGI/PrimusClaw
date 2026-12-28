// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/validation"

	runtimev1alpha1 "sigs.k8s.io/agent-sandbox/pkg/apis/runtime/v1alpha1"
	"sigs.k8s.io/agent-sandbox/pkg/envd/e2b/envdversion"
	"sigs.k8s.io/agent-sandbox/pkg/grant"
)

const (
	defaultPendingWait = 15 * time.Minute
	// maxPendingTimeoutSec is the largest caller pending wait, one day.
	maxPendingTimeoutSec int64 = 24 * 60 * 60
	defaultListLimit           = 100
)

// MaxPendingWait is the longest pending wait a caller can ask for.
const MaxPendingWait = time.Duration(maxPendingTimeoutSec) * time.Second

// envdVersion is the envd version reported on create and connect. It is the
// version the EnvD of this tree serves, so the SDK enables exactly the features
// EnvD implements (envdversion.Gates).
const envdVersion = envdversion.Version

const metadataPrefix = "agent-sandbox.io/"

// idempotencyMetadataKey is the caller key that replays one create.
const idempotencyMetadataKey = metadataPrefix + "idempotency-key"

// signingPublicKeyMetadata is the Ed25519 public key of this sandbox, PKIX PEM.
const signingPublicKeyMetadata = metadataPrefix + "signing-public-key"

// nodeNameMetadata is the node the sandbox pod was scheduled onto.
const nodeNameMetadata = metadataPrefix + "node-name"

// sameNodeMetadata is set only when the pod landed on a node the caller asked to avoid.
const sameNodeMetadata = metadataPrefix + "same-node"

// preferredNodeMetadata says whether the pod landed on one of the nodes its
// template prefers ("true" or "false"). It is set only when the template
// prefers nodes.
const preferredNodeMetadata = metadataPrefix + "preferred-node"

// avoidNodesMetadata lists nodes the workload prefers not to run on.
const avoidNodesMetadata = metadataPrefix + "avoid-nodes"

// pendingTimeoutMetadata is the caller's pending wait in seconds. It replaces
// the template pendingTimeoutSec for this create.
const pendingTimeoutMetadata = metadataPrefix + "pending-timeout"

// workspaceMetadata selects the SaFE workspace of an identity-key sandbox.
const workspaceMetadata = grant.WorkspaceMetadataKey

// privilegedMetadata "true" requests a privileged sandbox for an identity-key create.
const privilegedMetadata = metadataPrefix + "privileged"

// dockerInPodMetadata "true" requests a Docker endpoint in the sandbox.
const dockerInPodMetadata = metadataPrefix + "docker-in-pod"

// imageMetadata is the image that replaces the template image. It has the
// effect of the body field image.
const imageMetadata = metadataPrefix + "image"

// resourcesMetadata lists the resources that replace the template's, as
// name=value entries separated by commas. It has the effect of the body field resources.
const resourcesMetadata = metadataPrefix + "resources"

// ownerUserMetadata is the owner user id shown to a system-admin listing.
const ownerUserMetadata = metadataPrefix + "owner-user-id"

// scopeMetadata is the list filter that selects every sandbox for a system-admin.
const scopeMetadata = metadataPrefix + "scope"

// scopeAll is the scopeMetadata value that lists every sandbox.
const scopeAll = "all"

// labelMetadataPrefix starts a metadata key whose remainder is a Workload label key.
const labelMetadataPrefix = metadataPrefix + "label."

// nodeLabelsMetadata lists required node labels as k=v pairs separated by commas.
const nodeLabelsMetadata = metadataPrefix + "node-labels"

// priorityMetadata is the Workload priority, an integer from minWorkloadPriority to maxWorkloadPriority.
const priorityMetadata = metadataPrefix + "priority"

// asyncMetadata "true" makes a create return before the sandbox is running.
const asyncMetadata = grant.AsyncMetadataKey

// Workload priority range SaFE admits, and the priority of a template that sets none.
const (
	minWorkloadPriority           = grant.MinWorkloadPriority
	maxWorkloadPriority           = grant.MaxWorkloadPriority
	defaultWorkloadPriority int64 = 1
)

// reservedLabelKeys are Workload labels the platform writes.
var reservedLabelKeys = map[string]struct{}{
	"primus-safe.display.name":     {},
	"primus-safe.user.id":          {},
	"primus-safe.workload.id":      {},
	"primus-safe.cluster.id":       {},
	"primus-claw/owner-session-id": {},
	"agent-sandbox.io/grant-id":    {},
	"agent-sandbox.io/owner-key":   {},
	"agent-sandbox.io/sandbox-id":  {},
}

// reservedLabelPrefixes start Workload label keys owned by the platform.
var reservedLabelPrefixes = []string{"primus-safe.", metadataPrefix}

// sessionSandboxLabel marks the Workload Pulse reads as a Claw session's own
// sandbox. Only an identity-key caller may set it.
const sessionSandboxLabel = "primus-claw/session-id"

// reservedNodeLabelKeys are customerLabels keys the platform reads as node
// names or workspace confinement rather than as node labels.
var reservedNodeLabelKeys = map[string]struct{}{
	"excluded-nodes":         {},
	"specified-nodes":        {},
	"kubernetes.io/hostname": {},
	"autopilot.amd.com/w":    {},
	"safe-exec.amd.com/w":    {},
}

// reservedNodeLabelPrefixes start customerLabels keys owned by the platform.
var reservedNodeLabelPrefixes = []string{"primus-safe."}

// workloadExtras are the Workload fields a create sets from its metadata.
type workloadExtras struct {
	labels     map[string]string
	nodeLabels map[string]string
	priority   *int64
	async      bool
}

// parseWorkloadExtras reads the label.*, node-labels, priority and async
// metadata keys. prefixes are the label keys a caller may set; owner is true
// for an identity-key caller. A value that is invalid, reserved or not allowed
// is not applied; the key stays plain metadata.
func parseWorkloadExtras(md map[string]string, prefixes []string, owner bool) workloadExtras {
	out := workloadExtras{labels: workloadLabels(md, prefixes, owner)}
	if nodeLabels, err := parseNodeLabels(md[nodeLabelsMetadata]); err == nil {
		out.nodeLabels = nodeLabels
	}
	if priority, err := parsePriority(md[priorityMetadata]); err == nil {
		out.priority = priority
	}
	out.async = md[asyncMetadata] == "true"
	return out
}

// sealedExtras drops labels, node labels and priority on a sealed template.
// The template priority still applies; see workloadPriority.
func sealedExtras(tpl resolvedTemplate, extras workloadExtras) workloadExtras {
	if tpl.Sealed {
		extras.labels, extras.nodeLabels, extras.priority = nil, nil, nil
	}
	return extras
}

// workloadLabels maps each label.<key> metadata key to a Workload label. It
// skips a malformed key or value, a platform label, a key outside prefixes,
// and sessionSandboxLabel unless owner is true.
func workloadLabels(md map[string]string, prefixes []string, owner bool) map[string]string {
	var out map[string]string
	for key, value := range md {
		name, ok := strings.CutPrefix(key, labelMetadataPrefix)
		if !ok {
			continue
		}
		if len(validation.IsQualifiedName(name)) > 0 || len(validation.IsValidLabelValue(value)) > 0 {
			continue
		}
		if reservedLabel(name) || (name == sessionSandboxLabel && !owner) || !labelPrefixAllowed(name, prefixes) {
			continue
		}
		if out == nil {
			out = map[string]string{}
		}
		out[name] = value
	}
	return out
}

// reservedLabel reports whether a label key is one the platform writes.
func reservedLabel(name string) bool {
	if _, ok := reservedLabelKeys[name]; ok {
		return true
	}
	for _, prefix := range reservedLabelPrefixes {
		if strings.HasPrefix(name, prefix) {
			return true
		}
	}
	return false
}

// labelPrefixAllowed reports whether name is admitted by one of prefixes. An
// entry ending in '/' admits every key under that prefix; any other entry
// admits that key and the keys under entry + "/".
func labelPrefixAllowed(name string, prefixes []string) bool {
	for _, prefix := range prefixes {
		prefix = strings.TrimSpace(prefix)
		if prefix == "" {
			continue
		}
		if strings.HasSuffix(prefix, "/") {
			if strings.HasPrefix(name, prefix) {
				return true
			}
			continue
		}
		if name == prefix || strings.HasPrefix(name, prefix+"/") {
			return true
		}
	}
	return false
}

// parseNodeLabels reads k=v pairs separated by commas, skipping empty entries. It returns an error
// naming the first malformed pair, repeated key or key the platform writes;
// parseWorkloadExtras then applies no node label.
func parseNodeLabels(raw string) (map[string]string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	out := map[string]string{}
	for _, pair := range strings.Split(raw, ",") {
		pair = strings.TrimSpace(pair)
		if pair == "" {
			continue
		}
		key, value, ok := strings.Cut(pair, "=")
		if !ok {
			return nil, fmt.Errorf("entry %q is not k=v", pair)
		}
		if errs := validation.IsQualifiedName(key); len(errs) > 0 {
			return nil, fmt.Errorf("key %q: %s", key, strings.Join(errs, "; "))
		}
		if errs := validation.IsValidLabelValue(value); len(errs) > 0 {
			return nil, fmt.Errorf("value %q: %s", value, strings.Join(errs, "; "))
		}
		if reservedNodeLabel(key) {
			return nil, fmt.Errorf("key %s is reserved", key)
		}
		if _, dup := out[key]; dup {
			return nil, fmt.Errorf("repeats key %s", key)
		}
		out[key] = value
	}
	return out, nil
}

// reservedNodeLabel reports whether a customerLabels key is one the platform reads.
func reservedNodeLabel(key string) bool {
	if _, ok := reservedNodeLabelKeys[key]; ok {
		return true
	}
	for _, prefix := range reservedNodeLabelPrefixes {
		if strings.HasPrefix(key, prefix) {
			return true
		}
	}
	return false
}

// parsePriority reads the Workload priority. Empty is nil; a value that is not
// an integer within the SaFE range is an error, and parseWorkloadExtras then
// applies no priority.
func parsePriority(raw string) (*int64, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || n < minWorkloadPriority || n > maxWorkloadPriority {
		return nil, fmt.Errorf("must be an integer from %d to %d", minWorkloadPriority, maxWorkloadPriority)
	}
	return &n, nil
}

// overrideValues are the image and resources that replace the template's.
type overrideValues struct {
	image            string
	cpu              string
	memory           string
	ephemeralStorage string
	// ephemeralStorageLimit is at least ephemeralStorage and within the template max.
	ephemeralStorageLimit string
	gpus                  *int
}

// resources returns the cpu, memory and ephemeral storage the create set, or
// nil when it set none of them.
func (o overrideValues) resources() *runtimev1alpha1.SandboxResources {
	if o.cpu == "" && o.memory == "" && o.ephemeralStorage == "" {
		return nil
	}
	return &runtimev1alpha1.SandboxResources{CPU: o.cpu, Memory: o.memory, EphemeralStorage: o.ephemeralStorage}
}

// resourceNames are the names of a resourcesMetadata entry, each with its
// field of CreateResources.
var resourceNames = []struct {
	name  string
	field func(*CreateResources) *string
}{
	{"cpu", func(r *CreateResources) *string { return &r.CPU }},
	{"memory", func(r *CreateResources) *string { return &r.Memory }},
	{"gpu", func(r *CreateResources) *string { return &r.GPU }},
	{"ephemeralStorage", func(r *CreateResources) *string { return &r.EphemeralStorage }},
	{"ephemeralStorageLimit", func(r *CreateResources) *string { return &r.EphemeralStorageLimit }},
}

// createOverrides returns the image and resources a create asks for, from the
// body fields image and resources or the imageMetadata and resourcesMetadata
// keys. Empty resources count as absent. It answers 400 invalid_sandbox when
// one of the two is set in both forms, and when an entry of resourcesMetadata
// is not name=value, has an empty value, or has a name that is unknown or repeated.
func createOverrides(body CreateBody) (string, *CreateResources, error) {
	image, resources := body.Image, body.Resources
	if resources != nil && *resources == (CreateResources{}) {
		resources = nil
	}
	if raw := body.Metadata[imageMetadata]; raw != "" {
		if image != "" {
			return "", nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "set image in the body or in metadata "+imageMetadata+", not both")
		}
		image = raw
	}
	raw := body.Metadata[resourcesMetadata]
	if raw == "" {
		return image, resources, nil
	}
	if resources != nil {
		return "", nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "set resources in the body or in metadata "+resourcesMetadata+", not both")
	}
	resources = &CreateResources{}
	for _, entry := range strings.Split(raw, ",") {
		name, value, _ := strings.Cut(strings.TrimSpace(entry), "=")
		var dst *string
		for _, known := range resourceNames {
			if known.name == name {
				dst = known.field(resources)
			}
		}
		if dst == nil || value == "" || *dst != "" {
			return "", nil, grant.Op(http.StatusBadRequest, "invalid_sandbox", "resources entry "+strconv.Quote(entry)+
				" in metadata "+resourcesMetadata+" must be name=value, with each of cpu, memory, gpu, ephemeralStorage and ephemeralStorageLimit at most once")
		}
		*dst = value
	}
	return image, resources, nil
}

// checkOverrides validates the image and resources of a create against the
// template overrides. A malformed value is 400 invalid_sandbox; an override
// the template does not allow is 403 override_not_allowed.
func checkOverrides(tpl resolvedTemplate, body CreateBody) (overrideValues, error) {
	var out overrideValues
	res := body.Resources
	if res == nil {
		res = &CreateResources{}
	}
	if body.Image == "" && *res == (CreateResources{}) {
		return out, nil
	}
	if tpl.Sealed || tpl.Overrides == nil {
		return out, grant.Op(http.StatusForbidden, "override_not_allowed", "template "+tpl.ID+" allows no overrides")
	}
	if body.Image != "" {
		if strings.ContainsFunc(body.Image, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) {
			return out, grant.Op(http.StatusBadRequest, "invalid_sandbox", "image must not contain a blank or a control character")
		}
		img := tpl.Overrides.Image
		if img == nil || !img.Allowed || !registryAllowed(body.Image, img.Registries) {
			return out, grant.Op(http.StatusForbidden, "override_not_allowed", "image "+body.Image)
		}
		out.image = body.Image
	}
	limits := tpl.Overrides.Resources
	quantities := []struct {
		name  corev1.ResourceName
		value string
		dst   *string
	}{
		{corev1.ResourceCPU, res.CPU, &out.cpu},
		{corev1.ResourceMemory, res.Memory, &out.memory},
		{corev1.ResourceEphemeralStorage, res.EphemeralStorage, &out.ephemeralStorage},
	}
	for _, item := range quantities {
		if item.value == "" {
			continue
		}
		q, err := resource.ParseQuantity(item.value)
		if err != nil || q.Sign() <= 0 {
			return out, grant.Op(http.StatusBadRequest, "invalid_sandbox", "resources "+string(item.name)+" must be a positive quantity")
		}
		var max resource.Quantity
		ok := false
		if limits != nil {
			max, ok = limits.Max[item.name]
		}
		if !ok || q.Cmp(max) > 0 {
			return out, grant.Op(http.StatusForbidden, "override_not_allowed", "resources "+string(item.name)+" "+q.String())
		}
		*item.dst = q.String()
	}
	if res.EphemeralStorageLimit != "" {
		limit, err := resource.ParseQuantity(res.EphemeralStorageLimit)
		if err != nil || limit.Sign() <= 0 {
			return out, grant.Op(http.StatusBadRequest, "invalid_sandbox", "resources ephemeralStorageLimit must be a positive quantity")
		}
		if out.ephemeralStorage == "" {
			return out, grant.Op(http.StatusBadRequest, "invalid_sandbox", "resources ephemeralStorageLimit requires ephemeralStorage")
		}
		if limit.Cmp(resource.MustParse(out.ephemeralStorage)) < 0 {
			return out, grant.Op(http.StatusBadRequest, "invalid_sandbox", "resources ephemeralStorageLimit is below ephemeralStorage")
		}
		var max resource.Quantity
		ok := false
		if limits != nil {
			max, ok = limits.Max[corev1.ResourceEphemeralStorage]
		}
		if !ok || limit.Cmp(max) > 0 {
			return out, grant.Op(http.StatusForbidden, "override_not_allowed", "resources ephemeralStorageLimit "+limit.String())
		}
		out.ephemeralStorageLimit = limit.String()
	}
	if res.GPU != "" {
		parsed, err := strconv.ParseInt(res.GPU, 10, 32)
		if err != nil || parsed < 0 || parsed > grant.MaxClusterPodGPUs {
			return out, grant.Op(http.StatusBadRequest, "invalid_sandbox",
				"resources gpu must be a whole number from 0 to "+strconv.Itoa(grant.MaxClusterPodGPUs))
		}
		n := int(parsed)
		if limits == nil || !containsGPUCount(limits.GPUCounts, n) {
			return out, grant.Op(http.StatusForbidden, "override_not_allowed", "resources gpu "+res.GPU)
		}
		out.gpus = &n
	}
	return out, nil
}

// registryAllowed reports whether image is one of registries or lies under one.
// An entry that is a registry host admits only images followed by '/'; an entry
// that names a repository path also admits its tags and digests (':' or '@').
// An image with a ".." path segment lies under no entry.
func registryAllowed(image string, registries []string) bool {
	for _, segment := range strings.Split(image, "/") {
		if segment == ".." {
			return false
		}
	}
	for _, reg := range registries {
		reg = strings.TrimSuffix(strings.TrimSpace(reg), "/")
		if reg == "" {
			continue
		}
		if image == reg {
			return true
		}
		rest, ok := strings.CutPrefix(image, reg)
		if !ok || rest == "" {
			continue
		}
		separators := "/"
		if strings.Contains(reg, "/") {
			separators = "/:@"
		}
		if strings.ContainsRune(separators, rune(rest[0])) {
			return true
		}
	}
	return false
}

// canonicalResources returns res with every quantity and the GPU count in a
// form that depends on its value alone: "4000m" and "4e0" read "4",
// "1073741824" reads "1Gi" and "+1" reads "1". A value that does not parse is
// kept as it is.
func canonicalResources(res *CreateResources) *CreateResources {
	if res == nil {
		return nil
	}
	out := *res
	for _, value := range []*string{&out.CPU, &out.Memory, &out.EphemeralStorage, &out.EphemeralStorageLimit} {
		if q, err := resource.ParseQuantity(*value); err == nil {
			*value = canonicalQuantity(q)
		}
	}
	if n, err := strconv.ParseInt(out.GPU, 10, 32); err == nil {
		out.GPU = strconv.FormatInt(n, 10)
	}
	return &out
}

// canonicalQuantity writes q in the form its value alone decides: with a
// binary suffix when the value is a whole multiple of 1024 that fits in an
// int64 ("16Gi"), with a decimal exponent when the value is past the largest
// decimal suffix ("1e30"), and with a decimal suffix otherwise ("4", "500m",
// "1G").
func canonicalQuantity(q resource.Quantity) string {
	q.Format = resource.DecimalSI
	mantissa, exponent := q.AsCanonicalBytes(nil)
	if exponent > 18 {
		q.Format = resource.DecimalExponent
	} else if value, err := strconv.ParseInt(string(mantissa), 10, 64); err == nil && value != 0 && exponent >= 0 {
		whole := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(exponent)), nil)
		if whole.Mul(whole, big.NewInt(value)).IsInt64() && whole.Int64()%1024 == 0 {
			q.Format = resource.BinarySI
		}
	}
	number, suffix := q.CanonicalizeBytes(nil)
	return string(number) + string(suffix)
}

// containsGPUCount reports whether n is one of counts.
func containsGPUCount(counts []int32, n int) bool {
	for _, c := range counts {
		if int(c) == n {
			return true
		}
	}
	return false
}

// callerMetadataKeys may be set by the SDK under agent-sandbox.io/.
var callerMetadataKeys = map[string]struct{}{
	"idempotency-key": {},
	"avoid-nodes":     {},
	"pending-timeout": {},
	"priority":        {},
	"workspace":       {},
	"privileged":      {},
	"mounts":          {},
	"docker-in-pod":   {},
	"image":           {},
	"resources":       {},
}

// reservedMetadataKeys are assigned by the platform under agent-sandbox.io/.
var reservedMetadataKeys = map[string]struct{}{
	"node-name":          {},
	"signing-public-key": {},
	"same-node":          {},
	"preferred-node":     {},
	"nodes":              {},
	"owner-user-id":      {},
	"cluster-kind":       {},
	"ssh-key-sealed":     {},
	"egress-policy":      {},
}

// checkCallerMetadata refuses md with 403 metadata_reserved when it sets a
// reserved agent-sandbox.io/ key, which only the platform writes.
func checkCallerMetadata(md map[string]string) error {
	var reserved []string
	for key := range md {
		if name, ok := strings.CutPrefix(key, metadataPrefix); ok {
			if _, found := reservedMetadataKeys[name]; found {
				reserved = append(reserved, key)
			}
		}
	}
	if len(reserved) == 0 {
		return nil
	}
	sort.Strings(reserved)
	return grant.Op(http.StatusForbidden, "metadata_reserved", strings.Join(reserved, ", ")+" is written by the platform")
}

type resolvedTemplate struct {
	ID           string
	Alias        string
	GPUs         int32
	Sealed       bool
	Inputs       []string
	Outputs      []string
	AcceptedEnvs []string
	Pending      time.Duration
	// Priority is the template Workload priority, nil when it sets none.
	Priority *int64
	// Workspace is the SaFE workspace the template names, empty when it names none.
	Workspace string
	// User marks a user template from the template API rather than the grant list.
	User bool
	// UID and Generation are those of the user template that was read, and of
	// any other template whose size checkSize read.
	UID        types.UID
	Generation int64
	// StorageOff marks a user template that sets workspaceStorage off.
	StorageOff bool
	// HostPaths marks a user template with a hostPath volume.
	HostPaths bool
	// EgressControl marks a user template that sets egressControl.
	EgressControl bool
	// Missing is what a user template lacks for every create, see grant.UserTemplate.
	Missing string
	// MountPaths are the paths a user template mounts into the sandbox.
	MountPaths []string
	// Overrides is what a create may replace; nil allows nothing.
	Overrides *grant.TemplateOverrides
	// Cluster is the multi-pod layout of a cluster template; nil for one pod.
	Cluster *grant.ClusterSpec
}

// resolveTemplate matches an expanded name, or a short name with one expansion.
func resolveTemplate(snap grant.Snapshot, role, requested string) (resolvedTemplate, error) {
	if requested == "" {
		return resolvedTemplate{}, grant.Op(http.StatusBadRequest, "invalid_sandbox", "templateID is required")
	}
	cap, ok := snap.Roles[role]
	if !ok {
		return resolvedTemplate{}, grant.Op(http.StatusForbidden, "role_not_allowed", role)
	}
	if contains(cap.Templates, requested) {
		_, spec, gpus := templateForExpansion(snap, requested)
		body, err := parseSpec(spec)
		if err != nil {
			return resolvedTemplate{}, err
		}
		return resolvedFrom(requested, requested, gpus, body), nil
	}
	var matches []string
	var spec string
	var gpus int32
	for _, tpl := range snap.Templates {
		if tpl.Name != requested {
			continue
		}
		for i, name := range expandNames(snap.AppRunID, tpl) {
			if contains(cap.Templates, name) {
				matches = append(matches, name)
				spec = tpl.Spec
				gpus = templateGPUCount(tpl, i)
			}
		}
	}
	if len(matches) == 1 {
		body, err := parseSpec(spec)
		if err != nil {
			return resolvedTemplate{}, err
		}
		return resolvedFrom(matches[0], requested, gpus, body), nil
	}
	if len(matches) > 1 {
		return resolvedTemplate{}, grant.Op(http.StatusForbidden, "template_not_allowed", requested+" matches more than one gpu size")
	}
	if grantHoldsTemplate(snap, requested) {
		return resolvedTemplate{}, grant.Op(http.StatusForbidden, "template_not_allowed", requested+" is not a template of role "+role)
	}
	return resolvedTemplate{}, grant.TemplateNotFound(requested)
}

// grantHoldsTemplate reports whether requested names a template of the grant,
// by expanded or short name, under any role.
func grantHoldsTemplate(snap grant.Snapshot, requested string) bool {
	for _, cap := range snap.Roles {
		if contains(cap.Templates, requested) {
			return true
		}
	}
	for _, tpl := range snap.Templates {
		if tpl.Name == requested || contains(expandNames(snap.AppRunID, tpl), requested) {
			return true
		}
	}
	return false
}

// pendingWait is the time a create waits for the sandbox to run: the caller's
// pending-timeout metadata in seconds when set, else the template wait.
func pendingWait(template time.Duration, raw string) (time.Duration, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return template, nil
	}
	sec, ok := parsePendingSeconds(raw)
	if !ok {
		return 0, grant.Op(http.StatusBadRequest, "invalid_sandbox",
			pendingTimeoutMetadata+" must be a whole number of seconds from 1 to "+strconv.FormatInt(maxPendingTimeoutSec, 10))
	}
	return time.Duration(sec) * time.Second, nil
}

// parsePendingSeconds reads a pending-timeout value: whole seconds from 1 to
// maxPendingTimeoutSec, spaces around it allowed.
func parsePendingSeconds(raw string) (int64, bool) {
	sec, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	return sec, err == nil && sec > 0 && sec <= maxPendingTimeoutSec
}

// RequestedPendingWait is the pending wait a create asks for in its
// agent-sandbox.io/pending-timeout metadata. ok is false when the create sets
// none, or a value pendingWait refuses with 400: the template wait, which this
// does not know, then applies, or the create is refused.
//
// It exists for the Router, which holds a synchronous create open and has
// only the request, not the template, to size that wait from.
func RequestedPendingWait(metadata map[string]string) (wait time.Duration, ok bool) {
	sec, ok := parsePendingSeconds(metadata[pendingTimeoutMetadata])
	if !ok {
		return 0, false
	}
	return time.Duration(sec) * time.Second, true
}

// HasIdempotencyKey reports whether a create carries an idempotency key: in the
// Idempotency-Key header, or the agent-sandbox.io/idempotency-key metadata, the
// two places Create takes one from.
//
// It exists for the Router, which holds a create that may replay a sandbox
// still being placed, and cannot tell a replay from a first create.
func HasIdempotencyKey(header string, metadata map[string]string) bool {
	return strings.TrimSpace(header) != "" || metadata[idempotencyMetadataKey] != ""
}

func resolvedFrom(id, alias string, gpus int32, body specBody) resolvedTemplate {
	pending := defaultPendingWait
	if body.PendingTimeoutSec > 0 {
		pending = time.Duration(body.PendingTimeoutSec) * time.Second
	}
	return resolvedTemplate{
		ID:           id,
		Alias:        alias,
		GPUs:         gpus,
		Sealed:       body.Sealed,
		Inputs:       body.Inputs,
		Outputs:      body.Outputs,
		AcceptedEnvs: body.AcceptedEnvs,
		Pending:      pending,
		Priority:     body.Priority,
		Workspace:    strings.TrimSpace(body.Workspace),
		Overrides:    body.Overrides,
		Cluster:      body.Cluster,
	}
}

func templateForExpansion(snap grant.Snapshot, expanded string) (runtimev1alpha1.GrantTemplate, string, int32) {
	for _, tpl := range snap.Templates {
		for i, name := range expandNames(snap.AppRunID, tpl) {
			if name == expanded {
				return tpl, tpl.Spec, templateGPUCount(tpl, i)
			}
		}
	}
	return runtimev1alpha1.GrantTemplate{}, "", 0
}

func expandNames(appRunID string, tpl runtimev1alpha1.GrantTemplate) []string {
	return grant.TemplateNames(appRunID, tpl.Name, tpl.PerGPUCount)
}

func templateGPUCount(tpl runtimev1alpha1.GrantTemplate, index int) int32 {
	if index >= 0 && index < len(tpl.GPUCounts) {
		return tpl.GPUCounts[index]
	}
	if index >= 0 && index < len(tpl.PerGPUCount) {
		return tpl.PerGPUCount[index]
	}
	return 0
}

type specBody struct {
	Sealed            bool                     `json:"sealed"`
	AcceptedEnvs      []string                 `json:"acceptedEnvs"`
	Inputs            []string                 `json:"inputs"`
	Outputs           []string                 `json:"outputs"`
	PendingTimeoutSec int64                    `json:"pendingTimeoutSec"`
	Priority          *int64                   `json:"priority"`
	Workspace         string                   `json:"workspace"`
	Overrides         *grant.TemplateOverrides `json:"overrides"`
	Cluster           *grant.ClusterSpec       `json:"cluster"`
}

func parseSpec(spec string) (specBody, error) {
	if spec == "" {
		return specBody{}, nil
	}
	// specBody's fields are matched case-insensitively; a spec with two keys
	// that match one field is refused rather than read as its last one.
	if err := grant.CheckSpecKeys(spec); err != nil {
		return specBody{}, grant.Op(http.StatusInternalServerError, "template_spec_invalid", err.Error())
	}
	var body specBody
	if err := json.Unmarshal([]byte(spec), &body); err != nil {
		return specBody{}, grant.Op(http.StatusInternalServerError, "template_spec_invalid", "template spec is not JSON")
	}
	if p := body.Priority; p != nil && (*p < minWorkloadPriority || *p > maxWorkloadPriority) {
		return specBody{}, grant.Op(http.StatusInternalServerError, "template_spec_invalid",
			fmt.Sprintf("template priority must be an integer from %d to %d", minWorkloadPriority, maxWorkloadPriority))
	}
	return body, nil
}

// checkEnv rejects every env var when acceptedEnvs is empty, and any key outside the list.
func checkEnv(accepted []string, env map[string]string) error {
	if len(env) == 0 {
		return nil
	}
	if len(accepted) == 0 {
		return grant.Op(http.StatusForbidden, "env_not_allowed", "template accepts no env vars")
	}
	for key := range env {
		if !contains(accepted, key) {
			return grant.Op(http.StatusForbidden, "env_not_allowed", key)
		}
	}
	return nil
}

func contains(list []string, want string) bool {
	for _, item := range list {
		if item == want {
			return true
		}
	}
	return false
}

// excludedNodesLabel is the space-separated node list stored on a Workload
// as customerLabels excluded-nodes. With nodes.affinity=preferred, SaFE treats
// that list as a scheduling preference.
func excludedNodesLabel(raw string) string {
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || r == ';' || r <= ' '
	})
	out := make([]string, 0, len(parts))
	seen := map[string]struct{}{}
	for _, part := range parts {
		if _, ok := seen[part]; ok {
			continue
		}
		seen[part] = struct{}{}
		out = append(out, part)
	}
	return strings.Join(out, " ")
}

// placementMetadata is the metadata a running sandbox records about the node it
// landed on: the node name, same-node when the node is one it asked to avoid,
// and preferred-node when its template prefers nodes.
func placementMetadata(result CreateResult, avoidRaw string) map[string]string {
	if result.NodeName == "" {
		return nil
	}
	md := map[string]string{nodeNameMetadata: result.NodeName}
	if nodeListed(result.NodeName, avoidRaw) {
		md[sameNodeMetadata] = "true"
	}
	if strings.TrimSpace(result.PreferredNodes) != "" {
		md[preferredNodeMetadata] = strconv.FormatBool(nodeListed(result.NodeName, result.PreferredNodes))
	}
	return md
}

// nodeListed reports whether node is one of the names in raw (a node list as
// avoid-nodes takes it: names split by blanks, commas or semicolons).
func nodeListed(node, raw string) bool {
	node = strings.TrimSpace(node)
	if node == "" {
		return false
	}
	for _, name := range strings.Fields(excludedNodesLabel(raw)) {
		if name == node {
			return true
		}
	}
	return false
}

// parseMetadataQuery reads a metadata query string.
// The HTTP server has already decoded the parameter once.
func parseMetadataQuery(raw string) (map[string]string, error) {
	if raw == "" {
		return nil, nil
	}
	values, err := url.ParseQuery(raw)
	if err != nil {
		return nil, grant.Op(http.StatusBadRequest, "invalid_metadata_query", "metadata query is not encoded")
	}
	out := make(map[string]string, len(values))
	for key, vals := range values {
		if len(vals) > 0 {
			out[key] = vals[0]
		}
	}
	return out, nil
}

func metadataMatch(md, want map[string]string) bool {
	for key, val := range want {
		if md[key] != val {
			return false
		}
	}
	return true
}

// requestDigest is a digest of the create inputs a replay must repeat: the
// image, resources and topology, the workload labels, node labels, priority
// and async mode, privileged, Docker in Pod, the mounts, and the env names. Empty resources
// and topology count as absent. The image, resources and mounts count the same
// in the body and in metadata, and resources that are the same quantity count
// the same however they are written.
func requestDigest(body CreateBody, extras workloadExtras) string {
	return digestRequest(body, extras, true)
}

// writtenRequestDigest is requestDigest with the resources as the create
// wrote them, the digest an earlier control plane recorded.
func writtenRequestDigest(body CreateBody, extras workloadExtras) string {
	return digestRequest(body, extras, false)
}

// digestRequest is the digest of requestDigest, with the resources in
// canonical form when canonical is set and as written otherwise.
func digestRequest(body CreateBody, extras workloadExtras, canonical bool) string {
	image, resources, _ := createOverrides(body)
	if canonical {
		resources = canonicalResources(resources)
	}
	topology := body.Topology
	if topology != nil && len(topology.Roles) == 0 && len(topology.Options) == 0 && len(topology.Env) == 0 {
		topology = nil
	}
	envNames := make([]string, 0, len(body.EnvVars))
	for name := range body.EnvVars {
		envNames = append(envNames, name)
	}
	sort.Strings(envNames)
	mounts, _ := createMounts(body)
	raw, _ := json.Marshal(struct {
		Image      string            `json:"image,omitempty"`
		Resources  *CreateResources  `json:"resources,omitempty"`
		Topology   *CreateTopology   `json:"topology,omitempty"`
		Labels     map[string]string `json:"labels,omitempty"`
		NodeLabels map[string]string `json:"nodeLabels,omitempty"`
		Priority   *int64            `json:"priority,omitempty"`
		Async      bool              `json:"async,omitempty"`
		Privileged bool              `json:"privileged,omitempty"`
		EnvNames   []string          `json:"envNames,omitempty"`
		// After the fields above, so a create without them keeps the digest it had.
		DockerInPod bool    `json:"dockerInPod,omitempty"`
		Mounts      []Mount `json:"mounts,omitempty"`
	}{image, resources, topology, extras.labels, extras.nodeLabels, extras.priority, extras.async, body.wantsPrivileged(), envNames,
		body.wantsDockerInPod(), mounts})
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
