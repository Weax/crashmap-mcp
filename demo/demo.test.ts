import { describe, expect, it } from "vitest";
import { runTurn } from "../src/agent";
import { scoreTurn, toolTruth } from "../src/evals";
import { mockProvider } from "../src/provider";
import type { QueryNode } from "../src/query";
import type { CountResult, ListResult, PlaceLookup } from "../src/tools";
import { tools, turnRequest } from "./assistant";
import { CRASHES, FIRST_DAY, isInjuryCrash, LAST_DAY } from "./crashes";
import { GOLDEN } from "./golden";
import { answer, SITE } from "./server";

const ctx = { locale: "en" } as const;

async function call<T>(name: string, args: unknown): Promise<T> {
  const out = await tools.find((t) => t.name === name)!.run(args, ctx);
  expect(out.ok, out.content).toBe(true);
  return out.result as T;
}
const count = (args: unknown) => call<CountResult>("count_crashes", args);

const DRIVER: QueryNode = {
  field: "participant.category",
  op: "in",
  value: ["Vairuotojas"],
};
const KILLED: QueryNode = {
  field: "participant.injury",
  op: "in",
  value: ["Žuvo"],
};

describe("the invented crashes", () => {
  it("are the same for everyone, whole and inside their period", () => {
    expect(CRASHES).toHaveLength(300);
    expect(new Set(CRASHES.map((c) => c.code)).size).toBe(300);
    for (const c of CRASHES) {
      expect(c.code).toMatch(/^99-2[2-5]-\d{7}$/);
      expect(c.time >= FIRST_DAY && c.time <= `${LAST_DAY} 23:59`).toBe(true);
      for (const p of c.participants)
        if (p.vehicle !== null) expect(c.vehicles[p.vehicle]).toBeDefined();
    }
    // A changed seed or draw shows here: the README quotes this data.
    expect(CRASHES.filter(isInjuryCrash)).toHaveLength(INJURY_CRASHES);
  });
});

const INJURY_CRASHES = 241;

describe("counting", () => {
  it("adds up: the groups of a split and the sets make the whole", async () => {
    const { total, groups } = await count({ groupBy: "crash_type" });
    expect(groups!.reduce((n, g) => n + g.crashes!, 0)).toBe(total.crashes);
    const all = await count({ crashes: "all" });
    const damage = await count({ crashes: "damage_only" });
    expect(all.total.crashes).toBe(300);
    expect(total.crashes! + damage.total.crashes!).toBe(300);
  });

  it("tells one person who meets everything from a crash that has both", async () => {
    const same = await count({
      query: { participant: { all: [DRIVER, KILLED] } },
    });
    const both = await count({ query: { all: [DRIVER, KILLED] } });
    expect(same.total.crashes).toBeGreaterThan(0);
    // Every crash with someone killed has a driver, though not always them.
    expect(both.total.crashes).toBeGreaterThan(same.total.crashes!);
  });

  it("counts the people named, or everyone in the crashes", async () => {
    const query = { participant: DRIVER };
    const drivers = await count({
      query,
      people: DRIVER,
      measures: ["killed"],
    });
    const everyone = await count({ query, measures: ["killed"] });
    expect(drivers.total.killed).toBeLessThan(everyone.total.killed!);
  });

  it("gives each year of a split, which add up to its groups", async () => {
    const r = await count({
      groupBy: "municipality",
      byYear: true,
      measures: ["injured"],
    });
    expect(r.byYear!.years).toEqual(["2022", "2023", "2024", "2025"]);
    for (const g of r.groups!)
      expect(Object.values(g.years!).reduce((n, y) => n + y.injured!, 0)).toBe(
        g.injured,
      );
  });

  it("reads hours past midnight", async () => {
    const hours = (value: number[]) =>
      count({ query: { field: "hour", op: "between", value } });
    const night = await hours([22, 5]);
    const day = await hours([6, 21]);
    const all = await count({});
    expect(night.total.crashes! + day.total.crashes!).toBe(all.total.crashes);
  });

  it("refuses an unknown field with the one meant, as the README says", async () => {
    const tool = tools.find((t) => t.name === "count_crashes")!;
    const out = await tool.run(
      { query: { field: "participant.drunk", op: "eq", value: true } },
      ctx,
    );
    expect(out.error?.message).toContain(
      'unknown field "participant.drunk"; did you mean participant.blood_alcohol, participant.age, participant.injury?',
    );
  });

  it("says that the data is invented", async () => {
    expect((await count({})).notes.join()).toMatch(/invented/);
  });
});

