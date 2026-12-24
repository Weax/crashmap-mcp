/**
 * A scripted model for unit tests and UI work: no network, no cost. Each call
 * takes the next reply from the script; a reply can also be a function of the
 * request, to answer from the tool results it was given.
 */
import { ModelError } from "./errors";
import type {
  ModelEvent,
  ModelProvider,
  ModelRequest,
  StopReason,
  Usage,
} from "./types";
import { emptyUsage } from "./types";

export interface MockReply {
  text?: string;
  toolCalls?: { name: string; input: unknown; id?: string }[];
  stopReason?: StopReason;
  usage?: Partial<Usage>;
  /** Throw this instead of answering. */
  error?: ModelError;
  /** Split the text into chunks of this many characters (default 12). */
  chunkSize?: number;
  /** Wait this long between chunks, to try the UI's streaming and Stop. */
  delayMs?: number;
}

export interface MockProvider extends ModelProvider {
  /** Every request the mock was called with, in order. */
  readonly requests: ModelRequest[];
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new ModelError("aborted", "mock", "The request was stopped."));
      },
      { once: true },
    );
  });

export function mockProvider(
  script: (MockReply | ((req: ModelRequest) => MockReply))[],
  /** `loop`: start the script over when it runs out (for UI work). */
  opts: { id?: string; model?: string; loop?: boolean } = {},
): MockProvider {
  const id = opts.id ?? "mock";
  const requests: ModelRequest[] = [];
  let next = 0;

  return {
    id,
    model: opts.model ?? "mock-model",
    requests,
    async *stream(
      req: ModelRequest,
    ): AsyncGenerator<ModelEvent, void, undefined> {
      requests.push(structuredClone({ ...req, signal: undefined }));
      const step =
        opts.loop && script.length
          ? script[next++ % script.length]
          : script[next++];
      if (!step)
        throw new ModelError(
          "bad_request",
          id,
          "The mock script has no more replies.",
        );
      const reply = typeof step === "function" ? step(req) : step;
      if (reply.error) throw reply.error;
      if (req.signal?.aborted)
        throw new ModelError("aborted", id, "The request was stopped.");

      const text = reply.text ?? "";
      const size = reply.chunkSize ?? 12;
      for (let i = 0; i < text.length; i += size) {
        if (reply.delayMs) await sleep(reply.delayMs, req.signal);
        if (req.signal?.aborted)
          throw new ModelError("aborted", id, "The request was stopped.");
        yield { type: "text", delta: text.slice(i, i + size) };
      }

      const toolCalls = (reply.toolCalls ?? []).map((c, i) => ({
        id: c.id ?? `mock_call_${next}_${i}`,
        name: c.name,
        arguments:
          typeof c.input === "string" ? c.input : JSON.stringify(c.input),
      }));
      for (const c of toolCalls)
        yield { type: "tool_call", id: c.id, name: c.name };

      yield {
        type: "done",
        result: {
          text: text.trim(),
          toolCalls,
          stopReason:
            reply.stopReason ?? (toolCalls.length ? "tool_calls" : "end"),
          rawStopReason: null,
          usage: { ...emptyUsage(), ...reply.usage },
          model: opts.model ?? "mock-model",
          provider: id,
        },
      };
    },
  };
}
