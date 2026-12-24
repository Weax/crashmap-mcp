import {
  createMcpHandler,
  Server,
  type CallToolResult,
} from "@modelcontextprotocol/server";
import type { JsonSchema } from "../provider/types";
import type { CrashTool, ToolOutcome } from "../tools/registry";
import type { ToolContext } from "../tools/types";

// The crash tools as an MCP server over HTTP, for a person's own AI app
// (Claude, ChatGPT, Copilot, Cursor…). The official SDK speaks the protocol,
// in both of its forms that are in use: the stateless one of 2026-07-28 and
// the earlier one with a handshake, which many apps still have. Every request
// stands alone, so nothing is kept between them.
//
// Who the caller is, whether they may call and how often is the app's: it
// passes the caller in, and `admit` decides on each tool call. Reading the
// list of tools is free.

export type McpLanguage = "lt" | "en";

/** Whether a tool call may run. */
export type McpAdmission =
  | {
      ok: true;
      /** The caller's part of the tool's context (plan, limits). */
      context: Omit<ToolContext, "locale" | "signal">;
      /** Called once the tool has answered, however it ended. */
      done?: (outcome: ToolOutcome) => Promise<void> | void;
    }
  | {
      ok: false;
      /** For the model to pass on: why, and when to come back. */
      message: string;
    };

export interface CrashMcpOptions<Caller> {
  name: string;
  title: string;
  version: string;
  websiteUrl?: string;
  /** What the server is and how to use it, for the model; asked for on each
   *  request, as it may say what the data covers now. */
  instructions: () => string | Promise<string>;
  tools: () => readonly CrashTool[];
  /** The site's address without a slash at the end: results hold paths on it,
   *  and an app outside the site needs whole links. */
  siteUrl: string;
  /** The language of a call that doesn't name one. */
  defaultLanguage: McpLanguage;
  admit: (
    caller: Caller,
    call: { tool: string; signal: AbortSignal | undefined },
  ) => Promise<McpAdmission>;
  onError?: (error: unknown) => void;
}

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  !!v && typeof v === "object" && !Array.isArray(v);

const LANGUAGE = {
  type: "string",
  enum: ["lt", "en"],
  description:
    "The language of the labels, ready phrases and links in the result: the user's, lt (Lithuanian) or en (English, also for any other language).",
};

/** A tool's schema with the answer's language beside its own arguments. */
export function withLanguage(schema: JsonSchema): JsonSchema {
  const props = (schema as Json).properties;
  return {
    ...schema,
    type: "object",
    properties: { language: LANGUAGE, ...(isObject(props) ? props : {}) },
  } as JsonSchema;
}

/** "count_crashes" → "Count crashes". */
const titleOf = (name: string) => {
  const words = name.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The fields of a result that hold a path on the site. */
const PATH_KEYS = new Set([
  "url",
  "map",
  "list",
  "path",
  "page",
  "plans",
  "source",
]);

/**
 * A result's paths as whole addresses: the fields that hold one, and the
 * Markdown links in its ready phrases. Quoted texts (`text`) keep their words.
 * A full stop that ends an address ("…=Kauno+r.+sav.") is written as %2E: a
 * terminal or a chat that makes links of plain addresses would leave it out.
 */
export function absoluteLinks(value: unknown, site: string, key = ""): unknown {
  if (typeof value === "string") {
    if (PATH_KEYS.has(key))
      return /^\/(?!\/)\S*$/.test(value)
        ? site + value.replace(/\.$/, "%2E")
        : value;
    return key === "text" ? value : value.replaceAll("](/", `](${site}/`);
  }
  if (Array.isArray(value))
    return value.map((v) => absoluteLinks(v, site, key));
  if (isObject(value))
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, absoluteLinks(v, site, k)]),
    );
  return value;
}

function linked(content: string, site: string): string {
  try {
    return JSON.stringify(absoluteLinks(JSON.parse(content), site));
  } catch {
    return content;
  }
}

