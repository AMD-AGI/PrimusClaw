// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package e2b

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"

	"sigs.k8s.io/agent-sandbox/pkg/grant"
	"sigs.k8s.io/agent-sandbox/pkg/sandboxlayer"
)

// mountsMetadata lists directories of the workspace a create mounts, as
// path:mode entries separated by commas. It has the effect of the body field mounts.
const mountsMetadata = metadataPrefix + "mounts"

// Mount modes of a create. An empty mode is mountModeReadOnly.
const (
	mountModeReadOnly  = "ro"
	mountModeReadWrite = "rw"
)

// maxCreateMounts is the number of directories one create may mount.
const maxCreateMounts = 8

// A mount path has at most maxMountPathBytes bytes and each of its segments at most maxMountSegmentBytes.
const (
	maxMountPathBytes    = 4095
	maxMountSegmentBytes = 255
)

// runtimeDir is the directory of the sandbox that holds the runtime's own
// files. A create mounts neither it, a directory under it nor a directory
// that contains it.
const runtimeDir = "/shared/bin"

// sharedDir is the directory of the sandbox runtime (sandboxlayer.ReservedPath) whose
// directories a create may mount.
const sharedDir = "/shared"

// mountPathPattern is an absolute path of segments made of letters, digits, '.', '_' and '-'.
var mountPathPattern = regexp.MustCompile(`^(/[A-Za-z0-9._-]+)+$`)

// CreateMount is one directory of the workspace mounted into the sandbox at the same path.
type CreateMount struct {
	Path string `json:"path"`
	// Mode is "ro" or "rw"; empty is "ro".
	Mode string `json:"mode,omitempty"`
}

// UnmarshalJSON decodes one mount from a JSON object whose keys are path and
// mode as written, each a string set once. Any other value is 400 invalid_sandbox.
func (m *CreateMount) UnmarshalJSON(data []byte) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return invalidMounts("a mount is an object with path and mode")
	}
	var out CreateMount
	seen := map[string]bool{}
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return invalidMounts("a mount is an object with path and mode")
		}
		key, _ := tok.(string)
		if seen[key] {
			return invalidMounts("mount key " + strconv.Quote(key) + " is set more than once")
		}
		seen[key] = true
		var field *string
		switch key {
		case "path":
			field = &out.Path
		case "mode":
			field = &out.Mode
		default:
			return invalidMounts("mount key " + strconv.Quote(key) + " is neither path nor mode")
		}
		if err := dec.Decode(field); err != nil {
			return invalidMounts("mount " + key + " must be a string")
		}
	}
	*m = out
	return nil
}

// CreateMounts is the body field mounts.
type CreateMounts []CreateMount

// UnmarshalJSON decodes the mounts of a create body from a JSON array. A body
// that sets the field more than once, or to a value that is not an array of
// mounts, is 400 invalid_sandbox.
func (m *CreateMounts) UnmarshalJSON(data []byte) error {
	if *m != nil {
		return invalidMounts("mounts is set more than once")
	}
	list := []CreateMount{}
	if err := json.Unmarshal(data, &list); err != nil {
		var oe *grant.OpError
		if errors.As(err, &oe) {
			return oe
		}
		return invalidMounts("mounts is an array of objects with path and mode")
	}
	if list == nil {
		list = []CreateMount{}
	}
	*m = list
	return nil
}

// Mount is one admitted directory of a create.
type Mount struct {
	Path      string `json:"path"`
	ReadWrite bool   `json:"readWrite,omitempty"`
}

