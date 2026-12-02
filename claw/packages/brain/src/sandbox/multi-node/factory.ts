// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Multi-node provider factory. Multi-node GPU clusters are created as cluster
 * sandboxes through the sandbox E2B control plane, which charges their GPUs
 * and creates the SaFE Workload; session teardown still finds them through
 * the SaFE workload list.
 */

import { E2bMultiNodeProvider } from "./e2b-provider.js";
import type { MultiNodeProvider } from "./types.js";

let provider: MultiNodeProvider | null = null;

/** Returns the multi-node provider singleton. */
export function getSafeMultiNodeProvider(): MultiNodeProvider {
  if (!provider) provider = new E2bMultiNodeProvider();
  return provider;
}

/** Returns the multi-node provider. */
export function getMultiNodeProvider(): MultiNodeProvider {
  return getSafeMultiNodeProvider();
}
