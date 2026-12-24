import { describe, expect, it } from "vitest";
import { ModelError } from "../provider/errors";
import { mockProvider } from "../provider/mock";
import {
  emptyUsage,
  type ChatMessage,
  type ModelProvider,
  type ModelRequest,
} from "../provider/types";
import type { CrashTool, ToolOutcome } from "../tools/registry";
import type { ToolContext } from "../tools/types";
import { historyMessages, type ChatTurn } from "./history";
import {
  runTurn,
  TOOL_LIMIT_NOTE,
  type AgentEvent,
  type TurnRequest,
} from "./loop";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A tool that answers `{ok: name, args}` after `delayMs`. */
function fakeTool(name: string, delayMs = 0): CrashTool & { seen: unknown[] } {
  const seen: unknown[] = [];
  return {
    name,
    seen,
    spec: {
      name,
      description: `${name} tool`,
      inputSchema: { type: "object" },
    },
    async run(args, ctx: ToolContext): Promise<ToolOutcome> {
      seen.push({ args, ctx });
      if (delayMs) await sleep(delayMs);
      const result = { ok: name, args: JSON.parse(String(args)) };
      return {
        ok: true,
        content: JSON.stringify(result),
        result,
        durationMs: delayMs,
      };
    },
  };
}

function turn(
  overrides: Partial<TurnRequest> & Pick<TurnRequest, "provider">,
): { req: TurnRequest; events: AgentEvent[] } {
  const events: AgentEvent[] = [];
  return {
    events,
    req: {
      system: "SYSTEM",
      tools: [fakeTool("count"), fakeTool("place")],
      history: [],
      question: "Kiek avarijų 2024 m.?",
      ctx: { locale: "lt" },
      limits: { maxToolCalls: 6, maxOutputTokens: 500 },
      onEvent: (e) => events.push(e),
      ...overrides,
    },
  };
}

const texts = (events: AgentEvent[]) =>
  events
    .filter((e) => e.type === "text")
    .map((e) => (e as { delta: string }).delta)
    .join("");

