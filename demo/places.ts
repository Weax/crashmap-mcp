import { foldText } from "../src/query";
import type { PlaceCandidate, PlaceKind, PlaceLookup } from "../src/tools";
import { TOWNS, type DemoCrash } from "./crashes";

// Places by name. A Lithuanian name changes its ending with its role in the
// sentence (Gintarupis, Gintarupyje "in…", Gintarupio "of…"), so a name is
// compared by its stem. The live site does much more than this; what matters
// here is the contract: one clear place, or the candidates and a question.

interface Place extends PlaceCandidate {
  stem: string;
  holds: (c: DemoCrash) => boolean;
}

const place = (
  kind: PlaceKind,
  name: string,
  municipality: string | null,
  holds: Place["holds"],
): Place => ({
  placeId: [kind, name, municipality].filter(Boolean).join(":"),
  kind,
  name,
  municipality,
  exact: true,
  stem: foldText(name.split(" ")[0]).replace(/[aeiouy]+s?$/, ""),
  holds,
});

const PLACES: Place[] = [
  ...[...new Set(TOWNS.map((t) => t.municipality))].map((m) =>
    place("municipality", m, null, (c) => c.municipality === m),
  ),
  ...TOWNS.flatMap((t) => [
    place(
      "town",
      t.name,
      t.municipality,
      (c) => c.town === t.name && c.municipality === t.municipality,
    ),
    ...t.streets.map((s) =>
      place(
        "street",
        `${s}, ${t.name}`,
        t.municipality,
        (c) =>
          c.street === s &&
          c.town === t.name &&
          c.municipality === t.municipality,
      ),
    ),
  ]),
];

/** "Gintarupio rajone", "… sav.", "… municipality": the area, not the town. */
const AREA = /\b(raj\w*|r|m|sav\w*|municipality|district)\b/;
const STREET = /\b(g|gatv\w*|al|alej\w*|street|st)\b/;

export function lookUp(query: string): PlaceLookup {
  const byId = PLACES.filter((p) => p.placeId === query);
  const typed = foldText(query);
  const words = typed.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const named = PLACES.filter((p) => words.some((w) => w.startsWith(p.stem)));
  const kind: PlaceKind = STREET.test(typed)
    ? "street"
    : AREA.test(typed)
      ? "municipality"
      : "town";
  const ofKind = named.filter((p) => p.kind === kind);
  // "Švyturio g. Smiltežeryje": the street in the town that is named too.
  const inTown = ofKind.filter(
    (p) =>
      p.kind === "street" &&
      words.some((w) =>
        w.startsWith(
          foldText(p.name.split(", ")[1]).replace(/[aeiouy]+s?$/, ""),
        ),
      ),
  );
  const found = [byId, inTown, ofKind, named].find((x) => x.length) ?? [];
  return {
    query,
    candidates: found.slice(0, 5).map((p) => ({
      placeId: p.placeId,
      kind: p.kind,
      name: p.name,
      municipality: p.municipality,
      exact: p.exact,
    })),
    ambiguous: found.length > 1,
  };
}

export const placeById = (id: string): Place | undefined =>
  PLACES.find((p) => p.placeId === id);
