// Copyright Advanced Micro Devices, Inc.
// SPDX-License-Identifier: MIT

/**
 * The words of a review request the rules and the assistant's understanding both read (github_review.py): "review 合入",
 * a review-only ask, and a model named in the text. Parsing a whole request is the review delegation's.
 */
import { pyRegExp } from "../text/py-regex.js";
import { PY_SPACE, pyRstrip } from "../text/py-text.js";
import { bareName } from "./text/unicode.js";

/** A model id as a request writes it. */
export const MODEL_ID = "[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,99}";
const MODEL_FIELD_SOURCE = `(?<![A-Za-z0-9_])(?:model|模型)\\s*[:：=]\\s*(?P<model>${MODEL_ID})`;

/** "model: X" (or 模型：X) anywhere in a text, read as Python's `re.I` pattern (İ and ı fold to i); a new pattern each call. */
export function modelFieldPattern(): RegExp {
  return pyRegExp(MODEL_FIELD_SOURCE, "gi");
}

/** A hint of a model written in a way `modelFieldPattern` does not read: "用 X", or the word "model". */
const MODEL_HINT = /(?:\bmodel\b|模型|用\s*[A-Za-z0-9])/iu;

/**
 * The model a text writes ("model: X", 模型：X): "" when it writes none; undefined when it seems to write one in a way this
 * does not read ("用 X"), which only a reader of the whole text can settle.
 */
export function modelWritten(text: string): string | undefined {
  const written = modelFieldPattern().exec(text)?.groups?.model;
  if (written !== undefined) return written;
  return MODEL_HINT.test(text) ? undefined : "";
}

/** "review 合入", and the same with 并 / 并且 / 和 / 与 / 、 / 然后 between (Python's `re.I`, so `İ` and `ı` fold to i). */
const REVIEW_MERGE = pyRegExp(String.raw`review\s*(?:(?:并且|并|和|与|、|然后)\s*)?合入`, "i");

/** Whether the text says "review 合入" (or "review 并合入", ...). */
export function saysReviewAndMerge(text: string): boolean {
  return REVIEW_MERGE.test(text);
}

/**
 * "请 XX 帮我 review <PR>": Python's `^\s*请(?!问)\s*(?:让|叫)?\s*(?P<who>.*?)\s*帮(?:我|忙)?(?:一下)?\s*review(?P<rest>.*)$`
 * (re.I, re.S), matched by hand: as one regular expression its neighbouring runs of white space take polynomial time on
 * a long one. The opening is matched greedily, the name is the text up to the first 帮 after which the rest reads on
 * (its trailing white space left out), as the lazy group of the pattern gives.
 */
const OPENING = new RegExp(`^[${PY_SPACE}]*请(?!问)[${PY_SPACE}]*(?:让|叫)?[${PY_SPACE}]*`, "u");
/** What follows a 帮 of a review-only ask, read in place (sticky): no copy of the text per 帮. */
const AFTER_HELP = pyRegExp(String.raw`(?:我|忙)?(?:一下)?\s*review(?P<rest>.*)\Z`, "isy");

/** The name and the rest of a review-only ask. */
export interface ReviewOnlyAsk {
  readonly who: string;
  readonly rest: string;
}

function splitAtHelp(body: string): ReviewOnlyAsk | undefined {
  for (let at = body.indexOf("帮"); at !== -1; at = body.indexOf("帮", at + 1)) {
    AFTER_HELP.lastIndex = at + 1;
    const tail = AFTER_HELP.exec(body);
    if (tail !== null) return { who: pyRstrip(body.slice(0, at)), rest: tail.groups?.["rest"] ?? "" };
  }
  return undefined;
}

/** "请 XX 帮我 review ..." that names someone and says nothing of merging: its name and the rest. */
export function asksReviewOnly(text: string): ReviewOnlyAsk | undefined {
  const opening = OPENING.exec(text);
  if (opening === null || REVIEW_MERGE.test(text)) return undefined;
  const ask = splitAtHelp(text.slice(opening[0].length));
  return ask !== undefined && bareName(ask.who.replace(modelFieldPattern(), " ")) ? ask : undefined;
}
