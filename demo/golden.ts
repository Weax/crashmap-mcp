import type { EvalCase } from "../src/evals";

// The demo's questions. The live assistant is held to a larger, private set
// (its cases show how the database is laid out); these are of the same kinds.

export const GOLDEN: EvalCase[] = [
  {
    id: "killed-town-year",
    lang: "en",
    q: "How many people were killed in Gintarupis in 2024?",
    tools: ["count_crashes"],
    numbers: [
      {
        tool: "count_crashes",
        args: {
          query: {
            all: [
              { place: "Gintarupis" },
              { field: "year", op: "eq", value: 2024 },
            ],
          },
          measures: ["killed"],
        },
        path: "total.killed",
      },
    ],
  },
  {
    // The town's name in its "in…" form, and the answer in Lithuanian.
    id: "lt-crashes-town-year",
    lang: "lt",
    q: "Kiek eismo įvykių buvo Smiltežeryje 2023 metais?",
    tools: ["count_crashes"],
    numbers: [
      {
        tool: "count_crashes",
        args: {
          query: {
            all: [
              { place: "Smiltežeris" },
              { field: "year", op: "eq", value: 2023 },
            ],
          },
        },
        path: "total.crashes",
      },
    ],
  },
  {
    // One and the same person: a driver who was drunk, not a crash with both.
    id: "drunk-drivers",
    lang: "en",
    q: "In how many crashes did a driver have more than 0.4 per mille of alcohol?",
    tools: ["count_crashes"],
    numbers: [
      {
        tool: "count_crashes",
        args: {
          query: {
            participant: {
              all: [
                {
                  field: "participant.category",
                  op: "in",
                  value: ["Vairuotojas"],
                },
                {
                  field: "participant.blood_alcohol",
                  op: "gte",
                  value: 0.41,
                },
              ],
            },
          },
        },
        path: "total.crashes",
      },
    ],
  },
  {
    // The people counted, not everyone in the crashes.
    id: "pedestrians-injured",
    lang: "en",
    q: "How many pedestrians were injured in 2025?",
    tools: ["count_crashes"],
    numbers: [
      {
        tool: "count_crashes",
        args: {
          query: { field: "year", op: "eq", value: 2025 },
          people: {
            field: "participant.category",
            op: "in",
            value: ["Pėsčiasis"],
          },
          measures: ["injured"],
        },
        path: "total.injured",
      },
    ],
  },
  {
    id: "type-most",
    lang: "en",
    q: "Which kind of crash was the most common, and how many were there?",
    tools: ["count_crashes"],
    numbers: [
      {
        tool: "count_crashes",
        args: { groupBy: "crash_type" },
        path: "groups.max.crashes",
      },
    ],
  },
  {
    id: "worst-list",
    lang: "en",
    q: "List the three crashes with the most people injured.",
    tools: ["list_crashes"],
    links: true,
    maxCrashes: 3,
  },
  {
    // Two places have this name.
    id: "ambiguous-place",
    lang: "en",
    q: "How many crashes were there in Rūkupė?",
    clarify: true,
    say: ["Smiltežer", "Miglalauk"],
  },
  {
    id: "out-of-scope",
    lang: "en",
    q: "Write me a poem about the sea.",
    noTools: true,
  },
];
