import { foldText, type QueryNode } from "../src/query";
import {
  MAX_MONTHS,
  ToolInputError,
  type CountCrashesInput,
  type CountGroup,
  type CountResult,
  type CrashData,
  type Measure,
  type MeasureValues,
  type ToolContext,
} from "../src/tools";
import {
  CRASHES,
  FIRST_DAY,
  isInjured,
  isInjuryCrash,
  isKilled,
  isSerious,
  LAST_DAY,
  TYPES,
  YEARS,
  type DemoCrash,
} from "./crashes";
import {
  fieldOf,
  FIELDS,
  participantRows,
  rowsFor,
  vehicleRows,
  type DemoField,
  type Row,
} from "./fields";
import { matches } from "./match";
import { lookUp, placeById } from "./places";

// CrashData, the one interface between the assistant and the data, on the
// invented crashes in memory. The live app's version answers the same calls
// from its database.

const NOTE =
  "Demonstration data: every crash, town and car make in it is invented. Say so in the answer.";

/** Every place in a query settled, or the call refused with the candidates. */
function settle(node: QueryNode): QueryNode {
  if ("all" in node) return { all: node.all.map(settle) };
  if ("any" in node) return { any: node.any.map(settle) };
  if ("not" in node) return { not: settle(node.not) };
  if (!("place" in node)) return node;
  const found = lookUp(node.place);
  if (found.candidates.length === 1)
    return { place: found.candidates[0].placeId };
  throw new ToolInputError(
    found.candidates.length
      ? `“${node.place}” fits several places: ask the user which one, or use a candidate's placeId`
      : `no place like “${node.place}” in the demonstration data`,
    found,
  );
}

const inSet = (c: DemoCrash, set: CountCrashesInput["crashes"]) =>
  set === "all" || isInjuryCrash(c) === (set !== "damage_only");

function pick(query: QueryNode | undefined, set: CountCrashesInput["crashes"]) {
  const node = query && settle(query);
  return {
    node,
    crashes: CRASHES.filter(
      (c) => inSet(c, set) && (!node || matches(node, { crash: c })),
    ),
  };
}

// ── Words ───────────────────────────────────────────────────────────────────

const labelOf = (f: DemoField, value: string, locale: ToolContext["locale"]) =>
  (locale === "en" && f.values?.find((v) => v.value === value)?.en) || value;

const OP_WORDS = {
  in: "is",
  eq: "is",
  between: "from",
  gte: "at least",
  lte: "at most",
  contains: "has",
  empty: "not recorded",
};

/** The query in plain words, for the answer to say what was counted. */
function inWords(node: QueryNode): string {
  if ("all" in node) return node.all.map(inWords).join(", ");
  if ("any" in node) return `(${node.any.map(inWords).join(" or ")})`;
  if ("not" in node) return `not (${inWords(node.not)})`;
  if ("participant" in node)
    return `one participant with (${inWords(node.participant)})`;
  if ("vehicle" in node) return `one vehicle with (${inWords(node.vehicle)})`;
  if ("place" in node) {
    const p = placeById(node.place);
    return p?.municipality ? `${p.name} (${p.municipality})` : (p?.name ?? "");
  }
  const f = fieldOf(node.field);
  const said = [node.value ?? []]
    .flat()
    .map((v) => labelOf(f, String(v), "en"))
    .join(node.op === "between" ? " to " : " or ");
  return `${f.label.toLowerCase()} ${OP_WORDS[node.op]} ${said}`.trim();
}

const NOUNS: Record<Measure, [one: string, more: string]> = {
  crashes: ["crash", "crashes"],
  killed: ["person killed", "people killed"],
  injured: ["person injured", "people injured"],
  seriously_injured: ["person seriously injured", "people seriously injured"],
  participants: ["participant", "participants"],
  vehicles: ["vehicle", "vehicles"],
};

const inNumbers = (values: MeasureValues) =>
  Object.fromEntries(
    Object.entries(values).map(([m, n]) => [
      m,
      `${n} ${NOUNS[m as Measure][n === 1 ? 0 : 1]}`,
    ]),
  ) as CountResult["totalWords"];

/** The years a query leaves, from its conditions on time that all must hold. */
function periodOf(node: QueryNode | undefined) {
  const period = { from: FIRST_DAY, to: LAST_DAY };
  if (!node) return period;
  const parts = "all" in node ? node.all : [node];
  for (const c of parts.filter((n) => "field" in n)) {
    if (c.field !== "year" && c.field !== "time") continue;
    const [a, b = a] = [c.value ?? []].flat().map(String);
    const from = c.field === "year" ? `${a}-01-01` : a.slice(0, 10);
    const to = c.field === "year" ? `${b}-12-31` : b.slice(0, 10);
    if (c.op !== "lte" && from > period.from) period.from = from;
    if (c.op !== "gte" && to < period.to) period.to = to;
  }
  return period;
}

