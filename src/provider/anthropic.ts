/**
 * Adapter for Claude through the Messages API (@anthropic-ai/sdk).
 *
 * - The system prompt carries an explicit cache breakpoint (tools and system
 *   are cached together), and top-level automatic caching covers the growing
 *   tail within a turn.
 * - A per-turn system message is sent as a mid-conversation `role: "system"`
 *   message, so the cached prefix ahead of it stays byte-identical.
 * - Thinking blocks are sent back unchanged within the turn that made them
 *   (`replay`); earlier turns go as plain text, so no thinking block is ever
 *   replayed after the history ahead of it changed.
 */
import Anthropic from "@anthropic-ai/sdk";
import { ModelError, kindOfStatus } from "./errors";
import type {
  ChatMessage,
  JsonSchema,
  ModelEvent,
  ModelProvider,
  ModelRequest,
  StopReason,
  ToolCall,
} from "./types";

export const ANTHROPIC_PROVIDER = "anthropic";

export interface AnthropicOptions {
  id?: string;
  model: string;
  apiKey: string;
  baseURL?: string;
  timeoutMs?: number;
  maxRetries?: number;
  /** `output_config.effort`; the model's default when left out. */
  effort?: "low" | "medium" | "high";
  /** Adaptive thinking (default) or off. Off is accepted at effort high or below. */
  thinking?: "adaptive" | "disabled";
  /** `strict: true` on every tool: the API guarantees schema-valid input. */
  strictTools?: boolean;
  cacheTtl?: "5m" | "1h";
  /** For tests. */
  fetch?: typeof fetch;
}

type Block = Anthropic.ContentBlock;

export function toAnthropicMessages(
  messages: ChatMessage[],
): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  let toolResults: Anthropic.ToolResultBlockParam[] = [];
  const flushToolResults = () => {
    if (toolResults.length) out.push({ role: "user", content: toolResults });
    toolResults = [];
  };

  for (const m of messages) {
    if (m.role === "tool") {
      toolResults.push({
        type: "tool_result",
        tool_use_id: m.toolCallId,
        content: m.content,
        ...(m.isError ? { is_error: true } : {}),
      });
      continue;
    }
    flushToolResults();
    switch (m.role) {
      case "user":
        out.push({ role: "user", content: m.content });
        break;
      case "system":
        out.push({ role: "system", content: m.content });
        break;
      case "assistant": {
        if (m.replay?.provider === ANTHROPIC_PROVIDER) {
          // The exact blocks the API returned, thinking included.
          out.push({
            role: "assistant",
            content: m.replay.data as Anthropic.ContentBlockParam[],
          });
          break;
        }
        const content: Anthropic.ContentBlockParam[] = [];
        if (m.content) content.push({ type: "text", text: m.content });
        for (const c of m.toolCalls ?? []) {
          content.push({
            type: "tool_use",
            id: c.id,
            name: c.name,
            input: parseInput(c.arguments),
          });
        }
        out.push({ role: "assistant", content });
        break;
      }
    }
  }
  flushToolResults();
  return out;
}

function parseInput(json: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(json);
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function stopReasonOf(
  reason: string | null,
  hasToolCalls: boolean,
): StopReason {
  if (reason === "end_turn" || reason === "stop_sequence") return "end";
  if (reason === "tool_use") return hasToolCalls ? "tool_calls" : "other";
  if (reason === "max_tokens" || reason === "model_context_window_exceeded")
    return "max_tokens";
  if (reason === "refusal") return "refusal";
  return "other";
}

function toModelError(
  id: string,
  err: unknown,
  signal?: AbortSignal,
): ModelError {
  if (err instanceof ModelError) return err;
  if (signal?.aborted || err instanceof Anthropic.APIUserAbortError) {
    return new ModelError("aborted", id, "The request was stopped.", {
      cause: err,
    });
  }
  if (err instanceof Anthropic.APIConnectionTimeoutError) {
    return new ModelError("timeout", id, "The model did not answer in time.", {
      cause: err,
    });
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new ModelError("network", id, "Could not reach the model.", {
      cause: err,
    });
  }
  if (err instanceof Anthropic.APIError) {
    return new ModelError(kindOfStatus(err.status), id, err.message, {
      status: err.status,
      cause: err,
    });
  }
  // Not an API error: a tool input the SDK could not parse, or a stream that
  // broke off. Worth one retry of the call.
  return new ModelError(
    "invalid_output",
    id,
    String((err as Error)?.message ?? err),
    {
      cause: err,
    },
  );
}

// Keywords strict tool use does not take (numeric and length limits, complex
// array limits). They are dropped from what the API sees; the loop still
// checks every input against the full schema before a tool runs.
const STRICT_UNSUPPORTED = new Set([
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "uniqueItems",
]);

/** A tool's JSON schema as strict tool use accepts it. */
export function strictSchema(schema: JsonSchema): JsonSchema {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (STRICT_UNSUPPORTED.has(k)) continue;
      // Under "properties" the keys are field names, never keywords.
      out[k] =
        k === "properties" && val && typeof val === "object"
          ? Object.fromEntries(
              Object.entries(val).map(([name, sub]) => [name, walk(sub)]),
            )
          : walk(val);
    }
    return out;
  };
  return walk(schema) as JsonSchema;
}

