// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

import { callSystemOne } from "./client.js";
import { decisionMode, type DecisionConfig } from "./config.js";
import {
  DecisionError, type DecisionFailureReason, type DecisionMode, type DecisionRequest, type DecisionResult,
  type DecisionScenario, type DecisionTarget,
} from "./types.js";

/** `decision` is a call to the decision model, `legacy` the existing path it is compared with, on the same dimensions. */
export type DecisionPath = "decision" | "legacy";

export interface DecisionCallRecord {
  scenario: DecisionScenario;
  /** A configured model name: the decision model's, or the existing path's as `recordLegacy` bounds it. */
  model: string;
  path: DecisionPath;
  outcome: "ok" | DecisionFailureReason;
  seconds: number;
  inputTokens: number;
  outputTokens: number;
}

/** What the runtime reports; the process maps it onto its own metrics. */
export interface DecisionMetrics {
  onCall(call: DecisionCallRecord): void;
  /** A shadow call and the existing path both answered: whether they agreed. */
  onShadowCompared(scenario: DecisionScenario, model: string, agreed: boolean): void;
}

/** The two calls the runtime logs with. Never receives a state, a question, an answer or a credential. */
export interface DecisionLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface DecisionRuntimeDeps {
  config: DecisionConfig;
  metrics: DecisionMetrics;
  logger: DecisionLogger;
  /** Replaceable so a test serves answers without a network. */
  fetch?: typeof fetch;
}

export interface DecisionCallOptions {
  /** The deadline of the call; see `DECISION_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** What the existing path took for one judgement, for the comparison with the decision model. */
export interface LegacyUsage {
  ms: number;
  inputTokens?: number;
  outputTokens?: number;
}

interface CallReport {
  outcome: DecisionCallRecord["outcome"];
  ms: number;
  inputTokens: number;
  outputTokens: number;
  status?: number;
}

/** The longest model name that is passed on as a label. */
const MAX_MODEL_LABEL_CHARS = 64;

/**
 * How many different models `recordLegacy` names before it counts any further one as `other`: the name becomes a label,
 * so a caller that passed something other than a configured model name could otherwise make a series for each value.
 */
const MAX_LEGACY_MODELS = 8;

/** A value that goes into a metric: never negative or not a number, whatever the caller measured. */
function counted(n: number | undefined): number {
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : 0;
}

export class DecisionRuntime {
  private readonly config: DecisionConfig;
  private readonly metrics: DecisionMetrics;
  private readonly logger: DecisionLogger;
  private readonly fetchImpl?: typeof fetch;
  private readonly legacyModels = new Set<string>();

  constructor(deps: DecisionRuntimeDeps) {
    this.config = deps.config;
    this.metrics = deps.metrics;
    this.logger = deps.logger;
    this.fetchImpl = deps.fetch;
  }

  mode(scenario: DecisionScenario): DecisionMode {
    return decisionMode(this.config, scenario);
  }

  /**
   * Ask the decision model, for a scenario whose mode is not `off`: the caller checks {@link mode} first, and a call with
   * the model unset throws a plain Error before anything is sent. Rejects with a {@link DecisionError} on every failure,
   * and the caller takes the scenario's fallback for each of them.
   */
  async ask(
    scenario: DecisionScenario, target: DecisionTarget, request: DecisionRequest, options: DecisionCallOptions = {},
  ): Promise<DecisionResult> {
    if (this.mode(scenario) === "off") throw new Error("the decision model is off: check mode() before ask()");
    const started = Date.now();
    let result: DecisionResult;
    try {
      result = await callSystemOne({
        target, model: this.config.model, request, timeoutMs: options.timeoutMs, fetch: this.fetchImpl,
      });
    } catch (err) {
      if (err instanceof DecisionError) {
        const failure = { outcome: err.reason, ms: Date.now() - started, inputTokens: 0, outputTokens: 0, status: err.status };
        this.report(scenario, request, failure);
      }
      throw err;
    }
    const { inputTokens, outputTokens } = result;
    this.report(scenario, request, { outcome: "ok", ms: Date.now() - started, inputTokens, outputTokens });
    return result;
  }

  private report(scenario: DecisionScenario, request: DecisionRequest, call: CallReport): void {
    const model = this.config.model;
    const { outcome, ms, inputTokens, outputTokens, status } = call;
    this.metrics.onCall({ scenario, model, path: "decision", outcome, seconds: ms / 1000, inputTokens, outputTokens });
    // Model, time, tokens and how many questions: never the state or the questions, which can hold a stranger's text.
    const fields = {
      scenario, model, ms, outcome, input_tokens: inputTokens, output_tokens: outputTokens,
      questions: Object.keys(request.questions).length, ...(status === undefined ? {} : { status }),
    };
    if (outcome === "ok") this.logger.info(fields, "decision.call");
    else this.logger.warn(fields, "decision.call_failed");
  }

  /**
   * Ask beside the existing path and compare, without the existing path ever waiting. For a scenario in `shadow` mode only;
   * otherwise nothing happens. Starts the call and returns at once: the answer, a failure or a hang reach only the metrics
   * and the log, and the call ends at its own deadline. `legacy` is the existing path's own promise, which the caller still
   * awaits; once both have answered, `agrees` says whether they reached the same verdict.
   */
  shadow<L>(
    scenario: DecisionScenario, target: DecisionTarget, request: DecisionRequest, legacy: Promise<L>,
    agrees: (decision: DecisionResult, legacy: Awaited<L>) => boolean, options: DecisionCallOptions = {},
  ): void {
    if (this.mode(scenario) !== "shadow") return;
    const model = this.config.model;
    void Promise.allSettled([this.ask(scenario, target, request, options), legacy])
      .then(([decision, existing]) => {
        if (decision.status === "fulfilled" && existing.status === "fulfilled") {
          this.metrics.onShadowCompared(scenario, model, agrees(decision.value, existing.value));
        }
      })
      .catch(() => this.logger.warn({ scenario, model }, "decision.shadow_compare_failed"));
  }

  /**
   * Record what the existing path took for one judgement, on the dimensions of {@link ask}'s calls, so that the speed and
   * the cost of the two can be compared. `model` is the existing path's, a name from configuration: it is shortened to
   * {@link MAX_MODEL_LABEL_CHARS} characters, and past {@link MAX_LEGACY_MODELS} different names the rest are `other`.
   * Nothing is recorded while the scenario is `off`.
   */
  recordLegacy(scenario: DecisionScenario, model: string, usage: LegacyUsage): void {
    if (this.mode(scenario) === "off") return;
    this.metrics.onCall({
      scenario, model: this.legacyLabel(model), path: "legacy", outcome: "ok", seconds: counted(usage.ms) / 1000,
      inputTokens: counted(usage.inputTokens), outputTokens: counted(usage.outputTokens),
    });
  }

  private legacyLabel(model: string): string {
    const name = model.slice(0, MAX_MODEL_LABEL_CHARS);
    if (!this.legacyModels.has(name) && this.legacyModels.size >= MAX_LEGACY_MODELS) return "other";
    this.legacyModels.add(name);
    return name;
  }
}
