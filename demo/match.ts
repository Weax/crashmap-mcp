import {
  asList,
  foldText,
  parseTime,
  timeEnd,
  timeStart,
  type Condition,
  type QueryNode,
} from "../src/query";
import {
  fieldOf,
  participantRows,
  rowsFor,
  vehicleRows,
  type Read,
  type Row,
} from "./fields";
import { placeById } from "./places";

// What a query means, written out on plain records. The live app compiles the
// same tree to SQL; this is the shorter way to read the rules:
//
// - outside a group, a participant or vehicle condition means that some
//   participant or some vehicle of the crash meets it;
// - {participant: q} means one and the same participant meets all of q, and a
//   vehicle condition inside it is about the vehicle that participant was on;
// - {vehicle: q} the same for one vehicle, and the people on it.

export function matches(node: QueryNode, row: Row): boolean {
  if ("all" in node) return node.all.every((n) => matches(n, row));
  if ("any" in node) return node.any.some((n) => matches(n, row));
  if ("not" in node) return !matches(node.not, row);
  if ("participant" in node)
    return participantRows(row).some((r) => matches(node.participant, r));
  if ("vehicle" in node)
    return vehicleRows(row).some((r) => matches(node.vehicle, r));
  if ("place" in node) return !!placeById(node.place)?.holds(row.crash);
  const field = fieldOf(node.field);
  return rowsFor(field.level, row).some((r) => holds(node, field.read(r)));
}

function holds({ field, op, value }: Condition, read: Read): boolean {
  const nothing = read === null || (Array.isArray(read) && !read.length);
  if (op === "empty") return nothing === (value !== false);
  if (nothing) return false;
  if (fieldOf(field).kind === "time") return inTime(op, value, String(read));

  const same = (v: unknown) =>
    typeof v === "string" && typeof read === "string"
      ? foldText(v) === foldText(read)
      : v === read;
  switch (op) {
    case "in":
      return Array.isArray(read)
        ? read.some((r) => asList(value)?.includes(r))
        : !!asList(value)?.some(same);
    case "eq":
      return same(value);
    case "contains":
      return foldText(String(read)).includes(foldText(String(value)));
    case "gte":
      return Number(read) >= Number(value);
    case "lte":
      return Number(read) <= Number(value);
    case "between": {
      const [from, to] = (value as (string | number)[]).map(Number);
      const n = Number(read);
      // Hours may run past midnight: from 22 to 5.
      return from <= to ? n >= from && n <= to : n >= from || n <= to;
    }
  }
}

/** Both ends included, and a bare day runs to its last minute. */
function inTime(op: string, value: Condition["value"], at: string): boolean {
  const [a, b] = op === "between" ? (value as string[]) : [value, value];
  const from = parseTime(String(a));
  const to = parseTime(String(b));
  return (
    (op === "lte" || (!!from && at >= timeStart(from))) &&
    (op === "gte" || (!!to && at <= timeEnd(to)))
  );
}
