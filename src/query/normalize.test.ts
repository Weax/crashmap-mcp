import { describe, expect, it } from "vitest";
import { TEST_CATALOG } from "../test/catalog";
import { checkQuery, indexFields } from "./check";
import {
  gatherQuery,
  liftCrashFields,
  mapPlaces,
  normalizeQuery,
  unwrapOwnGroups,
  strictOps,
} from "./normalize";
import type { QueryNode } from "./types";

const fields = indexFields(TEST_CATALOG);
const year = {
  field: "time",
  op: "between",
  value: ["2024-01-01", "2024-12-31"],
};

describe("normalizeQuery", () => {
  it("splits a place and a condition in one object into all", () => {
    // As Qwen wrote it for "Kiek žmonių žuvo Kaune 2024 metais?".
    const q = normalizeQuery({ place: "p1.x", ...year });
    expect(q).toEqual({ all: [year, { place: "p1.x" }] });
    expect(checkQuery(q, fields).issues).toEqual([]);
  });

  it("splits a condition beside a group, and groups beside each other", () => {
    expect(
      normalizeQuery({
        ...year,
        participant: { field: "participant.age", op: "lte", value: 17 },
      }),
    ).toEqual({
      all: [
        year,
        { participant: { field: "participant.age", op: "lte", value: 17 } },
      ],
    });
    expect(normalizeQuery({ place: "Kaune", not: year })).toEqual({
      all: [{ place: "Kaune" }, { not: year }],
    });
  });

  it("merges an all into the all around it, so the period stands at the top", () => {
    // Also Qwen's: {place, all: [year]}.
    expect(normalizeQuery({ place: "Kaune", all: [year] })).toEqual({
      all: [{ place: "Kaune" }, year],
    });
    const a = { place: "a" };
    const b = { place: "b" };
    expect(normalizeQuery({ all: [{ all: [a, { all: [b] }] }, year] })).toEqual(
      {
        all: [a, b, year],
      },
    );
    expect(normalizeQuery({ any: [{ any: [a, b] }, year] })).toEqual({
      any: [a, b, year],
    });
    // Different kinds stay apart; an empty list stays for the check.
    expect(normalizeQuery({ all: [{ any: [a, b] }, year] })).toEqual({
      all: [{ any: [a, b] }, year],
    });
    expect(normalizeQuery({ all: [{ all: [] }, year] })).toEqual({
      all: [{ all: [] }, year],
    });
  });

  it("reads a field written as the key as its condition", () => {
    // As Qwen wrote it for "nuo 10 val. vakaro iki 2 val. nakties 2025 m.".
    const clock = { op: "between", value: ["22:00", "01:59"] };
    expect(
      normalizeQuery({
        all: [{ time_of_day: clock }, { field: "year", op: "eq", value: 2025 }],
      }),
    ).toEqual({
      all: [
        { field: "time_of_day", ...clock },
        { field: "year", op: "eq", value: 2025 },
      ],
    });
    const time = normalizeQuery({ time: { op: "between", value: year.value } });
    expect(time).toEqual(year);
    expect(checkQuery(time, fields).issues).toEqual([]);
    // A bare value is that value; a list, any of it; beside a place, both.
    expect(normalizeQuery({ year: 2025, place: "Kaune" })).toEqual({
      all: [{ field: "year", op: "eq", value: 2025 }, { place: "Kaune" }],
    });
    expect(normalizeQuery({ weekday: ["Šeštadienis", "Sekmadienis"] })).toEqual(
      { field: "weekday", op: "in", value: ["Šeštadienis", "Sekmadienis"] },
    );
    // Not one: an object without op, an empty list, a key beside an op.
    for (const v of [{ value: 1 }, [], { op: "eq", value: 1, unit: "h" }]) {
      const n = { year: v };
      expect(normalizeQuery(n)).toBe(n);
    }
  });

  it("works through every level of the tree", () => {
    expect(normalizeQuery({ any: [{ place: "a", ...year }, year] })).toEqual({
      any: [{ all: [year, { place: "a" }] }, year],
    });
    expect(
      normalizeQuery({ not: { participant: { place: "a", ...year } } }),
    ).toEqual({ not: { participant: { all: [year, { place: "a" }] } } });
  });

  it("leaves well-formed queries and anything it can't read as they are", () => {
    const fine = { all: [year, { place: "p1.x" }] };
    expect(normalizeQuery(fine)).toEqual(fine);
    expect(normalizeQuery(year)).toEqual(year);
    const odd = { place: "a", where: { x: 1 } };
    expect(normalizeQuery(odd)).toBe(odd);
    const blank = { place: "a", where: null };
    expect(normalizeQuery(blank)).toBe(blank);
    expect(normalizeQuery({})).toEqual({});
    expect(normalizeQuery([year])).toEqual([year]);
    expect(normalizeQuery("x")).toBe("x");
    // all with something other than a list: left for the check to explain.
    expect(normalizeQuery({ all: year })).toEqual({ all: year });
  });
});

