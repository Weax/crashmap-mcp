import { z } from "zod";
import { parseTime } from "../query/check";
import { CRASH_SETS, type QueryNode } from "../query/types";

// The tools' inputs: what the model may ask for, in plain English names. Every
// call is checked against these before it runs, whatever the model; a call
// that fails goes back to the model as a tool error it can fix.
//
// A query's tree is checked against the data side's field catalog by the
// registry (checkQuery), which also gives the model its JSON schema: here it
// is only "something".

export const MEASURES = [
  "crashes",
  "killed",
  "injured",
  "seriously_injured",
  "participants",
  "vehicles",
] as const;
export type Measure = (typeof MEASURES)[number];

export const LIST_SORT = ["newest", "most_killed", "most_injured"] as const;
export type ListSort = (typeof LIST_SORT)[number];

/** The first year the crash registry covers. */
export const FIRST_YEAR = 2013;

// Short limits, so a call cannot carry a long text into a query.
export const MAX_QUERY_CHARS = 100;
export const MAX_FIELD_CHARS = 60;
export const MAX_LIST_LIMIT = 10;
export const MAX_TOP = 30;
/** Months a month-by-month count may span. */
export const MAX_MONTHS = 36;

const tree = (description: string) => z.unknown().describe(description);

const crashes = z
  .enum(CRASH_SETS)
  .optional()
  .describe(
    "Which crashes count at all. injury (default): with someone killed or injured, as in the official statistics. all: damage-only crashes too, which are recorded only in part. damage_only: those alone.",
  );

const QUERY = tree(
  "Which crashes: a condition, or a group of them. Leave it out for all crashes.",
);

export const findPlaceInput = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(MAX_QUERY_CHARS)
    .describe(
      "The place as the user wrote it, in any case form: “Vilniuje”, “Kauno rajone”, “Karmėlavoje”, “Savanorių pr. Kaune”, “A1”.",
    ),
});
export type FindPlaceInput = z.infer<typeof findPlaceInput>;

export const listValuesInput = z.strictObject({
  field: z
    .string()
    .min(1)
    .max(MAX_FIELD_CHARS)
    .describe("A field with a list of values."),
  search: z
    .string()
    .trim()
    .min(1)
    .max(MAX_QUERY_CHARS)
    .optional()
    .describe(
      "Only values like this, in any case or spelling: “Klaipėd”, “Latv”, “greit”.",
    ),
});
export type ListValuesInput = z.infer<typeof listValuesInput>;

export const countCrashesInput = z
  .strictObject({
    query: QUERY.optional(),
    crashes,
    people: tree(
      "Which people the people measures (killed, injured, seriously_injured, participants) count, as conditions on one participant: pedestrians killed is people = {field: participant.category, op: in, value: [Pėsčiasis]}. Without it they count everyone in the crashes. Deaths in crashes someone caused (drunk drivers) are all deaths there: the cause in query, no people. A participant groupBy counts these people too.",
    ).optional(),
    vehicles: tree(
      "Which vehicles the vehicles measure and a vehicle groupBy count, as conditions on one vehicle. Without it, every vehicle in the crashes.",
    ).optional(),
    measures: z
      .array(z.enum(MEASURES))
      .min(1)
      .max(3)
      .optional()
      .describe(
        "What to count, default crashes. killed and injured are people. seriously_injured is recorded from 2020 only.",
      ),
    groupBy: z
      .string()
      .min(1)
      .max(MAX_FIELD_CHARS)
      .optional()
      .describe(
        "Split the count by one field: year, month (at most 36 months), municipality, crash_type, hour, weekday, or any field marked groupBy. A participant field splits people. A vehicle field splits vehicles, or, with people counted, people by the vehicle each was on (pedestrians as a group of their own).",
      ),
    top: z
      .int()
      .min(1)
      .max(MAX_TOP)
      .optional()
      .describe(
        "How many groups to return, largest first (default 10, with byYear 20). Years, months, weekdays and hours always come whole and in order.",
      ),
    byYear: z
      .boolean()
      .optional()
      .describe(
        "With a groupBy other than year or month: each group counted in every year of the query's period, with its change from the first whole year to the last, in one call. The period must hold every year compared: 2025 against the year before is year between 2024 and 2025 (a query of one year alone is counted with the year before). Use it to compare groups across years (how each crash type or municipality changed). Separate counts per year each list their own top groups, so a group can lack a number in one of them.",
      ),
  })
  .superRefine((input, ctx) => {
    if (input.measures && new Set(input.measures).size < input.measures.length)
      ctx.addIssue({
        code: "custom",
        path: ["measures"],
        message: "a measure is repeated",
      });
    if (input.people !== undefined && input.vehicles !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["vehicles"],
        message: "give people or vehicles, not both",
      });
  });

