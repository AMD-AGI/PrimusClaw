// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// sandboxCall is one request that a tool makes to a route of this Router.
type sandboxCall struct {
	method  string
	path    string
	query   url.Values
	body    any
	headers map[string]string
	binary  bool
	paged   bool
	// shape reshapes the data of a successful call.
	shape func(data any) any
	// context is added to the answer of a failed call.
	context map[string]any
}

// sandboxBuild turns the validated arguments of a tool into the request it makes.
type sandboxBuild func(args map[string]any) (sandboxCall, error)

// sandboxDefaultStates lists the sandbox states a list call asks for when none is given.
const sandboxDefaultStates = "pending,running,paused"

var (
	sandboxIdempotencyKey = regexp.MustCompile(`^[a-z0-9-]{1,255}$`)
	sandboxResourceName   = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
)

// sandboxCreateCredentials lists the fields of a create answer that are left out.
var sandboxCreateCredentials = []string{"envdAccessToken", "sshPrivateKey"}

// sandboxBuilders maps each tool of the catalog to the request it makes.
var sandboxBuilders = map[string]sandboxBuild{
	"sandbox_create":             buildSandboxCreate,
	"sandbox_list":               buildSandboxList,
	"sandbox_get":                buildSandboxGet,
	"sandbox_set_timeout":        buildSandboxSetTimeout,
	"sandbox_kill":               buildSandboxKill,
	"sandbox_get_network":        buildSandboxGetNetwork,
	"sandbox_set_network":        buildSandboxSetNetwork,
	"sandbox_key_create":         buildSandboxKeyCreate,
	"sandbox_key_list":           buildSandboxKeyList,
	"sandbox_key_revoke":         buildSandboxKeyRevoke,
	"sandbox_key_list_sandboxes": buildSandboxKeyListSandboxes,
	"sandbox_key_kill_sandbox":   buildSandboxKeyKillSandbox,
	"template_create":            buildTemplateCreate,
	"template_list":              buildTemplateList,
	"template_get":               buildTemplateGet,
	"template_update":            buildTemplateUpdate,
	"template_delete":            buildTemplateDelete,
	"sandbox_gpu_status":         buildSandboxGPUStatus,
	"sandbox_jobs_status":        buildSandboxJobsStatus,
	"sandbox_health":             buildSandboxHealth,
	"admin_owner_policy_list":    buildOwnerPolicyList,
	"admin_owner_policy_get":     buildOwnerPolicyGet,
	"admin_owner_policy_put":     buildOwnerPolicyPut,
	"admin_owner_policy_delete":  buildOwnerPolicyDelete,
	"admin_user_quota_get":       buildUserQuotaGet,
	"admin_user_quota_put":       buildUserQuotaPut,
	"admin_user_quota_delete":    buildUserQuotaDelete,
	"admin_default_quota_get":    buildDefaultQuotaGet,
	"admin_default_quota_put":    buildDefaultQuotaPut,
}

// argString returns a string argument, or "" when it is absent.
func argString(args map[string]any, key string) string {
	s, _ := args[key].(string)
	return s
}

// segment escapes one path segment and refuses the dot segments that a URL resolves to another path.
func segment(value string) (string, error) {
	if value == "." || value == ".." {
		return "", errors.New("an identifier must not be . or ..")
	}
	return url.PathEscape(value), nil
}

// pathOf fills a format with the escaped string arguments named by keys.
func pathOf(format string, args map[string]any, keys ...string) (string, error) {
	values := make([]any, len(keys))
	for i, key := range keys {
		s, err := segment(argString(args, key))
		if err != nil {
			return "", err
		}
		values[i] = s
	}
	return fmt.Sprintf(format, values...), nil
}

// invocationPath builds the data-plane path of an endpoint of a CodeInterpreter.
func invocationPath(args map[string]any, endpoint string) (string, error) {
	namespace, name := argString(args, "namespace"), argString(args, "codeInterpreter")
	if !sandboxResourceName.MatchString(namespace) || !sandboxResourceName.MatchString(name) {
		return "", errors.New("a namespace and a CodeInterpreter name may hold only letters, digits, '.', '_' and '-'")
	}
	ns, err := segment(namespace)
	if err != nil {
		return "", err
	}
	cn, err := segment(name)
	if err != nil {
		return "", err
	}
	if !strings.HasPrefix(endpoint, "/") {
		endpoint = "/" + endpoint
	}
	return fmt.Sprintf("/v1/namespaces/%s/code-interpreters/%s/invocations%s", ns, cn, endpoint), nil
}

