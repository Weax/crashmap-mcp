import {
  historyWindow,
  type StoredTurn,
  type WindowTurn,
} from "../history-window";
import type { ChatMessage } from "../provider/types";

// Earlier turns as messages for the model: the recent window (history-window)
// with full turns' tool steps as they were, older turns as question and answer.

/** A finished turn as stored: its tool steps are the loop's `steps`. */
export type ChatTurn = StoredTurn<ChatMessage>;

/** Provider replay data belongs to the turn that made it; stored turns go without. */
const plain = (m: ChatMessage): ChatMessage =>
  m.role === "assistant" && m.replay
    ? { role: "assistant", content: m.content, toolCalls: m.toolCalls }
    : m;

export function windowMessages(window: readonly WindowTurn<ChatMessage>[]) {
  const out: ChatMessage[] = [];
  for (const t of window) {
    if (t.kind === "text") {
      out.push(
        { role: "user", content: t.question },
        { role: "assistant", content: t.answer },
      );
    } else {
      out.push(
        { role: "user", content: t.turn.question },
        ...t.turn.steps.map(plain),
        { role: "assistant", content: t.turn.answer },
      );
    }
  }
  return out;
}

/**
 * The messages to send ahead of a new question. Turns without an answer (a
 * failed or stopped turn that wrote nothing) are left out: two questions in a
 * row with nothing between would only confuse the model.
 */
export function historyMessages(
  turns: readonly ChatTurn[],
  full?: number,
  text?: number,
): ChatMessage[] {
  return windowMessages(
    historyWindow(
      turns.filter((t) => t.answer.trim()),
      full,
      text,
    ),
  );
}
