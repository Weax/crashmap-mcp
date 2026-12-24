// A custom query: which crashes to pick, as a small tree the model writes and
// the server checks before anything runs. The fields come from a catalog the
// data side supplies (FieldDescription); this package knows only their names,
// kinds and short value lists, never how they are stored.
//
//   query = { all: [query, …] } | { any: [query, …] } | { not: query }
//         | { field, op, value }      a condition
//         | { participant: query }    one and the same participant meets it
//         | { vehicle: query }        one and the same vehicle meets it
//         | { place: name | placeId } a place by name, or a candidate's id

/** Whose field it is: the crash's, one participant's or one vehicle's. */
export const LEVELS = ["crash", "participant", "vehicle"] as const;
export type Level = (typeof LEVELS)[number];

/**
 * - choice: one value from a list ("Diena");
 * - choices: any number of values from a list (a participant's violations);
 * - number, flag (yes or no), text;
 * - time: a moment, "2024-10-01" or "2024-10-01T15:30";
 * - clock: a time of day, "22:30", whatever the date.
 */
export const FIELD_KINDS = [
  "choice",
  "choices",
  "number",
  "flag",
  "time",
  "clock",
  "text",
] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

/**
 * - in: one of these values (choices: has any of them);
 * - eq: equals (a flag: true or false);
 * - between: [from, to], both included;
 * - gte, lte: at least, at most;
 * - contains: the text contains this, any letter case;
 * - empty: nothing recorded (value false: something recorded).
 */
export const OPS = [
  "in",
  "eq",
  "between",
  "gte",
  "lte",
  "contains",
  "empty",
] as const;
export type Op = (typeof OPS)[number];

export const OPS_BY_KIND: Record<FieldKind, readonly Op[]> = {
  choice: ["in", "empty"],
  choices: ["in", "empty"],
  number: ["eq", "in", "between", "gte", "lte", "empty"],
  flag: ["eq", "empty"],
  time: ["between", "gte", "lte"],
  clock: ["between", "gte", "lte"],
  text: ["contains", "eq", "in", "empty"],
};

/** One allowed value of a field, with its English sense when it has one. */
export interface FieldValue {
  value: string;
  en?: string;
}

/** A field as the model sees it. */
export interface FieldDescription {
  /** "police_unit", "participant.citizenship", "vehicle.category". */
  key: string;
  level: Level;
  kind: FieldKind;
  /** What it is, in English, for the model. */
  label: string;
  /** How to use it, when that isn't obvious. */
  hint?: string;
  /** The allowed values, listed in the tool description. */
  values?: readonly FieldValue[];
  /** Too many values to list: list_values gives them. */
  longList?: boolean;
  /** Number bounds. */
  min?: number;
  max?: number;
  /** A number field with decimals (per mille, kilometres), to hundredths. */
  decimal?: boolean;
  /** A number field whose `between` may wrap past its end (hours: 22 to 5). */
  wraps?: boolean;
  /**
   * A crash field often meant of one participant: the participant's own
   * fields to use inside a participant group, for the check's answer.
   */
  ofParticipant?: string;
  /** Can be used in a query (some are for groupBy only). */
  filterable: boolean;
  /** Can split a count (groupBy). */
  groupable: boolean;
}

export type Scalar = string | number | boolean;
export type Value = Scalar | (string | number)[];

export interface Condition {
  field: string;
  op: Op;
  value?: Value;
}

export type QueryNode =
  | { all: QueryNode[] }
  | { any: QueryNode[] }
  | { not: QueryNode }
  | { participant: QueryNode }
  | { vehicle: QueryNode }
  | { place: string }
  | Condition;

/** Which crashes count at all: the official injury crashes by default. */
export const CRASH_SETS = ["injury", "all", "damage_only"] as const;
export type CrashSet = (typeof CRASH_SETS)[number];

export const QUERY_LIMITS = {
  /** Conditions (and places) in one query, at most; tiers may allow fewer. */
  maxConditions: 40,
  /** Group nodes (all, any, not, participant, vehicle) on one path. */
  maxDepth: 5,
  /** Values in one condition's list. */
  maxList: 100,
  /** Characters of text in one condition. */
  maxText: 100,
  maxPlaceId: 300,
} as const;

/** Conditions in one query for anyone whose tier sets nothing else. */
export const DEFAULT_MAX_CONDITIONS = 20;
