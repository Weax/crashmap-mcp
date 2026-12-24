import { describe, expect, it } from "vitest";
import { ModelError } from "./errors";
import {
  openAICompatibleProvider,
  toOpenAIMessages,
} from "./openai-compatible";
import { collect, fakeFetch, jsonError, sse } from "./test-helpers";
import type { ModelEvent, ModelRequest } from "./types";

const chunk = (delta: object, finish: string | null = null) => ({
  id: "c1",
  object: "chat.completion.chunk",
  created: 0,
  model: "qwen-test",
  choices: [{ index: 0, delta, finish_reason: finish }],
});

const request: ModelRequest = {
  system: "SYSTEM",
  tools: [
    {
      name: "count_crashes",
      description: "Count crashes.",
      inputSchema: {
        type: "object",
        properties: { year: { type: "integer" } },
      },
    },
  ],
  messages: [
    { role: "user", content: "How many in 2024?" },
    { role: "system", content: "Today is 2026-12-16." },
  ],
  maxOutputTokens: 500,
};

const provider = (
  fetch: typeof globalThis.fetch,
  midSystemRole?: "system" | "user",
) =>
  openAICompatibleProvider({
    id: "test",
    baseURL: "https://example.test/v1",
    model: "qwen-test",
    apiKey: "k",
    maxRetries: 0,
    midSystemRole,
    fetch,
  });

describe("openAICompatibleProvider", () => {
  it("assembles a streamed tool call and reads usage from the last chunk", async () => {
    const fetch = fakeFetch(() =>
      sse([
        [
          null,
          chunk({
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "count_crashes", arguments: "" },
              },
            ],
          }),
        ],
        [
          null,
          chunk({
            tool_calls: [{ index: 0, function: { arguments: '{"year":' } }],
          }),
        ],
        [
          null,
          chunk({
            tool_calls: [{ index: 0, function: { arguments: "2024}" } }],
          }),
        ],
        [null, chunk({}, "tool_calls")],
        [
          null,
          {
            id: "c1",
            object: "chat.completion.chunk",
            created: 0,
            model: "qwen-test",
            choices: [],
            usage: {
              prompt_tokens: 100,
              completion_tokens: 10,
              total_tokens: 110,
              prompt_tokens_details: { cached_tokens: 40 },
            },
          },
        ],
        [null, "[DONE]"],
      ]),
    );
    const events = await collect(provider(fetch).stream(request));

    expect(events[0]).toEqual({
      type: "tool_call",
      id: "call_1",
      name: "count_crashes",
    });
    const done = events.at(-1) as Extract<ModelEvent, { type: "done" }>;
    expect(done.result.toolCalls).toEqual([
      { id: "call_1", name: "count_crashes", arguments: '{"year":2024}' },
    ]);
    expect(done.result.stopReason).toBe("tool_calls");
    expect(done.result.usage).toEqual({
      inputTokens: 60,
      outputTokens: 10,
      cacheReadTokens: 40,
      cacheWriteTokens: 0,
    });

    const body = fetch.bodies[0] as Record<string, unknown>;
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.max_tokens).toBe(500);
    expect((body.messages as { role: string }[]).map((m) => m.role)).toEqual([
      "system",
      "user",
      "system",
    ]);
  });

  it("streams text, strips inline thinking and maps finish reasons", async () => {
    const fetch = fakeFetch(() =>
      sse([
        [null, chunk({ content: "<think>hmm</think>" })],
        [null, chunk({ content: "17 killed." })],
        [null, chunk({}, "length")],
        [null, "[DONE]"],
      ]),
    );
    const events = await collect(provider(fetch).stream(request));
    const text = events
      .filter((e) => e.type === "text")
      .map((e) => (e as { delta: string }).delta)
      .join("");
    expect(text).toBe("<think>hmm</think>17 killed.");
    const done = events.at(-1) as Extract<ModelEvent, { type: "done" }>;
    expect(done.result.text).toBe("17 killed.");
    expect(done.result.stopReason).toBe("max_tokens");
  });

  it("can send the per-turn system message as a user message", async () => {
    const fetch = fakeFetch(() =>
      sse([
        [null, chunk({ content: "ok" }, "stop")],
        [null, "[DONE]"],
      ]),
    );
    await collect(provider(fetch, "user").stream(request));
    const body = fetch.bodies[0] as { messages: { role: string }[] };
    expect(body.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "user",
    ]);
  });

  it("turns HTTP errors into typed ModelErrors", async () => {
    const fetch = fakeFetch(() =>
      jsonError(429, { error: { message: "slow down" } }),
    );
    const err = await collect(provider(fetch).stream(request)).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).kind).toBe("rate_limited");
    expect((err as ModelError).retryable).toBe(true);

    const fetch401 = fakeFetch(() =>
      jsonError(401, { error: { message: "no" } }),
    );
    const err401 = await collect(provider(fetch401).stream(request)).catch(
      (e: unknown) => e,
    );
    expect((err401 as ModelError).kind).toBe("auth");
    expect((err401 as ModelError).retryable).toBe(false);
  });

  it("reads the status of an error event inside the stream", async () => {
    // As Bedrock sent it when a replayed tool call held broken JSON.
    const fetch = fakeFetch(() =>
      sse([
        [
          null,
          {
            error: {
              message:
                'ErrorEvent { error: APIError { type: "BadRequestError", code: Some(400), message: "Extra data: line 1 column 38 (char 37)", param: None } }',
            },
          },
        ],
      ]),
    );
    const err = await collect(provider(fetch).stream(request)).catch(
      (e: unknown) => e,
    );
    expect((err as ModelError).kind).toBe("bad_request");
    expect((err as ModelError).status).toBe(400);
    // Not retried, nor sent to the fallback region.
    expect((err as ModelError).retryable).toBe(false);
  });
});

describe("toOpenAIMessages", () => {
  it("maps assistant tool calls and tool results", () => {
    const out = toOpenAIMessages("S", [
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "a", name: "find_place", arguments: '{"text":"Kaune"}' },
        ],
      },
      { role: "tool", toolCallId: "a", content: '{"ok":true}' },
    ]);
    expect(out).toEqual([
      { role: "system", content: "S" },
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "a",
            type: "function",
            function: { name: "find_place", arguments: '{"text":"Kaune"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "a", content: '{"ok":true}' },
    ]);
  });

  it("sends a tool call's broken arguments back as {}", () => {
    const out = toOpenAIMessages("S", [
      {
        role: "assistant",
        content: "",
        toolCalls: [
          // Qwen's, with a brace too many.
          {
            id: "a",
            name: "count_crashes",
            arguments:
              '{"query": {"place": "Naujamiestyje"}}, "measures": ["crashes"]',
          },
          { id: "b", name: "count_crashes", arguments: "[1]" },
          { id: "c", name: "count_crashes", arguments: '{"top": 3}' },
        ],
      },
    ]);
    const args = (out[1] as any).tool_calls.map(
      (c: any) => c.function.arguments,
    );
    expect(args).toEqual(["{}", "{}", '{"top": 3}']);
  });
});
