// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * Name the page where a user binds their model key before Brain's configuration is read: config.ts reads each setting once, when it
 * is first imported, and ESM runs the imports of a test file in order, so this module goes first.
 */

process.env.CLAW_ASSISTANT_KEY_BINDING_URL = " https://console.example.com/llm-gateway ";
