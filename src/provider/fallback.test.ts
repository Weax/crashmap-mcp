import { describe, expect, it, vi } from "vitest";
import { bedrockShortTermKey } from "./bedrock-auth";
import { ModelError } from "./errors";
import { withFallback } from "./fallback";
import { mockProvider } from "./mock";
import { collect } from "./test-helpers";
import type { ModelEvent, ModelRequest } from "./types";
import { costUsd } from "./types";

const req: ModelRequest = {
  system: "S",
  tools: [],
  messages: [{ role: "user", content: "q" }],
  maxOutputTokens: 100,
};
const doneOf = (events: ModelEvent[]) =>
  (events.at(-1) as Extract<ModelEvent, { type: "done" }>).result;

describe("withFallback", () => {
  it("switches to the fallback on a retryable error before any output", async () => {
    const primary = mockProvider(
      [{ error: new ModelError("overloaded", "a", "busy") }],
      { id: "a" },
    );
    const fallback = mockProvider([{ text: "from b" }], { id: "b" });
    const onFallback = vi.fn();
    const events = await collect(
      withFallback(primary, fallback, { onFallback }).stream(req),
    );
    expect(doneOf(events).provider).toBe("b");
    expect(doneOf(events).text).toBe("from b");
    expect(onFallback).toHaveBeenCalledOnce();
  });

  it("does not fall back on errors another region can't fix", async () => {
    const primary = mockProvider(
      [{ error: new ModelError("bad_request", "a", "bad") }],
      { id: "a" },
    );
    const fallback = mockProvider([{ text: "from b" }], { id: "b" });
    await expect(
      collect(withFallback(primary, fallback).stream(req)),
    ).rejects.toMatchObject({
      kind: "bad_request",
    });
    expect(fallback.requests).toHaveLength(0);
  });

  it("does not restart an answer that already started streaming", async () => {
    const primary = mockProvider([], { id: "a" });
    // A provider that streams a little and then fails.
    primary.stream = async function* () {
      yield { type: "text", delta: "Half" };
      throw new ModelError("network", "a", "dropped");
    };
    const fallback = mockProvider([{ text: "from b" }], { id: "b" });
    await expect(
      collect(withFallback(primary, fallback).stream(req)),
    ).rejects.toMatchObject({
      kind: "network",
    });
    expect(fallback.requests).toHaveLength(0);
  });
});

describe("mockProvider", () => {
  it("streams scripted text in chunks and records requests", async () => {
    const mock = mockProvider([
      { text: "Seventeen people died.", chunkSize: 5 },
    ]);
    const events = await collect(mock.stream(req));
    expect(events.filter((e) => e.type === "text")).toHaveLength(5);
    expect(doneOf(events)).toMatchObject({
      text: "Seventeen people died.",
      stopReason: "end",
    });
    expect(mock.requests[0].messages).toEqual(req.messages);
  });

  it("stops when the request is aborted", async () => {
    const mock = mockProvider([
      { text: "a long answer that streams slowly", chunkSize: 2, delayMs: 20 },
    ]);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await expect(
      collect(mock.stream({ ...req, signal: ac.signal })),
    ).rejects.toMatchObject({
      kind: "aborted",
    });
  });
});

describe("bedrockShortTermKey", () => {
  it("reuses a key until it is due for renewal, and makes one key for concurrent calls", async () => {
    let t = 0;
    let made = 0;
    const key = bedrockShortTermKey("eu-north-1", {
      renewAfterSeconds: 60,
      now: () => t,
      provide: async () => `key-${++made}`,
    });
    expect(await Promise.all([key(), key()])).toEqual(["key-1", "key-1"]);
    t = 59_000;
    expect(await key()).toBe("key-1");
    t = 61_000;
    expect(await key()).toBe("key-2");
    expect(made).toBe(2);
  });
});

describe("costUsd", () => {
  it("prices cached tokens at the input rate unless a cache price is given", () => {
    const u = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
    };
    expect(costUsd(u, { input: 0.25, output: 1 })).toBeCloseTo(1.5);
    expect(
      costUsd(u, { input: 0.25, output: 1, cacheRead: 0.025 }),
    ).toBeCloseTo(1.275);
  });
});
