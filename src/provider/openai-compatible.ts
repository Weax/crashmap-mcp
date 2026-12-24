/**
 * Adapter for any server that speaks the Chat Completions API: AWS Bedrock's
 * OpenAI-compatible endpoint, OpenAI, llama.cpp's server, Ollama, Cloudflare
 * Workers AI. Streams with tool calls; usage comes in the last chunk.
 */
import OpenAI from "openai";
import type {
  ChatCompletionChunk,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import { ModelError, kindOfStatus } from "./errors";
import type {
  ChatMessage,
  ModelEvent,
  ModelProvider,
  ModelRequest,
  StopReason,
  ToolCall,
  Usage,
} from "./types";
import { emptyUsage } from "./types";

export interface OpenAICompatibleOptions {
  /** Provider id for traces, e.g. "bedrock-eu-north-1". */
  id: string;
  /** Base URL up to and including the API version, e.g. "https://…/v1". */
  baseURL: string;
  model: string;
  /** A bearer key, or a function that returns a fresh one (short-term keys). */
  apiKey: string | (() => Promise<string>);
  timeoutMs?: number;
  /** The SDK's own retries on connection errors, 429 and 5xx. */
  maxRetries?: number;
  temperature?: number;
  /**
   * How a per-turn system message is sent. Some servers accept a system
   * message only at the start; "user" sends it as a user message instead.
   */
  midSystemRole?: "system" | "user";
  /** Extra request fields the server understands (e.g. `parallel_tool_calls`). */
  extraBody?: Record<string, unknown>;
  /** For tests. */
  fetch?: typeof fetch;
}

const THINK_BLOCK = /<think>[\s\S]*?<\/think>\s*/g;

/**
 * A tool call's arguments as sent back in a later call. A server that renders
 * them through the model's chat template parses them, and refuses the whole
 * request when the model wrote broken JSON (Bedrock: 400 "Extra data"); the
 * tool's result has already told the model so, and "{}" stands in.
 */
function jsonArgs(args: string): string {
  try {
    const v: unknown = JSON.parse(args);
    if (v && typeof v === "object" && !Array.isArray(v)) return args;
  } catch {
    // broken JSON
  }
  return "{}";
}

/**
 * The status an error event inside a stream names in its text, as Bedrock
 * writes it ("ErrorEvent { error: APIError { … code: Some(400) … } }"), or in
 * its `code`: such an event has no HTTP status of its own.
 */
function statusInEvent(err: unknown): number | undefined {
  const code = (err as { error?: { code?: unknown } })?.error?.code;
  if (typeof code === "number" && code >= 400 && code < 600) return code;
  if (typeof code === "string" && /^[45]\d\d$/.test(code)) return Number(code);
  const m = /\bcode:\s*Some\((\d{3})\)/.exec(
    String((err as Error)?.message ?? ""),
  );
  return m ? Number(m[1]) : undefined;
}

export function toOpenAIMessages(
  system: string,
  messages: ChatMessage[],
  midSystemRole: "system" | "user" = "system",
): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [
    { role: "system", content: system },
  ];
  for (const m of messages) {
    switch (m.role) {
      case "user":
        out.push({ role: "user", content: m.content });
        break;
      case "system":
        out.push({ role: midSystemRole, content: m.content });
        break;
      case "assistant":
        out.push({
          role: "assistant",
          content: m.content || null,
          ...(m.toolCalls?.length
            ? {
                tool_calls: m.toolCalls.map((c) => ({
                  id: c.id,
                  type: "function" as const,
                  function: { name: c.name, arguments: jsonArgs(c.arguments) },
                })),
              }
            : {}),
        });
        break;
      case "tool":
        out.push({
          role: "tool",
          tool_call_id: m.toolCallId,
          content: m.content,
        });
        break;
    }
  }
  return out;
}

function stopReasonOf(
  finish: string | null,
  hasToolCalls: boolean,
): StopReason {
  // Some servers end a tool-calling message with "stop"; the calls decide.
  if (hasToolCalls && (finish === "tool_calls" || finish === "stop"))
    return "tool_calls";
  if (finish === "stop") return "end";
  if (finish === "length") return "max_tokens";
  if (finish === "content_filter") return "refusal";
  return "other";
}

