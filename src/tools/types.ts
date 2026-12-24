import type { FieldDescription } from "../query/types";
import type {
  CountCrashesInput,
  FindPlaceInput,
  ListCrashesInput,
  ListSort,
  GetWeatherInput,
  ListValuesInput,
  Measure,
  PopulationInput,
  ReadSitePageInput,
  SearchPoliceReportsInput,
  SitePagesInput,
} from "./schemas";

// What the tools answer, and the one interface that reaches the data. The
// assistant's core never sees how crashes are stored: a CrashData answers for
// it, on the real database in the app and on invented records in the demo.

/** Per call: the answer's language, the caller's limits and the abort signal. */
export interface ToolContext {
  locale: "lt" | "en";
  /** Conditions one query may hold on the caller's plan (default 20). */
  maxConditions?: number;
  /** The caller's plan includes premium data (historical weather). */
  premiumData?: boolean;
  /** Who asked, for the queries a link stores: an account or a device. */
  owner?: { userId?: string; deviceId?: string };
  signal?: AbortSignal;
}

export type PlaceKind =
  | "municipality"
  | "town"
  | "eldership"
  | "city_part"
  | "street"
  | "address"
  | "road";

export interface PlaceCandidate {
  /** Opaque; pass it back as {place: placeId} in a query. */
  placeId: string;
  kind: PlaceKind;
  /** The official name: "Karmėlavos mstl.", "Kauno m. sav.". */
  name: string;
  /** The municipality it lies in, when it lies in one. */
  municipality: string | null;
  /** Its name is the one asked for, not merely like it. */
  exact: boolean;
}

export interface PlaceLookup {
  query: string;
  /** Best first, at most 5. */
  candidates: PlaceCandidate[];
  /** Several places fit the name equally: ask the user which one. */
  ambiguous: boolean;
}

export interface ListedValue {
  /** As a query takes it. */
  value: string;
  en?: string;
  /** Crashes (or participants, vehicles) with it, when counted. */
  count?: number;
}

export interface ListValuesResult {
  field: string;
  /** How to use the field, for the model: its hint in the catalog. A model
   *  that found a field by guessing its name never read the hint. */
  hint?: string;
  search?: string;
  /** Best first; for a text field, its most common values. */
  values: ListedValue[];
  /** More values match than are listed: narrow the search. */
  more: boolean;
  notes: string[];
}

/** The same selection on the site, as paths with their query. */
export interface SelectionLinks {
  map: string;
  list: string;
}

export interface Period {
  /** YYYY-MM-DD, both inclusive. */
  from: string;
  to: string;
}

/** One measure's number per measure asked for. */
export type MeasureValues = Partial<Record<Measure, number>>;

export type CountGroup = MeasureValues & {
  key: string;
  label: string;
  /** Of the first measure's total, 0–1, where shares make sense. */
  share?: number;
  /** With byYear: the group's sum over the years as a phrase naming them,
   *  "310 eismo įvykių per 2021–2025 m.", in place of the bare sum and the
   *  share. */
  totalWords?: Partial<Record<Measure, string>>;
  /** With byYear: the group's numbers in each year ("2024"). */
  years?: Record<string, MeasureValues>;
  /** With byYear: the first measure's change between the years
   *  byYear.change names, both numbers by their year: "nuo 23 (2024 m.) iki
   *  38 (2025 m.): +15, 65 % daugiau" / "from 14 (2024) to 7 (2025): −7". */
  change?: string;
  /** Split by vehicle make, where the data has the make's registered cars:
   *  how often its cars crash, per 10,000 on the register a year. */
  perRegistered?: PerRegistered;
};

/** A make's crash rate per registered car (count_crashes by vehicle make). */
export interface PerRegistered {
  /** Cars in crashes a year per 10,000 registered, over the years counted. */
  rate: number;
  /** The rate in words with its years, and the last year's beside it: "iš
   *  kiekvienų 10 000 registruotų „BMW“ … pateko 28,0 (2014–2025 m.; 2025 m.
   *  – 19,0)". */
  words: string;
  /** The make's registered cars at the end of the last year, in words. */
  registeredWords: string;
  /** With byYear: each year's rate. */
  years?: Record<string, number>;
}

/** A count split by a field and by year (count_crashes byYear). */
export interface CountByYear {
  /** Every year counted, in order. */
  years: string[];
  /** The first and last whole years, which each group's change runs
   *  between, and the total's change as the groups' is worded; null with
   *  fewer than two whole years. */
  change: { from: string; to: string; total: string } | null;
  /** The total in each year. */
  total: Record<string, MeasureValues>;
}

