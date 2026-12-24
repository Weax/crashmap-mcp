import { describe, expect, it, vi } from "vitest";
import type { CrashTool, ToolOutcome } from "../tools/registry";
import type { ToolContext } from "../tools/types";
import {
  absoluteLinks,
  crashMcpHandler,
  withLanguage,
  type CrashMcpOptions,
  type McpAdmission,
} from "./handler";

const SITE = "https://crashes.example";

const outcome = (over: Partial<ToolOutcome> = {}): ToolOutcome => ({
  ok: true,
  content: JSON.stringify({
    total: { crashes: 3 },
    links: { map: "/?year=2024", list: "/list?year=2024" },
  }),
  durationMs: 5,
  ...over,
});

function tool(run: CrashTool["run"] = async () => outcome()): CrashTool {
  return {
    name: "count_crashes",
    spec: {
      name: "count_crashes",
      description: "Counts crashes.",
      inputSchema: {
        type: "object",
        properties: { year: { type: "integer" } },
        additionalProperties: false,
      },
    },
    run,
  };
}

type Caller = { id: string };

function setup(
  over: Partial<CrashMcpOptions<Caller>> & { run?: CrashTool["run"] } = {},
) {
  const { run, ...opts } = over;
  const admit = vi.fn(async (): Promise<McpAdmission> => ({
    ok: true,
    context: {},
  }));
  const handler = crashMcpHandler<Caller>({
    name: "crashes",
    title: "Crashes",
    version: "1.0.0",
    instructions: () => "Counts crashes.",
    tools: () => [tool(run)],
    siteUrl: SITE,
    defaultLanguage: "lt",
    admit,
    ...opts,
  });
  return { handler, admit };
}

/** A request as an app of the earlier protocol (2025-11-25) sends it. */
async function legacy(
  handler: ReturnType<typeof setup>["handler"],
  method: string,
  params: unknown = {},
) {
  const res = await handler(
    new Request(`${SITE}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    { id: "u1" },
  );
  const text = await res.text();
  const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
  return { status: res.status, body: JSON.parse(data) };
}

/** A request as an app of the stateless protocol (2026-07-28) sends it. */
async function modern(
  handler: ReturnType<typeof setup>["handler"],
  method: string,
  params: Record<string, unknown> = {},
) {
  const res = await handler(
    new Request(`${SITE}/api/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
    { id: "u1" },
  );
  return { status: res.status, body: JSON.parse(await res.text()) };
}

describe.each([
  ["2025-11-25", legacy],
  ["2026-07-28", modern],
] as const)("an app speaking %s", (_, send) => {
  it("is given the tools, read-only and with a language", async () => {
    const { handler, admit } = setup();
    const { status, body } = await send(handler, "tools/list");
    expect(status).toBe(200);
    const [t] = body.result.tools;
    expect(t).toMatchObject({
      name: "count_crashes",
      title: "Count crashes",
      annotations: { readOnlyHint: true, destructiveHint: false },
    });
    expect(Object.keys(t.inputSchema.properties)).toEqual(["language", "year"]);
    // Looking at the tools costs nothing.
    expect(admit).not.toHaveBeenCalled();
  });

  it("calls a tool with the caller's context and whole links", async () => {
    const seen: { args: unknown; ctx: ToolContext }[] = [];
    const done = vi.fn();
    const { handler, admit } = setup({
      run: async (args, ctx) => {
        seen.push({ args, ctx });
        return outcome();
      },
      admit: vi.fn(async () => ({
        ok: true as const,
        context: { maxConditions: 7, premiumData: true },
        done,
      })),
    });
    const { body } = await send(handler, "tools/call", {
      name: "count_crashes",
      arguments: { year: 2024, language: "en" },
    });
    expect(body.result.isError).toBeFalsy();
    expect(JSON.parse(body.result.content[0].text).links).toEqual({
      map: `${SITE}/?year=2024`,
      list: `${SITE}/list?year=2024`,
    });
    expect(seen[0].args).toEqual({ year: 2024 });
    expect(seen[0].ctx).toMatchObject({
      locale: "en",
      maxConditions: 7,
      premiumData: true,
    });
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ ok: true }));
    expect(admit).not.toHaveBeenCalled(); // replaced above
  });

  it("is told why a call was turned away, and nothing runs", async () => {
    const run = vi.fn(async () => outcome());
    const { handler } = setup({
      run,
      admit: async () => ({ ok: false, message: "50 calls a day are used." }),
    });
    const { body } = await send(handler, "tools/call", {
      name: "count_crashes",
      arguments: {},
    });
    expect(body.result).toMatchObject({
      isError: true,
      content: [{ type: "text", text: "50 calls a day are used." }],
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("never hears why the server failed", async () => {
    const onError = vi.fn();
    const done = vi.fn();
    const { handler } = setup({
      run: async () => {
        throw new Error("password=secret");
      },
      admit: async () => ({ ok: true, context: {}, done }),
      onError,
    });
    const { body } = await send(handler, "tools/call", {
      name: "count_crashes",
      arguments: {},
    });
    expect(body.result.isError).toBe(true);
    expect(JSON.stringify(body)).not.toContain("secret");
    expect(onError).toHaveBeenCalled();
    // The app still hears that the call is over.
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ ok: false }));
  });

  it("gets an error for a tool that isn't there, uncounted", async () => {
    const { handler, admit } = setup();
    const { body } = await send(handler, "tools/call", {
      name: "drop_table",
      arguments: {},
    });
    expect(body.result.isError).toBe(true);
    expect(admit).not.toHaveBeenCalled();
  });
});

