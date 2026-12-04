// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Configure a sandbox Router base before config is imported. Exec and the
 * jobs probe require SANDBOX_ROUTER_URL; the files that import this stub
 * fetch and only need the Router to be named.
 */

process.env.SANDBOX_ROUTER_URL ??= "http://sandbox-router.test";