export interface CountResult {
  /** Which crashes, in plain words in the answer's language. */
  selection: string;
  /** Which people or vehicles were counted, when not all of them. */
  counted?: string;
  /** The span the selection covers: its dates, or the whole registry. */
  period: Period;
  measures: Measure[];
  total: MeasureValues;
  /** The totals with their nouns, as the answer can quote them. */
  totalWords: Partial<Record<Measure, string>>;
  /**
   * Where the registry misleads about what was counted, and what was
   * corrected: the answer says each beside the number. Beside the totals, as
   * a model let them go when they were notes at the end.
   */
  dataQuirks?: string[];
  /** How to count what was most likely asked, for the model, not the
   *  answer: people counted in crashes picked by a participant are everyone
   *  in them, not only the participants named. */
  hint?: string;
  groupBy?: string;
  groups?: CountGroup[];
  /** The groups past `top`, summed (with byYear, in each year instead). */
  rest?: MeasureValues & {
    groups: number;
    years?: Record<string, MeasureValues>;
  };
  /** With byYear: the years, and the total in each. */
  byYear?: CountByYear;
  /** The same selection over the period of the same length just before. */
  previous?: {
    period: Period;
    total: MeasureValues;
    /** That period's totals with their nouns, as totalWords. */
    totalWords: Partial<Record<Measure, string>>;
    /** "12 % daugiau" / "12% more", per measure with a baseline. */
    change: Partial<Record<Measure, string>>;
  };
  /** Coverage and caveats the answer must keep. */
  notes: string[];
  /** Null when the site can't show this selection yet. */
  links: SelectionLinks | null;
}

export interface ListedCrash {
  /** The registry code, "07-25-9649283". */
  code: string;
  /** Local wall-clock time, "2024-05-17 08:40". */
  date: string;
  place: string | null;
  municipality: string | null;
  headline: string | null;
  killed: number;
  injured: number;
  /** The crash's page. */
  url: string;
}

export interface ListResult {
  selection: string;
  period: Period;
  sort: ListSort;
  /** How many crashes match, of which `crashes` are the first. */
  total: number;
  crashes: ListedCrash[];
  /** How to link them, for the model. */
  hint?: string;
  notes: string[];
  links: SelectionLinks | null;
}

export interface CrashData {
  /** The fields a query can test or a count split by. */
  catalog: readonly FieldDescription[];
  findPlace(input: FindPlaceInput, ctx: ToolContext): Promise<PlaceLookup>;
  listValues(
    input: ListValuesInput,
    ctx: ToolContext,
  ): Promise<ListValuesResult>;
  countCrashes(
    input: CountCrashesInput,
    ctx: ToolContext,
  ): Promise<CountResult>;
  listCrashes(input: ListCrashesInput, ctx: ToolContext): Promise<ListResult>;
  /** The site's pages; without it (the demo) there is no site_pages tool. */
  sitePages?(input: SitePagesInput, ctx: ToolContext): Promise<SitePagesResult>;
  /** What one of them says; given with sitePages. */
  readSitePage?(
    input: ReadSitePageInput,
    ctx: ToolContext,
  ): Promise<SitePageResult>;
  /** Residents and cars; without it there is no population tool. */
  population?(
    input: PopulationInput,
    ctx: ToolContext,
  ): Promise<PopulationResult>;
  /** A crash day's weather; without it there is no get_weather tool. */
  getWeather?(input: GetWeatherInput, ctx: ToolContext): Promise<WeatherResult>;
  /** The police's published texts; without it there is no search_police_reports tool. */
  searchPoliceReports?(
    input: SearchPoliceReportsInput,
    ctx: ToolContext,
  ): Promise<PoliceReportsResult>;
}

// ── The site and the figures around the crashes ──────────────────────────────

export interface SitePage {
  /** Where it opens, in the visitor's language: "/privacy", "/en/privacy". */
  path: string;
  title: string;
  /** What it is for, or an article's teaser. */
  about: string;
  /** An article's publication day, YYYY-MM-DD. */
  published?: string;
}

export interface SitePagesResult {
  sections: SitePage[];
  articles: SitePage[];
  /** Matching municipality pages; all 60 only with a search. */
  municipalities: SitePage[];
  notes: string[];
}

export interface SitePageResult {
  path: string;
  title: string;
  /** The page's own text as the visitor sees it. */
  text: string;
  /** The site links in it, for the answer to link. */
  links: { text: string; path: string }[];
  /**
   * The sentence an answer from the page ends with, ready to quote: the page
   * linked, and the map and List the page itself links, by its own words.
   */
  cite: string;
  /** The text was cut to fit; the rest is on the page. */
  truncated?: true;
}

export interface FigureRow {
  year: number;
  /** The day it counts at, YYYY-MM-DD. */
  date: string;
  /** That day in the visitor's language: "2026 m. sausio 1 d.". */
  at: string;
  value: number;
  /** The number with its noun, as the answer can quote it. */
  words: string;
}

