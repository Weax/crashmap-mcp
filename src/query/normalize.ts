import type { QueryNode } from "./types";

// Two small passes over a query before the check and the data side see it.
//
// normalizeQuery: a model often writes "both of these" as one object, the way
// a filter object reads ({place, field, op, value}: this place and this year).
// Such an object means all of its parts, so it becomes {all: [...]} rather
// than an error that costs a model call to fix. An {all} inside an {all} (and
// an {any} inside an {any}) is merged into it, so a period stands at the top,
// where the data side looks for it (its links and the previous period). A
// field written as a key ({year: 2025}) is that field's condition; an object
// with any other key is left as it is, for the check to explain.
//
// mapPlaces: each {place} through the data side's resolver, which turns a
// place named in words into its placeId (or refuses it with the candidates).

const CONDITION_KEYS = ["field", "op", "value"];
const GROUP_KEYS = ["all", "any", "not", "participant", "vehicle", "place"];
const LIST_KEYS = new Set(["all", "any"]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** A non-empty {key: [...]} group's list, else null. */
const listOf = (n: unknown, key: string): unknown[] | null =>
  isObject(n) &&
  Object.keys(n).length === 1 &&
  Array.isArray(n[key]) &&
  n[key].length
    ? n[key]
    : null;

/** Items of an {all} or {any}, with groups of the same key merged in. */
const merged = (key: string, items: unknown[]): unknown[] =>
  items.flatMap((c) => listOf(c, key) ?? [c]);

/**
 * A condition written with its field as the key, as a filter object reads:
 * {time_of_day: {op, value}}, {year: 2025}, {weekday: [...]}. Null for
 * anything else. Qwen wrote the first after an example in words, and spent
 * five calls on it.
 */
function shorthand(field: string, v: unknown): Record<string, unknown> | null {
  if (isObject(v)) {
    const keys = Object.keys(v);
    return keys.includes("op") && keys.every((k) => k === "op" || k === "value")
      ? { field, ...v }
      : null;
  }
  if (Array.isArray(v)) return v.length ? { field, op: "in", value: v } : null;
  return typeof v === "string" || typeof v === "number"
    ? { field, op: "eq", value: v }
    : null;
}

/**
 * A query with every object that holds several forms split into {all}, a
 * field written as a key made a condition, and nested lists of the same kind
 * merged.
 */
export function normalizeQuery(node: unknown): unknown {
  if (!isObject(node)) return node;
  const keys = Object.keys(node);
  const others = keys.filter(
    (k) => !CONDITION_KEYS.includes(k) && !GROUP_KEYS.includes(k),
  );
  const short = others.map((k) => shorthand(k, node[k]));
  if (!keys.length || short.some((s) => !s)) return node;
  const parts: Record<string, unknown>[] = [];
  const condition = keys.filter((k) => CONDITION_KEYS.includes(k));
  if (condition.length)
    parts.push(Object.fromEntries(condition.map((k) => [k, node[k]])));
  for (const s of short) parts.push(s!);
  for (const k of keys) {
    if (!GROUP_KEYS.includes(k)) continue;
    const inner = node[k];
    parts.push({
      [k]:
        k === "place"
          ? inner
          : LIST_KEYS.has(k)
            ? Array.isArray(inner)
              ? merged(k, inner.map(normalizeQuery))
              : inner
            : normalizeQuery(inner),
    });
  }
  return parts.length === 1 ? parts[0] : { all: merged("all", parts) };
}

/**
 * A tree with each {op: "eq", value: v} on a field that takes "in" and not
 * "eq" (a choice) made {op: "in", value: [v]}: it can only mean that. Qwen
 * wrote eq on vehicle.category in every run of a question on trolleybuses,
 * and spent a model call each time on the check's answer.
 */
export function eqAsIn(
  node: unknown,
  inOnly: (field: string) => boolean,
): unknown {
  if (Array.isArray(node)) return node.map((n) => eqAsIn(n, inOnly));
  if (!isObject(node)) return node;
  const { field, op, value } = node;
  if (
    typeof field === "string" &&
    op === "eq" &&
    (typeof value === "string" || typeof value === "number") &&
    inOnly(field)
  )
    return { ...node, op: "in", value: [value] };
  return Object.fromEntries(
    Object.entries(node).map(([k, v]) => [k, eqAsIn(v, inOnly)]),
  );
}

/** How else models write an operator. */
const SAME_OP: Record<string, string> = {
  "<=": "lte",
  ">=": "gte",
  "=": "eq",
  "<": "lt",
  ">": "gt",
};

/**
 * A tree with "less than" and "more than" on a number field, which takes only
 * gte and lte, made one of those: under 18 is lte 17. Qwen wrote lt for "those
 * under 18" and repeated it three times against the check's answer. `stepOf`
 * gives a field's smallest step (1 for whole numbers, 0.01 for per mille), or
 * null for a field that is no number.
 */
export function strictOps(
  node: unknown,
  stepOf: (field: string) => number | null,
): unknown {
  if (Array.isArray(node)) return node.map((n) => strictOps(n, stepOf));
  if (!isObject(node)) return node;
  const { field, value } = node;
  const op = SAME_OP[String(node.op)] ?? node.op;
  if (typeof field === "string" && typeof op === "string") {
    const step = stepOf(field);
    if (step && (op === "lt" || op === "gt") && typeof value === "number") {
      const next =
        op === "lt"
          ? Math.ceil(value / step - 1e-9) - 1
          : Math.floor(value / step + 1e-9) + 1;
      return {
        ...node,
        op: op === "lt" ? "lte" : "gte",
        value: Number((next * step).toFixed(2)),
      };
    }
    return op === node.op ? node : { ...node, op };
  }
  return Object.fromEntries(
    Object.entries(node).map(([k, v]) => [k, strictOps(v, stepOf)]),
  );
}

const OWN_GROUP_KEYS = new Set(["participant", "vehicle"]);

/**
 * A tree with each {participant: q} that stands in a participant's own scope
 * (and {vehicle: q} in a vehicle's) replaced by q. A model often wraps the
 * people a count picks as it would in the crash query: people:
 * {participant: {pedestrian}} can only mean the participant is a pedestrian,
 * and refusing it sent the model to move the condition into the query, which
 * counts everyone killed in crashes with a pedestrian. `scope` is the tree's
 * own: "crash" for a query, "participant" for people, "vehicle" for vehicles.
 */
export function unwrapOwnGroups(node: unknown, scope: string): unknown {
  if (!isObject(node)) return node;
  const keys = Object.keys(node);
  if (keys.length !== 1) return node;
  const [key] = keys;
  const inner = node[key];
  if (LIST_KEYS.has(key))
    return Array.isArray(inner)
      ? {
          [key]: merged(
            key,
            inner.map((c) => unwrapOwnGroups(c, scope)),
          ),
        }
      : node;
  if (key === "not") return { not: unwrapOwnGroups(inner, scope) };
  if (!OWN_GROUP_KEYS.has(key)) return node;
  return key === scope
    ? unwrapOwnGroups(inner, scope)
    : { [key]: unwrapOwnGroups(inner, key) };
}

/** Every condition of a tree is on the crash itself (a place is). */
const onlyCrashFields = (
  node: unknown,
  isCrashField: (field: string) => boolean,
): boolean => {
  if (!isObject(node)) return false;
  const keys = Object.keys(node);
  if (typeof node.field === "string") return isCrashField(node.field);
  if (keys.length !== 1) return false;
  const inner = node[keys[0]];
  if (LIST_KEYS.has(keys[0]))
    return (
      Array.isArray(inner) &&
      inner.length > 0 &&
      inner.every((c) => onlyCrashFields(c, isCrashField))
    );
  if (keys[0] === "not") return onlyCrashFields(inner, isCrashField);
  return keys[0] === "place";
};

/**
 * A crash query with each {participant: q} or {vehicle: q} whose conditions
 * are all the crash's own replaced by q: {participant: {impaired_at_fault}}
 * can only mean the crash had someone impaired at fault. A group that also
 * holds the participant's own fields stays, for the check to explain: there
 * the crash's field may have been meant of that very participant.
 */
export function liftCrashFields(
  node: unknown,
  isCrashField: (field: string) => boolean,
): unknown {
  if (!isObject(node)) return node;
  const keys = Object.keys(node);
  if (keys.length !== 1) return node;
  const [key] = keys;
  const inner = node[key];
  if (LIST_KEYS.has(key))
    return Array.isArray(inner)
      ? {
          [key]: merged(
            key,
            inner.map((c) => liftCrashFields(c, isCrashField)),
          ),
        }
      : node;
  if (key === "not") return { not: liftCrashFields(inner, isCrashField) };
  return OWN_GROUP_KEYS.has(key) && onlyCrashFields(inner, isCrashField)
    ? inner
    : node;
}

/**
 * Arguments with the query's own keys left beside the others ({all: [...],
 * measures: [...]}) as {query: {all: [...]}, measures: [...]}.
 */
export function gatherQuery(
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (args.query !== undefined) return args;
  const own = [...CONDITION_KEYS, ...GROUP_KEYS].filter((k) => k in args);
  if (!own.length) return args;
  const rest = Object.fromEntries(
    Object.entries(args).filter(([k]) => !own.includes(k)),
  );
  return {
    ...rest,
    query: Object.fromEntries(own.map((k) => [k, args[k]])),
  };
}

/** A tree left empty ({}): no conditions, as if it were not given. */
export const isEmptyTree = (node: unknown): boolean =>
  isObject(node) && !Object.keys(node).length;

/**
 * A checked query with each place replaced by `resolve(place)`; one call per
 * distinct place. Its errors (an unknown or ambiguous place) pass through.
 */
export async function mapPlaces(
  node: QueryNode,
  resolve: (place: string) => Promise<string>,
): Promise<QueryNode> {
  const seen = new Map<string, Promise<string>>();
  const walk = async (n: QueryNode): Promise<QueryNode> => {
    if ("all" in n) return { all: await Promise.all(n.all.map(walk)) };
    if ("any" in n) return { any: await Promise.all(n.any.map(walk)) };
    if ("not" in n) return { not: await walk(n.not) };
    if ("participant" in n) return { participant: await walk(n.participant) };
    if ("vehicle" in n) return { vehicle: await walk(n.vehicle) };
    if ("place" in n) {
      let id = seen.get(n.place);
      if (!id) seen.set(n.place, (id = resolve(n.place)));
      return { place: await id };
    }
    return n;
  };
  return walk(node);
}
