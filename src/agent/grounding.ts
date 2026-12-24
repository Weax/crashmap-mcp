// The grounding check: every number an answer gives must come from what the
// model was given this turn (tool results and arguments, the question, the
// turn's context, the earlier turns it saw). A number from nowhere is the
// most damaging thing a model can write about crash data, and the cheapest
// to catch. An answer written before any tool ran is held and sent back once
// when it has such numbers (loop.ts, `groundNumbers`); for every answer the
// app counts and logs the misses, nothing more.
//
// Numbers are compared by value, written either way: "1 995", "1,995" and
// "1995" are one number; "4,5" and "4.5" another; "2024-05-17" is 2024, 5 and
// 17, as "17:40" is 17 and 40. A share in a result (0.25) also grounds the
// percentage it reads as (25 %). Link targets in the answer don't count:
// their numbers are the links' own; nor do its clock times ("12:00–12:59"),
// read from the question's words ("12–1 val. dienos"), not counted; nor does
// the numbering of a list.

import type { ChatMessage } from "../provider/types";

/** The texts of messages and their tool calls' arguments: evidence. */
export const evidenceTexts = (messages: readonly ChatMessage[]): string[] =>
  messages.flatMap((m) =>
    m.role === "assistant"
      ? [m.content, ...(m.toolCalls ?? []).map((c) => c.arguments)]
      : [m.content],
  );

/** A number with its thousands grouped by spaces, commas or dots, or plain. */
const NUMBER =
  /(?<![\d.,])(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?:,\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?)(?![\d])/g;

/** Markdown link targets and bare URLs: not the answer's own numbers. */
const LINK_TARGET = /\]\([^)\s]*\)/g;
const BARE_URL = /https?:\/\/[^\s)\]]+/gi;
/** "1. ", "2) " at a line's start: the list's numbering. */
const LIST_MARK = /^[ \t]*\d{1,2}[.)][ \t]+(?=\S)/gm;
/** A time of day: "7:05", "12:59", "23:59:59". */
const CLOCK_TIME = /(?<![\d:.,])\d{1,2}:\d{2}(?::\d{2})?(?![\d:])/g;

/** A number as written, as its value ("1 995" → "1995", "4,5" → "4.5"). */
function valueOf(written: string): string | null {
  let s = written.replace(/[ \u00a0\u202f]/g, "");
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, "");
  else s = s.replace(",", ".");
  const n = Number(s);
  return Number.isFinite(n) ? String(n) : null;
}

/** The numbers in a text, as values, in order. */
export function numbersIn(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(NUMBER)) {
    const v = valueOf(m[0]);
    if (v !== null) out.push(v);
  }
  return out;
}

/** The values the evidence grounds: its numbers, and shares as percentages. */
function groundedValues(evidence: readonly string[]): Set<string> {
  const values = new Set<string>();
  for (const text of evidence)
    for (const v of numbersIn(text)) {
      values.add(v);
      const n = Number(v);
      if (n > 0 && n < 1) {
        values.add(String(Math.round(n * 100)));
        values.add(String(Math.round(n * 1000) / 10));
      }
    }
  return values;
}

export interface GroundingResult {
  /** Numbers the answer gives. */
  numbers: number;
  /** Those found nowhere in the evidence, as written in the answer. */
  ungrounded: string[];
}

export function checkGrounding(
  answer: string,
  evidence: readonly string[],
): GroundingResult {
  const visible = answer
    .replace(LIST_MARK, "")
    .replace(LINK_TARGET, "]")
    .replace(BARE_URL, " ")
    .replace(CLOCK_TIME, " ");
  const grounded = groundedValues(evidence);
  const ungrounded: string[] = [];
  let numbers = 0;
  for (const m of visible.matchAll(NUMBER)) {
    const v = valueOf(m[0]);
    if (v === null) continue;
    numbers++;
    if (!grounded.has(v) && !ungrounded.includes(m[0])) ungrounded.push(m[0]);
  }
  return { numbers, ungrounded };
}