/** A count's input once its trees have passed checkQuery. */
export type CountCrashesInput = Omit<
  z.infer<typeof countCrashesInput>,
  "query" | "people" | "vehicles"
> & { query?: QueryNode; people?: QueryNode; vehicles?: QueryNode };

export const listCrashesInput = z.strictObject({
  query: QUERY.optional(),
  crashes,
  sort: z
    .enum(LIST_SORT)
    .optional()
    .describe(
      "Default newest. most_killed and most_injured put the worst first.",
    ),
  limit: z
    .int()
    .min(1)
    .max(MAX_LIST_LIMIT)
    .optional()
    .describe(`How many crashes, at most ${MAX_LIST_LIMIT} (default 5).`),
});

export type ListCrashesInput = Omit<
  z.infer<typeof listCrashesInput>,
  "query"
> & { query?: QueryNode };

// ── The site and the figures around the crashes ──────────────────────────────

/** A site path: "/privacy", "/articles/…", "/en/municipalities/…". */
export const MAX_PATH_CHARS = 200;
/** The first and last years any figure can be asked for. */
export const FIGURE_YEARS = { from: 2000, to: 2100 } as const;

export const sitePagesInput = z.strictObject({
  search: z
    .string()
    .trim()
    .min(1)
    .max(MAX_QUERY_CHARS)
    .optional()
    .describe(
      "Words to narrow the list by: “privatumas”, “pėstieji”, “Kauno rajono”. Without it, every section and article.",
    ),
});
export type SitePagesInput = z.infer<typeof sitePagesInput>;

export const readSitePageInput = z.strictObject({
  path: z
    .string()
    .trim()
    .min(1)
    .max(MAX_PATH_CHARS)
    .regex(/^\/(?!\/)/, "a path on the site, starting with /")
    .describe("A page's path, as site_pages gives it: “/privacy”."),
});
export type ReadSitePageInput = z.infer<typeof readSitePageInput>;

const figureYear = z
  .number()
  .int()
  .min(FIGURE_YEARS.from)
  .max(FIGURE_YEARS.to)
  .optional();

export const populationInput = z.strictObject({
  place: z
    .string()
    .trim()
    .min(1)
    .max(MAX_QUERY_CHARS)
    .optional()
    .describe(
      "A municipality or city as the user wrote it (“Vilniuje”, “Kauno rajone”, “Mažeikiuose”), or a placeId. Without it, Lithuania.",
    ),
  from: figureYear.describe("First year; without from and to, the latest."),
  to: figureYear.describe("Last year; alone, that one year."),
});
export type PopulationInput = z.infer<typeof populationInput>;

const day = z
  .string()
  .trim()
  .refine((s) => parseTime(s)?.minutes === null, "a day, YYYY-MM-DD")
  .optional();

export const MAX_REPORTS = 5;

export const searchPoliceReportsInput = z.strictObject({
  query: z
    .string()
    .trim()
    .min(2)
    .max(300)
    .describe(
      "What happened, as a short description always in Lithuanian, without the place and the dates: “automobilis įvažiavo į namą”. Or a crash's code.",
    ),
  place: z
    .string()
    .trim()
    .min(1)
    .max(MAX_QUERY_CHARS)
    .optional()
    .describe("A place as the user wrote it (“Kaune”), or a placeId."),
  from: day.describe("First day, YYYY-MM-DD."),
  to: day.describe("Last day, YYYY-MM-DD."),
  limit: z
    .int()
    .min(1)
    .max(MAX_REPORTS)
    .optional()
    .describe(`How many reports, at most ${MAX_REPORTS} (default 3).`),
});
export type SearchPoliceReportsInput = z.infer<typeof searchPoliceReportsInput>;

const hour = z.number().int().min(0).max(23).optional();

export const getWeatherInput = z.strictObject({
  crash: z
    .string()
    .trim()
    .regex(/^\d{2}-\d{2}-\d{4,9}$/, "a crash's code, such as 07-24-9634766")
    .describe("The crash's code, as list_crashes gives it: “07-24-9634766”."),
  fromHour: hour.describe(
    "First hour of the day to give (0–23); without from and to, the three hours before the crash and the one after.",
  ),
  toHour: hour.describe("Last hour of the day to give (0–23)."),
});
export type GetWeatherInput = z.infer<typeof getWeatherInput>;
