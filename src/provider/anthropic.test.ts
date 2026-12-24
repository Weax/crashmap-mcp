import { describe, expect, it } from "vitest";
import {
  ANTHROPIC_PROVIDER,
  anthropicProvider,
  toAnthropicMessages,
} from "./anthropic";
import { ModelError } from "./errors";
import { collect, fakeFetch, jsonError, sse } from "./test-helpers";
import type { ModelEvent, ModelRequest } from "./types";

const request: ModelRequest = {
  system: "SYSTEM",
  tools: [
    {
      name: "count_crashes",
      description: "Count crashes.",
      inputSchema: {
        type: "object",
        properties: { year: { type: "integer" } },
        required: ["year"],
        additionalProperties: false,
      },
    },
  ],
  messages: [
    { role: "user", content: "How many in 2024?" },
    { role: "system", content: "Today is 2026-12-16." },
  ],
  maxOutputTokens: 2000,
};

const provider = (fetch: typeof globalThis.fetch) =>
  anthropicProvider({
    model: "claude-haiku-5-5",
    apiKey: "k",
    maxRetries: 0,
    effort: "low",
    fetch,
  });

const toolUseStream = () =>
  sse([
    [
      "message_start",
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 50,
            output_tokens: 1,
            cache_read_input_tokens: 200,
            cache_creation_input_tokens: 0,
          },
        },
      },
    ],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "", signature: "" },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig" },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "Checking." },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 1 }],
    [
      "content_block_start",
      {
        type: "content_block_start",
        index: 2,
        content_block: {
          type: "tool_use",
          id: "toolu_1",
          name: "count_crashes",
          input: {},
        },
      },
    ],
    [
      "content_block_delta",
      {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: '{"year": 2024}' },
      },
    ],
    ["content_block_stop", { type: "content_block_stop", index: 2 }],
    [
      "message_delta",
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 30 },
      },
    ],
    ["message_stop", { type: "message_stop" }],
  ]);

describe("anthropicProvider", () => {
  it("streams text and tool calls, keeps the blocks for the rest of the turn", async () => {
    const fetch = fakeFetch(toolUseStream);
    const events = await collect(provider(fetch).stream(request));

    expect(events.filter((e) => e.type !== "done")).toEqual([
      { type: "text", delta: "Checking." },
      { type: "tool_call", id: "toolu_1", name: "count_crashes" },
    ]);
    const { result } = events.at(-1) as Extract<ModelEvent, { type: "done" }>;
    expect(result.text).toBe("Checking.");
    expect(result.toolCalls).toEqual([
      { id: "toolu_1", name: "count_crashes", arguments: '{"year":2024}' },
    ]);
    expect(result.stopReason).toBe("tool_calls");
    expect(result.usage).toEqual({
      inputTokens: 50,
      outputTokens: 30,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
    });
    expect(result.replay?.provider).toBe(ANTHROPIC_PROVIDER);
    expect(
      (result.replay?.data as { type: string }[]).map((b) => b.type),
    ).toEqual(["thinking", "text", "tool_use"]);
  });

  it("sends a cached system prompt, strict tools and the per-turn system message", async () => {
    const fetch = fakeFetch(toolUseStream);
    await collect(provider(fetch).stream(request));
    const body = fetch.bodies[0] as Record<string, unknown>;

    expect(body.system).toEqual([
      { type: "text", text: "SYSTEM", cache_control: { type: "ephemeral" } },
    ]);
    expect(body.cache_control).toEqual({ type: "ephemeral" });
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config).toEqual({ effort: "low" });
    expect(body.tools).toEqual([
      expect.objectContaining({
        name: "count_crashes",
        strict: true,
        eager_input_streaming: true,
      }),
    ]);
    expect(body.messages).toEqual([
      { role: "user", content: "How many in 2024?" },
      { role: "system", content: "Today is 2026-12-16." },
    ]);
    expect(body).not.toHaveProperty("temperature");
  });

  it("turns HTTP errors into typed ModelErrors", async () => {
    const fetch = fakeFetch(() =>
      jsonError(529, {
        type: "error",
        error: { type: "overloaded_error", message: "busy" },
      }),
    );
    const err = await collect(provider(fetch).stream(request)).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).kind).toBe("overloaded");
    expect((err as ModelError).retryable).toBe(true);
  });
});

describe("toAnthropicMessages", () => {
  it("merges consecutive tool results into one user message", () => {
    const out = toAnthropicMessages([
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "a", name: "find_place", arguments: '{"text":"Kaune"}' },
          { id: "b", name: "find_place", arguments: '{"text":"Vilniuje"}' },
        ],
      },
      { role: "tool", toolCallId: "a", content: "A" },
      { role: "tool", toolCallId: "b", content: "B", isError: true },
    ]);
    expect(out).toEqual([
      { role: "user", content: "q" },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "a",
            name: "find_place",
            input: { text: "Kaune" },
          },
          {
            type: "tool_use",
            id: "b",
            name: "find_place",
            input: { text: "Vilniuje" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "a", content: "A" },
          {
            type: "tool_result",
            tool_use_id: "b",
            content: "B",
            is_error: true,
          },
        ],
      },
    ]);
  });

  it("sends the turn's own blocks back unchanged, and ignores another provider's", () => {
    const blocks = [
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "tool_use", id: "a", name: "x", input: {} },
    ];
    const replayed = toAnthropicMessages([
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "a", name: "x", arguments: "{}" }],
        replay: { provider: ANTHROPIC_PROVIDER, data: blocks },
      },
    ]);
    expect(replayed[0]).toEqual({ role: "assistant", content: blocks });

    const foreign = toAnthropicMessages([
      {
        role: "assistant",
        content: "hi",
        replay: { provider: "bedrock", data: [{ type: "nonsense" }] },
      },
    ]);
    expect(foreign[0]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
    });
  });
});
