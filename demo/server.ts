import { crashMcpHandler } from "../src/mcp";
import { crashTools } from "../src/tools";
import { CRASHES, FIRST_DAY, LAST_DAY } from "./crashes";
import { demoData } from "./data";

// The MCP server on the invented crashes, on this computer only. The live
// server is the same handler with a sign-in in front of it and daily limits
// in `admit`. start.ts puts it on a port.

export const HOST = "127.0.0.1";
export const PORT = Number(process.env.PORT) || 8787;
export const SITE = `http://${HOST}:${PORT}`;

const tools = crashTools(demoData);

const demoMcp = crashMcpHandler<null>({
  name: "crash-demo",
  title: "Invented road crashes (demo)",
  version: "0.1.0",
  siteUrl: SITE,
  defaultLanguage: "en",
  instructions: () =>
    [
      "Road crashes in five invented towns: a demonstration of the MCP server of ivykiuzemelapis.lt, Lithuania's crash map.",
      `Every crash, town and car make here is made up, from ${FIRST_DAY} to ${LAST_DAY}. Say so in your answers, and never present these numbers as real.`,
      "The towns are Gintarupis, Smiltežeris, Miglalaukis and two called Rūkupė: ask which of the two is meant.",
      "Take every number from a tool result.",
    ].join("\n"),
  tools: () => tools,
  // No accounts and no limits here: every call may run.
  admit: async () => ({ ok: true, context: {} }),
  onError: (error) => console.error(error),
});

/**
 * Only this computer's own programs. A web page open in a browser could
 * otherwise reach the server through a host name that points at 127.0.0.1.
 */
const LOCAL = /^(127\.0\.0\.1|localhost)(:\d+)?$/;
function isLocal(request: Request): boolean {
  const origin = request.headers.get("origin");
  return (
    LOCAL.test(request.headers.get("host") ?? "") &&
    (!origin || LOCAL.test(origin.replace(/^https?:\/\//, "")))
  );
}

export async function answer(request: Request): Promise<Response> {
  if (!isLocal(request)) return new Response("Forbidden", { status: 403 });
  const { pathname } = new URL(request.url);
  if (pathname === "/mcp") return demoMcp(request, null);
  // Where a listed crash's link leads: its record.
  const crash = CRASHES.find((c) => pathname === `/crash/${c.code}`);
  if (crash) return Response.json(crash);
  return new Response("Not found", { status: 404 });
}
