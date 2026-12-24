import { createServer, type IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { CRASHES } from "./crashes";
import { answer, HOST, PORT, SITE } from "./server";

// `npm run demo`

/** A request from Node's server as the web's, which the handler takes. */
function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers))
    if (value !== undefined) headers.set(name, [value].flat().join(", "));
  const body = req.method !== "GET" && req.method !== "HEAD";
  return new Request(new URL(req.url ?? "/", SITE), {
    method: req.method,
    headers,
    ...(body
      ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" }
      : {}),
  } as RequestInit);
}

createServer(async (req, res) => {
  try {
    const response = await answer(toRequest(req));
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body)
      Readable.fromWeb(
        response.body as Parameters<typeof Readable.fromWeb>[0],
      ).pipe(res);
    else res.end();
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}).listen(PORT, HOST, () =>
  console.log(
    `The MCP server is at ${SITE}/mcp with ${CRASHES.length} invented crashes.

Connect Claude Code from another terminal:

  claude mcp add --transport http crash-demo ${SITE}/mcp

Then start claude and ask, for example:

  Using crash-demo: how many people were killed in Gintarupis in 2024?
  Using crash-demo: how did each crash type change from 2023 to 2025?
  Using crash-demo: list the worst crashes with a drunk driver.

Ctrl+C stops the server.`,
  ),
);
