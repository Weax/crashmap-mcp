import { describe, expect, it } from "vitest";
import { strictSchema } from "../provider/anthropic";
import { TEST_CATALOG } from "../test/catalog";
import {
  checkQuery,
  closest,
  conditionsOf,
  indexFields,
  isCalendarDate,
  nearFields,
  parseTime,
  timeEnd,
  timeStart,
} from "./check";
import { describeFields, queryDefs } from "./schema";
import type { QueryNode } from "./types";

const fields = indexFields(TEST_CATALOG);
const check = (q: unknown, opts = {}) => checkQuery(q, fields, opts);
const issuesOf = (q: unknown, opts = {}) => check(q, opts).issues;

describe("checkQuery", () => {
  it("accepts a tree of every kind of node and counts its conditions", () => {
    const q = {
      all: [
        {
          field: "time",
          op: "between",
          value: ["2024-01-01", "2024-06-30T18:00"],
        },
        { field: "hour", op: "between", value: [22, 5] },
        { field: "time_of_day", op: "gte", value: "21:30" },
        { field: "light", op: "in", value: "Tamsus paros metas" },
        { field: "other_weather", op: "in", value: ["Lietus", "Rūkas"] },
        { field: "municipality", op: "in", value: ["Kauno m. sav."] },
        { field: "street", op: "contains", value: "Savanorių" },
        { not: { field: "killed", op: "eq", value: 0 } },
        {
          participant: {
            all: [
              { field: "participant.category", op: "in", value: ["Pėsčiasis"] },
              { field: "participant.age", op: "gte", value: 65 },
              { field: "vehicle.make", op: "empty" },
            ],
          },
        },
        {
          any: [
            {
              vehicle: {
                field: "vehicle.insured_liability",
                op: "eq",
                value: false,
              },
            },
            { field: "participant.age", op: "lte", value: 17 },
          ],
        },
        { place: "town:123" },
      ],
    };
    expect(check(q)).toEqual({ issues: [], conditions: 14 });
  });

  it("checks a participant tree at its own scope", () => {
    const people = {
      all: [
        { field: "participant.category", op: "in", value: ["Pėsčiasis"] },
        {
          field: "vehicle.category",
          op: "in",
          value: ["Lengvasis automobilis"],
        },
      ],
    };
    expect(issuesOf(people, { scope: "participant" })).toEqual([]);
    expect(
      issuesOf(
        { field: "killed", op: "gte", value: 1 },
        { scope: "participant", path: "people" },
      ),
    ).toEqual([
      {
        path: "people.field",
        message:
          "killed is the crash's field: test it outside a participant group",
      },
    ]);
  });

  it.each<[string, unknown, string, RegExp]>([
    ["a node that is not an object", ["x"], "query", /expected a condition/],
    ["a group with two keys", { all: [], any: [] }, "query", /exactly one key/],
    ["an unknown group", { some: [] }, "query", /exactly one key/],
    ["an empty list", { all: [] }, "query.all", /non-empty/],
    [
      "a condition with an extra key",
      { field: "killed", op: "eq", value: 1, negate: true },
      "query.negate",
      /only field, op and value/,
    ],
    [
      "an unknown field",
      { field: "weather", op: "in", value: ["Lietus"] },
      "query.field",
      /did you mean other_weather/,
    ],
    [
      "a groupBy-only field",
      { field: "month", op: "eq", value: 5 },
      "query.field",
      /groupBy\) only/,
    ],
    [
      "a crash field in a group",
      { participant: { field: "light", op: "in", value: ["Diena"] } },
      "query.participant.field",
      /crash's field/,
    ],
    [
      "an op the kind lacks",
      { field: "light", op: "eq", value: "Diena" },
      "query.op",
      /takes op in, empty/,
    ],
    [
      "a misspelt value",
      { field: "light", op: "in", value: ["diena"] },
      "query.value[0]",
      /did you mean "Diena"/,
    ],
    [
      "a misspelt value in a list",
      { field: "other_weather", op: "in", value: ["Lietus", "Rukas"] },
      "query.value[1]",
      /"Rūkas"/,
    ],
    [
      "a number out of range",
      { field: "participant.age", op: "gte", value: 130 },
      "query.value",
      /0 to 120/,
    ],
    [
      "a number as text",
      { field: "killed", op: "eq", value: "2" },
      "query.value",
      /a number/,
    ],
    [
      "a reversed range",
      { field: "participant.age", op: "between", value: [60, 18] },
      "query.value",
      /greater/,
    ],
    [
      "between with one value",
      { field: "year", op: "between", value: [2024] },
      "query.value",
      /\[from, to\]/,
    ],
    [
      "times the wrong way round",
      {
        field: "time",
        op: "between",
        value: ["2024-05-01T10:00", "2024-05-01T09:59"],
      },
      "query.value",
      /after/,
    ],
    [
      "a day that doesn't exist",
      { field: "time", op: "gte", value: "2023-02-29" },
      "query.value",
      /YYYY-MM-DD/,
    ],
    [
      "a time of day past 24:00",
      { field: "time_of_day", op: "lte", value: "24:10" },
      "query.value",
      /HH:MM/,
    ],
    [
      "an empty time-of-day window",
      { field: "time_of_day", op: "between", value: ["07:00", "07:00"] },
      "query.value",
      /same time/,
    ],
    [
      "a flag as text",
      { field: "vehicle.insured_liability", op: "eq", value: "no" },
      "query.value",
      /true or false/,
    ],
    [
      "empty with a value",
      { field: "street", op: "empty", value: "x" },
      "query.value",
      /no value/,
    ],
    [
      "a long text",
      { field: "street", op: "contains", value: "x".repeat(101) },
      "query.value",
      /100 characters/,
    ],
    [
      "too many values",
      {
        field: "participant.age",
        op: "in",
        value: Array.from({ length: 101 }, (_, i) => i % 100),
      },
      "query.value",
      /at most 100 values/,
    ],
    [
      "a place inside a group",
      { participant: { place: "town:1" } },
      "query.participant.place",
      /applies to the crash/,
    ],
    ["an empty place", { place: " " }, "query.place", /placeId/],
    [
      "a group inside the same group",
      {
        participant: {
          all: [
            { participant: { field: "participant.age", op: "gte", value: 1 } },
          ],
        },
      },
      "query.participant.all[0].participant",
      /already inside/,
    ],
  ])("rejects %s", (_, q, path, message) => {
    const [first] = issuesOf(q);
    expect(first?.path).toBe(path);
    expect(first?.message).toMatch(message);
  });

  it("limits the depth to five groups", () => {
    const leaf = { field: "killed", op: "gte", value: 1 };
    const nest = (n: number): unknown => (n ? { not: nest(n - 1) } : leaf);
    expect(issuesOf(nest(5))).toEqual([]);
    expect(issuesOf(nest(6))[0].message).toMatch(/too deep/);
  });

  it("counts conditions against the caller's limit, never past 40", () => {
    const many = (n: number) => ({
      any: Array.from({ length: n }, (_, i) => ({
        field: "participant.age",
        op: "eq",
        value: i,
      })),
    });
    expect(issuesOf(many(20), { maxConditions: 20 })).toEqual([]);
    expect(issuesOf(many(21), { maxConditions: 20 })[0].message).toBe(
      "21 conditions; 20 are allowed in one query on this plan: drop some, or split the question",
    );
    expect(issuesOf(many(40), { maxConditions: 40 })).toEqual([]);
    expect(
      issuesOf({ all: [many(30), many(11)] }, { maxConditions: 100 }).at(-1)
        ?.message,
    ).toMatch(/^41 conditions; 40 are allowed in one query:/);
  });

  it("stops after ten issues", () => {
    const bad = {
      all: Array.from({ length: 30 }, () => ({ field: "x", op: "eq" })),
    };
    expect(issuesOf(bad)).toHaveLength(10);
  });

  it("lists the conditions of a tree", () => {
    const q: QueryNode = {
      all: [
        { field: "killed", op: "gte", value: 1 },
        {
          not: {
            participant: { field: "participant.age", op: "lte", value: 17 },
          },
        },
        { place: "x" },
      ],
    };
    expect(conditionsOf(q).map((c) => c.field)).toEqual([
      "killed",
      "participant.age",
    ]);
  });
});

