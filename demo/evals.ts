import { runTurn } from "../src/agent";
import { scoreTurn, summarize, toolTruth } from "../src/evals";
import { modelFromEnv, tools, turnRequest } from "./assistant";
import { GOLDEN } from "./golden";

// `npm run evals`: the demo's questions, each asked of your model once and
// scored by rules. Exits with an error when an answer fails.

const provider = modelFromEnv();
console.log(`${GOLDEN.length} questions to ${provider.model}\n`);

const records: { pass: boolean; costUsd: number; ms: number }[] = [];
for (const c of GOLDEN) {
  const truths = await Promise.all(
    (c.numbers ?? []).map((t) => toolTruth(tools, t, { locale: c.lang })),
  );
  const request = turnRequest(provider, c.q, c.lang);
  const turn = await runTurn(request);
  const failed = scoreTurn(
    c,
    { ...turn, answer: turn.shown, context: request.context },
    truths,
  ).filter((x) => !x.ok);
  // What a call costs is your provider's to say: 0 here, dollars in the app.
  records.push({ pass: !failed.length, costUsd: 0, ms: turn.durationMs });

  console.log(
    `${failed.length ? "✗" : "✓"} ${c.id}  ${(turn.durationMs / 1000).toFixed(1)} s`,
  );
  if (failed.length) {
    for (const f of failed) console.log(`    ${f.name}: ${f.detail ?? "no"}`);
    console.log(`    ${turn.error?.message ?? turn.shown}`);
  }
}

const s = summarize(records);
console.log(
  `\n${s.passed}/${s.cases} passed, half of them within ${(s.msP50 / 1000).toFixed(1)} s`,
);
process.exitCode = s.passed === s.cases ? 0 : 1;