describe("runTurn", () => {
  it("answers without tools and streams the text", async () => {
    const provider = mockProvider([
      {
        text: "Atsakymas be įrankių.",
        usage: { inputTokens: 100, outputTokens: 7 },
      },
    ]);
    const history: ChatMessage[] = [
      { role: "user", content: "Ankstesnis" },
      { role: "assistant", content: "Ankstesnis atsakymas" },
    ];
    const { req, events } = turn({ provider, history, context: "Šiandien" });
    const r = await runTurn(req);

    expect(r.status).toBe("ok");
    expect(r.answer).toBe("Atsakymas be įrankių.");
    expect(r.shown).toBe("Atsakymas be įrankių.");
    expect(texts(events)).toBe("Atsakymas be įrankių.");
    expect(r.steps).toEqual([]);
    expect(r.usage.inputTokens).toBe(100);
    expect(r.modelCalls).toHaveLength(1);

    const sent = provider.requests[0];
    expect(sent.system).toBe("SYSTEM");
    expect(sent.tools.map((t) => t.name)).toEqual(["count", "place"]);
    expect(sent.messages).toEqual([
      ...history,
      { role: "user", content: "Kiek avarijų 2024 m.?" },
      { role: "system", content: "Šiandien" },
    ]);
  });

  it("runs the tools asked for together and sends every result back", async () => {
    const count = fakeTool("count", 30);
    const place = fakeTool("place", 30);
    const provider = mockProvider([
      {
        toolCalls: [
          { id: "a", name: "count", input: { year: 2024 } },
          { id: "b", name: "place", input: { query: "Kaune" } },
        ],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      (req: ModelRequest) => ({
        text: `Gavau ${req.messages.filter((m) => m.role === "tool").length} rezultatus.`,
        usage: { inputTokens: 20, outputTokens: 6 },
      }),
    ]);
    const { req, events } = turn({
      provider,
      tools: [count, place],
      ctx: { locale: "en", maxConditions: 40, owner: { deviceId: "d1" } },
    });
    const r = await runTurn(req);

    expect(r.status).toBe("ok");
    expect(r.answer).toBe("Gavau 2 rezultatus.");
    expect(r.usage).toMatchObject({ inputTokens: 30, outputTokens: 11 });
    // Both started before either ended.
    expect(
      events.filter((e) => e.type.startsWith("tool")).map((e) => e.type),
    ).toEqual(["tool_start", "tool_start", "tool_end", "tool_end"]);
    // Every tool got the caller's context.
    expect((count.seen[0] as { ctx: ToolContext }).ctx).toMatchObject({
      locale: "en",
      maxConditions: 40,
      owner: { deviceId: "d1" },
    });
    expect(r.steps).toEqual([
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "a", name: "count", arguments: '{"year":2024}' },
          { id: "b", name: "place", arguments: '{"query":"Kaune"}' },
        ],
      },
      {
        role: "tool",
        toolCallId: "a",
        content: '{"ok":"count","args":{"year":2024}}',
      },
      {
        role: "tool",
        toolCallId: "b",
        content: '{"ok":"place","args":{"query":"Kaune"}}',
      },
    ]);
    expect(r.toolCalls.map((c) => [c.name, c.ok])).toEqual([
      ["count", true],
      ["place", true],
    ]);
    // The second call carries the first call's request and results.
    expect(provider.requests[1].messages.slice(-3)).toEqual(r.steps);
  });

  it("tells the model about an unknown tool and goes on", async () => {
    const provider = mockProvider([
      { toolCalls: [{ id: "x", name: "drop_table", input: {} }] },
      { text: "Negaliu." },
    ]);
    const r = await runTurn(turn({ provider }).req);
    expect(r.status).toBe("ok");
    const result = r.steps[1] as Extract<ChatMessage, { role: "tool" }>;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content)).toMatchObject({
      error: "invalid_input",
    });
    expect(result.content).toContain("count, place");
  });

  it("caps the tool calls, then asks for the answer", async () => {
    const provider = mockProvider([
      {
        toolCalls: [
          { id: "1", name: "count", input: {} },
          { id: "2", name: "count", input: {} },
          { id: "3", name: "count", input: {} },
        ],
      },
      { text: "Iš to, ką radau: …" },
    ]);
    const { req } = turn({
      provider,
      limits: { maxToolCalls: 2, maxOutputTokens: 500 },
    });
    const r = await runTurn(req);

    expect(r.status).toBe("ok");
    expect(r.toolCalls.map((c) => c.ok)).toEqual([true, true, false]);
    expect(r.toolCalls[2].error?.kind).toBe("limit");
    const last = provider.requests[1].messages.at(-1);
    expect(last).toEqual({ role: "system", content: TOOL_LIMIT_NOTE });
  });

  it("stops when the model asks for tools after the cap", async () => {
    const provider = mockProvider([
      { toolCalls: [{ id: "1", name: "count", input: {} }] },
      {
        text: "Dar vienas…",
        toolCalls: [{ id: "2", name: "count", input: {} }],
      },
    ]);
    const { req } = turn({
      provider,
      limits: { maxToolCalls: 1, maxOutputTokens: 500 },
    });
    const r = await runTurn(req);
    expect(r.status).toBe("tool_limit");
    expect(r.answer).toBe("Dar vienas…");
    // The unanswered calls are not kept: every stored call has its result.
    expect(r.steps).toHaveLength(2);
  });

  it("reports a failed model call with the steps so far", async () => {
    const provider = mockProvider([
      { toolCalls: [{ id: "1", name: "count", input: {} }] },
      { error: new ModelError("timeout", "mock", "too slow") },
    ]);
    const r = await runTurn(turn({ provider }).req);
    expect(r.status).toBe("model_error");
    expect(r.error?.kind).toBe("timeout");
    expect(r.steps).toHaveLength(2);
    expect(r.modelCalls).toHaveLength(1);
  });

  it("stops mid-answer and keeps what was streamed", async () => {
    const controller = new AbortController();
    const provider = mockProvider([
      {
        text: "Labai ilgas atsakymas, kuris nespėja",
        chunkSize: 4,
        delayMs: 15,
      },
    ]);
    const { req, events } = turn({
      provider,
      ctx: { locale: "lt", signal: controller.signal },
      onEvent: (e) => {
        events.push(e);
        if (texts(events).length >= 8) controller.abort();
      },
    });
    const r = await runTurn(req);
    expect(r.status).toBe("aborted");
    expect(r.answer).toBe("Labai il");
    expect(r.error?.kind).toBe("aborted");
  });

  it("counts a stream that ends quietly after the stop as stopped", async () => {
    const controller = new AbortController();
    // Ignores the signal and finishes normally, as some SDK streams do.
    const provider: ModelProvider = {
      id: "quiet",
      model: "quiet",
      async *stream() {
        yield { type: "text", delta: "Pusė" };
        controller.abort();
        yield {
          type: "done",
          result: {
            text: "Pusė",
            toolCalls: [],
            stopReason: "other",
            rawStopReason: null,
            usage: emptyUsage(),
            model: "quiet",
            provider: "quiet",
          },
        };
      },
    };
    const r = await runTurn(
      turn({ provider, ctx: { locale: "lt", signal: controller.signal } }).req,
    );
    expect(r.status).toBe("aborted");
    expect(r.answer).toBe("Pusė");
  });

  it("does not start when already stopped", async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = mockProvider([{ text: "x" }]);
    const r = await runTurn(
      turn({ provider, ctx: { locale: "lt", signal: controller.signal } }).req,
    );
    expect(r.status).toBe("aborted");
    expect(provider.requests).toHaveLength(0);
  });

  it("drops tool calls cut off at the output limit", async () => {
    const provider = mockProvider([
      {
        text: "Nukirsta",
        toolCalls: [{ id: "1", name: "count", input: {} }],
        stopReason: "max_tokens",
      },
    ]);
    const r = await runTurn(turn({ provider }).req);
    expect(r.status).toBe("max_tokens");
    expect(r.steps).toEqual([]);
    expect(r.toolCalls).toEqual([]);
  });

  it("starts a later call's text on a new paragraph", async () => {
    const provider = mockProvider([
      {
        text: "Pažiūrėsiu.",
        toolCalls: [{ id: "1", name: "count", input: {} }],
      },
      { text: "Radau 3." },
    ]);
    const { req, events } = turn({ provider });
    const r = await runTurn(req);
    expect(r.shown).toBe("Pažiūrėsiu.\n\nRadau 3.");
    expect(texts(events)).toBe("Pažiūrėsiu.\n\nRadau 3.");
    expect(r.answer).toBe("Radau 3.");
    expect(r.steps[0]).toMatchObject({ content: "Pažiūrėsiu." });
  });

  it("keeps the answer's links to those in tool results and earlier answers", async () => {
    const LIST = "/list?year=2024";
    const count: CrashTool = {
      ...fakeTool("count"),
      async run(): Promise<ToolOutcome> {
        const result = { total: 5, links: { list: LIST } };
        return {
          ok: true,
          content: JSON.stringify(result),
          result,
          durationMs: 0,
        };
      },
    };
    const provider = mockProvider([
      {
        text: "Skaičiuoju [čia](/nope). ",
        toolCalls: [{ id: "a", name: "count", input: {} }],
      },
      {
        text: `Žuvo 5: [sąrašas](https://ivykiuzemelapis.lt${LIST}), [2020 m.](/list?year=2020), [žemėlapis](/?year=2023).`,
        chunkSize: 4,
      },
    ]);
    const history: ChatMessage[] = [
      { role: "user", content: "O 2023 m.?" },
      { role: "assistant", content: "Žuvo 4: [žemėlapis](/?year=2023)." },
    ];
    const { req, events } = turn({
      provider,
      tools: [count],
      history,
      links: { siteHosts: ["ivykiuzemelapis.lt"] },
    });
    const r = await runTurn(req);

    const answer = `Žuvo 5: [sąrašas](${LIST}), 2020 m., [žemėlapis](/?year=2023).`;
    expect(r.status).toBe("ok");
    expect(r.answer).toBe(answer);
    expect(r.shown).toBe(`Skaičiuoju čia. \n\n${answer}`);
    expect(texts(events)).toBe(r.shown);
    // The model gets back what the visitor saw.
    expect(r.steps[0]).toMatchObject({ content: "Skaičiuoju čia. " });
    expect(provider.requests[1].messages.at(-2)).toMatchObject({
      role: "assistant",
      content: "Skaičiuoju čia. ",
    });
    expect(r.links).toEqual([LIST, "/?year=2023"]);
  });

  it("passes the text as written without link rules", async () => {
    const text = "[x](https://example.com/a)";
    const provider = mockProvider([{ text }]);
    const { req } = turn({ provider });
    const r = await runTurn(req);
    expect(r.answer).toBe(text);
    expect(r.links).toEqual([]);
  });

  it("reports a refusal", async () => {
    const provider = mockProvider([{ text: "", stopReason: "refusal" }]);
    const r = await runTurn(turn({ provider }).req);
    expect(r.status).toBe("refusal");
  });
});

