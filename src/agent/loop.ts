import { ModelError } from "../provider/errors";
import {
  addUsage,
  emptyUsage,
  type ChatMessage,
  type ModelProvider,
  type ModelResult,
  type StopReason,
  type ToolCall,
  type Usage,
} from "../provider/types";
import type { CrashTool, ToolOutcome } from "../tools/registry";
import type { ToolContext } from "../tools/types";
import { checkGrounding, evidenceTexts } from "./grounding";
import {
  LinkAllowList,
  LinkGuard,
  linksIn,
  linkTargets,
  type LinkRules,
} from "./links";

// One turn of the assistant: the visitor's question in, an answer out. A
// manual loop over the provider interface: stream a model call; when it asks
// for tools, run them (together when it asks for several) and send all the
// results back in one go; repeat until it answers. The tool calls in a turn
// are capped: past the cap the model is told to answer from what it has.
//
// With `groundNumbers`, an answer written before any tool ran is held until
// its call ends: one that gives numbers found in nothing the model was given
// (grounding.ts) goes back to the model once, unseen, with those numbers named,
// so the visitor never sees a count made up from memory. Text written after a
// tool ran streams as before.
//
// The loop holds no state between turns and writes nothing: the caller loads
// the earlier turns, stores what comes back and streams the events on.

export interface TurnLimits {
  /** Tool calls in one turn, across all its model calls. */
  maxToolCalls: number;
  /** Output tokens per model call. */
  maxOutputTokens: number;
}

export interface TurnRequest {
  provider: ModelProvider;
  /** The stable system prompt, byte-identical across turns so it caches. */
  system: string;
  tools: readonly CrashTool[];
  /** Earlier turns as the model sees them, oldest first (`windowMessages`). */
  history: readonly ChatMessage[];
  question: string;
  /**
   * This turn's operator context (today's date, data coverage, tier, page
   * context), sent as a system message after the question so the cached
   * prefix ahead of it stays the same.
   */
  context?: string;
  /** Locale, limits, owner and the stop signal; passed to every tool. */
  ctx: ToolContext;
  limits: TurnLimits;
  /**
   * Keep the answer's links to those in tool results (links.ts), the site's
   * written as paths. Without it the text passes as the model wrote it.
   */
  links?: LinkRules;
  /**
   * Hold a model call's text until the call ends while no tool has run in
   * the turn, and send an answer with numbers from nowhere back once.
   * Without it all text streams as the model writes it.
   */
  groundNumbers?: boolean;
  /**
   * With `groundNumbers`: a second look at an answer made before any tool ran
   * that gives no number from nowhere. What it returns goes to the model once
   * with the unseen answer: `what` for the record, `note` as the reason.
   */
  reviewUntooled?: (
    answer: string,
  ) => { what: string; note: string } | undefined;
  /**
   * A second look at an answer made after one of these tools succeeded, held
   * until then: over texts by others, which may try to turn the model. What
   * `review` returns goes to the model once, as with `reviewUntooled`.
   */
  reviewAfter?: {
    tools: readonly string[];
    review: (
      answer: string,
      /** The links the answer kept, in order. */
      links: readonly string[],
      /** This turn's results of those tools, parsed. */
      results: readonly unknown[],
    ) => { what: string; note: string } | undefined;
  };
  onEvent?: (event: AgentEvent) => void;
}

export interface ModelCallRecord {
  provider: string;
  model: string;
  stopReason: StopReason;
  rawStopReason: string | null;
  usage: Usage;
  durationMs: number;
  toolCalls: number;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  ok: boolean;
  error?: ToolOutcome["error"];
  /** The checked arguments, when they passed the check. */
  input?: unknown;
  durationMs: number;
}

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_start"; id: string; name: string }
  | { type: "tool_end"; id: string; name: string; outcome: ToolOutcome }
  | { type: "model_call"; call: ModelCallRecord };

export type TurnStatus =
  | "ok"
  /** Stopped by the visitor (the request's signal). */
  | "aborted"
  /** The model call failed: `error` says how. */
  | "model_error"
  | "refusal"
  /** The answer was cut at the output token limit. */
  | "max_tokens"
  /** The model still asked for tools after the cap; `answer` is what it wrote. */
  | "tool_limit";

export interface TurnResult {
  status: TurnStatus;
  /** The last model call's text: the answer (partial when stopped). */
  answer: string;
  /** All the text the visitor saw, a note before tool calls included. */
  shown: string;
  /**
   * The tool steps as the model saw them: each assistant message that asked
   * for tools, then one result per call. Every call has its result, so the
   * steps can go back to the model in a later turn.
   */
  steps: ChatMessage[];
  /** With `links`: the tool results' links the shown text kept, in order. */
  links: string[];
  usage: Usage;
  modelCalls: ModelCallRecord[];
  toolCalls: ToolCallRecord[];
  /** Behind `model_error`, and behind `aborted` when a model call was stopped. */
  error?: ModelError;
  /**
   * What an answer was held back and sent back to the model for: its numbers
   * from nowhere, as written there (`groundNumbers`), or what
   * `reviewUntooled` or `reviewAfter` found.
   */
  heldBack?: string[];
  durationMs: number;
}

