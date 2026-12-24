/**
 * Short-term Bedrock API keys, made locally from the AWS credentials in the
 * environment (SigV4-signed, no network call) and renewed well before they
 * expire. Pass the result as `apiKey` to the OpenAI-compatible adapter.
 */
import { getTokenProvider } from "@aws/bedrock-token-generator";

export interface BedrockKeyOptions {
  /** Requested key lifetime; AWS caps it at 12 hours. */
  lifetimeSeconds?: number;
  /** Make a new key after this long. */
  renewAfterSeconds?: number;
  /** For tests. */
  provide?: () => Promise<string>;
  now?: () => number;
}

export function bedrockShortTermKey(
  region: string,
  opts: BedrockKeyOptions = {},
): () => Promise<string> {
  const lifetime = opts.lifetimeSeconds ?? 12 * 3600;
  const renewAfterMs = (opts.renewAfterSeconds ?? 3600) * 1000;
  const now = opts.now ?? Date.now;
  const provide =
    opts.provide ?? getTokenProvider({ region, expiresInSeconds: lifetime });

  let key: string | null = null;
  let madeAt = 0;
  let pending: Promise<string> | null = null;

  return async () => {
    if (key && now() - madeAt < renewAfterMs) return key;
    pending ??= provide()
      .then((k) => {
        key = k;
        madeAt = now();
        return k;
      })
      .finally(() => {
        pending = null;
      });
    return pending;
  };
}
