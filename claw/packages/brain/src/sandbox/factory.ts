// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Sandbox provider factory: SafeWorkloadProvider (SaFE Workload API), held as
 * a singleton.
 */

import type { SandboxProvider } from "./provider.js";
import { SafeWorkloadProvider } from "./safe-workload-provider.js";

let safeWorkload: SandboxProvider | null = null;

/** Returns the SaFE workload provider singleton. */
export function getSafeWorkloadProvider(): SandboxProvider {
  if (!safeWorkload) safeWorkload = new SafeWorkloadProvider();
  return safeWorkload;
}

/**
 * Override the provider singleton; returns the call that puts it back.
 *
 * The same seam bindContainerProbeEffects and bindHandsKv offer, for the reason
 * they exist: teardown's behaviour is decided entirely by what `stop` does, and
 * with no way to say what that is, the only part of destroyHands a test could
 * reach was its KV helper. The paths that matter -- a stop that fails, and one
 * this deployment cannot issue at all -- were untestable.
 */
export function bindSandboxProviders(over: {
  safeWorkload?: SandboxProvider;
}): () => void {
  const prevSafe = safeWorkload;
  if (over.safeWorkload) safeWorkload = over.safeWorkload;
  return () => { safeWorkload = prevSafe; };
}
