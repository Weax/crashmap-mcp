// The links an answer may carry: only those that appeared in tool results (in
// this turn or the earlier turns the model sees), written as the results give
// them. Models add the site's domain, write a path of their own ("/map/?…")
// or make a link up; a made-up link reads as a source and leads nowhere.
//
// LinkGuard sits between the model's stream and the visitor. Text passes on
// at once, except a link that has begun ("[", "http"), which is held until it
// is whole and then written out allowed: a link to the site becomes its path
// ("/list?…"); a path the results don't have but whose query they do is taken
// as the result's link of the same kind (map or List); anything else keeps its
// words and loses the link. Concatenating what push() and end() return gives
// the same text as one pass over the whole answer.

export interface LinkRules {
  /** The site's own hosts: a link to one becomes a site path. */
  siteHosts: readonly string[];
  /**
   * Pages an answer may link though no result gave them, each to the path it
   * is written as ("/plans" → "/en/plans"): the site's fixed sections.
   */
  pages?: Readonly<Record<string, string>>;
}

/** Held text past which a "[" is taken as plain text, not a link. */
const MAX_HOLD = 1000;

const URL_START = /https?:\/\//i;
const URL_PREFIXES = ["http://", "https://"];
/** Ends a bare URL. */
const URL_END = /[\s)\]>"'<]/;
const TRAILING_PUNCT = /[.,;:!?]+$/;

const isLink = (s: string) => /^\/(?!\/)/.test(s) || /^https?:\/\//i.test(s);

/** The paths and URLs in a tool result: every string value that is one. */
export function linksIn(content: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (isLink(v)) out.push(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(data);
  return out;
}

/**
 * The targets of the markdown links in an earlier answer: shown through the
 * guard already, so a follow-up may link them again.
 */
export function linkTargets(text: string): string[] {
  return [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]).filter(isLink);
}

interface Parsed {
  /** "/list" for a site path, the whole URL without query for another site. */
  base: string;
  /** Sorted, decoded query, "" when none. */
  query: string;
  site: boolean;
}

function canonicalQuery(search: string): string {
  const params = new URLSearchParams(search);
  return [...params.entries()]
    .map(([k, v]) => `${k}=${v}`)
    .sort()
    .join("&");
}

const trimPath = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** "/list?…", "/en/list?…": the List, not the map. */
const isListPath = (link: string) =>
  /\/list$/.test(trimPath(link.split("?")[0]));

/** The links an answer may use, and how a model's link maps to one. */
export class LinkAllowList {
  private readonly hosts: Set<string>;
  private readonly pages: Readonly<Record<string, string>>;
  private readonly byKey = new Map<string, string>();
  private readonly byQuery = new Map<string, string[]>();

  constructor(rules: LinkRules, links: Iterable<string> = []) {
    this.hosts = new Set(rules.siteHosts.map((h) => h.toLowerCase()));
    this.pages = rules.pages ?? {};
    this.add(links);
  }

  add(links: Iterable<string>): void {
    for (const link of links) {
      const p = this.parse(link);
      if (!p) continue;
      const key = `${p.base}?${p.query}`;
      if (this.byKey.has(key)) continue;
      this.byKey.set(key, link);
      if (p.site && p.query) {
        const same = this.byQuery.get(p.query) ?? [];
        same.push(link);
        this.byQuery.set(p.query, same);
      }
    }
  }

  get size(): number {
    return this.byKey.size;
  }

