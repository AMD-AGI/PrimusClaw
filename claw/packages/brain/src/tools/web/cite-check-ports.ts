// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The network and the model a run's citation check uses (`tools/cite-check.ts`): pages read with the run's own `web_fetch`, so the
 * check opens nothing that tool would not (its address guards, its denylist, its cache), and the judge asked on the model that
 * summarizes fetched pages, or on a decision model (`@claw/utils`, `decision/`) where `DECISION_MODEL` and `DECISION_LIVE` say so.
 */
import pino from "pino";
import { DecisionError, type DecisionRequest, type DecisionResult, type DecisionRuntime } from "@claw/utils";
import { CITE_CHECK_MODEL, WEB_FETCH_SUMMARIZE_MODEL } from "../../config.js";
import { decisions, decisionTarget } from "../../llm/decision.js";
import { judgePrompt, parseVerdicts, type CheckedPage, type CiteCheckPorts } from "../cite-check.js";
import type { WebFetchService } from "./fetch.js";
import type { WebToolContext, WebToolOutcome } from "./types.js";

/**
 * The judge's output budget. A gateway model that thinks first spends it before it answers: at 1024, claude-haiku-5.5 returned an
 * empty reply cut at max_tokens for batches of 14 and 15 statements (6 of 6 tries), and every statement of those batches
 * went out unverified; at 4096 it answered 6 of 6.
 */
export const CITE_CHECK_JUDGE_MAX_TOKENS = 4096;

/** The most parts of one page read (each `WEB_FETCH_MAX_OUTPUT_CHARS`): a long page's support may be past its first part. */
export const CITE_CHECK_PAGE_PARTS = 3;

/** The body of a `web_fetch` answer, without its header. */
function bodyOf(answer: string): string {
  const at = answer.indexOf("\n---\n");
  return at >= 0 ? answer.slice(at + 5) : answer;
}

/** The page at `url` as `web_fetch` reads it: one redirect to another host followed, up to `CITE_CHECK_PAGE_PARTS` parts. */
export async function readCitedPage(fetch: WebFetchService, url: string): Promise<CheckedPage> {
  let at = url;
  let parts: string[] = [];
  for (let hop = 0; hop < 2; hop++) {
    parts = [];
    let offset = 0;
    let redirected = false;
    for (let part = 0; part < CITE_CHECK_PAGE_PARTS; part++) {
      const outcome: WebToolOutcome = { isError: false };
      const answer = await fetch.execute(offset ? { url: at, offset } : { url: at }, outcome);
      if (outcome.isError || answer.startsWith("Error:")) return { ok: false };
      if (answer.startsWith("REDIRECT DETECTED")) {
        const next = answer.match(/^Redirected URL: (\S+)$/m)?.[1];
        if (!next || part > 0) return { ok: false };
        at = next;
        redirected = true;
        break;
      }
      parts.push(bodyOf(answer));
      // Read on only when the header says there is more: the page's own text never decides where the next read starts.
      const header = answer.slice(0, Math.max(0, answer.indexOf("\n---\n")));
      const more = header.match(/Call web_fetch again with offset=(\d+)/);
      if (!more) break;
      offset = Number(more[1]);
    }
    if (!redirected) break;
  }
  const text = parts.join("\n");
  return text.trim() ? { ok: true, text } : { ok: false };
}

const logger = pino({ name: "cite-check" });

/** The judge's model: CITE_CHECK_MODEL, or the page summarizer's when it is blank. */
export function citeCheckModel(): string {
  return CITE_CHECK_MODEL.trim() || WEB_FETCH_SUMMARIZE_MODEL;
}

type JudgeInput = Parameters<CiteCheckPorts["judge"]>[0];

/**
 * The yes probability from which the decision model counts a page as supporting a statement. A placeholder at the model's own
 * midpoint: its probabilities have a scale of their own for this question, so none is taken from elsewhere. It is calibrated
 * in T5, the evaluation step of the decision-model rollout, on labelled statements and pages of our own, before this
 * judge is made live.
 */
export const CITE_CHECK_SUPPORT_MIN = 0.5;

/** What a yes and a no mean, the distinction `judgePrompt` draws for the model judge. It is in the question: the gateway refuses `criteria` on a yes/no question. */
const SUPPORT_QUESTION = "Does the page support this statement? It does when the page states the statement, or states the facts it "
  + "is built on (numbers, versions, dates and names must match). It does not when the page does not mention the statement, "
  + "contradicts it or only hints at it.";

/** Question ids are the statements' positions, so an answer is matched to its statement by order alone. */
function questionId(position: number): string {
  return `s${position + 1}`;
}

/**
 * The decision model's request for one judgement: the page as the state, one yes/no question for each statement. A question
 * carries what `judgePrompt` gives the model judge: the statement, its whole line when that says more, and the number of
 * sources it cites when more than one. The page is a stranger's text and the model does not resist instructions in it; as with
 * the model judge, all a page can do is change whether its own statements count as supported.
 */
