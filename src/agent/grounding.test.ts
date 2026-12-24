import { describe, expect, it } from "vitest";
import { checkGrounding, numbersIn } from "./grounding";

describe("numbersIn", () => {
  it("reads numbers written the Lithuanian or the English way", () => {
    expect(numbersIn("Žuvo 1 995 žmonės, 4,5 % daugiau")).toEqual([
      "1995",
      "4.5",
    ]);
    expect(numbersIn("1,995 people, 4.5% more")).toEqual(["1995", "4.5"]);
    expect(numbersIn("2024 m. 148 įvykiai")).toEqual(["2024", "148"]);
    expect(numbersIn("2025-12-30 18:50, Ukmergės g. 315B")).toEqual([
      "2025",
      "12",
      "30",
      "18",
      "50",
      "315",
    ]);
    // A no-break space groups thousands too.
    expect(numbersIn("12\u00a0345")).toEqual(["12345"]);
  });
});

describe("checkGrounding", () => {
  const result = JSON.stringify({
    selection: "2024 m.; Kauno m. sav.",
    period: { from: "2024-01-01", to: "2024-12-31" },
    total: { killed: 5, crashes: 1995 },
    previous: { total: { killed: 4 }, change: { killed: "25 % daugiau" } },
    groups: [{ key: "a", share: 0.375 }],
    links: { list: "/list?dateFrom=2024-01-01&municipality=Kauno+m.+sav." },
  });

  it("finds every number of a faithful answer in the results", () => {
    const answer =
      "2024 m. Kaune žuvo 5 žmonės, 25 % daugiau nei 2023 m. (4). Iš viso 1 995 įvykiai; 37,5 % jų – susidūrimai. Žr. [sąraše](/list?dateFrom=2024-01-01&x=777).";
    expect(checkGrounding(answer, [result, "O 2023 metais?"])).toEqual({
      numbers: 7,
      ungrounded: [],
    });
  });

  it("names the numbers found nowhere", () => {
    const answer = "Kaune žuvo 6 žmonės, 30 % daugiau, iš 1,995 įvykių.";
    expect(checkGrounding(answer, [result])).toEqual({
      numbers: 3,
      ungrounded: ["6", "30"],
    });
  });

  it("ignores the numbers in links and bare URLs", () => {
    const answer =
      "Žr. [žemėlapyje](/?cq=A1b2C3d4E5f6G7h8&y=999) ir https://ivykiuzemelapis.lt/crash/07-25-9651286/x";
    expect(checkGrounding(answer, [])).toEqual({ numbers: 0, ungrounded: [] });
  });

  it("takes numbers from the question and the turn's context", () => {
    const answer = "3 naujausi įvykiai; duomenys iki 2025-12-31.";
    expect(
      checkGrounding(answer, [
        "Parodyk 3 naujausias avarijas",
        "The crash registry covers 2013-01-01 to 2025-12-31.",
      ]).ungrounded,
    ).toEqual([]);
  });

  it("leaves the answer's clock times out, its counts in", () => {
    const answer =
      "12:00–12:59 (ir 7:05, 23:59:59) įvyko 3 295 įvykiai, 2025-12-31 – paskutinis.";
    expect(checkGrounding(answer, ["Kiek 12–1 val. dienos?"])).toEqual({
      numbers: 4,
      ungrounded: ["3 295", "2025", "31"],
    });
  });
});
