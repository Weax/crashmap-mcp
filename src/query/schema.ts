import {
  OPS,
  OPS_BY_KIND,
  QUERY_LIMITS,
  type FieldDescription,
  type Level,
} from "./types";

// The query as the model reads it: a JSON schema built from the catalog, and
// the catalog in words for a tool description.
//
// Two forms. Strict, for providers that hold the model to the schema (Claude's
// strict tool use): the tree written out level by level (q0 … q5), since strict
// tool use refuses recursive schemas, with every field key in an enum. Compact,
// for the rest, which only read the schema: one tree that refers to itself and
// no key list, as the catalog under list_values names the fields and the check
// refuses anything else. The compact form is about a sixth of the size, and
// the schema goes with every model call.

/** Any JSON schema node. */
type Json = Record<string, unknown>;

const LEVEL_DEF = (i: number) => `q${i}`;
const TREE_DEF = "query";

export interface SchemaOptions {
  /** The level-by-level form with the field keys listed (strict tool use). */
  strict?: boolean;
}

/** A JSON schema reference to the query tree in `queryDefs`. */
export const queryRef = (opts: SchemaOptions = {}) =>
  ({
    $ref: `#/$defs/${opts.strict ? LEVEL_DEF(0) : TREE_DEF}`,
  }) as const;

const VALUE: Json = {
  anyOf: [
    { type: "string" },
    { type: "number" },
    { type: "boolean" },
    {
      type: "array",
      items: { anyOf: [{ type: "string" }, { type: "number" }] },
    },
  ],
};

const group = (key: string, schema: Json, description: string) => ({
  type: "object",
  description,
  properties: { [key]: schema },
  required: [key],
  additionalProperties: false,
});

/** The `$defs` a tool schema needs for `queryRef`. */
export function queryDefs(
  fields: readonly FieldDescription[],
  opts: SchemaOptions = {},
): Record<string, Json> {
  const defs: Record<string, Json> = {
    condition: {
      type: "object",
      description:
        "One test on one field. Fields, their kinds and values: see list_values.",
      properties: {
        field: opts.strict
          ? {
              type: "string",
              enum: fields.filter((f) => f.filterable).map((f) => f.key),
            }
          : { type: "string", description: "A field key from the catalog." },
        op: { type: "string", enum: [...OPS] },
        value: VALUE,
      },
      required: ["field", "op"],
      additionalProperties: false,
    },
  };
  const place = group(
    "place",
    { type: "string" },
    "A place: its name as the user wrote it, in any case form (“Kaune”, “Kauno rajone”), or a placeId from a list of candidates.",
  );
  if (!opts.strict) {
    const self = { $ref: `#/$defs/${TREE_DEF}` };
    const list = { type: "array", items: self, minItems: 1 };
    defs[TREE_DEF] = {
      anyOf: [
        { $ref: "#/$defs/condition" },
        place,
        group("all", list, "All of these hold."),
        group("any", list, "At least one of these holds."),
        group("not", self, "This does not hold."),
        group("participant", self, "One and the same participant."),
        group("vehicle", self, "One and the same vehicle."),
      ],
    };
    return defs;
  }
  const depth = QUERY_LIMITS.maxDepth;
  for (let i = depth; i >= 0; i--) {
    const leaf = [{ $ref: "#/$defs/condition" }, place];
    if (i === depth) {
      defs[LEVEL_DEF(i)] = { anyOf: leaf };
      continue;
    }
    const next = { $ref: `#/$defs/${LEVEL_DEF(i + 1)}` };
    const list = { type: "array", items: next, minItems: 1 };
    defs[LEVEL_DEF(i)] = {
      anyOf: [
        ...leaf,
        group("all", list, "All of these hold."),
        group("any", list, "At least one of these holds."),
        group("not", next, "This does not hold."),
        group(
          "participant",
          next,
          "One and the same participant meets all of this.",
        ),
        group("vehicle", next, "One and the same vehicle meets all of this."),
      ],
    };
  }
  return defs;
}

const LEVEL_TITLE: Record<Level, string> = {
  crash: "Crash fields",
  participant:
    "Participant fields (a participant: a driver, rider, passenger or pedestrian)",
  vehicle: "Vehicle fields",
};

/** The catalog in words, for the description of the tool that lists values. */
export function describeFields(fields: readonly FieldDescription[]): string {
  const kinds = Object.entries(OPS_BY_KIND)
    .map(([kind, ops]) => `${kind}: ${ops.join(", ")}`)
    .join("; ");
  const lines = [`Ops by kind — ${kinds}.`];
  // A list some field before has in full is named, not repeated.
  const listedBy = new Map<string, string>();
  for (const level of ["crash", "participant", "vehicle"] as const) {
    lines.push(`${LEVEL_TITLE[level]}:`);
    for (const f of fields.filter((x) => x.level === level)) {
      const tags = [
        f.kind,
        ...(f.min != null || f.max != null
          ? [`${f.min ?? "…"}–${f.max ?? "…"}`]
          : []),
        ...(f.longList ? ["values via list_values"] : []),
        ...(!f.filterable ? ["groupBy only"] : []),
        ...(f.groupable && f.filterable ? ["groupBy"] : []),
      ];
      let values = "";
      if (f.values?.length) {
        const list = f.values
          .map((v) => (v.en ? `${v.value} (${v.en})` : v.value))
          .join(" | ");
        const first = listedBy.get(list);
        if (!first) listedBy.set(list, f.key);
        values = first ? ` Values: as ${first}.` : ` Values: ${list}.`;
      }
      lines.push(
        `- ${f.key} [${tags.join(", ")}]: ${f.label}.${f.hint ? ` ${f.hint}` : ""}${values}`,
      );
    }
  }
  return lines.join("\n");
}