// sandboxTruthy reports whether a decoded JSON value is truthy as in JavaScript.
func sandboxTruthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case string:
		return v != ""
	case bool:
		return v
	case float64:
		return v != 0
	}
	return true
}

// setQuery adds a query parameter unless the value is absent or empty.
func setQuery(query url.Values, key string, value any) {
	switch v := value.(type) {
	case string:
		if v != "" {
			query.Set(key, v)
		}
	case float64:
		query.Set(key, strconv.FormatFloat(v, 'f', -1, 64))
	case bool:
		query.Set(key, strconv.FormatBool(v))
	}
}

// createResult removes the credentials from a create answer and names the ones it left out.
func createResult(data any, idempotencyKey string) any {
	all, ok := data.(map[string]any)
	if !ok {
		return data
	}
	out := make(map[string]any, len(all)+2)
	for k, v := range all {
		if !sandboxIsCredential(k) {
			out[k] = v
		}
	}
	out["idempotencyKey"] = idempotencyKey
	var omitted []string
	for _, field := range sandboxCreateCredentials {
		if sandboxTruthy(all[field]) {
			omitted = append(omitted, field)
		}
	}
	if len(omitted) > 0 {
		out["omittedCredentials"] = omitted
	}
	return out
}

// sandboxIsCredential reports whether a field of a create answer is a credential.
func sandboxIsCredential(field string) bool {
	for _, c := range sandboxCreateCredentials {
		if c == field {
			return true
		}
	}
	return false
}

// buildSandboxCreate builds a create that replays on Idempotency-Key and marks the sandbox as asynchronous.
func buildSandboxCreate(args map[string]any) (sandboxCall, error) {
	key := argString(args, "idempotencyKey")
	if !sandboxIdempotencyKey.MatchString(key) {
		return sandboxCall{}, errors.New("the idempotency key must be 1 to 255 characters of a-z, 0-9, or -")
	}
	body := make(map[string]any, len(args))
	for k, v := range args {
		body[k] = v
	}
	delete(body, "idempotencyKey")
	delete(body, "workspace")
	delete(body, "metadata")

	metadata := map[string]any{}
	if m, ok := args["metadata"].(map[string]any); ok {
		for k, v := range m {
			metadata[k] = v
		}
	}
	if ws := argString(args, "workspace"); ws != "" {
		metadata["agent-sandbox.io/workspace"] = ws
	}
	metadata["agent-sandbox.io/async"] = "true"
	body["metadata"] = metadata

	return sandboxCall{
		method:  http.MethodPost,
		path:    "/sandboxes",
		body:    body,
		headers: map[string]string{"Idempotency-Key": key},
		shape:   func(data any) any { return createResult(data, key) },
		context: map[string]any{"idempotencyKey": key},
	}, nil
}

// buildSandboxList builds a paged list of sandboxes, filtered by state and metadata.
func buildSandboxList(args map[string]any) (sandboxCall, error) {
	filter, err := url.ParseQuery(argString(args, "metadata"))
	if err != nil {
		return sandboxCall{}, errors.New("invalid_metadata_query: metadata query is not encoded")
	}
	if all, ok := args["allUsers"].(bool); ok && all {
		filter.Set("agent-sandbox.io/scope", "all")
	}
	state := sandboxDefaultStates
	if s, ok := args["state"].(string); ok {
		state = s
	}
	query := url.Values{}
	setQuery(query, "state", state)
	setQuery(query, "metadata", filter.Encode())
	setQuery(query, "limit", args["limit"])
	setQuery(query, "nextToken", args["nextToken"])
	return sandboxCall{method: http.MethodGet, path: "/ext/v1/sandboxes", query: query, paged: true}, nil
}

// buildSandboxGet builds a read of one sandbox.
func buildSandboxGet(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/ext/v1/sandboxes/%s", args, "sandboxID")
	return sandboxCall{method: http.MethodGet, path: path}, err
}

