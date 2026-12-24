import { z } from "zod";
import type { JsonSchema, ToolSpec } from "../provider/types";
import { indexFields, type QueryIssue } from "../query/check";
import {
  eqAsIn,
  strictOps,
  gatherQuery,
  isEmptyTree,
  liftCrashFields,
  normalizeQuery,
  unwrapOwnGroups,
} from "../query/normalize";
import { OPS_BY_KIND } from "../query/types";
import { describeFields, queryDefs, queryRef } from "../query/schema";
import { checkCount, checkListField, checkTrees } from "./check";
import {
  countCrashesInput,
  findPlaceInput,
  getWeatherInput,
  listCrashesInput,
  listValuesInput,
  MAX_LIST_LIMIT,
  populationInput,
  readSitePageInput,
  searchPoliceReportsInput,
  sitePagesInput,
  type CountCrashesInput,
  type ListCrashesInput,
} from "./schemas";
import { ToolInputError, type CrashData, type ToolContext } from "./types";

// The tool registry: each tool's name, description and JSON schema for the
// model, and its run, which parses and checks the model's arguments before
// anything reaches the data. Used by the chat's loop and by the MCP server.

export type ToolErrorKind =
  | "invalid_input" // the arguments break the schema: the model can fix them
  | "invalid_request" // valid, but the data side can't do it (ToolInputError)
  | "timeout"
  | "aborted"
  | "limit" // past the turn's tool calls (set by the agent loop)
  | "failed"; // our side; no details go to the model

export interface ToolOutcome {
  ok: boolean;
  /** What goes back to the model: the result or the error, as JSON. */
  content: string;
  /** The parsed result, for the app (links, the selection in words). */
  result?: unknown;
  /** The checked arguments, for the trace. */
  input?: unknown;
  error?: { kind: ToolErrorKind; message: string };
  /** The underlying error of a `failed` call, for the log only. */
  cause?: unknown;
  durationMs: number;
}

export interface CrashTool {
  name: string;
  spec: ToolSpec;
  /** `args` as the model wrote them (a JSON string), or already parsed. */
  run(args: string | unknown, ctx: ToolContext): Promise<ToolOutcome>;
}

export interface RegistryOptions {
  /** Per call; the call fails as `timeout` past it. Default 20 s. */
  timeoutMs?: number;
  /**
   * Schemas for a provider that holds the model to them (Claude's strict tool
   * use): the query tree level by level, with the field keys listed. Default:
   * the compact form, about a third of the tools' size.
   */
  strictSchemas?: boolean;
}

type Json = Record<string, unknown>;

/** A Zod schema as the JSON schema a model reads. */
export function toJsonSchema(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { io: "input" }) as Json;
  delete json.$schema;
  return json as JsonSchema;
}

const MAX_ISSUES = 5;
const MAX_ISSUE_CHARS = 200;

const clip = (s: string) =>
  s.length > MAX_ISSUE_CHARS ? `${s.slice(0, MAX_ISSUE_CHARS)}…` : s;

/** Issues as one short line the model can act on. */
export function describeIssues(issues: readonly QueryIssue[]): string {
  return issues
    .slice(0, MAX_ISSUES)
    .map((i) => `${i.path || "input"}: ${clip(i.message)}`)
    .join("; ");
}

const zodIssues = (error: z.ZodError): QueryIssue[] =>
  error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));

const isJson = (v: unknown): v is Json =>
  !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Arguments a model fills with null or "" mean "not given" (Qwen writes
 * `groupBy: ""` for no split): dropped, rather than refused at the cost of
 * another model call.
 */
function tidyArgs(args: Json): Json {
  return Object.fromEntries(
    Object.entries(args).filter(([, v]) => v !== null && v !== ""),
  );
}

function parseArgs(
  args: string | unknown,
): { value: unknown } | { error: string } {
  if (typeof args !== "string") return { value: args ?? {} };
  if (!args.trim()) return { value: {} };
  try {
    return { value: JSON.parse(args) };
  } catch (e) {
    const repaired = repairJson(args);
    return repaired ? { value: repaired } : { error: jsonError(args, e) };
  }
}

