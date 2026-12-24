import type { TurnRequest } from "../src/agent";
import {
  anthropicProvider,
  openAICompatibleProvider,
  type ModelProvider,
} from "../src/provider";
import { crashTools } from "../src/tools";
import { FIRST_DAY, LAST_DAY } from "./crashes";
import { demoData } from "./data";

// The chat's agent loop on the invented crashes, with a model of your own.
// The prompt is the demo's: short, and enough for the questions here.

const SYSTEM = `You answer questions about road crashes in five invented towns: Gintarupis, Smiltežeris, Miglalaukis and two called Rūkupė.

- Every number comes from a tool result of this conversation. Never give one from memory or an estimate.
- Quote the totals as totalWords gives them, and say what was counted: the place and the period.
- When a place fits several, ask which one is meant and name the candidates.
- When the question isn't about these crashes, say what you can answer instead, without calling a tool.
- Answer in the language of the question, in a few sentences. The data is a demonstration: say so once.`;

const stop = (message: string): never => {
  console.error(message);
  process.exit(1);
};

/** Your model: Claude with an API key, or any Chat Completions server. */
export function modelFromEnv(): ModelProvider {
  const { ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENAI_BASE_URL, MODEL } =
    process.env;
  if (OPENAI_BASE_URL)
    return openAICompatibleProvider({
      id: "openai-compatible",
      baseURL: OPENAI_BASE_URL,
      model: MODEL || stop("OPENAI_BASE_URL needs MODEL, the model's name."),
      apiKey: OPENAI_API_KEY || "none",
    });
  return anthropicProvider({
    model: MODEL || "claude-haiku-5-5",
    apiKey:
      ANTHROPIC_API_KEY ||
      stop(
        "Set ANTHROPIC_API_KEY, or OPENAI_BASE_URL and MODEL for another server (Ollama: http://localhost:11434/v1).",
      ),
    effort: "low",
  });
}

export const tools = crashTools(demoData);

export function turnRequest(
  provider: ModelProvider,
  question: string,
  locale: "lt" | "en" = "en",
): TurnRequest {
  return {
    provider,
    system: SYSTEM,
    tools,
    history: [],
    question,
    context: `The data covers ${FIRST_DAY} to ${LAST_DAY}.`,
    ctx: { locale },
    limits: { maxToolCalls: 6, maxOutputTokens: 2000 },
    links: { siteHosts: [] },
    groundNumbers: true,
  };
}
