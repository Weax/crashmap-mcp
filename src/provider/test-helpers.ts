/** A `fetch` that answers every request with one canned response and records the request bodies. */
export function fakeFetch(
  respond: () => Response,
): typeof fetch & { bodies: unknown[] } {
  const bodies: unknown[] = [];
  const f = (async (
    _input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    bodies.push(init?.body ? JSON.parse(String(init.body)) : null);
    return respond();
  }) as typeof fetch & { bodies: unknown[] };
  f.bodies = bodies;
  return f;
}

/** A server-sent-events response from a list of `[event, data]` pairs (event may be null). */
export function sse(events: [string | null, unknown][]): Response {
  const text = events
    .map(([event, data]) => {
      const payload = typeof data === "string" ? data : JSON.stringify(data);
      return `${event ? `event: ${event}\n` : ""}data: ${payload}\n\n`;
    })
    .join("");
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

export function jsonError(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export async function collect<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of gen) out.push(x);
  return out;
}