// createMounts returns the directories a create mounts, ordered by path, from
// the body field mounts or the mountsMetadata key. Either counts as set with any value, an
// empty one included. It answers 400 invalid_sandbox when both are set, when an entry is
// malformed, when there are more than
// maxCreateMounts, when a path is longer than maxMountPathBytes or has a segment longer than
// maxMountSegmentBytes, when a path is runtimeDir, lies under it or contains it, when a path is
// a system directory, lies under one or contains one
// (grant.SystemPathOverlapping), when a path is another directory of the sandbox runtime, lies
// under one or contains one (sandboxlayer.ReservedPath), and when one path equals or contains another.
func createMounts(body CreateBody) ([]Mount, error) {
	requested := []CreateMount(body.Mounts)
	if raw, set := body.Metadata[mountsMetadata]; set {
		if body.Mounts != nil {
			return nil, invalidMounts("set mounts in the body or in metadata " + mountsMetadata + ", not both")
		}
		for _, entry := range strings.Split(raw, ",") {
			dir, mode, hasMode := strings.Cut(strings.TrimSpace(entry), ":")
			if dir == "" && !hasMode {
				return nil, invalidMounts("metadata " + mountsMetadata + " has an empty entry")
			}
			if hasMode && mode == "" {
				return nil, invalidMounts("a mount of metadata " + mountsMetadata + " ends with ':'; an entry is path, path:ro or path:rw")
			}
			requested = append(requested, CreateMount{Path: dir, Mode: mode})
		}
	}
	if len(requested) == 0 {
		return nil, nil
	}
	if len(requested) > maxCreateMounts {
		return nil, invalidMounts("at most " + strconv.Itoa(maxCreateMounts) + " mounts, got " + strconv.Itoa(len(requested)))
	}
	out := make([]Mount, 0, len(requested))
	for _, m := range requested {
		if len(m.Path) > maxMountPathBytes {
			return nil, invalidMounts("a mount path has " + strconv.Itoa(len(m.Path)) + " bytes, more than " + strconv.Itoa(maxMountPathBytes))
		}
		for _, segment := range strings.Split(m.Path, "/") {
			if len(segment) > maxMountSegmentBytes {
				return nil, invalidMounts("a segment of mount path " + strconv.Quote(m.Path) + " has more than " + strconv.Itoa(maxMountSegmentBytes) + " bytes")
			}
		}
		if !mountPathPattern.MatchString(m.Path) || path.Clean(m.Path) != m.Path {
			return nil, invalidMounts("mount path " + strconv.Quote(m.Path) +
				" must be a clean absolute path of letters, digits, '.', '_', '-' and '/'")
		}
		if pathsOverlap(m.Path, runtimeDir) {
			return nil, invalidMounts("mount path " + m.Path + " is the sandbox runtime's directory " + runtimeDir + ", lies under it or contains it")
		}
		if s := grant.SystemPathOverlapping(m.Path); s != "" {
			return nil, invalidMounts("mount path " + m.Path + " is the system directory " + s + ", lies under it or contains it")
		}
		if r := sandboxlayer.ReservedPath(m.Path); r != "" && r != sharedDir {
			return nil, invalidMounts("mount path " + m.Path + " is the sandbox runtime's directory " + r + ", lies under it or contains it")
		}
		if m.Mode != "" && m.Mode != mountModeReadOnly && m.Mode != mountModeReadWrite {
			return nil, invalidMounts("mount mode " + strconv.Quote(m.Mode) + " of " + m.Path + " is neither ro nor rw")
		}
		for _, other := range out {
			if pathsOverlap(m.Path, other.Path) {
				return nil, invalidMounts("mounts " + other.Path + " and " + m.Path + " overlap")
			}
		}
		out = append(out, Mount{Path: m.Path, ReadWrite: m.Mode == mountModeReadWrite})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

// pathsOverlap reports whether two clean absolute paths are equal or one contains the other.
func pathsOverlap(a, b string) bool {
	return a == b || pathUnder(a, b) || pathUnder(b, a)
}

// pathUnder reports whether the clean absolute path p lies under dir. The root contains every other path.
func pathUnder(p, dir string) bool {
	if dir == "/" {
		return p != "/"
	}
	return strings.HasPrefix(p, dir+"/")
}

// invalidMounts is the 400 error of a malformed mount list.
func invalidMounts(message string) error {
	return grant.Op(http.StatusBadRequest, "invalid_sandbox", message)
}

// checkMounts refuses mounts with 403 mounts_not_allowed for a grant key, for
// a sandbox key that does not hold them (keyAllowsMounts), and
// for a template that is not a user template with workspaceStorage off and
// without hostPath volumes. A mount that equals, contains or lies under a
// path the template mounts is 400 invalid_sandbox.
func checkMounts(who caller, tpl resolvedTemplate, mounts []Mount) error {
	if who.key != nil {
		if err := keyAllowsMounts(who.key, mounts); err != nil {
			return err
		}
	}
	switch {
	case !who.owner && who.key == nil:
		return grant.Op(http.StatusForbidden, "mounts_not_allowed", "a grant key may not request mounts; use a SaFE API key")
	case !tpl.User:
		return grant.Op(http.StatusForbidden, "mounts_not_allowed", "template "+tpl.ID+" is not a user template")
	case !tpl.StorageOff:
		return grant.Op(http.StatusForbidden, "mounts_not_allowed", "template "+tpl.ID+" does not set workspaceStorage off")
	case tpl.HostPaths:
		return grant.Op(http.StatusForbidden, "mounts_not_allowed", "template "+tpl.ID+" has hostPath volumes")
	}
	if m, taken := MountOverlapping(mounts, tpl.MountPaths); m != "" {
		return invalidMounts("mount " + m + " overlaps the mount " + taken + " of template " + tpl.ID)
	}
	return nil
}

// MountOverlapping returns the path of the first of mounts that equals,
// contains or lies under one of the paths taken, and that path as written. A
// path of taken is read from the root of the sandbox. Both are "" when no mount overlaps.
func MountOverlapping(mounts []Mount, taken []string) (mount, at string) {
	for _, m := range mounts {
		for _, t := range taken {
			if t != "" && pathsOverlap(m.Path, path.Clean("/"+t)) {
				return m.Path, t
			}
		}
	}
	return "", ""
}

// formatMounts renders mounts as the mountsMetadata value.
func formatMounts(mounts []Mount) string {
	entries := make([]string, 0, len(mounts))
	for _, m := range mounts {
		mode := mountModeReadOnly
		if m.ReadWrite {
			mode = mountModeReadWrite
		}
		entries = append(entries, m.Path+":"+mode)
	}
	return strings.Join(entries, ",")
}
