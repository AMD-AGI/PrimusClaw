// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Multi-node provider factory. Multi-node GPU clusters are provisioned through
 * the SaFE Workload API: SaFE owns cluster quota, priority and dispatch, and an
 * InferaDeployment is only meaningful once its dispatcher renders it into a
 * LeaderWorkerSet.
 */

import { SafeMultiNodeProvider } from "./safe-provider.js";
import type { MultiNodeProvider } from "./types.js";

let safeProvider: MultiNodeProvider | null = null;

/** Returns the SaFE multi-node provider singleton. */
export function getSafeMultiNodeProvider(): MultiNodeProvider {
  if (!safeProvider) safeProvider = new SafeMultiNodeProvider();
  return safeProvider;
}

/** Returns the multi-node provider. */
export function getMultiNodeProvider(): MultiNodeProvider {
  return getSafeMultiNodeProvider();
}