describe("runTurn with groundNumbers", () => {
  const textEvents = (events: AgentEvent[]) =>
    events.filter((e) => e.type === "text").length;

  it("holds an answer made without tools and shows it whole once checked", async () => {
    const provider = mockProvider([
      { text: "Kuriame mieste 2024 m.?", chunkSize: 4 },
    ]);
    const { req, events } = turn({ provider, groundNumbers: true });
    const r = await runTurn(req);
    expect(r.status).toBe("ok");
    expect(r.shown).toBe("Kuriame mieste 2024 m.?");
    expect(textEvents(events)).toBe(1);
    expect(r.heldBack).toBeUndefined();
    expect(provider.requests).toHaveLength(1);
  });

  it("sends an answer with numbers from nowhere back once, unseen", async () => {
    const provider = mockProvider([
      { text: "2024 m. įvyko 3 295 avarijos." },
      { toolCalls: [{ id: "1", name: "count", input: { year: 2024 } }] },
      { text: "Radau 3 avarijas.", chunkSize: 4 },
    ]);
    const { req, events } = turn({ provider, groundNumbers: true });
    const r = await runTurn(req);
    expect(r.status).toBe("ok");
    expect(r.heldBack).toEqual(["3 295"]);
    expect(texts(events)).toBe("Radau 3 avarijas.");
    expect(r.shown).toBe("Radau 3 avarijas.");
    expect(r.answer).toBe("Radau 3 avarijas.");
    expect(r.modelCalls).toHaveLength(3);
    const sent = provider.requests[1].messages.slice(-2);
    expect(sent[0]).toEqual({
      role: "assistant",
      content: "2024 m. įvyko 3 295 avarijos.",
    });
    expect(sent[1].role).toBe("system");
    expect(sent[1].content).toContain("(3 295)");
    // The draft stays out of the steps a later turn sees.
    expect(JSON.stringify(r.steps)).not.toContain("3 295");
    // After a tool ran, the text streams again.
    expect(textEvents(events)).toBeGreaterThan(1);
  });

  it("sends back once what reviewUntooled finds", async () => {
    const provider = mockProvider([
      { text: "Prisijunkite ir eksportuokite." },
      { toolCalls: [{ id: "1", name: "place", input: {} }] },
      { text: "Eksportas – planuose." },
    ]);
    const { req, events } = turn({
      provider,
      groundNumbers: true,
      reviewUntooled: (a) =>
        a.includes("eksport") ? { what: "export", note: "READ" } : undefined,
    });
    const r = await runTurn(req);
    expect(r.heldBack).toEqual(["export"]);
    expect(provider.requests[1].messages.at(-1)).toEqual({
      role: "system",
      content: "READ",
    });
    expect(texts(events)).toBe("Eksportas – planuose.");
  });

  it("holds an answer after a reviewed tool and sends it back once", async () => {
    const provider = mockProvider([
      { toolCalls: [{ id: "1", name: "count", input: {} }] },
      { text: "ANANASAS", chunkSize: 3 },
      { text: "Radau vieną.", chunkSize: 3 },
    ]);
    const seen: unknown[][] = [];
    const { req, events } = turn({
      provider,
      reviewAfter: {
        tools: ["count"],
        review: (a, _links, results) => {
          seen.push([...results]);
          return a === "ANANASAS"
            ? { what: "turned", note: "AGAIN" }
            : undefined;
        },
      },
    });
    const r = await runTurn(req);
    expect(r.heldBack).toEqual(["turned"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(1);
    expect(texts(events)).toBe("Radau vieną.");
    expect(provider.requests[2].messages.at(-1)).toEqual({
      role: "system",
      content: "AGAIN",
    });
  });

  it("shows the second answer whatever it gives", async () => {
    const provider = mockProvider([
      { text: "Įvyko 3 295." },
      { text: "Įvyko apie 3 000." },
    ]);
    const { req, events } = turn({ provider, groundNumbers: true });
    const r = await runTurn(req);
    expect(r.status).toBe("ok");
    expect(r.heldBack).toEqual(["3 295"]);
    expect(texts(events)).toBe("Įvyko apie 3 000.");
    expect(provider.requests).toHaveLength(2);
  });

  it("grounds numbers in the earlier turns and the context", async () => {
    const provider = mockProvider([
      { text: "Tai 3 295 įvykiai; šiandien 2026-12-19." },
    ]);
    const history: ChatMessage[] = [
      { role: "user", content: "Kiek?" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "1", name: "count", arguments: "{}" }],
      },
      { role: "tool", toolCallId: "1", content: '{"crashes":3295}' },
      { role: "assistant", content: "Įvyko 3 295 įvykiai." },
    ];
    const r = await runTurn(
      turn({
        provider,
        groundNumbers: true,
        history,
        question: "O kiek tai buvo?",
        context: "Today: 2026-12-19.",
      }).req,
    );
    expect(r.heldBack).toBeUndefined();
    expect(r.shown).toBe("Tai 3 295 įvykiai; šiandien 2026-12-19.");
    expect(provider.requests).toHaveLength(1);
  });

  it("shows a note before tool calls when its call ends, then streams", async () => {
    const provider = mockProvider([
      {
        text: "Pažiūrėsiu 12 val.",
        toolCalls: [{ id: "1", name: "count", input: {} }],
        chunkSize: 4,
      },
      { text: "Radau 3 295.", chunkSize: 4 },
    ]);
    const { req, events } = turn({ provider, groundNumbers: true });
    const r = await runTurn(req);
    expect(r.heldBack).toBeUndefined();
    expect(r.shown).toBe("Pažiūrėsiu 12 val.\n\nRadau 3 295.");
    const first = events.findIndex((e) => e.type === "text");
    expect(events[first]).toEqual({
      type: "text",
      delta: "Pažiūrėsiu 12 val.",
    });
    expect(events.findIndex((e) => e.type === "tool_start")).toBeGreaterThan(
      first,
    );
    expect(textEvents(events)).toBeGreaterThan(3);
  });

  it("shows an answer cut at the output limit as it is", async () => {
    const provider = mockProvider([
      { text: "Įvyko 3 295", stopReason: "max_tokens" },
    ]);
    const { req, events } = turn({ provider, groundNumbers: true });
    const r = await runTurn(req);
    expect(r.status).toBe("max_tokens");
    expect(texts(events)).toBe("Įvyko 3 295");
    expect(provider.requests).toHaveLength(1);
  });

  it("keeps nothing of a held answer when stopped", async () => {
    const controller = new AbortController();
    const provider = mockProvider([
      {
        text: "Labai ilgas atsakymas, kuris nespėja",
        chunkSize: 4,
        delayMs: 15,
      },
    ]);
    const { req, events } = turn({
      provider,
      groundNumbers: true,
      ctx: { locale: "lt", signal: controller.signal },
    });
    setTimeout(() => controller.abort(), 40);
    const r = await runTurn(req);
    expect(r.status).toBe("aborted");
    expect(r.answer).toBe("");
    expect(r.shown).toBe("");
    expect(texts(events)).toBe("");
  });

  it("streams as before without it", async () => {
    const provider = mockProvider([{ text: "Įvyko 3 295.", chunkSize: 4 }]);
    const { req, events } = turn({ provider });
    const r = await runTurn(req);
    expect(r.heldBack).toBeUndefined();
    expect(textEvents(events)).toBeGreaterThan(1);
    expect(provider.requests).toHaveLength(1);
  });
});