export function decisionRequest({ url, page, claims, contexts = [], sourceCounts = [] }: JudgeInput): DecisionRequest {
  const questions = Object.fromEntries(claims.map((claim, i) => {
    const line = contexts[i];
    const lineNote = line && line !== claim ? `\nIts line in the report: ${line}` : "";
    const several = (sourceCounts[i] ?? 1) > 1 ? `\nIt cites ${sourceCounts[i]} sources; this page need support only its own part.` : "";
    return [questionId(i), { type: "noul" as const, instructions: `${SUPPORT_QUESTION}\nStatement: ${claim}${lineNote}${several}` }];
  }));
  return { state: `Page address: ${url}\n<page>\n${page}\n</page>`, questions };
}

/** For each of the `count` statements, whether the decision model's yes reaches {@link CITE_CHECK_SUPPORT_MIN}. */
function verdictsOf(result: DecisionResult, count: number): boolean[] {
  return Array.from({ length: count }, (_, i) => {
    const answer = result.answers[questionId(i)];
    return answer.type === "noul" && answer.yes >= CITE_CHECK_SUPPORT_MIN;
  });
}

/**
 * The decision model's judge: one question for each statement of `input`, answered in one call. Null for any failure to answer
 * (a timeout, a refusal, an answer that does not fit the questions), as the model judge gives null for one; `checkReport` then
 * asks once more and marks what is still undecided as not checked. The runtime has counted and logged the failure.
 */
export async function decisionJudge(runtime: DecisionRuntime, ctx: WebToolContext, input: JudgeInput): Promise<boolean[] | null> {
  try {
    return verdictsOf(await runtime.ask("cite_check", decisionTarget(ctx), decisionRequest(input)), input.claims.length);
  } catch (err) {
    if (err instanceof DecisionError) return null;
    throw err;
  }
}

/** The model judge: `judgePrompt` put to the check's model. What it takes is recorded beside the decision model's, while there is one. */
async function modelJudge(runtime: DecisionRuntime, ctx: WebToolContext, input: JudgeInput, signal: AbortSignal): Promise<boolean[] | null> {
  const { url, page, claims, contexts, sourceCounts } = input;
  const { system, user } = judgePrompt(url, page, claims, contexts, sourceCounts);
  const model = citeCheckModel();
  const t0 = Date.now();
  const resp = await ctx.anthropic.messages.create(
    { model, max_tokens: CITE_CHECK_JUDGE_MAX_TOKENS, system, messages: [{ role: "user", content: user }] },
    { signal },
  );
  const usage = resp.usage as unknown as Record<string, number>;
  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;
  ctx.sessionCost.addUsage({
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read: usage.cache_read_input_tokens ?? 0,
    cache_create: usage.cache_creation_input_tokens ?? 0,
  });
  const text = resp.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");
  const verdicts = parseVerdicts(text, claims.length);
  const ms = Date.now() - t0;
  // What one judgement costs and takes, for the judge's model to be chosen on: tokens and time, never the page or the statements.
  logger.info({
    model, ms, statements: claims.length, input_tokens: inputTokens, output_tokens: outputTokens, answered: verdicts !== null,
  }, "cite_check.judge_call");
  runtime.recordLegacy("cite_check", model, { ms, inputTokens, outputTokens });
  return verdicts;
}

/**
 * Ask the decision model the same judgement beside the model judge, and only record whether every statement got the same verdict.
 * Nothing here is awaited by the check or can throw into it: the answer, a failure and a hang reach the metrics and the log only.
 */
function shadowJudge(runtime: DecisionRuntime, ctx: WebToolContext, input: JudgeInput, model: Promise<boolean[] | null>): void {
  try {
    // A model judge that gave no answer has nothing to agree with: its promise is rejected here, so that no comparison is made.
    const answered = model.then((verdicts) => {
      if (!verdicts) throw new Error("the model judge gave no answer");
      return verdicts;
    });
    // The shadow settles `answered`; if it throws before it can, nothing would, and a rejection nobody handles ends the process.
    answered.catch(() => undefined);
    runtime.shadow("cite_check", decisionTarget(ctx), decisionRequest(input), answered, (decision, legacy) => {
      const disagreed = verdictsOf(decision, legacy.length).filter((verdict, i) => verdict !== legacy[i]).length;
      logger.info({ statements: legacy.length, disagreed }, "cite_check.shadow_compared");
      return disagreed === 0;
    });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "cite_check.shadow_failed");
  }
}

/**
 * The check's ports for a run with web fetch on: null when it has none (`parseCiteCheck` then fails every page). The judge is the
 * model judge while the decision model is off (`DECISION_MODEL` blank) or only shadows this scenario, with the shadow asked beside
 * it; it is the decision model's once `cite_check` is in `DECISION_LIVE`. `runtime` is replaceable for a test.
 */
export function webCiteCheckPorts(
  fetch: WebFetchService | undefined, ctx: WebToolContext | undefined, runtime: DecisionRuntime = decisions,
): CiteCheckPorts | null {
  if (!fetch || !ctx) return null;
  return {
    fetchPage: (url) => readCitedPage(fetch, url),
    judge: (input, signal) => {
      const mode = runtime.mode("cite_check");
      if (mode === "live") return decisionJudge(runtime, ctx, input);
      const model = modelJudge(runtime, ctx, input, signal);
      if (mode === "shadow") shadowJudge(runtime, ctx, input, model);
      return model;
    },
  };
}