describe("values", () => {
  it("reads times, a bare day covering all of it", () => {
    expect(isCalendarDate("2024-02-29")).toBe(true);
    expect(isCalendarDate("2023-02-29")).toBe(false);
    expect(isCalendarDate("2024-1-01")).toBe(false);
    const day = parseTime("2024-10-01")!;
    expect([timeStart(day), timeEnd(day)]).toEqual([
      "2024-10-01 00:00",
      "2024-10-01 23:59",
    ]);
    expect(parseTime("2024-10-01T15:30")).toEqual({
      date: "2024-10-01",
      minutes: 930,
    });
    expect(parseTime("2024-10-01 15:30")).toEqual({
      date: "2024-10-01",
      minutes: 930,
    });
    expect(parseTime("2024-10-01T25:00")).toBeNull();
  });

  it("finds the closest names, accents and case aside", () => {
    expect(
      closest("kauno m sav", [
        "Kauno m. sav.",
        "Kauno r. sav.",
        "Vilniaus m. sav.",
      ]),
    ).toEqual(["Kauno m. sav.", "Kauno r. sav."]);
    expect(closest("ruko", ["Rūkas", "Lietus"])).toEqual(["Rūkas"]);
    expect(closest("zzzzzz", ["Rūkas"])).toEqual([]);
  });

  it("suggests fields by meaning before spelling for an unknown name", () => {
    const catalog = [
      ...TEST_CATALOG,
      {
        key: "impaired_at_fault",
        level: "crash" as const,
        kind: "choices" as const,
        label: "Someone at fault was drunk, on drugs or refused the test",
        values: [{ value: "drunk" }, { value: "drugs" }],
        filterable: true,
        groupable: false,
      },
      {
        key: "participant.sobriety",
        level: "participant" as const,
        kind: "choice" as const,
        label: "Sobriety as recorded",
        hint: "For drunk drivers at fault prefer impaired_at_fault.",
        values: [{ value: "Neblaivus", en: "drunk" }],
        filterable: true,
        groupable: false,
      },
    ];
    // Spelt like participant.age, meant as drunk: meaning first, then spelling.
    expect(nearFields("participant.drunk", catalog)).toEqual([
      "impaired_at_fault",
      "participant.sobriety",
      "participant.age",
    ]);
    // A Lithuanian stem finds a value.
    expect(nearFields("neblaiv", catalog)[0]).toBe("participant.sobriety");
    // A typo still finds its field.
    expect(nearFields("participant.agee", catalog)[0]).toBe("participant.age");
    // Words saying only where a field is match nothing by meaning.
    expect(nearFields("participant", catalog)).not.toContain(
      "impaired_at_fault",
    );
  });
});