function usageOf(u: ChatCompletionChunk["usage"]): Usage {
  if (!u) return emptyUsage();
  const cached = u.prompt_tokens_details?.cached_tokens ?? 0;
  return {
    inputTokens: Math.max(0, (u.prompt_tokens ?? 0) - cached),
    outputTokens: u.completion_tokens ?? 0,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}

function toModelError(
  id: string,
  err: unknown,
  signal?: AbortSignal,
): ModelError {
  if (err instanceof ModelError) return err;
  if (signal?.aborted || err instanceof OpenAI.APIUserAbortError) {
    return new ModelError("aborted", id, "The request was stopped.", {
      cause: err,
    });
  }
  if (err instanceof OpenAI.APIConnectionTimeoutError) {
    return new ModelError("timeout", id, "The model did not answer in time.", {
      cause: err,
    });
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return new ModelError("network", id, "Could not reach the model.", {
      cause: err,
    });
  }
  if (err instanceof OpenAI.APIError) {
    const status = err.status ?? statusInEvent(err);
    return new ModelError(kindOfStatus(status), id, err.message, {
      status,
      cause: err,
    });
  }
  // A stream that broke off mid-way, or a chunk that wasn't JSON.
  const status = statusInEvent(err);
  return new ModelError(
    status ? kindOfStatus(status) : "network",
    id,
    String((err as Error)?.message ?? err),
    { status, cause: err },
  );
}

export function openAICompatibleProvider(
  opts: OpenAICompatibleOptions,
): ModelProvider {
  const client = new OpenAI({
    baseURL: opts.baseURL,
    apiKey: opts.apiKey,
    timeout: opts.timeoutMs ?? 60_000,
    maxRetries: opts.maxRetries ?? 1,
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });

  return {
    id: opts.id,
    model: opts.model,
    async *stream(
      req: ModelRequest,
    ): AsyncGenerator<ModelEvent, void, undefined> {
      const tools: ChatCompletionTool[] = req.tools.map((t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }));

      let text = "";
      let finish: string | null = null;
      let model = opts.model;
      let usage = emptyUsage();
      const slots: {
        id: string;
        name: string;
        arguments: string;
        announced: boolean;
      }[] = [];

      try {
        const stream = await client.chat.completions.create(
          {
            model: opts.model,
            messages: toOpenAIMessages(
              req.system,
              req.messages,
              opts.midSystemRole,
            ),
            ...(tools.length ? { tools } : {}),
            max_tokens: req.maxOutputTokens,
            ...(opts.temperature !== undefined
              ? { temperature: opts.temperature }
              : {}),
            stream: true,
            stream_options: { include_usage: true },
            ...opts.extraBody,
          },
          { signal: req.signal },
        );

        for await (const chunk of stream) {
          if (chunk.model) model = chunk.model;
          if (chunk.usage) usage = usageOf(chunk.usage);
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta;
          if (delta?.content) {
            text += delta.content;
            yield { type: "text", delta: delta.content };
          }
          for (const tc of delta?.tool_calls ?? []) {
            const slot = (slots[tc.index] ??= {
              id: "",
              name: "",
              arguments: "",
              announced: false,
            });
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.name += tc.function.name;
            if (tc.function?.arguments) slot.arguments += tc.function.arguments;
            if (!slot.announced && slot.name) {
              slot.announced = true;
              yield { type: "tool_call", id: slot.id, name: slot.name };
            }
          }
          if (choice.finish_reason) finish = choice.finish_reason;
        }
        // A stopped stream can end quietly instead of throwing.
        if (req.signal?.aborted)
          throw new ModelError("aborted", opts.id, "The request was stopped.");
      } catch (err) {
        throw toModelError(opts.id, err, req.signal);
      }

      const toolCalls: ToolCall[] = slots
        .filter((s) => s && s.name)
        .map((s, i) => ({
          id: s.id || `call_${i}`,
          name: s.name,
          arguments: s.arguments || "{}",
        }));

      yield {
        type: "done",
        result: {
          // Reasoning models on some servers inline their thinking.
          text: text.replace(THINK_BLOCK, "").trim(),
          toolCalls,
          stopReason: stopReasonOf(finish, toolCalls.length > 0),
          rawStopReason: finish,
          usage,
          model,
          provider: opts.id,
        },
      };
    },
  };
}
