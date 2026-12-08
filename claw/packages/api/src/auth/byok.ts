// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import {
  BYOK_VERIFY_API_STYLE,
  BYOK_VERIFY_MODELS_URL,
  MEMORY_LLM_BASE_URL,
  OPENAI_BASE_URL,
  type LlmApiStyle,
} from "../config.js";
import { AuthServiceMisconfiguredError } from "./safe-client.js";

interface ByokVerifyTarget {
  url: string;
  apiStyle: LlmApiStyle;
}

/** Normalize an LLM base URL to its models endpoint. */
function toModelsUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  if (base.endsWith("/models")) return base;
  if (base.endsWith("/v1")) return `${base}/models`;
  return `${base}/v1/models`;
}

/** Parse the optional explicit verification protocol and reject typos. */
function configuredVerifyApiStyle(): LlmApiStyle | undefined {
  const value = BYOK_VERIFY_API_STYLE.trim();
  if (!value) return undefined;
  if (value === "anthropic" || value === "openai") return value;
  throw new AuthServiceMisconfiguredError(
    "BYOK_VERIFY_API_STYLE must be either \"anthropic\" or \"openai\"",
  );
}

/** Require an explicit protocol when the endpoint source is ambiguous. */
function requireVerifyApiStyle(apiStyle: LlmApiStyle | undefined): LlmApiStyle {
  if (apiStyle) return apiStyle;
  throw new AuthServiceMisconfiguredError(
    "BYOK_VERIFY_API_STYLE is required when BYOK verification does not use OPENAI_BASE_URL; " +
      "set it to \"openai\" for LiteLLM/OpenAI-compatible gateways or \"anthropic\" for native Anthropic",
  );
}

/** Resolve the verification URL and protocol together to keep auth headers aligned. */
function resolveByokVerifyTarget(): ByokVerifyTarget {
  const configuredStyle = configuredVerifyApiStyle();
  const explicitUrl = BYOK_VERIFY_MODELS_URL.trim();
  if (explicitUrl) {
    // Existing Secrets predate BYOK_VERIFY_API_STYLE. Preserve their gateway
    // behavior only when raw OPENAI_BASE_URL makes the protocol unambiguous.
    // Anthropic/Memory URLs may point to either native Anthropic or LiteLLM,
    // so fail closed instead of rejecting a valid key with the wrong header.
    const inferredStyle = OPENAI_BASE_URL.trim() ? "openai" : undefined;
    return {
      url: explicitUrl,
      apiStyle: requireVerifyApiStyle(configuredStyle ?? inferredStyle),
    };
  }

  if (OPENAI_BASE_URL.trim()) {
    return {
      url: toModelsUrl(OPENAI_BASE_URL),
      apiStyle: configuredStyle ?? "openai",
    };
  }

  if (MEMORY_LLM_BASE_URL.trim()) {
    return {
      url: toModelsUrl(MEMORY_LLM_BASE_URL),
      apiStyle: requireVerifyApiStyle(configuredStyle),
    };
  }

  throw new AuthServiceMisconfiguredError(
    "OPENAI_BASE_URL, MEMORY_LLM_BASE_URL, or BYOK_VERIFY_MODELS_URL is required for BYOK verification",
  );
}

/** Build the upstream auth headers for the resolved verification protocol. */
function verifyHeaders(apiKey: string, apiStyle: LlmApiStyle): Record<string, string> {
  if (apiStyle === "anthropic") {
    return { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
  }
  return { Authorization: `Bearer ${apiKey}` };
}

/**
 * Where the gateway lists its models, and the headers that present `apiKey` to
 * it. The gateway and protocol come from BYOK_VERIFY_MODELS_URL /
 * BYOK_VERIFY_API_STYLE, else OPENAI_BASE_URL, else MEMORY_LLM_BASE_URL.
 *
 * Throws AuthServiceMisconfiguredError when no gateway is configured.
 */
export function gatewayModelsRequest(apiKey: string): { url: string; headers: Record<string, string> } {
  const target = resolveByokVerifyTarget();
  return { url: target.url, headers: verifyHeaders(apiKey, target.apiStyle) };
}
