import { describe, expect, it } from "vitest";
import { strictSchema } from "../provider/anthropic";
import { TEST_CATALOG } from "../test/catalog";
import {
  COUNT_CRASHES,
  crashTools,
  FIND_PLACE,
  LIST_CRASHES,
  LIST_VALUES,
  POPULATION,
  READ_SITE_PAGE,
  SEARCH_POLICE_REPORTS,
  SITE_PAGES,
  type CrashTool,
} from "./registry";
import {
  ToolInputError,
  type CountResult,
  type CrashData,
  type ListResult,
  type ListValuesResult,
  type PlaceLookup,
  type ToolContext,
} from "./types";

const ctx: ToolContext = { locale: "lt" };

const period = { from: "2024-01-01", to: "2024-12-31" };
const countResult: CountResult = {
  selection: "2024 m.",
  period,
  measures: ["crashes"],
  total: { crashes: 3 },
  totalWords: { crashes: "3 eismo įvykiai" },
  notes: [],
  links: null,
};
const listResult: ListResult = {
  selection: "2024 m.",
  period,
  sort: "newest",
  total: 0,
  crashes: [],
  notes: [],
  links: null,
};
const lookup: PlaceLookup = {
  query: "Kaune",
  candidates: [],
  ambiguous: false,
};
const values: ListValuesResult = {
  field: "municipality",
  values: [],
  more: false,
  notes: [],
};

function tools(
  overrides: Partial<CrashData> = {},
  timeoutMs?: number,
  opts: { strictSchemas?: boolean } = {},
) {
  const calls: unknown[] = [];
  const data: CrashData = {
    catalog: TEST_CATALOG,
    findPlace: async (input) => (calls.push(input), lookup),
    listValues: async (input) => (calls.push(input), values),
    countCrashes: async (input) => (calls.push(input), countResult),
    listCrashes: async (input) => (calls.push(input), listResult),
    ...overrides,
  };
  const byName = new Map(
    crashTools(data, { timeoutMs, ...opts }).map((t) => [t.name, t]),
  );
  const tool = (name: string) => byName.get(name) as CrashTool;
  return { tool, calls, data };
}

const age = (n: number) => ({ field: "participant.age", op: "eq", value: n });
const pedestrians = {
  field: "participant.category",
  op: "in",
  value: ["Pėsčiasis"],
};

