// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/** A decision model scripted: the answers it gives to the questions a request asks (System One's response). */
import { own } from "@primusclaw/personal-agent";

/** What the decision model answers: a number for a yes or no question, [option, probability] for a choice. */
export type Script = Readonly<Record<string, number | readonly [string, number]>>;
export interface Asked {
  readonly state: string;
  readonly questions: Readonly<
    Record<string, { type: string; instructions?: string; criteria?: Record<string, string> }>
  >;
}

export function answersOf(asked: Asked, script: Script): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(asked.questions).map(([id, question]): [string, unknown] => {
      const said = own(script, id);
      if (question.type === "noul") return [id, { type: "noul", noul: typeof said === "number" ? said : 0 }];
      const [option, p]: readonly [string, number] =
        typeof said === "number" || said === undefined ? ["none", 1] : said;
      const rest = Object.keys(question.criteria ?? {}).filter((o) => o !== option);
      const share = (1 - p) / Math.max(1, rest.length);
      const probabilities = Object.fromEntries([[option, p], ...rest.map((o) => [o, share] as const)]);
      return [id, { type: "choice", choice: option, confidence: p, probabilities }];
    }),
  );
}
