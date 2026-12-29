// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** The earlier sessions of one machine, as an Adaptive Card. */
import type { remoteView } from "@primusclaw/personal-agent";

import { type CardMessage, header, message } from "../../cards/kit.js";
import { conversationBlocks } from "./agents-card.js";
import { block, remoteAction } from "./elements.js";

export function earlierCard(view: remoteView.EarlierView): CardMessage {
  const body = [
    header(view.title, { emoji: "session" }),
    ...(view.lead ? [block(view.lead)] : []),
    ...conversationBlocks(view.items),
  ];
  return message(body, view.actions.map(remoteAction));
}
