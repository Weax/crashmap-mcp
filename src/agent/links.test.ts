import { describe, expect, it } from "vitest";
import {
  guardLinks,
  LinkAllowList,
  LinkGuard,
  linksIn,
  linkTargets,
} from "./links";

const rules = { siteHosts: ["ivykiuzemelapis.lt", "www.ivykiuzemelapis.lt"] };
const MAP =
  "/?dateFrom=2024-01-01&dateTo=2024-12-31&municipality=Kauno+m.+sav.";
const LIST =
  "/list?dateFrom=2024-01-01&dateTo=2024-12-31&municipality=Kauno+m.+sav.";
const CRASH = "/crash/07-25-9650432/skoda-octavia-partrenke-pesciaja";
const allow = () => new LinkAllowList(rules, [MAP, LIST, CRASH]);

/** The text streamed a few characters at a time, as a model sends it. */
function streamed(text: string, list = allow(), size = 3): string {
  const g = new LinkGuard(list);
  let out = "";
  for (let i = 0; i < text.length; i += size)
    out += g.push(text.slice(i, i + size));
  return out + g.end();
}

describe("linksIn", () => {
  it("finds the paths and URLs in a tool result", () => {
    const content = JSON.stringify({
      selection: "2024 m.; Kauno m. sav.",
      links: { map: MAP, list: LIST },
      crashes: [
        { code: "07-25-9650432", url: CRASH, place: "Savanorių pr. 226" },
      ],
      notes: ["a/b is not a path"],
      source: "https://www.lrv.lt/naujiena/1",
    });
    expect(linksIn(content)).toEqual([
      MAP,
      LIST,
      CRASH,
      "https://www.lrv.lt/naujiena/1",
    ]);
    expect(linksIn("not json")).toEqual([]);
  });
});

describe("linkTargets", () => {
  it("finds the targets of an answer's links", () => {
    expect(
      linkTargets(
        `Žr. [sąrašą](${LIST}) ir [įvykį](${CRASH}); [5] ir [ne](mailto:a@example.lt).`,
      ),
    ).toEqual([LIST, CRASH]);
  });
});

describe("guardLinks", () => {
  it("keeps a result's link and strips the site's domain from it", () => {
    // As Qwen wrote it, live through the dev server.
    const text = `Kaune žuvo 5 žmonės. [žemėlapyje](https://ivykiuzemelapis.lt${MAP}) arba [sąraše](https://ivykiuzemelapis.lt${LIST}).`;
    expect(guardLinks(text, allow())).toBe(
      `Kaune žuvo 5 žmonės. [žemėlapyje](${MAP}) arba [sąraše](${LIST}).`,
    );
  });

  it("takes a made-up path with the result's query as that kind of link", () => {
    expect(guardLinks(`[map](/map/${MAP.slice(1)})`, allow())).toBe(
      `[map](${MAP})`,
    );
    expect(guardLinks(`[list](/sarasas/list${MAP.slice(1)})`, allow())).toBe(
      `[list](${LIST})`,
    );
    // The query encoded another way is the same query.
    expect(
      guardLinks(
        "[m](https://www.ivykiuzemelapis.lt/?municipality=Kauno%20m.%20sav.&dateTo=2024-12-31&dateFrom=2024-01-01)",
        allow(),
      ),
    ).toBe(`[m](${MAP})`);
  });

  it("unlinks a link no result has, keeping its words", () => {
    expect(
      guardLinks(
        "Žr. [2023 m. duomenis](/?dateFrom=2023-01-01&dateTo=2023-12-31) ir [VPK](https://policija.lrv.lt/x).",
        allow(),
      ),
    ).toBe("Žr. 2023 m. duomenis ir VPK.");
    expect(guardLinks("[x](javascript:alert(1))", allow())).toBe("x)");
  });

  it("links the site's own sections though no result has them", () => {
    const pages = { "/plans": "/en/plans", "/en/plans": "/en/plans" };
    const list = new LinkAllowList({ ...rules, pages }, [MAP]);
    expect(guardLinks("See [Plans](/plans).", list)).toBe(
      "See [Plans](/en/plans).",
    );
    expect(guardLinks("See [Plans](/plans?buy=1).", list)).toBe("See Plans.");
    expect(guardLinks("See [Admin](/admin).", list)).toBe("See Admin.");
  });

  it("links a bare URL from the results and drops any other", () => {
    expect(
      guardLinks(
        `Sąrašas: https://ivykiuzemelapis.lt${CRASH}. Ir https://example.com/a b`,
        allow(),
      ),
    ).toBe(`Sąrašas: [https://ivykiuzemelapis.lt${CRASH}](${CRASH}). Ir  b`);
  });

  it("leaves brackets that are no link alone", () => {
    const text = "Žuvo [5] žmonės [pagal policiją]. Daugiau nėra.";
    expect(guardLinks(text, allow())).toBe(text);
    expect(streamed(text)).toBe(text);
  });

  it("gives the same text streamed in any pieces as in one pass", () => {
    const text = `2024 m. Kaune žuvo 5 žmonės. [žemėlapyje](https://ivykiuzemelapis.lt/map/${MAP.slice(1)}) ar [įvykis](${CRASH}), https://ivykiuzemelapis.lt${LIST} ir [x](/nope). Pabaiga h`;
    const whole = guardLinks(text, allow());
    for (const size of [1, 2, 3, 7, 50])
      expect(streamed(text, allow(), size)).toBe(whole);
    expect(whole).toBe(
      `2024 m. Kaune žuvo 5 žmonės. [žemėlapyje](${MAP}) ar [įvykis](${CRASH}), [https://ivykiuzemelapis.lt${LIST}](${LIST}) ir x. Pabaiga h`,
    );
  });

  it("holds a link back until it is whole, and lets other text through", () => {
    const g = new LinkGuard(allow());
    expect(g.push("Kaune žuvo 5. [žemė")).toBe("Kaune žuvo 5. ");
    expect(g.push("lapyje](https://ivykiuzem")).toBe("");
    expect(g.push(`elapis.lt${MAP}) ir ht`)).toBe(`[žemėlapyje](${MAP}) ir `);
    expect(g.push("ai.")).toBe("htai.");
    expect(g.end()).toBe("");
    expect(g.used).toEqual([MAP]);
  });

  it("gives a link cut off at the end its words only", () => {
    const g = new LinkGuard(allow());
    expect(g.push("Žr. [sąraše](https://ivykiuzemelapis.lt/li")).toBe("Žr. ");
    expect(g.end()).toBe("sąraše");
  });

  it("lets a long run after a lone bracket through", () => {
    const text = `[${"a".repeat(1200)} b`;
    expect(streamed(text, allow(), 100)).toBe(text);
  });
});
