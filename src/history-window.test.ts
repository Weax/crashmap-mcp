import { describe, expect, it } from "vitest";
import { historyWindow, type StoredTurn } from "./history-window";

const turn = (n: number): StoredTurn<string> => ({
  question: `q${n}`,
  steps: [`step${n}`],
  answer: `a${n}`,
});
const turns = (count: number) =>
  Array.from({ length: count }, (_, i) => turn(i + 1));

describe("historyWindow", () => {
  it("sends nothing for a new conversation", () => {
    expect(historyWindow([])).toEqual([]);
  });

  it("sends short conversations in full", () => {
    expect(historyWindow(turns(2))).toEqual([
      { kind: "full", turn: turn(1) },
      { kind: "full", turn: turn(2) },
    ]);
  });

  it("sends the last 2 in full and the 4 before as text, oldest first", () => {
    const window = historyWindow(turns(10));
    expect(window.map((w) => w.kind)).toEqual([
      "text",
      "text",
      "text",
      "text",
      "full",
      "full",
    ]);
    expect(window[0]).toEqual({ kind: "text", question: "q5", answer: "a5" });
    expect(window[5]).toEqual({ kind: "full", turn: turn(10) });
  });

  it("leaves tool steps out of text-only turns", () => {
    const [first] = historyWindow(turns(3));
    expect(first).toEqual({ kind: "text", question: "q1", answer: "a1" });
  });

  it("takes other counts", () => {
    expect(historyWindow(turns(5), 1, 1).map((w) => w.kind)).toEqual([
      "text",
      "full",
    ]);
    expect(historyWindow(turns(5), 0, 0)).toEqual([]);
  });
});