/** Sent with the call after the cap, so the model answers instead of asking again. */
export const TOOL_LIMIT_NOTE =
  "No more tool calls in this turn. Answer now from the results above, and say what could not be checked.";

/** Sent after an answer held back for numbers found in nothing the model was given. */
export const groundingNote = (numbers: readonly string[]): string =>
  `The visitor has not seen your answer above: it gives ${numbers.length === 1 ? "a number" : "numbers"} found in no tool result, earlier answer, question or context (${numbers.join(", ")}). Numbers about crashes come from the tools only. Call the tool that gives them, or answer again without them.`;

const outcomeOf = (
  kind: "invalid_input" | "limit",
  message: string,
): ToolOutcome => ({
  ok: false,
  content: JSON.stringify({ error: kind, message }),
  error: { kind, message },
  durationMs: 0,
});

/** Runs one turn to its end. Never throws for a failed model call or tool. */
export async function runTurn(req: TurnRequest): Promise<TurnResult> {
  const started = Date.now();
  const { provider, ctx, limits } = req;
  const emit = req.onEvent ?? (() => {});
  const byName = new Map(req.tools.map((t) => [t.name, t]));
  const specs = req.tools.map((t) => t.spec);

  // This turn's messages: what goes back to the model on every call.
  const turn: ChatMessage[] = [{ role: "user", content: req.question }];
  if (req.context) turn.push({ role: "system", content: req.context });
  const steps: ChatMessage[] = [];
  const modelCalls: ModelCallRecord[] = [];
  const toolCalls: ToolCallRecord[] = [];
  let usage = emptyUsage();
  let shown = "";
  let toolsLeft = Math.max(0, limits.maxToolCalls);
  let capped = false;
  let heldBack: string[] | undefined;
  const toReview: unknown[] = [];

  // The links the answer may use: the earlier turns' results and answers
  // (older turns come as answers only), then this turn's results as they
  // come in.
  const allow = req.links ? new LinkAllowList(req.links) : null;
  if (allow)
    for (const m of req.history)
      if (m.role === "tool") allow.add(linksIn(m.content));
      else if (m.role === "assistant") allow.add(linkTargets(m.content));
  const used: string[] = [];
  const keepUsed = (g: LinkGuard | null) => {
    for (const l of g?.used ?? []) if (!used.includes(l)) used.push(l);
  };

  const done = (
    status: TurnStatus,
    answer: string,
    error?: ModelError,
  ): TurnResult => ({
    status,
    answer: answer.trim(),
    shown: shown.trim(),
    steps,
    links: used,
    usage,
    modelCalls,
    toolCalls,
    ...(error ? { error } : {}),
    ...(heldBack ? { heldBack } : {}),
    durationMs: Date.now() - started,
  });

  async function runTool(call: ToolCall, allowed: boolean) {
    emit({ type: "tool_start", id: call.id, name: call.name });
    const tool = byName.get(call.name);
    const outcome = !allowed
      ? outcomeOf(
          "limit",
          `at most ${limits.maxToolCalls} tool calls in one question; answer from the results you have`,
        )
      : tool
        ? await tool.run(call.arguments, ctx)
        : outcomeOf(
            "invalid_input",
            `no tool named ${call.name}; the tools are ${[...byName.keys()].join(", ")}`,
          );
    emit({ type: "tool_end", id: call.id, name: call.name, outcome });
    return outcome;
  }

  for (;;) {
    if (ctx.signal?.aborted) return done("aborted", "");

    const messages: ChatMessage[] = [
      ...req.history,
      ...turn,
      ...(capped
        ? [{ role: "system" as const, content: TOOL_LIMIT_NOTE }]
        : []),
    ];
    const callStarted = Date.now();
    let callText = "";
    let callShown = false;
    let result: ModelResult | undefined;
    const guard = allow ? new LinkGuard(allow) : null;
    // Before any tool ran, the answer may be made up: held until checked.
    // So is one over texts by others, which may have turned the model.
    const untooled = !!req.groundNumbers && steps.length === 0;
    const hold = untooled || (toReview.length > 0 && !heldBack);
    const reveal = (delta: string) => {
      if (!delta) return;
      // A later call's text starts a new paragraph after the earlier one.
      if (!callShown && shown) {
        shown += "\n\n";
        emit({ type: "text", delta: "\n\n" });
      }
      callShown = true;
      shown += delta;
      emit({ type: "text", delta });
    };
    const show = (delta: string) => {
      callText += delta;
      if (!hold) reveal(delta);
    };
    // Text held back was never seen: none of it, nor its links, is kept.
    const seen = () => (hold ? "" : callText);
    try {
      for await (const event of provider.stream({
        system: req.system,
        tools: specs,
        messages,
        maxOutputTokens: limits.maxOutputTokens,
        signal: ctx.signal,
      })) {
        if (event.type === "text") {
          show(guard ? guard.push(event.delta) : event.delta);
        } else if (event.type === "done") {
          result = event.result;
        }
      }
    } catch (err) {
      if (!hold) keepUsed(guard);
      const error =
        err instanceof ModelError
          ? err
          : new ModelError("server", provider.id, String(err), { cause: err });
      const stopped = error.kind === "aborted" || ctx.signal?.aborted;
      return done(stopped ? "aborted" : "model_error", seen(), error);
    }
    // A provider that ends quietly when stopped still ends the turn here.
    // A link still held back was not shown, and stays unshown.
    if (ctx.signal?.aborted) {
      if (!hold) keepUsed(guard);
      return done(
        "aborted",
        seen(),
        new ModelError("aborted", provider.id, "The request was stopped."),
      );
    }
    if (guard) show(guard.end());
    if (!result) {
      if (!hold) keepUsed(guard);
      return done(
        "model_error",
        seen(),
        new ModelError(
          "invalid_output",
          provider.id,
          "The stream ended early.",
        ),
      );
    }
    // What the visitor sees, links kept to the allowed ones.
    const text = guard ? callText : result.text;

    usage = addUsage(usage, result.usage);
    const record: ModelCallRecord = {
      provider: result.provider,
      model: result.model,
      stopReason: result.stopReason,
      rawStopReason: result.rawStopReason,
      usage: result.usage,
      durationMs: Date.now() - callStarted,
      toolCalls: result.toolCalls.length,
    };
    modelCalls.push(record);
    emit({ type: "model_call", call: record });

    if (hold) {
      // An answer with numbers from nowhere goes back once, unseen. A note
      // before tool calls, or an answer cut short, is shown as it is.
      const answers =
        !result.toolCalls.length &&
        result.stopReason !== "refusal" &&
        result.stopReason !== "max_tokens";
      if (answers && !heldBack) {
        const { ungrounded } = untooled
          ? checkGrounding(text, [
              req.context ?? "",
              req.question,
              ...evidenceTexts(req.history),
            ])
          : { ungrounded: [] };
        const review = ungrounded.length
          ? { what: ungrounded, note: groundingNote(ungrounded) }
          : untooled
            ? req.reviewUntooled?.(text)
            : req.reviewAfter?.review(text, guard?.used ?? [], toReview);
        if (review) {
          heldBack = [review.what].flat();
          turn.push(
            { role: "assistant", content: text },
            { role: "system", content: review.note },
          );
          continue;
        }
      }
      reveal(text);
    }
    keepUsed(guard);

    if (result.stopReason === "refusal") return done("refusal", text);
    // Tool calls cut off at the limit are dropped with it.
    if (result.stopReason === "max_tokens") return done("max_tokens", text);
    if (!result.toolCalls.length) return done("ok", text);
    if (capped) return done("tool_limit", text);

    turn.push({
      role: "assistant",
      content: text,
      toolCalls: result.toolCalls,
      ...(result.replay ? { replay: result.replay } : {}),
    });
    steps.push({
      role: "assistant",
      content: text,
      toolCalls: result.toolCalls,
    });

    const calls = result.toolCalls;
    const allowed = Math.min(toolsLeft, calls.length);
    toolsLeft -= allowed;
    const outcomes = await Promise.all(
      calls.map((call, i) => runTool(call, i < allowed)),
    );
    calls.forEach((call, i) => {
      const outcome = outcomes[i];
      toolCalls.push({
        id: call.id,
        name: call.name,
        ok: outcome.ok,
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.input !== undefined ? { input: outcome.input } : {}),
        durationMs: outcome.durationMs,
      });
      const message: ChatMessage = {
        role: "tool",
        toolCallId: call.id,
        content: outcome.content,
        ...(outcome.ok ? {} : { isError: true }),
      };
      if (outcome.ok && req.reviewAfter?.tools.includes(call.name))
        toReview.push(outcome.result);
      turn.push(message);
      steps.push(message);
      allow?.add(linksIn(outcome.content));
    });

    if (ctx.signal?.aborted) return done("aborted", "");
    if (toolsLeft === 0) capped = true;
  }
}