export function anthropicProvider(opts: AnthropicOptions): ModelProvider {
  const id = opts.id ?? ANTHROPIC_PROVIDER;
  const client = new Anthropic({
    apiKey: opts.apiKey,
    ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
    timeout: opts.timeoutMs ?? 60_000,
    maxRetries: opts.maxRetries ?? 1,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  const cacheControl: Anthropic.CacheControlEphemeral = {
    type: "ephemeral",
    ...(opts.cacheTtl === "1h" ? { ttl: "1h" as const } : {}),
  };

  return {
    id,
    model: opts.model,
    async *stream(
      req: ModelRequest,
    ): AsyncGenerator<ModelEvent, void, undefined> {
      const tools: Anthropic.Tool[] = req.tools.map((t) => ({
        name: t.name,
        description: t.description,
        ...(opts.strictTools !== false
          ? { input_schema: strictSchema(t.inputSchema), strict: true }
          : { input_schema: t.inputSchema }),
        // Inputs stream as they are written; the loop validates every input
        // against its schema before running a tool.
        eager_input_streaming: true,
      }));

      let message: Anthropic.Message;
      try {
        const stream = client.messages.stream(
          {
            model: opts.model,
            max_tokens: req.maxOutputTokens,
            system: [
              { type: "text", text: req.system, cache_control: cacheControl },
            ],
            ...(tools.length ? { tools } : {}),
            messages: toAnthropicMessages(req.messages),
            cache_control: cacheControl,
            thinking:
              opts.thinking === "disabled"
                ? { type: "disabled" }
                : { type: "adaptive" },
            ...(opts.effort ? { output_config: { effort: opts.effort } } : {}),
          },
          { signal: req.signal },
        );

        for await (const event of stream) {
          if (
            event.type === "content_block_start" &&
            event.content_block.type === "tool_use"
          ) {
            yield {
              type: "tool_call",
              id: event.content_block.id,
              name: event.content_block.name,
            };
          } else if (
            event.type === "content_block_delta" &&
            event.delta.type === "text_delta"
          ) {
            yield { type: "text", delta: event.delta.text };
          }
        }
        // A stopped stream can end quietly instead of throwing.
        if (req.signal?.aborted)
          throw new ModelError("aborted", id, "The request was stopped.");
        message = await stream.finalMessage();
      } catch (err) {
        throw toModelError(id, err, req.signal);
      }

      const blocks: Block[] = message.content;
      const toolCalls: ToolCall[] = blocks
        .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
        .map((b) => ({
          id: b.id,
          name: b.name,
          arguments: JSON.stringify(b.input ?? {}),
        }));
      const text = blocks
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");
      const u = message.usage;

      yield {
        type: "done",
        result: {
          text: text.trim(),
          toolCalls,
          stopReason: stopReasonOf(message.stop_reason, toolCalls.length > 0),
          rawStopReason: message.stop_reason,
          usage: {
            inputTokens: u.input_tokens,
            outputTokens: u.output_tokens,
            cacheReadTokens: u.cache_read_input_tokens ?? 0,
            cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
          },
          model: message.model,
          provider: id,
          replay: { provider: ANTHROPIC_PROVIDER, data: blocks },
        },
      };
    },
  };
}
