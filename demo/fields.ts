import type { FieldDescription, Level } from "../src/query";
import {
  CATEGORIES,
  INJURIES,
  isInjured,
  isKilled,
  LIGHTS,
  TOWNS,
  TYPES,
  VEHICLES,
  VIOLATIONS,
  WEATHERS,
  YEARS,
  type DemoCrash,
  type DemoParticipant,
  type DemoVehicle,
  type Words,
} from "./crashes";

// The demo's field catalog: what the model may test or split by, each field
// with the way to read it off a record. The package sees only the
// descriptions. In the live app the reading side is SQL, and stays there.

/** What a condition is tested on: a crash, or one of its people or vehicles. */
export interface Row {
  crash: DemoCrash;
  participant?: DemoParticipant;
  vehicle?: DemoVehicle;
}

export type Read = string | number | string[] | null;

export interface DemoField extends FieldDescription {
  read: (row: Row) => Read;
  /** Every group in its own order, not the largest first. */
  ordered?: boolean;
}

const values = (words: Words) =>
  Object.entries(words).map(([value, en]) => ({ value, en }));

const WEEKDAYS: Words = {
  Pirmadienis: "Monday",
  Antradienis: "Tuesday",
  Trečiadienis: "Wednesday",
  Ketvirtadienis: "Thursday",
  Penktadienis: "Friday",
  Šeštadienis: "Saturday",
  Sekmadienis: "Sunday",
};

type Options = Partial<Omit<DemoField, "key" | "level" | "kind" | "label">>;

const field =
  <T>(level: Level, from: (row: Row) => T | undefined, prefix = "") =>
  (
    key: string,
    kind: FieldDescription["kind"],
    label: string,
    read: (item: T) => Read,
    more: Options = {},
  ): DemoField => ({
    key: prefix + key,
    level,
    kind,
    label,
    filterable: true,
    groupable: false,
    ...more,
    read: (row) => {
      const item = from(row);
      return item === undefined ? null : read(item);
    },
  });

const crash = field("crash", (r) => r.crash);
const participant = field("participant", (r) => r.participant, "participant.");
const vehicle = field("vehicle", (r) => r.vehicle, "vehicle.");

export const FIELDS: readonly DemoField[] = [
  crash("time", "time", "When it happened", (c) => c.time),
  crash("year", "number", "Year", (c) => Number(c.time.slice(0, 4)), {
    min: YEARS[0],
    max: YEARS[YEARS.length - 1],
    groupable: true,
    ordered: true,
  }),
  crash(
    "month",
    "text",
    "Month of a year, 2024-05",
    (c) => c.time.slice(0, 7),
    {
      filterable: false,
      groupable: true,
      ordered: true,
    },
  ),
  crash("weekday", "choice", "Day of the week", weekday, {
    values: values(WEEKDAYS),
    groupable: true,
    ordered: true,
  }),
  crash(
    "hour",
    "number",
    "Hour of the day",
    (c) => Number(c.time.slice(11, 13)),
    {
      min: 0,
      max: 23,
      wraps: true,
      groupable: true,
      ordered: true,
    },
  ),
  crash("municipality", "choice", "Municipality", (c) => c.municipality, {
    hint: "To pick a place use {place: …}; this field is for splitting.",
    values: [...new Set(TOWNS.map((t) => t.municipality))].map((value) => ({
      value,
    })),
    groupable: true,
  }),
  crash("street", "text", "Street", (c) => c.street, { groupable: true }),
  crash("crash_type", "choice", "Kind of crash", (c) => c.type, {
    values: values(TYPES),
    groupable: true,
  }),
  crash("light", "choice", "Light", (c) => c.light, {
    values: values(LIGHTS),
    groupable: true,
  }),
  crash("weather", "choice", "Weather", (c) => c.weather, {
    values: values(WEATHERS),
    groupable: true,
  }),
  crash("speed_limit", "number", "Speed limit, km/h", (c) => c.speedLimit, {
    min: 20,
    max: 130,
    groupable: true,
    ordered: true,
  }),
  crash(
    "killed",
    "number",
    "People killed",
    (c) => c.participants.filter(isKilled).length,
    { min: 0 },
  ),
  crash(
    "injured",
    "number",
    "People injured",
    (c) => c.participants.filter(isInjured).length,
    { min: 0 },
  ),
  participant("category", "choice", "Who they were", (p) => p.category, {
    values: values(CATEGORIES),
    groupable: true,
  }),
  participant("age", "number", "Age", (p) => p.age, { min: 0, max: 120 }),
  participant("injury", "choice", "How badly hurt", (p) => p.injury, {
    values: values(INJURIES),
    groupable: true,
  }),
  participant(
    "blood_alcohol",
    "number",
    "Alcohol in the blood, per mille",
    (p) => p.bloodAlcohol,
    {
      decimal: true,
      min: 0,
      max: 5,
      hint: "A drunk driver has more than 0.4: {op: gte, value: 0.41}.",
    },
  ),
  participant("violations", "choices", "Rules broken", (p) => p.violations, {
    values: values(VIOLATIONS),
    groupable: true,
  }),
  vehicle("category", "choice", "Kind of vehicle", (v) => v.category, {
    values: values(VEHICLES),
    groupable: true,
  }),
  vehicle("make", "text", "Make", (v) => v.make, { groupable: true }),
];

function weekday(c: DemoCrash): string {
  const day = new Date(`${c.time.slice(0, 10)}T00:00:00Z`).getUTCDay();
  return Object.keys(WEEKDAYS)[(day + 6) % 7];
}

const BY_KEY = new Map(FIELDS.map((f) => [f.key, f]));

/** A field the package has already checked against this catalog. */
export function fieldOf(key: string): DemoField {
  const f = BY_KEY.get(key);
  if (!f) throw new Error(`No field ${key}`);
  return f;
}

/** The people the row speaks of: one, those on one vehicle, or all. */
const peopleOf = (row: Row): DemoParticipant[] =>
  row.participant
    ? [row.participant]
    : row.crash.participants.filter(
        (p) =>
          !row.vehicle ||
          (p.vehicle !== null && row.crash.vehicles[p.vehicle] === row.vehicle),
      );

const vehiclesOf = (row: Row): DemoVehicle[] =>
  row.vehicle
    ? [row.vehicle]
    : row.participant
      ? row.participant.vehicle === null
        ? []
        : [row.crash.vehicles[row.participant.vehicle]]
      : row.crash.vehicles;

/** One row for each participant, each with the vehicle they were on. */
export const participantRows = (row: Row): Row[] =>
  peopleOf(row).map((participant) => ({
    crash: row.crash,
    participant,
    vehicle:
      participant.vehicle === null
        ? undefined
        : row.crash.vehicles[participant.vehicle],
  }));

export const vehicleRows = (row: Row): Row[] =>
  vehiclesOf(row).map((vehicle) => ({ crash: row.crash, vehicle }));

/** The rows a field is read from, wherever in the tree it stands. */
export const rowsFor = (level: Level, row: Row): Row[] =>
  level === "crash"
    ? [row]
    : level === "participant"
      ? participantRows(row)
      : vehicleRows(row);
