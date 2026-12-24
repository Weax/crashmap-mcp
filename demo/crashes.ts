// The demo's crashes: invented ones, in towns that don't exist, by drivers of
// cars nobody makes. A fixed seed draws them, so everyone who runs the demo
// gets the same data and the same answers. Nothing here comes from the real
// register: its records hold people's injuries and ages.

export interface DemoParticipant {
  category: string;
  age: number;
  /** One of INJURIES. */
  injury: string;
  /** Per mille; null when not tested. */
  bloodAlcohol: number | null;
  violations: string[];
  /** Index in the crash's vehicles; null for someone on foot. */
  vehicle: number | null;
}

export interface DemoVehicle {
  category: string;
  make: string;
}

export interface DemoCrash {
  code: string;
  /** Local wall clock, "2024-05-17 08:40". */
  time: string;
  municipality: string;
  town: string;
  street: string;
  type: string;
  light: string;
  weather: string;
  speedLimit: number;
  participants: DemoParticipant[];
  vehicles: DemoVehicle[];
}

export const FIRST_DAY = "2022-01-01";
export const LAST_DAY = "2025-12-31";
export const YEARS = [2022, 2023, 2024, 2025];

/** The registry's language is Lithuanian; each value has its English sense. */
export type Words = Record<string, string>;

export const TYPES: Words = {
  Susidūrimas: "collision",
  "Užvažiavimas ant pėsčiojo": "pedestrian hit",
  "Užvažiavimas ant dviratininko": "cyclist hit",
  "Užvažiavimas ant kliūties": "obstacle hit",
  Apsivertimas: "vehicle overturned",
};
export const LIGHTS: Words = {
  Diena: "daylight",
  "Tamsus paros metas": "dark",
};
export const WEATHERS: Words = {
  Giedra: "clear",
  Debesuota: "cloudy",
  Lietus: "rain",
  Sniegas: "snow",
};
export const CATEGORIES: Words = {
  Vairuotojas: "driver",
  Keleivis: "passenger",
  Pėsčiasis: "pedestrian",
  Dviratininkas: "cyclist",
};
export const INJURIES: Words = {
  Žuvo: "killed",
  "Sunkiai sužeistas": "seriously injured",
  "Lengvai sužeistas": "slightly injured",
  Nenukentėjo: "unhurt",
};
export const VIOLATIONS: Words = {
  "Viršytas greitis": "speeding",
  "Nepraleido pėsčiojo": "did not yield to a pedestrian",
  "Nesilaikė atstumo": "followed too closely",
  "Važiavo per raudoną": "ran a red light",
};
export const VEHICLES: Words = {
  Lengvasis: "passenger car",
  Krovininis: "truck",
  Motociklas: "motorcycle",
  Dviratis: "bicycle",
};
/** Invented too: a real make's name beside an invented count would mislead. */
export const MAKES = ["Audrius", "Kometa", "Vėjas", "Lakštė", "Zefyras"];

export interface DemoTown {
  name: string;
  municipality: string;
  streets: string[];
  /** How often a crash happens here, against the other towns. */
  weight: number;
}

/** Two towns share a name and two a street's: names a question must settle. */
export const TOWNS: DemoTown[] = [
  {
    name: "Gintarupis",
    municipality: "Gintarupio m. sav.",
    streets: ["Švyturio g.", "Malūno g.", "Uosto al."],
    weight: 6,
  },
  {
    name: "Smiltežeris",
    municipality: "Smiltežerio r. sav.",
    streets: ["Švyturio g.", "Pušyno g."],
    weight: 3,
  },
  {
    name: "Rūkupė",
    municipality: "Smiltežerio r. sav.",
    streets: ["Tilto g."],
    weight: 1,
  },
  {
    name: "Miglalaukis",
    municipality: "Miglalaukio r. sav.",
    streets: ["Stoties g.", "Dvaro g."],
    weight: 2,
  },
  {
    name: "Rūkupė",
    municipality: "Miglalaukio r. sav.",
    streets: ["Ežero g."],
    weight: 1,
  },
];

const CRASHES_A_YEAR = 75;