/** The arguments without the language, a page's whole address as its path. */
function toolArgs(args: Json, site: string): Json {
  const rest = { ...args };
  delete rest.language;
  if (typeof rest.path === "string" && rest.path.startsWith(site))
    rest.path = rest.path.slice(site.length) || "/";
  return rest;
}

/** A tool that threw has failed like any other: `done` must hear of it. */
const answered = (run: Promise<ToolOutcome>): Promise<ToolOutcome> =>
  run.catch((cause: unknown) => ({
    ok: false,
    content: JSON.stringify({
      error: "failed",
      message: "the data could not be read just now",
    }),
    error: { kind: "failed", message: "the data could not be read just now" },
    cause,
    durationMs: 0,
  }));

const errorResult = (message: string): CallToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

/**
 * Answers one HTTP request of a caller the app has already let in. The body's
 * size is held to 256 KB: a query is a few hundred characters.
 */
export function crashMcpHandler<Caller>(
  opts: CrashMcpOptions<Caller>,
): (request: Request, caller: Caller) => Promise<Response> {
  async function serverFor(
    caller: Caller,
    request: Request | undefined,
  ): Promise<Server> {
    const instructions = await opts.instructions();
    const server = new Server(
      {
        name: opts.name,
        title: opts.title,
        version: opts.version,
        ...(opts.websiteUrl ? { websiteUrl: opts.websiteUrl } : {}),
      },
      { capabilities: { tools: {} }, instructions },
    );
    server.setRequestHandler("tools/list", () => ({
      tools: opts.tools().map(({ spec }) => ({
        name: spec.name,
        title: titleOf(spec.name),
        description: spec.description,
        inputSchema: withLanguage(spec.inputSchema) as { type: "object" },
        // Nothing here changes any data, so an app need not ask before a call.
        annotations: {
          title: titleOf(spec.name),
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      })),
    }));
    server.setRequestHandler("tools/call", async ({ params }, ctx) => {
      const tool = opts.tools().find((t) => t.name === params.name);
      if (!tool) return errorResult(`There is no tool ${params.name}.`);
      const args: Json = isObject(params.arguments) ? params.arguments : {};
      const signals = [ctx.mcpReq.signal, request?.signal].filter((s) => !!s);
      const signal = signals.length ? AbortSignal.any(signals) : undefined;
      try {
        const admission = await opts.admit(caller, { tool: tool.name, signal });
        if (!admission.ok) return errorResult(admission.message);
        const outcome = await answered(
          tool.run(toolArgs(args, opts.siteUrl), {
            ...admission.context,
            locale:
              args.language === "lt" || args.language === "en"
                ? args.language
                : opts.defaultLanguage,
            signal,
          }),
        );
        if (outcome.cause) opts.onError?.(outcome.cause);
        await admission.done?.(outcome);
        return {
          content: [
            { type: "text", text: linked(outcome.content, opts.siteUrl) },
          ],
          ...(outcome.ok ? {} : { isError: true }),
        };
      } catch (err) {
        // The caller hears that it failed, never why: the log does.
        opts.onError?.(err);
        return errorResult("The data could not be read just now. Try again.");
      }
    });
    return server;
  }

  const handler = createMcpHandler(
    ({ authInfo, requestInfo }) =>
      serverFor(authInfo?.extra?.caller as Caller, requestInfo),
    {
      responseMode: "json",
      // All the SDK logs is that this mode drops notifications sent during a
      // call: the tools send none.
      logger: {},
      maxRequestBodySize: 256 * 1024,
      // Nothing is announced here (the tools change only with a deploy), so
      // few streams waiting for announcements are held open.
      maxSubscriptions: 50,
      onerror: (err) => opts.onError?.(err),
    },
  );

  return (request, caller) =>
    handler.fetch(request, {
      authInfo: { token: "", clientId: "", scopes: [], extra: { caller } },
    });
}
