/**
 * Uses a second provider (the same model in another region) only when the
 * first fails with an error a retry elsewhere can fix, and only before any
 * output reached the visitor: a half-streamed answer is not restarted.
 */
import { ModelError } from "./errors";
import type { ModelEvent, ModelProvider, ModelRequest } from "./types";

export interface FallbackOptions {
  /** Called when the fallback takes over, for logs and traces. */
  onFallback?: (error: ModelError) => void;
}

export function withFallback(
  primary: ModelProvider,
  fallback: ModelProvider,
  opts: FallbackOptions = {},
): ModelProvider {
  return {
    id: primary.id,
    model: primary.model,
    async *stream(
      req: ModelRequest,
    ): AsyncGenerator<ModelEvent, void, undefined> {
      let emitted = false;
      try {
        for await (const event of primary.stream(req)) {
          emitted = true;
          yield event;
        }
        return;
      } catch (err) {
        if (
          !(err instanceof ModelError) ||
          !err.retryable ||
          emitted ||
          req.signal?.aborted
        ) {
          throw err;
        }
        opts.onFallback?.(err);
      }
      yield* fallback.stream(req);
    },
  };
}
