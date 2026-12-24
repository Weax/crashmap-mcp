import {
  OPS_BY_KIND,
  QUERY_LIMITS,
  type FieldDescription,
  type Level,
  type QueryNode,
  type Value,
} from "./types";

// The check every query passes before the data side sees it: its shape, its
// fields and operators against the catalog, its values, its size. Each problem
// comes back with the path to it and a message the model can act on.

export interface QueryIssue {
  /** "query.all[1].participant.value" */
  path: string;
  message: string;
}

export interface CheckOptions {
  /** Where the tree stands: a whole crash, or one participant or vehicle. */
  scope?: Level;
  /** Conditions allowed in the tree, by the caller's tier. */
  maxConditions?: number;
  /** The tree's own name in messages. */
  path?: string;
}

export interface CheckResult {
  issues: QueryIssue[];
  /** Conditions and places in the tree. */
  conditions: number;
}

export type FieldIndex = ReadonlyMap<string, FieldDescription>;

export const indexFields = (fields: readonly FieldDescription[]): FieldIndex =>
  new Map(fields.map((f) => [f.key, f]));

// ── Values ──────────────────────────────────────────────────────────────────

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})$/;
const CLOCK = /^(\d{2}):(\d{2})$/;

/** A real calendar day as YYYY-MM-DD ("2024-02-30" is not one). */
export function isCalendarDate(s: string): boolean {
  if (!DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Minutes after midnight of "HH:MM", or null. */
export function parseClock(s: string): number | null {
  const m = CLOCK.exec(s);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? h * 60 + min : null;
}

/** A moment: its day, and its minute when given (a bare day means all of it). */
export interface ParsedTime {
  date: string;
  minutes: number | null;
}

/** "2024-10-01", "2024-10-01T15:30" or "2024-10-01 15:30". */
export function parseTime(s: string): ParsedTime | null {
  if (isCalendarDate(s)) return { date: s, minutes: null };
  const m = DATE_TIME.exec(s);
  if (!m || !isCalendarDate(m[1])) return null;
  const minutes = parseClock(`${m[2]}:${m[3]}`);
  return minutes == null ? null : { date: m[1], minutes };
}

/** "2024-10-01 15:30" as a sortable string: the first minute a time covers… */
export const timeStart = (t: ParsedTime): string =>
  `${t.date} ${clockText(t.minutes ?? 0)}`;
/** …and its last minute: a bare day runs to 23:59. */
export const timeEnd = (t: ParsedTime): string =>
  `${t.date} ${clockText(t.minutes ?? 24 * 60 - 1)}`;

export const clockText = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** A condition's value as a list: `in` takes one value or several. */
export function asList(value: Value | undefined): (string | number)[] | null {
  if (Array.isArray(value)) return value;
  if (typeof value === "string" || typeof value === "number") return [value];
  return null;
}

/** Lower case without accents, for comparing what was typed. */
export const foldText = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(
        row[j] + 1,
        row[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = cur;
    }
  }
  return row[b.length];
}

/** Up to `n` of `candidates` most like `typed`: the hint in an error. */
export function closest(
  typed: string,
  candidates: readonly string[],
  n = 3,
): string[] {
  const t = foldText(typed);
  return candidates
    .map((c) => {
      const f = foldText(c);
      const score =
        f === t ? 0 : f.includes(t) || t.includes(f) ? 1 : 2 + distance(t, f);
      return { c, score };
    })
    .filter((x) => x.score <= Math.max(4, Math.ceil(t.length / 2)))
    .sort((a, b) => a.score - b.score)
    .slice(0, n)
    .map((x) => x.c);
}

/** Words that say where a field is, not what it is. */
const PLACE_WORDS = new Set(["crash", "participant", "vehicle", "field"]);

const wordsOf = (s: string): string[] =>
  foldText(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 4 && !PLACE_WORDS.has(w));

/**
 * Up to `n` fields an unknown name may have meant: first those whose name,
 * description or values hold one of its words ("participant.drunk" →
 * `impaired_at_fault`, "neblaiv" → `participant.sobriety`), then those spelt
 * like it. A word matches by its first 60% (at least four letters), so
 * "intoxication" finds "intoxicated" and "alcohol" finds "alcohol,".
 */
export function nearFields(
  typed: string,
  candidates: readonly FieldDescription[],
  n = 3,
): string[] {
  const stems = wordsOf(typed).map((w) =>
    w.slice(0, Math.max(4, Math.ceil(w.length * 0.6))),
  );
  const hits = (words: string[]) =>
    stems.filter((s) => words.some((w) => w.startsWith(s))).length;
  const byMeaning = stems.length
    ? candidates
        .map((f) => ({
          key: f.key,
          score:
            2 * hits(wordsOf(`${f.key} ${f.label}`)) +
            hits(
              wordsOf(
                [
                  f.hint ?? "",
                  ...(f.values ?? []).flatMap((v) => [v.value, v.en ?? ""]),
                ].join(" "),
              ),
            ),
        }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.key)
    : [];
  const bySpelling = closest(
    typed,
    candidates.map((f) => f.key),
    n,
  );
  return [...new Set([...byMeaning, ...bySpelling])].slice(0, n);
}

// ── The walk ────────────────────────────────────────────────────────────────

const GROUP_KEYS = ["all", "any", "not", "participant", "vehicle", "place"];
const CONDITION_KEYS = new Set(["field", "op", "value"]);
const MAX_ISSUES = 10;

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

const scopeName: Record<Level, string> = {
  crash: "the crash",
  participant: "a participant group",
  vehicle: "a vehicle group",
};

/**
 * Checks a query against the catalog. Participant and vehicle conditions may
 * stand anywhere a crash's may: outside a group they mean "some participant"
 * or "some vehicle"; inside a participant group a vehicle condition is that
 * participant's vehicle, and inside a vehicle group a participant condition is
 * someone on that vehicle. A crash's own field can't be tested inside a group.
 */
export function checkQuery(
  node: unknown,
  fields: FieldIndex,
  opts: CheckOptions = {},
): CheckResult {
  const issues: QueryIssue[] = [];
  const max = Math.min(
    opts.maxConditions ?? QUERY_LIMITS.maxConditions,
    QUERY_LIMITS.maxConditions,
  );
  let conditions = 0;
  const issue = (path: string, message: string) => {
    if (issues.length < MAX_ISSUES) issues.push({ path, message });
  };

  const walk = (n: unknown, scope: Level, depth: number, path: string) => {
    if (!isObject(n)) {
      issue(
        path,
        "expected a condition {field, op, value} or a group {all | any | not | participant | vehicle | place}",
      );
      return;
    }
    const keys = Object.keys(n);
    if (keys.some((k) => CONDITION_KEYS.has(k))) {
      for (const k of keys)
        if (!CONDITION_KEYS.has(k))
          issue(`${path}.${k}`, "a condition has only field, op and value");
      conditions++;
      checkCondition(n, scope, path);
      return;
    }
    if (keys.length !== 1 || !GROUP_KEYS.includes(keys[0])) {
      issue(
        path,
        `a group has exactly one key, one of: ${GROUP_KEYS.join(", ")}${keys.length ? ` (got ${keys.join(", ")})` : ""}`,
      );
      return;
    }
    const key = keys[0];
    const inner = n[key];
    const at = `${path}.${key}`;
    if (key === "place") {
      conditions++;
      if (scope !== "crash")
        issue(
          at,
          `a place applies to the crash, not inside ${scopeName[scope]}`,
        );
      if (
        typeof inner !== "string" ||
        !inner.trim() ||
        inner.length > QUERY_LIMITS.maxPlaceId
      )
        issue(at, "expected a place name or a placeId");
      return;
    }
    if (depth >= QUERY_LIMITS.maxDepth) {
      issue(at, `nested too deep: at most ${QUERY_LIMITS.maxDepth} groups`);
      return;
    }
    if (key === "all" || key === "any") {
      if (!Array.isArray(inner) || !inner.length) {
        issue(at, "expected a non-empty list");
        return;
      }
      if (inner.length > QUERY_LIMITS.maxConditions) {
        issue(at, `at most ${QUERY_LIMITS.maxConditions} items`);
        return;
      }
      inner.forEach((child, i) => walk(child, scope, depth + 1, `${at}[${i}]`));
      return;
    }
    if (key === "not") {
      walk(inner, scope, depth + 1, at);
      return;
    }
    // participant / vehicle
    if (scope === key) {
      issue(at, `already inside ${scopeName[scope]}`);
      return;
    }
    walk(inner, key as Level, depth + 1, at);
  };

  const checkCondition = (
    c: Record<string, unknown>,
    scope: Level,
    path: string,
  ) => {
    const key = c.field;
    if (typeof key !== "string") {
      issue(`${path}.field`, "expected a field name");
      return;
    }
    const f = fields.get(key);
    if (!f) {
      const near = nearFields(key, [...fields.values()]);
      issue(
        `${path}.field`,
        `unknown field "${key}"${near.length ? `; did you mean ${near.join(", ")}?` : ""}`,
      );
      return;
    }
    if (!f.filterable) {
      issue(`${path}.field`, `${key} can split a count (groupBy) only`);
      return;
    }
    if (f.level === "crash" && scope !== "crash") {
      issue(
        `${path}.field`,
        `${key} is the crash's field: test it outside ${scopeName[scope]}${scope === "participant" && f.ofParticipant ? `, or for this participant's own state use ${f.ofParticipant}` : ""}`,
      );
      return;
    }
    const op = c.op;
    if (typeof op !== "string" || !OPS_BY_KIND[f.kind].includes(op as never)) {
      issue(
        `${path}.op`,
        `${key} (${f.kind}) takes op ${OPS_BY_KIND[f.kind].join(", ")}`,
      );
      return;
    }
    checkValue(f, op, c.value as Value | undefined, `${path}.value`);
  };

  const checkValue = (
    f: FieldDescription,
    op: string,
    value: Value | undefined,
    path: string,
  ) => {
    if (op === "empty") {
      if (value !== undefined && typeof value !== "boolean")
        issue(path, "empty takes no value, or true / false");
      return;
    }
    if (op === "in") {
      const list = asList(value);
      if (!list || !list.length) {
        issue(path, "expected a list of values");
        return;
      }
      if (list.length > QUERY_LIMITS.maxList) {
        issue(path, `at most ${QUERY_LIMITS.maxList} values`);
        return;
      }
      list.forEach((v, i) =>
        checkOne(
          f,
          v,
          list.length > 1 || Array.isArray(value) ? `${path}[${i}]` : path,
        ),
      );
      return;
    }
    if (op === "between") {
      if (!Array.isArray(value) || value.length !== 2) {
        issue(path, "between takes [from, to]");
        return;
      }
      const [a, b] = value;
      if (!checkOne(f, a, `${path}[0]`) || !checkOne(f, b, `${path}[1]`))
        return;
      if (f.kind === "number" && !f.wraps && Number(a) > Number(b))
        issue(path, "from is greater than to");
      if (f.kind === "time") {
        const from = parseTime(String(a))!;
        const to = parseTime(String(b))!;
        if (timeStart(from) > timeEnd(to)) issue(path, "from is after to");
      }
      if (f.kind === "clock" && a === b)
        issue(path, "from and to are the same time");
      return;
    }
    if (op === "contains") {
      if (typeof value !== "string" || !value.trim())
        issue(path, "contains takes some text");
      else if (value.length > QUERY_LIMITS.maxText)
        issue(path, `at most ${QUERY_LIMITS.maxText} characters`);
      return;
    }
    if (op === "eq" && f.kind === "flag") {
      if (typeof value !== "boolean") issue(path, "expected true or false");
      return;
    }
    // eq, gte, lte: one value
    if (Array.isArray(value)) {
      issue(path, `${op} takes one value`);
      return;
    }
    checkOne(f, value, path);
  };

  /** One scalar for the field's kind; false when it isn't one. */
  const checkOne = (f: FieldDescription, v: unknown, path: string): boolean => {
    switch (f.kind) {
      case "number": {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          issue(path, "expected a number");
          return false;
        }
        if ((f.min != null && v < f.min) || (f.max != null && v > f.max)) {
          issue(
            path,
            `expected a number from ${f.min ?? "…"} to ${f.max ?? "…"}`,
          );
          return false;
        }
        return true;
      }
      case "time":
        if (typeof v !== "string" || !parseTime(v)) {
          issue(path, "expected a time, YYYY-MM-DD or YYYY-MM-DDTHH:MM");
          return false;
        }
        return true;
      case "clock":
        if (typeof v !== "string" || parseClock(v) == null) {
          issue(path, "expected a time of day, HH:MM");
          return false;
        }
        return true;
      case "text":
        if (typeof v !== "string" || !v.trim()) {
          issue(path, "expected some text");
          return false;
        }
        if (v.length > QUERY_LIMITS.maxText) {
          issue(path, `at most ${QUERY_LIMITS.maxText} characters`);
          return false;
        }
        return true;
      case "choice":
      case "choices": {
        if (typeof v !== "string" || !v.trim()) {
          issue(path, "expected one of the field's values");
          return false;
        }
        // A long list is checked by the data side, which holds it.
        if (!f.values) return true;
        const names = f.values.map((x) => x.value);
        if (names.includes(v)) return true;
        const near = closest(v, names);
        issue(
          path,
          `"${v}" is not a value of ${f.key}${near.length ? `; did you mean ${near.map((x) => `"${x}"`).join(", ")}?` : ""}`,
        );
        return false;
      }
      default:
        issue(path, `${f.key} takes no value here`);
        return false;
    }
  };

  const root = opts.path ?? "query";
  walk(node, opts.scope ?? "crash", 0, root);
  if (conditions > max)
    issue(
      root,
      `${conditions} conditions; ${max} are allowed in one query${max < QUERY_LIMITS.maxConditions ? " on this plan" : ""}: drop some, or split the question`,
    );
  return { issues, conditions };
}

/** Every condition in a tree, for callers that read them (notes, links). */
export function conditionsOf(
  node: QueryNode | undefined,
): { field: string; op: string; value?: Value }[] {
  if (!node) return [];
  if ("field" in node) return [node];
  if ("all" in node) return node.all.flatMap(conditionsOf);
  if ("any" in node) return node.any.flatMap(conditionsOf);
  if ("not" in node) return conditionsOf(node.not);
  if ("participant" in node) return conditionsOf(node.participant);
  if ("vehicle" in node) return conditionsOf(node.vehicle);
  return [];
}