/** Mulberry32: small, and the same everywhere. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function draw(): DemoCrash[] {
  const next = random(2026);
  const chance = (p: number) => next() < p;
  const int = (from: number, to: number) =>
    from + Math.floor(next() * (to - from + 1));
  const weighted = <T>(items: readonly (readonly [T, number])[]): T => {
    let left = next() * items.reduce((s, [, w]) => s + w, 0);
    for (const [item, w] of items) if ((left -= w) < 0) return item;
    return items[items.length - 1][0];
  };
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)];
  const two = (n: number) => String(n).padStart(2, "0");

  const vehicle = (category?: string): DemoVehicle => ({
    category:
      category ??
      weighted([
        ["Lengvasis", 12],
        ["Krovininis", 2],
        ["Motociklas", 1],
      ]),
    make: pick(MAKES),
  });
  const injury = (hurt: number) =>
    !chance(hurt)
      ? "Nenukentėjo"
      : weighted([
          ["Lengvai sužeistas", 14],
          ["Sunkiai sužeistas", 5],
          ["Žuvo", 1],
        ]);
  const person = (
    category: string,
    on: number | null,
    hurt: number,
    violations: string[] = [],
  ): DemoParticipant => ({
    category,
    age: category === "Vairuotojas" ? int(18, 82) : int(6, 88),
    injury: injury(hurt),
    bloodAlcohol:
      category !== "Vairuotojas" ? null : chance(0.07) ? int(45, 260) / 100 : 0,
    violations,
    vehicle: on,
  });

  const all: Omit<DemoCrash, "code">[] = [];
  for (const year of YEARS)
    for (let i = 0; i < CRASHES_A_YEAR; i++) {
      const month = int(1, 12);
      const day = int(1, new Date(Date.UTC(year, month, 0)).getUTCDate());
      const hour = weighted(
        Array.from({ length: 24 }, (_, h) => [
          h,
          h < 6 ? 1 : h === 8 || (h >= 16 && h <= 18) ? 7 : 4,
        ]),
      );
      const winter = month <= 2 || month === 12;
      const dark = winter ? hour < 8 || hour >= 16 : hour < 5 || hour >= 21;
      const town = weighted(TOWNS.map((t) => [t, t.weight]));
      const type = weighted([
        ["Susidūrimas", 9],
        ["Užvažiavimas ant pėsčiojo", dark ? 6 : 4],
        ["Užvažiavimas ant dviratininko", winter ? 0 : 3],
        ["Užvažiavimas ant kliūties", 2],
        ["Apsivertimas", 2],
      ]);

      const vehicles = [vehicle()];
      const fault = chance(0.35) ? ["Viršytas greitis"] : [];
      const participants: DemoParticipant[] = [];
      if (type === "Susidūrimas") {
        vehicles.push(vehicle());
        participants.push(
          person("Vairuotojas", 0, 0.35, [
            ...fault,
            pick(["Nesilaikė atstumo", "Važiavo per raudoną"]),
          ]),
          person("Vairuotojas", 1, 0.45),
        );
      } else if (type === "Užvažiavimas ant pėsčiojo")
        participants.push(
          person("Vairuotojas", 0, 0.02, [...fault, "Nepraleido pėsčiojo"]),
          person("Pėsčiasis", null, 0.97),
        );
      else if (type === "Užvažiavimas ant dviratininko") {
        vehicles.push(vehicle("Dviratis"));
        participants.push(
          person("Vairuotojas", 0, 0.02, fault),
          person("Dviratininkas", 1, 0.95),
        );
      } else participants.push(person("Vairuotojas", 0, 0.75, fault));
      if (chance(0.3)) participants.push(person("Keleivis", 0, 0.5));

      all.push({
        time: `${year}-${two(month)}-${two(day)} ${two(hour)}:${two(int(0, 11) * 5)}`,
        municipality: town.municipality,
        town: town.name,
        street: pick(town.streets),
        type,
        light: dark ? "Tamsus paros metas" : "Diena",
        weather: weighted([
          ["Giedra", 6],
          ["Debesuota", 5],
          ["Lietus", 3],
          ["Sniegas", winter ? 4 : 0],
        ]),
        speedLimit: weighted([
          [30, 1],
          [50, 8],
          [70, 2],
          [90, 2],
        ]),
        participants,
        vehicles,
      });
    }

  return all
    .sort((a, b) => a.time.localeCompare(b.time))
    .map((c, i) => ({
      // 99 is no county's number: a demo code can't be mistaken for a real one.
      code: `99-${c.time.slice(2, 4)}-${String(i + 1).padStart(7, "0")}`,
      ...c,
    }));
}

export const CRASHES: readonly DemoCrash[] = draw();

export const isKilled = (p: DemoParticipant) => p.injury === "Žuvo";
export const isSerious = (p: DemoParticipant) =>
  p.injury === "Sunkiai sužeistas";
export const isInjured = (p: DemoParticipant) =>
  isSerious(p) || p.injury === "Lengvai sužeistas";
export const isInjuryCrash = (c: DemoCrash) =>
  c.participants.some((p) => isKilled(p) || isInjured(p));