describe("unwrapOwnGroups", () => {
  const pedestrian = {
    field: "participant.category",
    op: "in",
    value: ["Pėsčiasis"],
  };
  const child = { field: "participant.age", op: "lte", value: 17 };
  const insured = {
    field: "vehicle.insured_liability",
    op: "eq",
    value: true,
  };

  it("takes the people a count picks out of a participant wrapper", () => {
    // As Qwen wrote it for "Kiek pėsčiųjų žuvo Vilniuje 2024 m.?".
    const people = unwrapOwnGroups({ participant: pedestrian }, "participant");
    expect(people).toEqual(pedestrian);
    expect(checkQuery(people, fields, { scope: "participant" }).issues).toEqual(
      [],
    );
    expect(unwrapOwnGroups({ vehicle: insured }, "vehicle")).toEqual(insured);
  });

  it("unwraps inside lists and not, merging what comes out", () => {
    expect(
      unwrapOwnGroups(
        { all: [{ participant: { all: [pedestrian, child] } }] },
        "participant",
      ),
    ).toEqual({ all: [pedestrian, child] });
    expect(
      unwrapOwnGroups({ not: { participant: child } }, "participant"),
    ).toEqual({ not: child });
  });

  it("keeps groups of another kind, and unwraps by their scope inside", () => {
    // A participant's vehicle, and in it the same vehicle again.
    expect(
      unwrapOwnGroups({ vehicle: { vehicle: insured } }, "participant"),
    ).toEqual({ vehicle: insured });
    // In a crash query a participant group stays: some participant.
    const q = { all: [year, { participant: { participant: pedestrian } }] };
    expect(unwrapOwnGroups(q, "crash")).toEqual({
      all: [year, { participant: pedestrian }],
    });
  });

  it("leaves conditions and odd shapes as they are", () => {
    expect(unwrapOwnGroups(pedestrian, "participant")).toBe(pedestrian);
    const odd = { participant: child, where: 1 };
    expect(unwrapOwnGroups(odd, "participant")).toBe(odd);
    expect(unwrapOwnGroups({ all: child }, "participant")).toEqual({
      all: child,
    });
  });
});

describe("mapPlaces", () => {
  it("resolves every place once, wherever it stands", async () => {
    const asked: string[] = [];
    const q: QueryNode = {
      any: [
        { all: [{ place: "Kaune" }, year as QueryNode] },
        { not: { place: "Kaune" } },
        { place: "p1.abc" },
      ],
    };
    const out = await mapPlaces(q, async (p) => {
      asked.push(p);
      return p.startsWith("p1.") ? p : `p1.${p}`;
    });
    expect(out).toEqual({
      any: [
        { all: [{ place: "p1.Kaune" }, year] },
        { not: { place: "p1.Kaune" } },
        { place: "p1.abc" },
      ],
    });
    expect(asked).toEqual(["Kaune", "p1.abc"]);
  });

  it("passes the resolver's error on", async () => {
    await expect(
      mapPlaces({ place: "Naujamiestis" }, async () => {
        throw new Error("ambiguous");
      }),
    ).rejects.toThrow("ambiguous");
  });
});

describe("liftCrashFields", () => {
  const isCrash = (f: string) => fields.get(f)?.level === "crash";
  const drunk = { field: "participant.age", op: "lte", value: 17 };

  it("lifts only a group whose every condition is the crash's", () => {
    expect(
      liftCrashFields(
        { all: [{ participant: { not: year } }, { vehicle: year }] },
        isCrash,
      ),
    ).toEqual({ all: [{ not: year }, year] });
    for (const q of [
      { participant: drunk },
      { participant: { all: [drunk, year] } },
      { participant: { all: [] } },
      { participant: { field: "nonsense", op: "eq", value: 1 } },
    ])
      expect(liftCrashFields(q, isCrash)).toEqual(q);
  });
});

describe("gatherQuery", () => {
  it("puts conditions left at the root into the query", () => {
    expect(gatherQuery({ all: [year], measures: ["crashes"] })).toEqual({
      query: { all: [year] },
      measures: ["crashes"],
    });
    const whole = { query: year, all: [year] };
    expect(gatherQuery(whole)).toBe(whole);
  });
});

describe("strictOps", () => {
  const step = (f: string) => (f === "bac" ? 0.01 : f === "age" ? 1 : null);
  const of = (op: string, field: string, value: unknown) =>
    strictOps({ all: [{ field, op, value }] }, step);

  it("reads less than and more than as the next value in", () => {
    expect(of("lt", "age", 18)).toEqual({
      all: [{ field: "age", op: "lte", value: 17 }],
    });
    expect(of("gt", "age", 64)).toEqual({
      all: [{ field: "age", op: "gte", value: 65 }],
    });
    expect(of("<", "bac", 0.4)).toEqual({
      all: [{ field: "bac", op: "lte", value: 0.39 }],
    });
    expect(of(">", "bac", 1.5)).toEqual({
      all: [{ field: "bac", op: "gte", value: 1.51 }],
    });
  });

  it("leaves the rest to the check", () => {
    expect(of("lt", "light", 3)).toEqual({
      all: [{ field: "light", op: "lt", value: 3 }],
    });
    expect(of(">=", "age", 18)).toEqual({
      all: [{ field: "age", op: "gte", value: 18 }],
    });
  });
});