  private parse(target: string): Parsed | null {
    let t = target.trim().replace(/^<(.*)>$/, "$1");
    if (!t || /\s/.test(t)) return null;
    if (/^https?:\/\//i.test(t)) {
      let url: URL;
      try {
        url = new URL(t);
      } catch {
        return null;
      }
      if (!this.hosts.has(url.hostname.toLowerCase()))
        return {
          base: `${url.protocol}//${url.host.toLowerCase()}${trimPath(url.pathname)}`,
          query: canonicalQuery(url.search),
          site: false,
        };
      t = `${url.pathname}${url.search}`;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(t) || t.startsWith("//")) {
      return null; // mailto:, javascript:, a protocol-relative URL
    } else if (!t.startsWith("/")) {
      t = `/${t}`;
    }
    const q = t.indexOf("?");
    const path = (q < 0 ? t : t.slice(0, q)).replace(/#.*$/, "");
    const search = q < 0 ? "" : t.slice(q).replace(/#.*$/, "");
    return { base: trimPath(path), query: canonicalQuery(search), site: true };
  }

  /** The allowed link a target written by a model stands for, or null. */
  resolve(target: string): string | null {
    const p = this.parse(target);
    if (!p) return null;
    const exact = this.byKey.get(`${p.base}?${p.query}`);
    if (exact) return exact;
    if (p.site && !p.query && Object.hasOwn(this.pages, p.base))
      return this.pages[p.base];
    if (!p.site || !p.query) return null;
    // The query is right, the path made up ("/map/?…"): the result's link
    // of that kind, the List or the map.
    const same = this.byQuery.get(p.query) ?? [];
    const wantList = /list/i.test(p.base);
    return same.find((l) => isListPath(l) === wantList) ?? null;
  }
}

type Scan =
  | { kind: "text"; len: number }
  | { kind: "link"; len: number; out: string }
  | { kind: "wait" };

/** Holds back links until they are whole, and writes them out allowed. */
export class LinkGuard {
  private held = "";
  /** The allowed links the text used, in order. */
  readonly used: string[] = [];
  private readonly allow: LinkAllowList;

  constructor(allow: LinkAllowList) {
    this.allow = allow;
  }

  push(delta: string): string {
    this.held += delta;
    return this.drain(false);
  }

  /** The rest, once the text is whole. */
  end(): string {
    return this.drain(true);
  }

  private use(link: string): string {
    if (!this.used.includes(link)) this.used.push(link);
    return link;
  }

  private drain(final: boolean): string {
    let out = "";
    let buf = this.held;
    for (;;) {
      const start = nextStart(buf);
      if (start < 0) {
        // Keep a tail that may grow into "http://".
        const keep = final ? 0 : partialUrlTail(buf);
        out += buf.slice(0, buf.length - keep);
        buf = buf.slice(buf.length - keep);
        break;
      }
      out += buf.slice(0, start);
      buf = buf.slice(start);
      const s = this.scan(buf, final);
      if (s.kind === "wait") break;
      out += s.kind === "link" ? s.out : buf.slice(0, s.len);
      buf = buf.slice(s.len);
    }
    this.held = buf;
    return out;
  }

  /** What stands at the start of `buf`, which begins with "[" or a URL. */
  private scan(buf: string, final: boolean): Scan {
    if (buf[0] === "[") {
      const close = buf.indexOf("]");
      const open = close >= 0 ? close + 1 : -1;
      if (close < 0 || open >= buf.length) {
        if (final || buf.length > MAX_HOLD) return { kind: "text", len: 1 };
        return { kind: "wait" };
      }
      if (buf[open] !== "(") return { kind: "text", len: 1 };
      const end = buf.indexOf(")", open + 1);
      const label = buf.slice(1, close);
      if (end < 0) {
        if (buf.length > MAX_HOLD) return { kind: "text", len: 1 };
        if (!final) return { kind: "wait" };
        // Cut off inside the link (the token limit): its words only.
        return { kind: "link", len: buf.length, out: label };
      }
      const target =
        buf
          .slice(open + 1, end)
          .trim()
          .split(/\s+/)[0] ?? "";
      const link = this.allow.resolve(target);
      return {
        kind: "link",
        len: end + 1,
        out: link ? `[${label}](${this.use(link)})` : label,
      };
    }
    // A bare URL.
    const m = URL_END.exec(buf);
    if (!m && !final && buf.length <= MAX_HOLD) return { kind: "wait" };
    const raw = m ? buf.slice(0, m.index) : buf;
    // A sentence's full stop after the URL is no part of it, unless the
    // result's link ends that way ("…Kauno+m.+sav.").
    const whole = this.allow.resolve(raw);
    const url = whole ? raw : raw.replace(TRAILING_PUNCT, "");
    const link = whole ?? this.allow.resolve(url);
    return {
      kind: "link",
      len: url.length,
      out: link ? `[${url}](${this.use(link)})` : "",
    };
  }
}

/** Where the next "[" or URL starts, or -1. */
function nextStart(buf: string): number {
  const bracket = buf.indexOf("[");
  const url = buf.search(URL_START);
  if (bracket < 0) return url;
  if (url < 0) return bracket;
  return Math.min(bracket, url);
}

/** How many characters at the end could be the start of "http(s)://". */
function partialUrlTail(buf: string): number {
  const lower = buf.slice(-8).toLowerCase();
  for (let n = Math.min(7, lower.length); n > 0; n--) {
    const tail = lower.slice(-n);
    if (URL_PREFIXES.some((p) => p.startsWith(tail) && p !== tail)) return n;
  }
  return 0;
}

/** One pass over a whole text. */
export function guardLinks(text: string, allow: LinkAllowList): string {
  const g = new LinkGuard(allow);
  return g.push(text) + g.end();
}
