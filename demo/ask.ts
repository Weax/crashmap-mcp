import { runTurn } from "../src/agent";
import { modelFromEnv, turnRequest } from "./assistant";

// `npm run ask -- "How many people were killed in Gintarupis in 2024?"`: one
// turn of the agent loop, its tool calls shown as they happen.

const question = process.argv.slice(2).join(" ").trim();
if (!question) {
  console.error('Usage: npm run ask -- "your question"');
  process.exit(1);
}

const turn = await runTurn({
  ...turnRequest(modelFromEnv(), question),
  onEvent: (e) => {
    if (e.type === "text") process.stdout.write(e.delta);
    if (e.type === "tool_end")
      console.error(
        `[${e.name} ${e.outcome.ok ? "ok" : e.outcome.error?.message} ${JSON.stringify(e.outcome.input ?? {})}]`,
      );
  },
});

console.log();
if (turn.heldBack)
  console.error(`[held back once for: ${turn.heldBack.join(", ")}]`);
if (turn.status !== "ok") {
  console.error(`[${turn.status}] ${turn.error?.message ?? ""}`);
  process.exitCode = 1;
}