describe("schema", () => {
  const defs = queryDefs(TEST_CATALOG, { strict: true });

  it("compact: one tree that refers to itself, the keys left to the catalog", () => {
    const compact = queryDefs(TEST_CATALOG);
    expect(Object.keys(compact).sort()).toEqual(["condition", "query"]);
    const text = JSON.stringify(compact.query);
    expect(text).toContain('"#/$defs/query"');
    expect(text).toContain('"#/$defs/condition"');
    for (const key of ["all", "any", "not", "participant", "vehicle", "place"])
      expect(text).toContain(`"required":["${key}"]`);
    const field = (compact.condition.properties as any).field;
    expect(field.enum).toBeUndefined();
    expect(field.type).toBe("string");
    expect(JSON.stringify(compact).length).toBeLessThan(
      JSON.stringify(defs).length / 3,
    );
  });

  it("strict: unrolls the tree to a fixed depth, with no level referring back", () => {
    expect(Object.keys(defs).sort()).toEqual([
      "condition",
      "q0",
      "q1",
      "q2",
      "q3",
      "q4",
      "q5",
    ]);
    for (let i = 0; i <= 5; i++) {
      const refs = JSON.stringify(defs[`q${i}`]).match(/#\/\$defs\/q\d/g) ?? [];
      expect(new Set(refs)).toEqual(
        i < 5 ? new Set([`#/$defs/q${i + 1}`]) : new Set(),
      );
    }
    expect((defs.condition.properties as any).field.enum).not.toContain(
      "month",
    );
  });

  it("stays within strict tool use once its constraints are dropped", () => {
    const schema = strictSchema({ type: "object", $defs: defs });
    expect(JSON.stringify(schema)).not.toMatch(
      /"(minItems|maxItems|minimum|maximum)"/,
    );
    const objects: any[] = [];
    const walk = (v: any) => {
      if (!v || typeof v !== "object") return;
      if (v.type === "object" && v.properties) objects.push(v);
      Object.values(v).forEach(walk);
    };
    walk(schema);
    expect(objects.length).toBeGreaterThan(5);
    for (const o of objects) expect(o.additionalProperties).toBe(false);
  });

  it("describes the fields in words, values inline or via list_values", () => {
    const text = describeFields(TEST_CATALOG);
    expect(text).toContain(
      "- light [choice, groupBy]: light. Values: Diena (daylight) | Tamsus paros metas (dark).",
    );
    expect(text).toContain(
      "- municipality [choice, values via list_values, groupBy]",
    );
    expect(text).toContain("- month [number, groupBy only]");
    expect(text).toContain("- participant.age [number, 0–120, groupBy]");
  });

  it("names a values list a field before has in full, rather than repeat it", () => {
    const light = TEST_CATALOG.find((f) => f.key === "light")!;
    const text = describeFields([
      ...TEST_CATALOG,
      { ...light, key: "other_light", label: "other light" },
    ]);
    expect(text).toContain(
      "- other_light [choice, groupBy]: other light. Values: as light.",
    );
    expect(text.match(/Tamsus paros metas \(dark\)/g)).toHaveLength(1);
  });
});
