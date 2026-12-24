import {
  checkQuery,
  closest,
  nearFields,
  type FieldIndex,
  type QueryIssue,
} from "../query/check";
import {
  DEFAULT_MAX_CONDITIONS,
  QUERY_LIMITS,
  type Level,
} from "../query/types";
import type { Measure } from "./schemas";

// The checks a tool's input needs past its schema: the query trees against
// the catalog and the caller's condition limit, and how a count's measures,
// split and people or vehicles fit together.

const PEOPLE_MEASURES: ReadonlySet<Measure> = new Set([
  "killed",
  "injured",
  "seriously_injured",
  "participants",
]);

export interface Trees {
  query?: unknown;
  people?: unknown;
  vehicles?: unknown;
}

const TREE_SCOPES: [keyof Trees, Level][] = [
  ["query", "crash"],
  ["people", "participant"],
  ["vehicles", "vehicle"],
];

/** The trees of one call, with their conditions counted together. */
export function checkTrees(
  input: Trees,
  fields: FieldIndex,
  maxConditions = DEFAULT_MAX_CONDITIONS,
): QueryIssue[] {
  const issues: QueryIssue[] = [];
  let conditions = 0;
  for (const [key, scope] of TREE_SCOPES) {
    if (input[key] === undefined) continue;
    const r = checkQuery(input[key], fields, {
      scope,
      path: key,
      maxConditions: QUERY_LIMITS.maxConditions,
    });
    issues.push(...r.issues);
    conditions += r.conditions;
  }
  const max = Math.min(maxConditions, QUERY_LIMITS.maxConditions);
  if (conditions > max && !issues.some((i) => /conditions;/.test(i.message)))
    issues.push({
      path: "query",
      message: `${conditions} conditions; ${max} are allowed in one question${max < QUERY_LIMITS.maxConditions ? " on this plan" : ""}: drop some, or split the question`,
    });
  return issues;
}

export interface CountShape extends Trees {
  measures?: readonly Measure[];
  groupBy?: string;
}

/** A count's trees, its split and its measures. */
export function checkCount(
  input: CountShape,
  fields: FieldIndex,
  maxConditions?: number,
): QueryIssue[] {
  const issues = checkTrees(input, fields, maxConditions);
  const measures = input.measures ?? ["crashes"];
  const people = measures.filter((m) => PEOPLE_MEASURES.has(m));
  const vehicles = measures.includes("vehicles");

  let splits: Level | undefined;
  if (input.groupBy !== undefined) {
    const f = fields.get(input.groupBy);
    if (!f?.groupable) {
      const groupable = [...fields.values()].filter((x) => x.groupable);
      const near = f
        ? closest(
            input.groupBy,
            groupable.map((x) => x.key),
          )
        : nearFields(input.groupBy, groupable);
      issues.push({
        path: "groupBy",
        message: `${f ? `${input.groupBy} can't split a count` : `unknown field "${input.groupBy}"`}${near.length ? `; did you mean ${near.join(", ")}?` : ""}`,
      });
    } else splits = f.level;
  }

  if (splits === "vehicle" && people.length && vehicles)
    issues.push({
      path: "measures",
      message: `a split by a vehicle field counts people (by the vehicle each was on) or vehicles, not both; count ${people.join(", ")} and vehicles in separate calls`,
    });
  if (splits === "participant" && vehicles)
    issues.push({
      path: "measures",
      message:
        "a split by a participant field counts crashes or people, not vehicles; split by a vehicle field to count vehicles",
    });
  if (input.people !== undefined && !people.length && splits !== "participant")
    issues.push({
      path: "people",
      message:
        "people picks which people killed, injured, seriously_injured and participants count; for crashes with such people put {participant: …} in query",
    });
  if (input.vehicles !== undefined) {
    if (people.length)
      issues.push({
        path: "vehicles",
        message:
          "vehicles picks which vehicles are counted, not people; for people in such vehicles give people a vehicle condition",
      });
    else if (!vehicles && splits !== "vehicle")
      issues.push({
        path: "vehicles",
        message:
          "vehicles picks which vehicles the vehicles measure counts; for crashes with such vehicles put {vehicle: …} in query",
      });
  }
  return issues;
}

/** list_values takes a field with values to list. */
export function checkListField(
  field: string,
  fields: FieldIndex,
): QueryIssue[] {
  const f = fields.get(field);
  const listable = [...fields.values()].filter(
    (x) => x.kind === "choice" || x.kind === "choices" || x.kind === "text",
  );
  if (!f) {
    const near = nearFields(field, listable);
    return [
      {
        path: "field",
        message: `unknown field "${field}"${near.length ? `; did you mean ${near.join(", ")}?` : ""}`,
      },
    ];
  }
  if (!listable.includes(f))
    return [
      {
        path: "field",
        message: `${field} is a ${f.kind} field: it has no list of values`,
      },
    ];
  return [];
}