describe("the earlier protocol's handshake", () => {
  it("answers initialize with the instructions", async () => {
    const { handler } = setup();
    const { body } = await legacy(handler, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    });
    expect(body.result).toMatchObject({
      serverInfo: { name: "crashes", title: "Crashes", version: "1.0.0" },
      instructions: "Counts crashes.",
      capabilities: { tools: {} },
    });
  });
});

describe("the arguments", () => {
  it("default to the server's language and take a page's whole address", async () => {
    const seen: { args: unknown; locale: string }[] = [];
    const { handler } = setup({
      run: async (args, ctx) => {
        seen.push({ args, locale: ctx.locale });
        return outcome();
      },
    });
    for (const path of [`${SITE}/en/privacy`, SITE, "/plans"])
      await legacy(handler, "tools/call", {
        name: "count_crashes",
        arguments: { path, language: "de" },
      });
    expect(seen).toEqual([
      { args: { path: "/en/privacy" }, locale: "lt" },
      { args: { path: "/" }, locale: "lt" },
      { args: { path: "/plans" }, locale: "lt" },
    ]);
  });

  it("larger than a query could be are refused", async () => {
    const { handler } = setup();
    const res = await handler(
      new Request(`${SITE}/api/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ junk: "x".repeat(300_000) }),
      }),
      { id: "u1" },
    );
    expect(res.status).toBe(413);
  });
});

describe("absoluteLinks", () => {
  it("completes paths and Markdown links, and leaves quoted texts alone", () => {
    expect(
      absoluteLinks(
        {
          crashes: [{ url: "/crash/1/x", headline: "/ne kelias" }],
          cite: "Žr. [puslapį](/privacy).",
          text: "Rašoma [čia](/privacy)",
          source: { name: "OSP", url: "https://osp.stat.gov.lt" },
          links: null,
          list: "/list?municipality=Kauno+r.+sav.",
          page: "//evil.example",
        },
        SITE,
      ),
    ).toEqual({
      crashes: [{ url: `${SITE}/crash/1/x`, headline: "/ne kelias" }],
      cite: `Žr. [puslapį](${SITE}/privacy).`,
      text: "Rašoma [čia](/privacy)",
      source: { name: "OSP", url: "https://osp.stat.gov.lt" },
      links: null,
      // A final full stop would be lost where a plain address becomes a link.
      list: `${SITE}/list?municipality=Kauno+r.+sav%2E`,
      page: "//evil.example",
    });
  });
});

describe("withLanguage", () => {
  it("keeps the tool's own arguments and what they require", () => {
    const schema = withLanguage({
      type: "object",
      properties: { code: { type: "string" } },
      required: ["code"],
      $defs: { q: {} },
    });
    expect(schema).toMatchObject({
      required: ["code"],
      $defs: { q: {} },
      properties: {
        code: { type: "string" },
        language: { enum: ["lt", "en"] },
      },
    });
  });
});