describe("places", () => {
  const find = (query: string) => call<PlaceLookup>("find_place", { query });

  it.each([
    ["Gintarupyje", "Gintarupis"],
    ["Gintarupio savivaldybėje", "Gintarupio m. sav."],
    ["Smiltežerio rajone", "Smiltežerio r. sav."],
    ["Švyturio gatvėje Smiltežeryje", "Švyturio g., Smiltežeris"],
    ["miglalaukis", "Miglalaukis"],
  ])("finds %s as %s", async (typed, name) => {
    const r = await find(typed);
    expect(r.candidates.map((c) => c.name)).toEqual([name]);
    expect(r.ambiguous).toBe(false);
  });

  it("asks which one when two share the name", async () => {
    const tool = tools.find((t) => t.name === "count_crashes")!;
    const out = await tool.run({ query: { place: "Rūkupėje" } }, ctx);
    expect(out.error?.kind).toBe("invalid_request");
    const { candidates } = out.result as PlaceLookup;
    expect(candidates).toHaveLength(2);
    // Each candidate's placeId then counts its own crashes.
    const [a, b] = await Promise.all(
      candidates.map((c) => count({ query: { place: c.placeId } })),
    );
    expect(a.selection).not.toBe(b.selection);
  });
});

describe("the server", () => {
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    answer(
      new Request(`${SITE}/mcp`, {
        method: "POST",
        headers: {
          host: new URL(SITE).host,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-11-25",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );
  const list = {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "list_crashes",
      arguments: { limit: 1, sort: "most_injured" },
    },
  };

  it("lists a crash whose link opens its record", async () => {
    const res = await post(list);
    expect(res.status).toBe(200);
    const text = await res.text();
    const { result } = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text);
    const { crashes } = JSON.parse(result.content[0].text) as ListResult;
    expect(crashes[0].url).toBe(`${SITE}/crash/${crashes[0].code}`);
    const page = await answer(
      new Request(crashes[0].url, { headers: { host: new URL(SITE).host } }),
    );
    expect(await page.json()).toMatchObject({ code: crashes[0].code });
  });

  it("refuses a web page of another site", async () => {
    const page = await post(list, { origin: "https://example.com" });
    expect(page.status).toBe(403);
    const rebound = await post(list, { host: "example.com" });
    expect(rebound.status).toBe(403);
  });
});

describe("the demo's questions", () => {
  it("have their truths in the data", async () => {
    for (const c of GOLDEN)
      for (const t of c.numbers ?? [])
        expect(await toolTruth(tools, t, ctx), c.id).toBeGreaterThan(0);
  });

  it("pass with the tool's number and fail with a made-up one", async () => {
    const c = GOLDEN.find((x) => x.id === "killed-town-year")!;
    const truth = c.numbers![0];
    const killed = await toolTruth(tools, truth, ctx);
    const failedWith = async (n: number) => {
      const request = turnRequest(
        mockProvider([
          { toolCalls: [{ name: truth.tool, input: truth.args }] },
          { text: `${n} people were killed in Gintarupis in 2024.` },
        ]),
        c.q,
      );
      const turn = await runTurn(request);
      return scoreTurn(c, { ...turn, context: request.context }, [killed])
        .filter((x) => !x.ok)
        .map((x) => x.name);
    };
    expect(await failedWith(killed)).toEqual([]);
    expect(await failedWith(987)).toEqual([`number ${killed}`, "grounded"]);
  });
});