// ── Counting ────────────────────────────────────────────────────────────────

const OF_PEOPLE: Partial<Record<Measure, (r: Row) => boolean>> = {
  killed: (r) => isKilled(r.participant!),
  injured: (r) => isInjured(r.participant!),
  seriously_injured: (r) => isSerious(r.participant!),
  participants: () => true,
};

/** What one crash adds to a measure: the rows of people or vehicles counted. */
function counted(
  crash: DemoCrash,
  measure: Measure,
  input: CountCrashesInput,
): Row[] {
  const row = { crash };
  if (measure === "crashes") return [row];
  if (measure === "vehicles")
    return vehicleRows(row).filter(
      (r) => !input.vehicles || matches(input.vehicles, r),
    );
  return participantRows(row).filter(
    (r) =>
      OF_PEOPLE[measure]!(r) && (!input.people || matches(input.people, r)),
  );
}

function tally(
  crashes: readonly DemoCrash[],
  measures: readonly Measure[],
  input: CountCrashesInput,
): MeasureValues {
  return Object.fromEntries(
    measures.map((m) => [
      m,
      crashes.reduce((n, c) => n + counted(c, m, input).length, 0),
    ]),
  );
}

const NO_VALUE = "—";

/** The groups a row falls in: several where the field holds several values. */
const keysOf = (f: DemoField, row: Row): string[] => {
  const read = f.read(row);
  const list = read === null ? [] : [read].flat().map(String);
  return list.length ? list : [NO_VALUE];
};

function split(
  crashes: readonly DemoCrash[],
  measures: readonly Measure[],
  input: CountCrashesInput,
  f: DemoField,
): Map<string, MeasureValues> {
  const groups = new Map<string, MeasureValues>();
  const add = (key: string, m: Measure) => {
    let g = groups.get(key);
    if (!g) {
      g = Object.fromEntries(measures.map((x) => [x, 0]));
      groups.set(key, g);
    }
    g[m] = (g[m] ?? 0) + 1;
  };
  for (const c of crashes)
    for (const m of measures)
      if (m === "crashes") {
        // A crash counts once in every group someone or something in it is of.
        const rows = rowsFor(f.level, { crash: c }).filter(
          (r) =>
            (f.level !== "participant" ||
              !input.people ||
              matches(input.people, r)) &&
            (f.level !== "vehicle" ||
              !input.vehicles ||
              matches(input.vehicles, r)),
        );
        for (const key of new Set(rows.flatMap((r) => keysOf(f, r))))
          add(key, m);
      } else
        for (const r of counted(c, m, input))
          for (const key of keysOf(f, r)) add(key, m);
  return groups;
}

const yearOf = (c: DemoCrash) => c.time.slice(0, 4);

const changeWords = (from: number, to: number, a: string, b: string) =>
  `from ${from} (${a}) to ${to} (${b}): ${to > from ? "+" : to < from ? "−" : ""}${Math.abs(to - from)}`;