// buildSandboxSetTimeout builds a change of the timeout of a running sandbox.
func buildSandboxSetTimeout(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/sandboxes/%s/timeout", args, "sandboxID")
	return sandboxCall{method: http.MethodPost, path: path, body: map[string]any{"timeout": args["timeout"]}}, err
}

// buildSandboxKill builds the termination of a sandbox.
func buildSandboxKill(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/sandboxes/%s", args, "sandboxID")
	return sandboxCall{method: http.MethodDelete, path: path}, err
}

// buildSandboxGetNetwork builds a read of the egress policy of a sandbox.
func buildSandboxGetNetwork(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/ext/v1/sandboxes/%s/network", args, "sandboxID")
	return sandboxCall{method: http.MethodGet, path: path}, err
}

// buildSandboxSetNetwork builds a change of the egress policy of a sandbox.
func buildSandboxSetNetwork(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/ext/v1/sandboxes/%s/network", args, "sandboxID")
	return sandboxCall{method: http.MethodPut, path: path, body: map[string]any{"policy": args["policy"]}}, err
}

// buildSandboxKeyCreate builds the issue of a sandbox key from the arguments.
func buildSandboxKeyCreate(args map[string]any) (sandboxCall, error) {
	return sandboxCall{method: http.MethodPost, path: "/ext/v1/keys", body: args}, nil
}

// buildSandboxKeyList builds a list of the sandbox keys of the caller.
func buildSandboxKeyList(map[string]any) (sandboxCall, error) {
	return sandboxCall{method: http.MethodGet, path: "/ext/v1/keys"}, nil
}

// buildSandboxKeyRevoke builds the revocation of a sandbox key.
func buildSandboxKeyRevoke(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/ext/v1/keys/%s", args, "keyID")
	return sandboxCall{method: http.MethodDelete, path: path}, err
}

// buildSandboxKeyListSandboxes builds a paged list of the sandboxes created by a sandbox key.
func buildSandboxKeyListSandboxes(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/ext/v1/keys/%s/sandboxes", args, "keyID")
	if err != nil {
		return sandboxCall{}, err
	}
	state := sandboxDefaultStates
	if s, ok := args["state"].(string); ok {
		state = s
	}
	query := url.Values{}
	setQuery(query, "state", state)
	setQuery(query, "metadata", args["metadata"])
	setQuery(query, "limit", args["limit"])
	setQuery(query, "nextToken", args["nextToken"])
	return sandboxCall{method: http.MethodGet, path: path, query: query, paged: true}, nil
}

// buildSandboxKeyKillSandbox builds the termination of one sandbox created by a sandbox key.
func buildSandboxKeyKillSandbox(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/ext/v1/keys/%s/sandboxes/%s", args, "keyID", "sandboxID")
	return sandboxCall{method: http.MethodDelete, path: path}, err
}

// buildTemplateCreate builds the creation of a template from the arguments.
func buildTemplateCreate(args map[string]any) (sandboxCall, error) {
	return sandboxCall{method: http.MethodPost, path: "/ext/v1/templates", body: args}, nil
}

// buildTemplateList builds a filtered, paged list of templates.
func buildTemplateList(args map[string]any) (sandboxCall, error) {
	query := url.Values{}
	for k, v := range args {
		setQuery(query, k, v)
	}
	return sandboxCall{method: http.MethodGet, path: "/ext/v1/templates", query: query}, nil
}

// buildTemplateGet builds a read of one template.
func buildTemplateGet(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/ext/v1/templates/%s/%s", args, "namespace", "name")
	return sandboxCall{method: http.MethodGet, path: path}, err
}

// buildTemplateUpdate builds the replacement of the spec of a template.
func buildTemplateUpdate(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/ext/v1/templates/%s/%s", args, "namespace", "name")
	if err != nil {
		return sandboxCall{}, err
	}
	body := map[string]any{"spec": args["spec"]}
	if public, ok := args["public"]; ok {
		body["public"] = public
	}
	return sandboxCall{method: http.MethodPut, path: path, body: body}, nil
}

// buildTemplateDelete builds the deletion of a template.
func buildTemplateDelete(args map[string]any) (sandboxCall, error) {
	path, err := pathOf("/ext/v1/templates/%s/%s", args, "namespace", "name")
	return sandboxCall{method: http.MethodDelete, path: path}, err
}