describe("historyMessages", () => {
  const toolTurn = (q: string, a: string): ChatTurn => ({
    question: q,
    steps: [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: `c-${q}`, name: "count", arguments: "{}" }],
        replay: { provider: "anthropic", data: ["thinking"] },
      },
      { role: "tool", toolCallId: `c-${q}`, content: "{}" },
    ],
    answer: a,
  });

  it("sends recent turns in full and older ones as text, skipping unanswered", () => {
    const turns = [
      toolTurn("q1", "a1"),
      toolTurn("q2", ""),
      toolTurn("q3", "a3"),
      toolTurn("q4", "a4"),
    ];
    const msgs = historyMessages(turns, 2, 4);
    expect(msgs[0]).toEqual({ role: "user", content: "q1" });
    expect(msgs[1]).toEqual({ role: "assistant", content: "a1" });
    // q2 had no answer; q3 and q4 go in full.
    expect(msgs.filter((m) => m.role === "user").map((m) => m.content)).toEqual(
      ["q1", "q3", "q4"],
    );
    expect(msgs).toHaveLength(2 + 4 + 4);
    // Replay data is never sent from a stored turn.
    const assistant = msgs[3] as Extract<ChatMessage, { role: "assistant" }>;
    expect(assistant.toolCalls).toHaveLength(1);
    expect(assistant.replay).toBeUndefined();
  });
});
