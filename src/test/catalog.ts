import type { FieldDescription } from "../query/types";

// A small catalog for the tests: one field of each kind at each level.

const f = (
  key: string,
  level: FieldDescription["level"],
  kind: FieldDescription["kind"],
  more: Partial<FieldDescription> = {},
): FieldDescription => ({
  key,
  level,
  kind,
  label: key.replace(/^.*\./, "").replace(/_/g, " "),
  filterable: true,
  groupable: false,
  ...more,
});

export const TEST_CATALOG: FieldDescription[] = [
  f("time", "crash", "time"),
  f("year", "crash", "number", { min: 2013, max: 2026, groupable: true }),
  f("month", "crash", "number", { filterable: false, groupable: true }),
  f("hour", "crash", "number", {
    min: 0,
    max: 23,
    wraps: true,
    groupable: true,
  }),
  f("time_of_day", "crash", "clock"),
  f("killed", "crash", "number", { min: 0 }),
  f("light", "crash", "choice", {
    values: [
      { value: "Diena", en: "daylight" },
      { value: "Tamsus paros metas", en: "dark" },
    ],
    groupable: true,
  }),
  f("other_weather", "crash", "choices", {
    values: [
      { value: "Lietus", en: "rain" },
      { value: "Rūkas", en: "fog" },
    ],
  }),
  f("municipality", "crash", "choice", { longList: true, groupable: true }),
  f("street", "crash", "text"),
  f("participant.category", "participant", "choice", {
    values: [
      { value: "Pėsčiasis", en: "pedestrian" },
      { value: "Dviratininkas", en: "cyclist" },
      { value: "Vairuotojas", en: "driver" },
    ],
    groupable: true,
  }),
  f("participant.age", "participant", "number", {
    min: 0,
    max: 120,
    groupable: true,
  }),
  f("vehicle.category", "vehicle", "choice", {
    longList: true,
    groupable: true,
  }),
  f("vehicle.make", "vehicle", "text"),
  f("vehicle.insured_liability", "vehicle", "flag"),
];
