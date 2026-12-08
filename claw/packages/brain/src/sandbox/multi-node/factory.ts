// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Multi-node provider factory. Multi-node GPU clusters are cluster sandboxes
 * of the sandbox E2B control plane, created, listed and deleted through it.
 */

import { E2bMultiNodeProvider } from "./e2b-provider.js";
import type { MultiNodeProvider } from "./types.js";

let provider: MultiNodeProvider | null = null;

/** Returns the multi-node provider singleton. */
export function getMultiNodeProvider(): MultiNodeProvider {
  if (!provider) provider = new E2bMultiNodeProvider();
  return provider;
}
