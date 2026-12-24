/**
 * The model layer's one interface: stream a single model call with these
 * messages and tools, and emit normalized events. The agent loop only ever
 * talks to this, so a provider can be swapped in config.
 */

/** A JSON Schema for a tool's input object. */
export type JsonSchema = { type: "object"; [key: string]: unknown };

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ToolCall {
  id: string;
  name: string;
  /** The argument JSON exactly as the model wrote it; the loop parses and validates it. */
  arguments: string;
}

/**
 * Provider-specific content kept only for the rest of the same turn, so the
 * next call in the loop can send it back unchanged (Claude's thinking blocks).
 * Never stored: earlier turns are sent from what the conversation store holds.
 */
export interface Replay {
  provider: string;
  data: unknown;
}

export type ChatMessage =
  | { role: "user"; content: string }
  /**
   * Operator context for this turn (date, data coverage, page context). Goes
   * after the user's message, so the cached prefix ahead of it stays the same.
   */
  | { role: "system"; content: string }
  | {
      role: "assistant";
      content: string;
      toolCalls?: ToolCall[];
      replay?: Replay;
    }
  | { role: "tool"; toolCallId: string; content: string; isError?: boolean };

export interface ModelRequest {
  /** The stable system prompt: byte-identical across requests so it caches. */
  system: string;
  tools: ToolSpec[];
  messages: ChatMessage[];
  maxOutputTokens: number;
  signal?: AbortSignal;
}

export type StopReason =
  "end" | "tool_calls" | "max_tokens" | "refusal" | "other";

/** Token counts. `inputTokens` is the uncached, full-price part only. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ModelResult {
  text: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  /** The provider's own stop reason, for traces. */
  rawStopReason: string | null;
  usage: Usage;
  /** The model that served the call, as the provider reports it. */
  model: string;
  /** Which provider answered (differs from the primary after a fallback). */
  provider: string;
  replay?: Replay;
}

export type ModelEvent =
  | { type: "text"; delta: string }
  | { type: "tool_call"; id: string; name: string }
  | { type: "done"; result: ModelResult };

export interface ModelProvider {
  /** A short id for traces and config, e.g. "bedrock-eu-north-1". */
  readonly id: string;
  readonly model: string;
  /**
   * Streams one model call. Ends with exactly one `done` event; throws a
   * `ModelError` when the call fails.
   */
  stream(request: ModelRequest): AsyncGenerator<ModelEvent, void, undefined>;
}

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

export const addUsage = (a: Usage, b: Usage): Usage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});

/** All input tokens, cached or not. */
export const totalInputTokens = (u: Usage): number =>
  u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;

/** US dollars per million tokens. */
export interface Price {
  input: number;
  output: number;
  /** Defaults to `input` when the provider gives no caching discount. */
  cacheRead?: number;
  cacheWrite?: number;
}

export function costUsd(u: Usage, p: Price): number {
  const perToken = (perMillion: number) => perMillion / 1_000_000;
  return (
    u.inputTokens * perToken(p.input) +
    u.cacheReadTokens * perToken(p.cacheRead ?? p.input) +
    u.cacheWriteTokens * perToken(p.cacheWrite ?? p.input) +
    u.outputTokens * perToken(p.output)
  );
}
