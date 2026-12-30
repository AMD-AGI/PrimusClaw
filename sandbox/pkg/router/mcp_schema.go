// SPDX-FileCopyrightText: Advanced Micro Devices, Inc.
// SPDX-License-Identifier: Apache-2.0

package router

import (
	"fmt"
	"math"
	"unicode/utf8"
)

// checkSandboxObject validates an object against its JSON Schema, applies the declared defaults
// and drops the keys that a schema with properties does not declare, as the tool schemas were parsed.
func checkSandboxObject(schema map[string]any, obj map[string]any, path string) error {
	props, declared := schema["properties"].(map[string]any)
	for name, raw := range props {
		prop, _ := raw.(map[string]any)
		if _, present := obj[name]; present || prop == nil {
			continue
		}
		if def, ok := prop["default"]; ok {
			obj[name] = def
		}
	}

	required, _ := schema["required"].([]any)
	for _, r := range required {
		name, _ := r.(string)
		if _, present := obj[name]; !present {
			return fmt.Errorf("%s is required", sandboxFieldPath(path, name))
		}
	}

	additional, hasAdditional := schema["additionalProperties"]
	for name, value := range obj {
		if prop, ok := props[name].(map[string]any); ok {
			if err := checkSandboxValue(prop, value, sandboxFieldPath(path, name)); err != nil {
				return err
			}
			continue
		}
		if declared {
			if !hasAdditional {
				delete(obj, name)
				continue
			}
			if allowed, ok := additional.(bool); ok && !allowed {
				return fmt.Errorf("%s is not allowed", sandboxFieldPath(path, name))
			}
		}
		if extra, ok := additional.(map[string]any); ok {
			if err := checkSandboxValue(extra, value, sandboxFieldPath(path, name)); err != nil {
				return err
			}
		}
	}

	if n, ok := schema["minProperties"].(float64); ok && float64(len(obj)) < n {
		return fmt.Errorf("%s needs at least %v field(s)", sandboxLabel(path), n)
	}
	return nil
}

// checkSandboxValue validates one value against its JSON Schema, applying the defaults of nested objects.
func checkSandboxValue(schema map[string]any, value any, path string) error {
	if t, _ := schema["type"].(string); t != "" && !sandboxTypeMatches(t, value) {
		return fmt.Errorf("%s must be %s", sandboxLabel(path), t)
	}
	if enum, ok := schema["enum"].([]any); ok && !sandboxEnumHas(enum, value) {
		return fmt.Errorf("%s must be one of %v", sandboxLabel(path), enum)
	}

	switch v := value.(type) {
	case float64:
		if lo, ok := schema["minimum"].(float64); ok && v < lo {
			return fmt.Errorf("%s must be at least %v", sandboxLabel(path), lo)
		}
		if hi, ok := schema["maximum"].(float64); ok && v > hi {
			return fmt.Errorf("%s must be at most %v", sandboxLabel(path), hi)
		}
		if lo, ok := schema["exclusiveMinimum"].(float64); ok && v <= lo {
			return fmt.Errorf("%s must be greater than %v", sandboxLabel(path), lo)
		}
	case string:
		if n, ok := schema["minLength"].(float64); ok && float64(utf8.RuneCountInString(v)) < n {
			return fmt.Errorf("%s must be at least %v characters", sandboxLabel(path), n)
		}
	case []any:
		if n, ok := schema["minItems"].(float64); ok && float64(len(v)) < n {
			return fmt.Errorf("%s needs at least %v item(s)", sandboxLabel(path), n)
		}
		if n, ok := schema["maxItems"].(float64); ok && float64(len(v)) > n {
			return fmt.Errorf("%s allows at most %v item(s)", sandboxLabel(path), n)
		}
		if items, ok := schema["items"].(map[string]any); ok {
			for i := range v {
				if err := checkSandboxValue(items, v[i], fmt.Sprintf("%s[%d]", sandboxLabel(path), i)); err != nil {
					return err
				}
			}
		}
	case map[string]any:
		return checkSandboxObject(schema, v, path)
	}
	return nil
}

// sandboxTypeMatches reports whether a decoded JSON value has the JSON Schema type.
func sandboxTypeMatches(schemaType string, value any) bool {
	switch schemaType {
	case "string":
		_, ok := value.(string)
		return ok
	case "boolean":
		_, ok := value.(bool)
		return ok
	case "number":
		_, ok := value.(float64)
		return ok
	case "integer":
		v, ok := value.(float64)
		return ok && v == math.Trunc(v) && !math.IsInf(v, 0)
	case "array":
		_, ok := value.([]any)
		return ok
	case "object":
		_, ok := value.(map[string]any)
		return ok
	}
	return true
}

// sandboxEnumHas reports whether a decoded JSON value is one of the enumerated values.
func sandboxEnumHas(enum []any, value any) bool {
	for _, e := range enum {
		if e == value {
			return true
		}
	}
	return false
}

// sandboxFieldPath joins a parent path and a field name for an error message.
func sandboxFieldPath(parent, name string) string {
	if parent == "" {
		return name
	}
	return parent + "." + name
}

// sandboxLabel names the argument at a path for an error message.
func sandboxLabel(path string) string {
	if path == "" {
		return "arguments"
	}
	return path
}