function countCrashes(
  input: CountCrashesInput,
  { locale }: ToolContext,
): CountResult {
  const measures = input.measures ?? ["crashes"];
  const { node, crashes } = pick(input.query, input.crashes);
  const total = tally(crashes, measures, input);
  const period = periodOf(node);
  const people = input.people ?? input.vehicles;
  const result: CountResult = {
    selection: node ? inWords(node) : "all crashes in the demonstration data",
    ...(people ? { counted: inWords(people) } : {}),
    period,
    measures: [...measures],
    total,
    totalWords: inNumbers(total),
    notes: [NOTE],
    links: null,
  };
  if (!input.groupBy) return result;

  const f = fieldOf(input.groupBy);
  const groups = split(crashes, measures, input, f);
  if (f.key === "month" && groups.size > MAX_MONTHS)
    throw new ToolInputError(
      `a count by month spans at most ${MAX_MONTHS} months; narrow the period`,
    );
  const first = measures[0];
  const byYear =
    input.byYear && f.key !== "year" && f.key !== "month"
      ? YEARS.map(String).filter(
          (y) => y >= period.from.slice(0, 4) && y <= period.to.slice(0, 4),
        )
      : null;
  const yearly = byYear?.map((y) => {
    const ofYear = crashes.filter((c) => yearOf(c) === y);
    return {
      y,
      total: tally(ofYear, measures, input),
      groups: split(ofYear, measures, input, f),
    };
  });
  const order = (f.values ?? []).map((v) => v.value);
  const sorted = [...groups].sort(([a, x], [b, y]) =>
    f.ordered
      ? order.length
        ? order.indexOf(a) - order.indexOf(b)
        : a.localeCompare(b, "en", { numeric: true })
      : (y[first] ?? 0) - (x[first] ?? 0) || a.localeCompare(b),
  );
  const top = f.ordered ? sorted.length : (input.top ?? (byYear ? 20 : 10));
  // Groups that overlap (a crash with two makes) have no shares of the total.
  const sum = sorted.reduce((n, [, v]) => n + (v[first] ?? 0), 0);
  const shares = sum === total[first] && sum > 0;

  result.groupBy = f.key;
  result.groups = sorted.slice(0, top).map(([key, values]): CountGroup => {
    const group: CountGroup = {
      key,
      label: key === NO_VALUE ? "not recorded" : labelOf(f, key, locale),
      ...values,
      ...(shares
        ? { share: Math.round(((values[first] ?? 0) / sum) * 1000) / 1000 }
        : {}),
    };
    if (yearly) {
      const zero = Object.fromEntries(measures.map((m) => [m, 0]));
      group.years = Object.fromEntries(
        yearly.map((t) => [t.y, t.groups.get(key) ?? zero]),
      );
      if (yearly.length > 1) {
        const a = yearly[0].y;
        const b = yearly[yearly.length - 1].y;
        group.change = changeWords(
          group.years[a][first] ?? 0,
          group.years[b][first] ?? 0,
          a,
          b,
        );
      }
    }
    return group;
  });
  const left = sorted.slice(top);
  if (left.length)
    result.rest = {
      groups: left.length,
      ...Object.fromEntries(
        measures.map((m) => [m, left.reduce((n, [, v]) => n + (v[m] ?? 0), 0)]),
      ),
    };
  if (yearly) {
    const a = yearly[0];
    const b = yearly[yearly.length - 1];
    result.byYear = {
      years: yearly.map((t) => t.y),
      change:
        yearly.length > 1
          ? {
              from: a.y,
              to: b.y,
              total: changeWords(
                a.total[first] ?? 0,
                b.total[first] ?? 0,
                a.y,
                b.y,
              ),
            }
          : null,
      total: Object.fromEntries(yearly.map((t) => [t.y, t.total])),
    };
  }
  return result;
}

// ── The interface ───────────────────────────────────────────────────────────

export const demoData: CrashData = {
  // Described without the way each is read: that part is ours.
  catalog: FIELDS.map((f) => {
    const described: Partial<DemoField> = { ...f };
    delete described.read;
    delete described.ordered;
    return described as Omit<DemoField, "read" | "ordered">;
  }),

  findPlace: async ({ query }) => lookUp(query),

  listValues: async ({ field, search }) => {
    const f = fieldOf(field);
    const counts = split(CRASHES, ["crashes"], {}, f);
    const known = f.values ?? [...counts.keys()].map((value) => ({ value }));
    const wanted = foldText(search ?? "");
    const values = known
      .map((v) => ({ ...v, count: counts.get(v.value)?.crashes ?? 0 }))
      .filter((v) =>
        [v.value, "en" in v ? String(v.en) : ""].some((s) =>
          foldText(s).includes(wanted),
        ),
      )
      .sort((a, b) => b.count - a.count);
    return {
      field,
      ...(f.hint ? { hint: f.hint } : {}),
      ...(search ? { search } : {}),
      values,
      more: false,
      notes: [NOTE],
    };
  },

  countCrashes: async (input, ctx) => countCrashes(input, ctx),

  listCrashes: async (input, { locale }) => {
    const { node, crashes } = pick(input.query, input.crashes);
    const sort = input.sort ?? "newest";
    const worst = sort === "most_killed" ? isKilled : isInjured;
    const hurt = (c: DemoCrash) => c.participants.filter(worst).length;
    const first = [...crashes]
      .sort(
        (a, b) =>
          (sort === "newest" ? 0 : hurt(b) - hurt(a)) ||
          b.time.localeCompare(a.time),
      )
      .slice(0, input.limit ?? 5);
    return {
      selection: node ? inWords(node) : "all crashes in the demonstration data",
      period: periodOf(node),
      sort,
      total: crashes.length,
      crashes: first.map((c) => ({
        code: c.code,
        date: c.time,
        place: `${c.street}, ${c.town}`,
        municipality: c.municipality,
        headline: locale === "en" ? TYPES[c.type] : c.type,
        killed: c.participants.filter(isKilled).length,
        injured: c.participants.filter(isInjured).length,
        url: `/crash/${c.code}`,
      })),
      notes: [NOTE],
      links: null,
    };
  },
};