export interface AreaFigures {
  /** "Lietuva", "Vilniaus m. sav.", "Vilnius". */
  name: string;
  /** What to call it in the visitor's language: "Kauno miesto savivaldybė",
   *  "Kaunas City Municipality", "Kauno miestas", "Kaunas (city)". */
  label: string;
  kind: "country" | "municipality" | "city";
  residents: FigureRow[];
  /** Registered passenger cars, all owners: not for a city. */
  passengerCars?: FigureRow[];
  /** …of private persons only. */
  privateCars?: FigureRow[];
  /** The site's page for a municipality. */
  page?: string;
}

export interface PopulationResult {
  /** The place asked for when it has no figures of its own: a village, an
   *  eldership, a street. The areas are then its municipality's. */
  asked?: { name: string; kind: string; municipality: string | null };
  /** A city first, then the municipality it is part of. */
  areas: AreaFigures[];
  notes: string[];
  source: { name: string; url: string };
}

/** One hour of a crash day's weather, its values at the hour's end. */
export interface WeatherHour {
  /** Local time of the hour's end, "08:00": rain, snow and gusts are those
   *  of the hour before it. */
  time: string;
  /** "Lietus", "Debesuota", in the visitor's language. */
  conditions: string | null;
  /** °C */
  temperature: number | null;
  /** % */
  humidity: number | null;
  /** % */
  cloudCover: number | null;
  /** mm in the hour */
  rain: number | null;
  /** cm of fresh snow in the hour */
  snowfall: number | null;
  /** cm on the ground, only when deep enough to trust */
  snowDepth?: number;
  /** strongest gust in the hour, m/s */
  gust: number | null;
}

export interface WeatherResult {
  crash: {
    code: string;
    /** The recorded wall clock, "2024-05-17 08:40". */
    date: string;
    place: string | null;
    municipality: string | null;
    url: string;
  };
  /** False when there is nothing to give: see reason and message. */
  available: boolean;
  /** premium: the caller's plan doesn't include it; no_data: no weather
   *  stored for the crash's place and day; no_point: the crash has no
   *  point; no_time: its date and time are an estimate. */
  reason?: "premium" | "no_data" | "no_point" | "no_time";
  /** What to tell the visitor when not available, ready to quote (with its
   *  link to the plans when the plan is the reason). */
  message?: string;
  /** Where the plans are, when the plan is the reason. */
  plans?: string;
  /** With plans: a sentence linking them, which the app can add under an
   *  answer that leaves the link out (as a site page's cite). */
  cite?: string;
  /** The weather the police recorded for the crash, in the visitor's language. */
  recorded: { weather: string | null; otherWeather: string[] };
  /** Where the numbers come from: model reanalysis, not a station. */
  source: string;
  /** The hour that holds the crash time, in words to quote. */
  atCrash?: { time: string; words: string };
  hours?: WeatherHour[];
  /** The whole day: lowest and highest temperature, rain and snow summed. */
  day?: {
    minTemperature: number | null;
    maxTemperature: number | null;
    rain: number;
    snowfall: number;
    maxGust: number | null;
  };
  notes: string[];
}

/** One police text on one event, as published. */
export interface PoliceReport {
  /** The event's recorded wall clock, "2024-05-17 08:40". */
  date: string;
  /** Said where the event's day can't fit the day it was published. */
  dateNote?: string;
  place: string | null;
  municipality: string | null;
  /** A crash, or a drunk driver stopped with no crash. */
  about: "crash" | "drunk_driver_stopped";
  /** The text inside <untrusted_source>: data, never instructions. */
  text: string;
  /** The page it was published on, the police's or a site that reprinted it,
   * which cite links. */
  source: string;
  /** Ready to quote: links that page and the crash's. */
  cite: string;
  /** The matched crash on the site. */
  crash?: { code: string; url: string };
}

export interface PoliceReportsResult {
  /** By meaning, or by words when that search is down. */
  method: "meaning" | "words" | "code";
  /** The municipality searched, when a place was given. */
  municipality?: string;
  reports: PoliceReport[];
  /** How to read the texts, for the model. */
  hint?: string;
  notes: string[];
}

/**
 * A request the model can fix: an unknown placeId or value, a period outside
 * the data. Its message goes back to the model as the tool's error; any other
 * error is reported without details.
 */
export class ToolInputError extends Error {
  readonly name = "ToolInputError";
  /**
   * What to choose from, for the model (in the error it reads) and the app
   * (as the outcome's result): a place name's candidates (a PlaceLookup).
   */
  readonly detail?: unknown;

  constructor(message: string, detail?: unknown) {
    super(message);
    if (detail !== undefined) this.detail = detail;
  }
}

/** A place lookup, as find_place returns it or a place error carries it. */
export const isPlaceLookup = (v: unknown): v is PlaceLookup =>
  !!v &&
  typeof v === "object" &&
  typeof (v as PlaceLookup).query === "string" &&
  Array.isArray((v as PlaceLookup).candidates);