// buildInvocation builds a GET to an endpoint of a sandbox's CodeInterpreter, addressed by the sandbox session.
func buildInvocation(endpoint string) sandboxBuild {
	return func(args map[string]any) (sandboxCall, error) {
		path, err := invocationPath(args, endpoint)
		return sandboxCall{
			method:  http.MethodGet,
			path:    path,
			headers: map[string]string{"x-session-id": argString(args, "sandboxID")},
		}, err
	}
}

var (
	buildSandboxGPUStatus  = buildInvocation("/api/gpu/status")
	buildSandboxJobsStatus = buildInvocation("/api/jobs")
	buildSandboxHealth     = buildInvocation("/health")
)

const ownerPolicyTemplates = "/v1/admin/owner-policy/templates"

// buildOwnerPolicyList builds a list of the owner policy templates.
func buildOwnerPolicyList(map[string]any) (sandboxCall, error) {
	return sandboxCall{method: http.MethodGet, path: ownerPolicyTemplates}, nil
}

// buildOwnerPolicyGet builds a read of one owner policy template.
func buildOwnerPolicyGet(args map[string]any) (sandboxCall, error) {
	path, err := pathOf(ownerPolicyTemplates+"/%s", args, "name")
	return sandboxCall{method: http.MethodGet, path: path}, err
}

// buildOwnerPolicyPut builds the replacement of one owner policy template.
func buildOwnerPolicyPut(args map[string]any) (sandboxCall, error) {
	path, err := pathOf(ownerPolicyTemplates+"/%s", args, "name")
	if err != nil {
		return sandboxCall{}, err
	}
	template, _ := args["template"].(map[string]any)
	body := make(map[string]any, len(template)+1)
	for k, v := range template {
		body[k] = v
	}
	body["name"] = args["name"]
	return sandboxCall{method: http.MethodPut, path: path, body: body}, nil
}

// buildOwnerPolicyDelete builds the deletion of one owner policy template.
func buildOwnerPolicyDelete(args map[string]any) (sandboxCall, error) {
	path, err := pathOf(ownerPolicyTemplates+"/%s", args, "name")
	return sandboxCall{method: http.MethodDelete, path: path}, err
}

const ownerPolicyOwners = "/v1/admin/owner-policy/owners/%s"

// workspaceQuery returns the workspace query of an owner policy call.
func workspaceQuery(args map[string]any) url.Values {
	query := url.Values{}
	setQuery(query, "workspace", args["workspace"])
	return query
}

// buildUserQuotaGet builds a read of the quota set of one user.
func buildUserQuotaGet(args map[string]any) (sandboxCall, error) {
	path, err := pathOf(ownerPolicyOwners, args, "userID")
	return sandboxCall{method: http.MethodGet, path: path, query: workspaceQuery(args)}, err
}

// buildUserQuotaPut builds the replacement of the quota set of one user.
func buildUserQuotaPut(args map[string]any) (sandboxCall, error) {
	path, err := pathOf(ownerPolicyOwners, args, "userID")
	return sandboxCall{method: http.MethodPut, path: path, query: workspaceQuery(args), body: args["quota"]}, err
}

// buildUserQuotaDelete builds the deletion of the quota set of one user.
func buildUserQuotaDelete(args map[string]any) (sandboxCall, error) {
	path, err := pathOf(ownerPolicyOwners, args, "userID")
	return sandboxCall{method: http.MethodDelete, path: path, query: workspaceQuery(args)}, err
}

const ownerPolicyDefault = "/v1/admin/owner-policy/default"

// buildDefaultQuotaGet builds a read of the default quota.
func buildDefaultQuotaGet(args map[string]any) (sandboxCall, error) {
	return sandboxCall{method: http.MethodGet, path: ownerPolicyDefault, query: workspaceQuery(args)}, nil
}

// buildDefaultQuotaPut builds the replacement of the default quota.
func buildDefaultQuotaPut(args map[string]any) (sandboxCall, error) {
	return sandboxCall{method: http.MethodPut, path: ownerPolicyDefault, query: workspaceQuery(args), body: args["quota"]}, nil
}
