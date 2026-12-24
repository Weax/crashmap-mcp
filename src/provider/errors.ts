export type ModelErrorKind =
  | "auth"
  | "rate_limited"
  | "overloaded"
  | "bad_request"
  | "timeout"
  | "network"
  | "server"
  /** The model's output could not be read (e.g. tool-call JSON cut off). */
  | "invalid_output"
  | "aborted";

const RETRYABLE: ReadonlySet<ModelErrorKind> = new Set([
  "rate_limited",
  "overloaded",
  "timeout",
  "network",
  "server",
  "invalid_output",
]);

/**
 * A failed model call, in the same shape whatever the provider. `retryable`
 * says whether trying again (or a fallback provider) can help.
 */
export class ModelError extends Error {
  readonly kind: ModelErrorKind;
  readonly provider: string;
  readonly status: number | undefined;
  readonly retryable: boolean;

  constructor(
    kind: ModelErrorKind,
    provider: string,
    message: string,
    options: { status?: number; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = "ModelError";
    this.kind = kind;
    this.provider = provider;
    this.status = options.status;
    this.retryable = RETRYABLE.has(kind);
  }
}

/** Maps an HTTP status to an error kind. */
export function kindOfStatus(status: number | undefined): ModelErrorKind {
  if (status === undefined) return "network";
  if (status === 401 || status === 403) return "auth";
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limited";
  if (status === 529 || status === 503) return "overloaded";
  if (status >= 500) return "server";
  return "bad_request";
}