/**
 * Arguments whose object was closed too early or once too often, mended:
 * {"query": {…}}, "measures": […]} loses the brace before the comma. Qwen
 * repeated that slip three calls in a row though told where it was. What
 * comes out is checked as any arguments are; null when this isn't the slip.
 */
function repairJson(text: string): Json | null {
  let t = text.trim();
  for (let i = 0; i < 4; i++) {
    try {
      const value: unknown = JSON.parse(t);
      return isJson(value) ? value : null;
    } catch (e) {
      const at = /after JSON at position (\d+)/.exec(
        e instanceof Error ? e.message : "",
      );
      if (at) {
        const head = t.slice(0, Number(at[1])).trimEnd();
        const rest = t.slice(Number(at[1])).trimStart();
        if (!head.endsWith("}")) return null;
        if (/^[\s}]*$/.test(rest)) t = head;
        else if (rest.startsWith(",")) t = head.slice(0, -1) + rest;
        else return null;
      } else if (i > 0) t += "}";
      else return null;
    }
  }
  return null;
}

/**
 * Where the arguments stop being JSON, so the model mends that spot rather
 * than sending the same text again (it did, three times, when it closed the
 * object before its last arguments).
 */
function jsonError(text: string, e: unknown): string {
  const said = e instanceof Error ? e.message : "";
  const at = /position (\d+)/.exec(said);
  if (!at) return "the arguments are not valid JSON";
  const i = Number(at[1]);
  const before = text.slice(Math.max(0, i - 40), i);
  const after = text.slice(i, i + 40);
  const closed = /after JSON/.test(said)
    ? ": the object closed before it; put every argument in one object"
    : "";
  return `the arguments are not valid JSON at character ${i}, between ${JSON.stringify(before)} and ${JSON.stringify(after)}${closed}`;
}

const errorOutcome = (
  kind: ToolErrorKind,
  message: string,
  started: number,
  extra: Partial<ToolOutcome> = {},
  detail?: unknown,
): ToolOutcome => ({
  ok: false,
  content: JSON.stringify(
    detail === undefined
      ? { error: kind, message }
      : { error: kind, message, detail },
  ),
  error: { kind, message },
  durationMs: Date.now() - started,
  ...(detail === undefined ? {} : { result: detail }),
  ...extra,
});

interface ToolDef<S extends z.ZodType, I> {
  name: string;
  description: string;
  schema: S;
  /** Changes to the JSON schema Zod can't express (the query tree). */
  patch?: (json: Json) => void;
  /** Tidies the arguments before they are parsed (the query trees). */
  prepare?: (args: Json) => Json;
  /** Checks past the schema; any issue is the model's to fix. */
  check?: (input: z.output<S>, ctx: ToolContext) => QueryIssue[];
  run: (input: I, ctx: ToolContext) => Promise<unknown>;
}

