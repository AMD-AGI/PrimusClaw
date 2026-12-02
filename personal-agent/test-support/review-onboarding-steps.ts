// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The steps of a reviewer's onboarding as the onboarding tests carry them out (`reviewer-onboarding.test.ts`, `review-on-behalf.test.ts`):
 * a person's own chat, a button pressed through the review service's click route, a message and a `/github` command of the reviewer's, the
 * device flow's waits, the identity service as it knows or does not know the reviewer, and the reviewer's steps two and three done.
 */
import assert from "node:assert/strict";

import type { ClickRoute, CommandRoute, InboundMessage, OutMessage, UserRef } from "../packages/core/src/index.js";
import { ALICE_DM, BOB, CONV, PR, groupMessage, saidIn, type HandoffWorld, type ReviewWorld } from "./review-world.js";

export const PR2 = "AMD-AGI/Hyperloom#13";
export const BOB_DM = "personal:aad-b";
export const STEP1 = "还差第 1 步「连接 Primus 账号」";
export const STEP3 = "还差第 3 步「发 `/github auto-merge on` 开启代审授权」";
export const READY = "Bob 已完成授权，可以开始代审了。";

export const dm = (id: string) => ({
  id,
  kind: "personal" as const,
  tenantId: "tenant-1",
  wire: { conversation: { id } },
});

/** How often `text` was said in `conversation`. */
export function times(world: ReviewWorld, conversation: string, text: string): number {
  return saidIn(world.surface, conversation).split(text).length - 1;
}

/** The note cards sent in `conversation`: their text and the data of their buttons. */
export function notes(
  world: ReviewWorld,
  conversation: string,
): { text: string; buttons: Record<string, unknown>[] }[] {
  return world.surface.of(conversation).flatMap((r) => {
    if (!("message" in r)) return [];
    const body = r.message.body;
    if (body.type !== "view" || body.view.name !== "note") return [];
    const model = body.view.model;
    return [{ text: model.text, buttons: (model.buttons ?? []).flatMap((b) => ("data" in b ? [{ ...b.data }] : [])) }];
  });
}

/** The latest button of `op` on a note card in `conversation`. */
export function button(world: ReviewWorld, conversation: string, op: string): Record<string, unknown> {
  const found = notes(world, conversation)
    .flatMap((n) => n.buttons)
    .filter((b) => b.op === op)
    .at(-1);
  assert.ok(found, `no ${op} button in ${conversation}`);
  return found;
}

/** A press of a button, through the review service's own click route; what the card was settled with. */
export async function press(
  world: ReviewWorld,
  who: UserRef,
  conversation: ReturnType<typeof dm> | typeof GROUP,
  data: Record<string, unknown>,
): Promise<(OutMessage | string)[]> {
  const settled: (OutMessage | string)[] = [];
  const route: ClickRoute = {
    sender: who,
    conversation: world.surface.conversation(conversation),
    scope: conversation.kind === "personal" ? "" : conversation.id,
    lang: () => "zh",
    action: {
      type: "action",
      id: `click-${String(world.surface.outbox.length)}`,
      sender: who,
      conversation,
      locale: "",
      clientPlatform: "",
      verb: String(data.primusclaw),
      invoke: true,
      clickVerb: "primusclaw.review_onboarding",
      data,
      cardMessageId: "",
    },
    settle: (card) => {
      settled.push(card);
      return Promise.resolve(true);
    },
  };
  const [clicks] = world.service.routeHandlers().clicks;
  assert.ok(clicks?.verbs.includes(String(data.primusclaw)));
  await clicks?.beforeCredential?.(route);
  await flush();
  return settled;
}

export const GROUP = { id: CONV, kind: "group" as const, tenantId: "tenant-1", wire: { conversation: { id: CONV } } };

/** A message of `who` in their 1:1 chat, as the router sees it first (`remember`), and a `/github` command carried out. */
export async function says(world: ReviewWorld, who: UserRef, text: string): Promise<void> {
  const message: InboundMessage = { ...groupMessage(text, who, [], `m-${who.id}-${text}`, "personal") };
  world.service.remember(message);
  if (text.startsWith("/github ")) {
    const [command] = world.service.routeHandlers().commands;
    const route: CommandRoute = {
      sender: who,
      conversation: world.surface.conversation(dm(`personal:${who.id}`)),
      scope: "",
      lang: () => "zh",
      credential: "",
      message,
    };
    await command?.run(route, text.slice("/github ".length));
  }
  await waitForBinding(world);
}

/** Lets a device flow's sleeps pass, as GitHub's interval asks, and what a message started in the background end. */
export async function waitForBinding(world: ReviewWorld): Promise<void> {
  for (let i = 0; i < 20 && world.clock.pending > 0; i += 1) await world.clock.advance(10_000);
  await world.service.account.idle();
  await flush();
}

/** What runs in the background on answers that are already there (the fakes answer at once) runs to its end. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** The identity service now knows Bob: he confirmed the card (nothing is sent to this worker when he does). */
export function bobConfirms(world: ReviewWorld): void {
  world.identity.know("aad-b", "u-bob", null);
  world.bound.add("aad-b");
}

/** Bob as the identity service did not know him: no binding there, so no token either (his link is kept). */
export function bobUnknown(world: ReviewWorld): void {
  world.identity.users.delete("aad-b");
  world.bound.delete("aad-b");
}

/** Steps 2 and 3 of Bob's, each answered once; the asker told once, with nothing started before she presses. */
export async function bindAndAllow(world: HandoffWorld): Promise<void> {
  // Step 2 by the button under it: the device flow runs as his own /github bind does, and step 3 follows once
  const settled = await press(world, BOB, dm(BOB_DM), button(world, BOB_DM, "bind"));
  assert.equal(settled.length, 1);
  await waitForBinding(world);
  assert.deepEqual(
    world.identity.requests.filter((r) => r.action === "bind").map((r) => r.body.user),
    ["external:teams.microsoft.com|aad-b"],
  );
  assert.equal(times(world, BOB_DM, "Next is step 3 of 3"), 1);
  await world.service.sweepOnboarding();
  assert.equal(times(world, BOB_DM, "Next is step 3 of 3"), 1);
  assert.ok(notes(world, BOB_DM).some((n) => n.buttons.some((b) => b.op === "auto_merge_on")));
  assert.ok(!saidIn(world.surface, ALICE_DM).includes(READY));

  // Step 3: the asker is told where she asked, once, with the button that asks again
  await says(world, BOB, "/github auto-merge on");
  await world.service.sweepOnboarding();
  await says(world, BOB, "谢谢");
  const ready = notes(world, ALICE_DM).filter((n) => n.text.includes(READY));
  assert.equal(ready.length, 1);
  assert.ok(ready[0]?.text.includes(`（${PR}, ${PR2}，review 合入）`), ready[0]?.text ?? "");
  assert.equal(times(world, BOB_DM, "All steps are done. I told Alice"), 1);
}
