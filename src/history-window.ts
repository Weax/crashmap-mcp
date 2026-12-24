// Which earlier turns of a conversation go to the model with a new question.
//
// The visitor sees the whole conversation and all of it stays stored, but only
// recent turns are sent: the last few in full, with their tool calls and
// results, so a follow-up such as "and in 2023?" can reuse the filters; a few
// before those as question and answer text only; older turns not at all. A
// conversation never has to end, and the cost of a turn stays roughly flat
// instead of growing with every message.

/** One finished turn: the visitor's question, the model's tool steps, the answer. */
export interface StoredTurn<Step> {
  question: string;
  /** Tool calls and their results, in order, as the model saw them. */
  steps: readonly Step[];
  answer: string;
}

/** A turn as it goes to the model. */
export type WindowTurn<Step> =
  | { kind: "full"; turn: StoredTurn<Step> }
  | { kind: "text"; question: string; answer: string };

/** Turns sent in full, with their tool steps. */
export const FULL_TURNS = 2;
/** Turns before those, sent as question and answer text only. */
export const TEXT_TURNS = 4;

/**
 * The recent turns to send with a new question, oldest first: up to `text`
 * text-only turns, then up to `full` full ones.
 */
export function historyWindow<Step>(
  turns: readonly StoredTurn<Step>[],
  full: number = FULL_TURNS,
  text: number = TEXT_TURNS,
): WindowTurn<Step>[] {
  const fullFrom = Math.max(0, turns.length - Math.max(0, full));
  const textFrom = Math.max(0, fullFrom - Math.max(0, text));
  return [
    ...turns.slice(textFrom, fullFrom).map((t): WindowTurn<Step> => ({
      kind: "text",
      question: t.question,
      answer: t.answer,
    })),
    ...turns
      .slice(fullFrom)
      .map((t): WindowTurn<Step> => ({ kind: "full", turn: t })),
  ];
}