function defineTool<S extends z.ZodType, I = z.output<S>>(
  def: ToolDef<S, I>,
  opts: RegistryOptions,
): CrashTool {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const inputSchema = toJsonSchema(def.schema);
  def.patch?.(inputSchema);
  return {
    name: def.name,
    spec: { name: def.name, description: def.description, inputSchema },
    async run(args, ctx) {
      const started = Date.now();
      const parsed = parseArgs(args);
      if ("error" in parsed)
        return errorOutcome("invalid_input", parsed.error, started);
      let value = parsed.value;
      if (isJson(value)) {
        value = tidyArgs(value);
        if (def.prepare) value = def.prepare(value as Json);
      }
      const checked = def.schema.safeParse(value);
      if (!checked.success)
        return errorOutcome(
          "invalid_input",
          describeIssues(zodIssues(checked.error)),
          started,
        );
      const input = checked.data;
      const issues = def.check?.(input, ctx) ?? [];
      if (issues.length)
        return errorOutcome("invalid_input", describeIssues(issues), started, {
          input,
        });

      if (ctx.signal?.aborted)
        return errorOutcome("aborted", "the request was stopped", started, {
          input,
        });
      // One signal for the caller's stop and our own time limit; whichever
      // comes first settles the call, even if the handler ignores the signal.
      const controller = new AbortController();
      let stop!: (why: "timeout" | "aborted") => void;
      const stopped = new Promise<"timeout" | "aborted">((r) => (stop = r));
      const onAbort = () => {
        stop("aborted");
        controller.abort(ctx.signal?.reason);
      };
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        stop("timeout");
        controller.abort(new Error("timeout"));
      }, timeoutMs);
      try {
        const result = await Promise.race([
          def.run(input as unknown as I, { ...ctx, signal: controller.signal }),
          stopped,
        ]);
        if (result === "aborted")
          return errorOutcome("aborted", "the request was stopped", started, {
            input,
          });
        if (result === "timeout")
          return errorOutcome(
            "timeout",
            `no answer within ${Math.round(timeoutMs / 1000)} s; try a narrower question`,
            started,
            { input },
          );
        return {
          ok: true,
          content: JSON.stringify(result),
          result,
          input,
          durationMs: Date.now() - started,
        };
      } catch (err) {
        if (err instanceof ToolInputError)
          return errorOutcome(
            "invalid_request",
            err.message,
            started,
            { input },
            err.detail,
          );
        if (ctx.signal?.aborted)
          return errorOutcome("aborted", "the request was stopped", started, {
            input,
          });
        return errorOutcome(
          "failed",
          "the data could not be read just now",
          started,
          { input, cause: err },
        );
      } finally {
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}

export const FIND_PLACE = "find_place";
export const LIST_VALUES = "list_values";
export const COUNT_CRASHES = "count_crashes";
export const LIST_CRASHES = "list_crashes";
export const SITE_PAGES = "site_pages";
export const READ_SITE_PAGE = "read_site_page";
export const POPULATION = "population";
export const GET_WEATHER = "get_weather";
export const SEARCH_POLICE_REPORTS = "search_police_reports";

const TREE_KEYS = ["query", "people", "vehicles"];
/** Each tree's own scope: what its rows are. */
const TREE_SCOPE: Record<string, string> = {
  query: "crash",
  people: "participant",
  vehicles: "vehicle",
};

const QUERY_HELP =
  'A query is a condition {field, op, value} or a group: {all: [...]}, {any: [...]}, {not: q}, {participant: q} (one and the same participant meets q), {vehicle: q} (one and the same vehicle) or {place: "Kaune"}. Several conditions together: {all: [...]}, e.g. Kaunas in 2024: {"all": [{"place": "Kaune"}, {"field": "year", "op": "eq", "value": 2024}]}. A place is its name as the user wrote it, in any case form (a town, village, eldership, city district, street, address, road or municipality; "Kaune" is Kaunas city), or a candidate\'s placeId; a name that fits several places, or none exactly, comes back as an error with the candidates and their placeIds. A participant or vehicle condition outside a group means some participant or vehicle; inside {participant: …} a vehicle field is that participant\'s vehicle. Times: {field: time, op: between, value: ["2024-01-01", "2024-12-31T18:00"]}, both ends included. The fields are listed under list_values.';

/**
 * A count's or a list's arguments with their trees tidied (normalizeQuery,
 * then a group of the tree's own kind inside it unwrapped, then lt and gt made
 * lte and gte, and eq made in on a field that takes only in), the crash's own fields out of a query's
 * participant or vehicle group, and a tree left empty ({}) dropped, as no
 * conditions.
 */
function normalizeTrees(
  args: Json,
  inOnly: (field: string) => boolean,
  isCrashField: (field: string) => boolean,
  stepOf: (field: string) => number | null,
): Json {
  const out: Json = { ...gatherQuery(args) };
  for (const key of TREE_KEYS) {
    if (out[key] === undefined) continue;
    if (isEmptyTree(out[key])) delete out[key];
    else
      out[key] = eqAsIn(
        strictOps(
          unwrapOwnGroups(normalizeQuery(out[key]), TREE_SCOPE[key]),
          stepOf,
        ),
        inOnly,
      );
  }
  if (out.query !== undefined)
    out.query = liftCrashFields(out.query, isCrashField);
  return out;
}

/** The crash tools over one data source. */
export function crashTools(
  data: CrashData,
  opts: RegistryOptions = {},
): CrashTool[] {
  const strict = { strict: !!opts.strictSchemas };
  const fields = indexFields(data.catalog);
  const defs = queryDefs(data.catalog, strict);
  const groupable = data.catalog.filter((f) => f.groupable).map((f) => f.key);
  const inOnly = (key: string) => {
    const ops = OPS_BY_KIND[fields.get(key)?.kind ?? "time"];
    return ops.includes("in") && !ops.includes("eq");
  };
  const isCrashField = (key: string) => fields.get(key)?.level === "crash";
  const stepOf = (key: string) => {
    const f = fields.get(key);
    return f?.kind === "number" ? (f.decimal ? 0.01 : 1) : null;
  };
  const prepare = (args: Json) =>
    normalizeTrees(args, inOnly, isCrashField, stepOf);

  // The trees refer to the tree in $defs; a strict groupBy lists its keys
  // (the compact one leaves them to the catalog, as the check refuses others).
  const withQuery = (json: Json) => {
    const props = json.properties as Record<string, Json>;
    for (const key of TREE_KEYS)
      if (props[key])
        props[key] = {
          ...queryRef(strict),
          description: props[key].description,
        };
    if (props.groupBy && strict.strict)
      props.groupBy = { ...props.groupBy, enum: groupable };
    json.$defs = defs;
  };

  return [
    defineTool(
      {
        name: FIND_PLACE,
        description:
          "Find a place in Lithuania by name, written in any grammatical case: up to 5 candidates, each with its kind, official name, municipality and a placeId. Not needed before counting or listing: a query's {place} takes the name itself and refuses one that fits several places, with the candidates. Use it only to show the user what a name could mean. If ambiguous is true or no candidate is exact, ask the user which place they mean.",
        schema: findPlaceInput,
        run: (input, ctx) => data.findPlace(input, ctx),
      },
      opts,
    ),
    defineTool(
      {
        name: LIST_VALUES,
        description: `List the values a field takes, as a query writes them, with their English sense: for fields marked “values via list_values”, and the most common spellings of a text field such as vehicle.make. Search narrows a long list.\n\n${describeFields(data.catalog)}`,
        schema: listValuesInput,
        check: (input) => checkListField(input.field, fields),
        run: (input, ctx) => data.listValues(input, ctx),
      },
      opts,
    ),
    defineTool<typeof countCrashesInput, CountCrashesInput>(
      {
        name: COUNT_CRASHES,
        description: `Count road crashes in Lithuania, or the people killed or injured in them or the vehicles in them, for any query over the data's fields, optionally split by one field, and that split year by year (byYear). The numbers come from the police crash registry with the site's corrections. Returns the totals, the groups with their shares (with byYear each group's years and its change; split by vehicle.make, each make's crashes per 10,000 of its registered cars where known), the change against the period of the same length just before, the selection in words, notes on what the data covers and links to the same selection on the site. Quote numbers only from its results. ${QUERY_HELP}`,
        schema: countCrashesInput,
        patch: withQuery,
        prepare,
        check: (input, ctx) => checkCount(input, fields, ctx.maxConditions),
        run: (input, ctx) => data.countCrashes(input, ctx),
      },
      opts,
    ),
    defineTool<typeof listCrashesInput, ListCrashesInput>(
      {
        name: LIST_CRASHES,
        description: `List individual crashes (at most ${MAX_LIST_LIMIT}) for a query: date, place, headline, killed, injured and a link to each crash's page. Use it for which, latest or worst crashes; use count_crashes for how many. ${QUERY_HELP}`,
        schema: listCrashesInput,
        patch: withQuery,
        prepare,
        check: (input, ctx) => checkTrees(input, fields, ctx.maxConditions),
        run: (input, ctx) => data.listCrashes(input, ctx),
      },
      opts,
    ),
    ...siteTools(data, opts),
  ];
}

/** The site's pages and the figures around the crashes, where data has them. */
function siteTools(data: CrashData, opts: RegistryOptions): CrashTool[] {
  const {
    sitePages,
    readSitePage,
    population,
    getWeather,
    searchPoliceReports,
  } = data;
  const tools: CrashTool[] = [];
  if (sitePages && readSitePage)
    tools.push(
      defineTool(
        {
          name: SITE_PAGES,
          description:
            "The site's own pages: each section with what it is for (the map, the List, the charts, plans and prices, privacy, cookies, data use, about, contact), every published article with its teaser and date, and the municipality pages. Always current: new and changed articles are in it at once. Use it for any question about the site itself, then read_site_page for what a page says. A search narrows the list; a municipality's name gives its page.",
          schema: sitePagesInput,
          run: (input, ctx) => sitePages.call(data, input, ctx),
        },
        opts,
      ),
      defineTool(
        {
          name: READ_SITE_PAGE,
          description:
            "What a page of the site says now, as the visitor sees it in their language: its text and the site links in it. Answer every question about the site (what it offers, plans and prices, privacy, cookies, data use, who runs it, contact), its articles and its municipality pages from it, never from memory, and link the page by its path. The path is one site_pages gives, or a section's: /plans, /privacy, /cookies, /data-use, /about, /contact, /articles, /municipalities, /charts.",
          schema: readSitePageInput,
          run: (input, ctx) => readSitePage.call(data, input, ctx),
        },
        opts,
      ),
    );
  if (population)
    tools.push(
      defineTool(
        {
          name: POPULATION,
          description:
            "Residents of Lithuania, a municipality or a city, and the passenger cars registered there, by year, from Statistics Lithuania: context for crash figures. Call it for every question about residents or cars; never give such a number from memory. Residents count at the start of the year (cities on 1 July), cars at the end of it; cars only for the country and municipalities. Each area has its label to name it by, and each figure its words to quote.",
          schema: populationInput,
          run: (input, ctx) => population.call(data, input, ctx),
        },
        opts,
      ),
    );
  if (getWeather)
    tools.push(
      defineTool(
        {
          name: GET_WEATHER,
          description:
            "The weather hour by hour on one crash's day at its place, from ERA5 reanalysis (a weather model's grid, not a station): conditions, temperature, humidity, cloud cover, rain, fresh snow, snow on the ground and gusts, the hour of the crash in words, the day's lows, highs and totals, and the weather the police recorded beside it. For what the weather was at a crash, or whether the record fits it; one crash a call, by its code (list_crashes gives codes). A premium feature: when available is false, quote its message with its link, and you may say what the police recorded.",
          schema: getWeatherInput,
          run: (input, ctx) => getWeather.call(data, input, ctx),
        },
        opts,
      ),
    );
  if (searchPoliceReports)
    tools.push(
      defineTool(
        {
          name: SEARCH_POLICE_REPORTS,
          description:
            "Search the police's published reports by meaning: short Lithuanian texts on single crashes and drunk drivers stopped, mostly since 2017 (not every county). For a story the registry's fields don't hold: a driver who hit a house, a chase, what the police wrote of a crash someone describes. Best first, each with its day, place, text and cite; end what you say of a report with its cite, word for word. Never for how many, which, latest or worst crashes, or anything the fields can say: the reports are examples, not a count.",
          schema: searchPoliceReportsInput,
          run: (input, ctx) => searchPoliceReports.call(data, input, ctx),
        },
        opts,
      ),
    );
  return tools;
}