describe("count_crashes input", () => {
  const { tool, calls } = tools();
  const count = (args: unknown, c = ctx) => tool(COUNT_CRASHES).run(args, c);

  it("accepts an empty call and a full one", async () => {
    expect((await count("")).ok).toBe(true);
    expect((await count({})).ok).toBe(true);
    const full = {
      query: {
        all: [
          { field: "year", op: "eq", value: 2024 },
          { place: "town:1" },
          {
            participant: {
              all: [
                pedestrians,
                { field: "participant.age", op: "gte", value: 65 },
              ],
            },
          },
        ],
      },
      crashes: "all",
      people: pedestrians,
      measures: ["crashes", "killed", "seriously_injured"],
      groupBy: "municipality",
      top: 30,
      byYear: true,
    };
    const out = await count(JSON.stringify(full));
    expect(out.ok).toBe(true);
    expect(calls.at(-1)).toEqual(full);
  });

  it("reads a place and a condition in one object as both", async () => {
    const year = { field: "year", op: "eq", value: 2024 };
    const out = await count({
      query: { place: "Kaune", ...year },
      people: {
        ...pedestrians,
        not: { field: "participant.age", op: "lte", value: 64 },
      },
      measures: ["killed"],
    });
    expect(out.ok).toBe(true);
    expect(calls.at(-1)).toEqual({
      query: { all: [year, { place: "Kaune" }] },
      people: {
        all: [
          pedestrians,
          { not: { field: "participant.age", op: "lte", value: 64 } },
        ],
      },
      measures: ["killed"],
    });
  });

  it("reads eq on a field that takes only in as in", async () => {
    // Qwen's, for trolleybuses: eq on vehicle.category, every run.
    const ok = await count({
      query: {
        all: [
          { field: "light", op: "eq", value: "Diena" },
          { field: "year", op: "eq", value: 2024 },
        ],
      },
    });
    expect(ok.ok).toBe(true);
    expect(calls.at(-1)).toEqual({
      query: {
        all: [
          { field: "light", op: "in", value: ["Diena"] },
          { field: "year", op: "eq", value: 2024 },
        ],
      },
    });
  });

  it("takes an empty tree, null and an empty string as not given", async () => {
    // Qwen's, for Klaipėda's killed: {}, {} and "" for no split.
    const out = await count({
      query: { place: "Klaipėda" },
      people: {},
      vehicles: {},
      groupBy: "",
      top: null,
      measures: ["killed"],
    });
    expect(out.ok).toBe(true);
    expect(calls.at(-1)).toEqual({
      query: { place: "Klaipėda" },
      measures: ["killed"],
    });
    // A required one left empty is still refused.
    const find = await tool(FIND_PLACE).run({ query: "" }, ctx);
    expect(find.error?.kind).toBe("invalid_input");
  });

  it("splits people by a participant field or their vehicle's, and vehicles by a vehicle field", async () => {
    expect(
      (await count({ people: pedestrians, groupBy: "participant.age" })).ok,
    ).toBe(true);
    expect(
      (
        await count({
          people: {
            field: "participant.category",
            op: "in",
            value: ["Vairuotojas"],
          },
          measures: ["crashes", "injured"],
          groupBy: "vehicle.category",
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await count({
          vehicles: { field: "vehicle.make", op: "contains", value: "Škoda" },
          measures: ["vehicles"],
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await count({
          measures: ["crashes", "vehicles"],
          groupBy: "vehicle.category",
        })
      ).ok,
    ).toBe(true);
  });

  it.each<[string, unknown, string]>([
    ["an unknown key", { filters: {} }, "input:"],
    [
      "an unknown field",
      { query: { field: "city", op: "in", value: ["Kaunas"] } },
      "query.field:",
    ],
    [
      "a value off the list",
      { query: { field: "light", op: "in", value: ["Naktis"] } },
      "query.value[0]:",
    ],
    ["an unknown crash set", { crashes: "fatal" }, "crashes:"],
    ["an unknown measure", { measures: ["deaths"] }, "measures.0:"],
    ["a repeated measure", { measures: ["killed", "killed"] }, "measures:"],
    [
      "four measures",
      { measures: ["crashes", "killed", "injured", "vehicles"] },
      "measures:",
    ],
    ["too many groups", { top: 31 }, "top:"],
    ["a fractional top", { top: 2.5 }, "top:"],
    ["byYear as a word", { groupBy: "crash_type", byYear: "yes" }, "byYear:"],
    ["an unknown split", { groupBy: "street" }, "groupBy:"],
    [
      "a split by a vehicle with both people and vehicles counted",
      { measures: ["killed", "vehicles"], groupBy: "vehicle.category" },
      "measures:",
    ],
    [
      "a split by a participant with vehicles counted",
      { measures: ["vehicles"], groupBy: "participant.age" },
      "measures:",
    ],
    ["people with only crashes counted", { people: pedestrians }, "people:"],
    [
      "vehicles with people counted",
      {
        measures: ["killed"],
        vehicles: { field: "vehicle.make", op: "empty" },
      },
      "vehicles:",
    ],
    [
      "vehicles with only crashes counted",
      { vehicles: { field: "vehicle.make", op: "empty" } },
      "vehicles:",
    ],
    [
      "people and vehicles at once",
      {
        measures: ["killed", "vehicles"],
        people: pedestrians,
        vehicles: { field: "vehicle.make", op: "empty" },
      },
      "vehicles:",
    ],
    [
      "a crash field among people",
      {
        measures: ["killed"],
        people: { field: "light", op: "in", value: ["Diena"] },
      },
      "people.field:",
    ],
    [
      "21 conditions for a guest",
      { query: { any: Array.from({ length: 21 }, (_, i) => age(i)) } },
      "query:",
    ],
    [
      "conditions summed over query and people",
      {
        query: { any: Array.from({ length: 15 }, (_, i) => age(i)) },
        people: { any: Array.from({ length: 6 }, (_, i) => age(i)) },
        measures: ["killed"],
      },
      "query:",
    ],
  ])("rejects %s", async (_, args, path) => {
    const before = calls.length;
    const out = await count(args);
    expect(out.ok).toBe(false);
    expect(out.error?.kind).toBe("invalid_input");
    expect(out.error?.message).toContain(path);
    expect(JSON.parse(out.content)).toMatchObject({ error: "invalid_input" });
    expect(calls.length).toBe(before); // the data side was never asked
  });

  it("lets a paid plan ask more, up to 40", async () => {
    const q = (n: number) => ({
      query: { any: Array.from({ length: n }, (_, i) => age(i)) },
    });
    expect((await count(q(21), { ...ctx, maxConditions: 40 })).ok).toBe(true);
    const over = await count(
      { query: { all: [q(30).query, q(11).query] } },
      { ...ctx, maxConditions: 100 },
    );
    expect(over.error?.message).toMatch(/41 conditions; 40 are allowed/);
  });

  it("suggests the field meant", async () => {
    const out = await count({ groupBy: "participant.ages" });
    expect(out.error?.message).toMatch(/did you mean participant\.age/);
  });

  it("rejects arguments that are not JSON, saying where", async () => {
    const out = await count("{query:");
    expect(out.error?.kind).toBe("invalid_input");
    expect(out.error?.message).toMatch(
      /^the arguments are not valid JSON at character 1, between "\{" and "query:"/,
    );
    const other = await count('{"measures": ["crashes"]} and so on');
    expect(other.error?.message).toMatch(/the object closed before it/);
  });

  it("mends an object closed too early or once too often", async () => {
    const query = { field: "year", op: "eq", value: 2024 };
    const q = JSON.stringify(query);
    for (const args of [
      `{"query": ${q}}, "measures": ["crashes"]}`,
      `{"query": ${q}}, "measures": ["crashes"]`,
      `{"query": ${q}, "measures": ["crashes"]}}`,
      // The query's own wrapper left out as well.
      `{"all": [${q}]}, "measures": ["crashes"]}`,
    ]) {
      const out = await count(args);
      expect(out.error?.message).toBeUndefined();
      expect(calls.at(-1)).toMatchObject({ measures: ["crashes"] });
      expect(JSON.stringify(calls.at(-1))).toContain(q);
    }
  });

  it("takes a crash's field out of a participant group", async () => {
    const year = { field: "year", op: "eq", value: 2024 };
    expect((await count({ query: { participant: year } })).ok).toBe(true);
    expect(calls.at(-1)).toEqual({ query: year });
    // Beside the participant's own fields it is explained instead.
    const mixed = await count({
      query: { participant: { all: [pedestrians, year] } },
    });
    expect(mixed.error?.message).toMatch(/is the crash's field/);
  });
});

describe("other tools' input", () => {
  const { tool, calls } = tools();

  it("caps list_crashes at 10 and checks its query", async () => {
    const list = tool(LIST_CRASHES);
    expect(
      (
        await list.run(
          { limit: 10, sort: "most_killed", query: pedestrians },
          ctx,
        )
      ).ok,
    ).toBe(true);
    expect((await list.run({ limit: 11 }, ctx)).error?.message).toMatch(
      /^limit:/,
    );
    expect((await list.run({ limit: 0 }, ctx)).ok).toBe(false);
    expect((await list.run({ sort: "oldest" }, ctx)).ok).toBe(false);
    expect((await list.run({ people: pedestrians }, ctx)).ok).toBe(false);
    expect(
      (await list.run({ query: { place: "" } }, ctx)).error?.message,
    ).toMatch(/^query\.place:/);
  });

  it("lists values of list and text fields only", async () => {
    const lv = tool(LIST_VALUES);
    expect(
      (await lv.run({ field: "municipality", search: " Kaun " }, ctx)).ok,
    ).toBe(true);
    expect(calls.at(-1)).toEqual({ field: "municipality", search: "Kaun" });
    expect((await lv.run({ field: "vehicle.make" }, ctx)).ok).toBe(true);
    expect(
      (await lv.run({ field: "participant.age" }, ctx)).error?.message,
    ).toBe(
      "field: participant.age is a number field: it has no list of values",
    );
    expect(
      (await lv.run({ field: "municipalty" }, ctx)).error?.message,
    ).toMatch(/did you mean municipality/);
  });

  it("trims a place query and bounds its length", async () => {
    const find = tool(FIND_PLACE);
    expect((await find.run({ query: "  Kaune " }, ctx)).input).toEqual({
      query: "Kaune",
    });
    expect((await find.run({ query: "   " }, ctx)).ok).toBe(false);
    expect((await find.run({ query: "x".repeat(101) }, ctx)).ok).toBe(false);
    expect((await find.run({}, ctx)).ok).toBe(false);
  });
});

describe("errors from the data side", () => {
  it("passes a ToolInputError's message to the model", async () => {
    const { tool } = tools({
      countCrashes: async () => {
        throw new ToolInputError("unknown placeId: call find_place");
      },
    });
    const out = await tool(COUNT_CRASHES).run({}, ctx);
    expect(out.error).toEqual({
      kind: "invalid_request",
      message: "unknown placeId: call find_place",
    });
  });

  it("gives a place error's candidates to the model and the app", async () => {
    const choices: PlaceLookup = {
      query: "Naujamiestyje",
      ambiguous: true,
      candidates: [
        {
          placeId: "p1.a",
          kind: "city_part",
          name: "Naujamiestis",
          municipality: "Vilniaus m. sav.",
          exact: true,
        },
      ],
    };
    const { tool } = tools({
      countCrashes: async () => {
        throw new ToolInputError(
          '"Naujamiestyje" fits more than one place',
          choices,
        );
      },
    });
    const out = await tool(COUNT_CRASHES).run(
      { query: { place: "Naujamiestyje" } },
      ctx,
    );
    expect(out.error?.kind).toBe("invalid_request");
    expect(out.result).toEqual(choices);
    expect(JSON.parse(out.content)).toEqual({
      error: "invalid_request",
      message: '"Naujamiestyje" fits more than one place',
      detail: choices,
    });
  });

  it("keeps other errors' details out of the model's view", async () => {
    const boom = new Error("ER_TABLEACCESS_DENIED_ERROR: crash_secret");
    const { tool } = tools({
      countCrashes: async () => {
        throw boom;
      },
    });
    const out = await tool(COUNT_CRASHES).run({}, ctx);
    expect(out.error?.kind).toBe("failed");
    expect(out.content).not.toContain("crash_secret");
    expect(out.cause).toBe(boom);
  });

  it("times out a slow call and aborts its signal", async () => {
    let signal: AbortSignal | undefined;
    const { tool } = tools(
      {
        listCrashes: (_, c) => {
          signal = c.signal;
          return new Promise(() => {}); // never answers
        },
      },
      20,
    );
    const out = await tool(LIST_CRASHES).run({}, ctx);
    expect(out.error?.kind).toBe("timeout");
    expect(signal?.aborted).toBe(true);
  });

  it("stops when the request is stopped", async () => {
    const stop = new AbortController();
    const { tool } = tools({
      listCrashes: () => {
        setTimeout(() => stop.abort(), 5);
        return new Promise(() => {});
      },
    });
    const out = await tool(LIST_CRASHES).run(
      {},
      { ...ctx, signal: stop.signal },
    );
    expect(out.error?.kind).toBe("aborted");
    const again = await tool(LIST_CRASHES).run(
      {},
      { ...ctx, signal: stop.signal },
    );
    expect(again.error?.kind).toBe("aborted");
  });
});

describe("tool specs", () => {
  const { tool } = tools();
  const strictTool = tools({}, undefined, { strictSchemas: true }).tool;

  it("gives the query tools the compact tree in $defs by default", () => {
    const schema = tool(COUNT_CRASHES).spec.inputSchema as Record<string, any>;
    expect(schema.$schema).toBeUndefined();
    expect(schema.type).toBe("object");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required ?? []).toEqual([]);
    for (const key of ["query", "people", "vehicles"]) {
      expect(schema.properties[key].$ref).toBe("#/$defs/query");
      expect(schema.properties[key].description).toBeTruthy();
    }
    expect(Object.keys(schema.$defs).sort()).toEqual(["condition", "query"]);
    expect(schema.properties.groupBy.enum).toBeUndefined();
    expect(schema.properties.groupBy.type).toBe("string");
    const list = tool(LIST_CRASHES).spec.inputSchema as Record<string, any>;
    expect(list.properties.query.$ref).toBe("#/$defs/query");
    const size = (t: (n: string) => CrashTool) =>
      [COUNT_CRASHES, LIST_CRASHES]
        .map((n) => JSON.stringify(t(n).spec.inputSchema).length)
        .reduce((a, b) => a + b);
    expect(size(tool)).toBeLessThan(size(strictTool) / 2);
  });

  it("gives strict providers the tree level by level and the split's fields", () => {
    const schema = strictTool(COUNT_CRASHES).spec.inputSchema as Record<
      string,
      any
    >;
    for (const key of ["query", "people", "vehicles"])
      expect(schema.properties[key].$ref).toBe("#/$defs/q0");
    expect(Object.keys(schema.$defs)).toContain("q5");
    expect(schema.properties.groupBy.enum).toEqual([
      "year",
      "month",
      "hour",
      "light",
      "municipality",
      "participant.category",
      "participant.age",
      "vehicle.category",
    ]);
    expect(schema.properties.crashes.enum).toEqual([
      "injury",
      "all",
      "damage_only",
    ]);
    const list = strictTool(LIST_CRASHES).spec.inputSchema as Record<
      string,
      any
    >;
    expect(list.properties.query.$ref).toBe("#/$defs/q0");
    expect(list.properties.people).toBeUndefined();
    expect(strictTool(FIND_PLACE).spec.inputSchema.required).toEqual(["query"]);
  });

  it("describes the catalog once, under list_values", () => {
    expect(tool(LIST_VALUES).spec.description).toContain(
      "- participant.age [number, 0–120, groupBy]",
    );
    expect(tool(COUNT_CRASHES).spec.description).not.toContain(
      "participant.age [",
    );
  });

  it("drops the keywords strict tool use refuses, not fields so named", () => {
    const strict = strictSchema({
      type: "object",
      properties: {
        minimum: { type: "integer", minimum: 0, maximum: 9 },
        tags: {
          type: "array",
          items: { type: "string", maxLength: 5 },
          maxItems: 3,
        },
      },
      additionalProperties: false,
    });
    expect(strict).toEqual({
      type: "object",
      properties: {
        minimum: { type: "integer" },
        tags: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    });
    for (const name of [COUNT_CRASHES, LIST_CRASHES, LIST_VALUES]) {
      const s = strictSchema(strictTool(name).spec.inputSchema);
      expect(JSON.stringify(s)).not.toMatch(
        /"(minimum|maximum|maxItems|minItems|maxLength|minLength)"/,
      );
    }
  });
});

describe("the site and population tools", () => {
  const page = {
    path: "/privacy",
    title: "Privatumo politika",
    text: "…",
    links: [],
    cite: "Skaityti daugiau: [Privatumo politika](/privacy).",
  };
  const site = {
    sitePages: async () => ({
      sections: [],
      articles: [],
      municipalities: [],
      notes: [],
    }),
    readSitePage: async (input: { path: string }) => ({
      ...page,
      path: input.path,
    }),
    population: async () => ({
      areas: [],
      notes: [],
      source: { name: "OSP", url: "https://osp.stat.gov.lt/" },
    }),
  };

  it("are there only when the data side has them", () => {
    const names = (data: Partial<CrashData>) =>
      crashTools({ ...tools().data, ...data }).map((t) => t.name);
    expect(names({})).not.toContain(SITE_PAGES);
    expect(names({})).not.toContain(POPULATION);
    expect(names(site)).toEqual(
      expect.arrayContaining([SITE_PAGES, READ_SITE_PAGE, POPULATION]),
    );
  });

  it("read a site path only", async () => {
    const { tool } = tools(site);
    const read = (path: unknown) => tool(READ_SITE_PAGE).run({ path }, ctx);
    expect((await read("/privacy")).ok).toBe(true);
    for (const bad of [
      "https://example.org/x",
      "//evil.example/x",
      "privacy",
      "",
    ])
      expect((await read(bad)).error?.kind).toBe("invalid_input");
  });

  it("search the police reports by days, five at most", async () => {
    const { tool } = tools({
      searchPoliceReports: async () => ({
        method: "meaning" as const,
        reports: [],
        notes: [],
      }),
    });
    const run = (args: unknown) => tool(SEARCH_POLICE_REPORTS).run(args, ctx);
    const query = "įvažiavo į namą";
    expect((await run({ query, from: "2024-01-01", limit: 5 })).ok).toBe(true);
    for (const bad of [
      {},
      { query, limit: 6 },
      { query, from: "2024" },
      { query, to: "2024-01-01T10:00" },
    ])
      expect((await run(bad)).error?.kind).toBe("invalid_input");
  });

  it("take population years as whole numbers and an optional place", async () => {
    const { tool } = tools(site);
    const run = (args: unknown) => tool(POPULATION).run(args, ctx);
    expect((await run({})).ok).toBe(true);
    expect((await run({ place: "Vilniuje", from: 2020, to: 2024 })).ok).toBe(
      true,
    );
    expect((await run({ from: 2020.5 })).error?.kind).toBe("invalid_input");
    expect((await run({ country: "USA" })).error?.kind).toBe("invalid_input");
  });
});
