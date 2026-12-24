# crashmap-mcp

[![CI](https://github.com/Weax/crashmap-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Weax/crashmap-mcp/actions/workflows/ci.yml)

The MCP server and AI assistant core of [ivykiuzemelapis.lt](https://ivykiuzemelapis.lt), a map of the road crashes in Lithuania's police register since 2013.

People ask about the crashes in plain Lithuanian or English, either in the chat on the site or from their own AI app over [MCP](https://modelcontextprotocol.io):

> How many pedestrians were killed in Kaunas in 2024, and how does that compare with 2023?

A model turns the question into tool calls, the server checks them and counts, and the answer carries the server's numbers. The code here is taken from that production app. It has the tools, the query language, the agent loop, the model adapters, the grounding check, the MCP request handling and the eval scoring. You can run all of it on invented data.

## Try it

You need Node.js 22 or later.

```sh
git clone https://github.com/Weax/crashmap-mcp.git
cd crashmap-mcp
npm install
npm run demo
```

This starts the MCP server on 300 invented crashes in towns that don't exist. It needs no key and no account. Connect Claude Code from another terminal:

```sh
claude mcp add --transport http crash-demo http://127.0.0.1:8787/mcp
```

Then ask it, for example:

- Using crash-demo: how many people were killed in Gintarupis in 2024?
- Using crash-demo: how did each crash type change from 2023 to 2025?
- Using crash-demo: how many crashes were there in Rūkupė? (Two towns have that name, so it should ask which one.)

To run the chat's agent loop, bring a model: set `ANTHROPIC_API_KEY`, or `OPENAI_BASE_URL` and `MODEL` for any server that speaks Chat Completions, such as a local Ollama.

```sh
npm run ask -- "How many cyclists were injured in 2025?"
npm run evals
```

## Connect to the real data

The live server is at `https://ivykiuzemelapis.lt/api/mcp`. It needs a free account, which gives 50 tool calls a day. The [guide](https://ivykiuzemelapis.lt/mcp) has the steps for Claude, ChatGPT, Claude Code, VS Code and others. The [terms of use](https://ivykiuzemelapis.lt/data-use) cover the data, which is not part of this repository.

## How it works

```mermaid
flowchart LR
  chat[Chat on the site] --> loop[agent loop]
  loop <--> model[model adapter]
  loop --> tools
  app[Your AI app] --> mcp[MCP handler] --> tools
  tools["tools: schemas, checks"] --> data[CrashData]
  data --> demo[("demo: invented crashes")]
  data -.-> live[("live: private")]
```

| Folder          | What it does                                                                                    |
| --------------- | ----------------------------------------------------------------------------------------------- |
| `src/tools/`    | The tools' names, descriptions, inputs and checks, and `CrashData`, the interface to the data   |
| `src/query/`    | The query tree: its shape, its check against a field catalog, and the repair of common mistakes |
| `src/mcp/`      | One HTTP request in, one answer out, in both protocol versions apps use today                   |
| `src/agent/`    | The loop: stream the model, run its tools, cap the calls, check the numbers and links           |
| `src/provider/` | Claude, any Chat Completions server, a fallback between two, and a scripted mock for tests      |
| `src/evals/`    | How an answer is scored                                                                         |
| `demo/`         | Invented crashes, an in-memory `CrashData`, the server, the questions                           |

### One query language, not many parameters

The model writes a small tree. This one finds crashes in Kaunas where one and the same person was a driver and had been drinking:

```json
{
  "all": [
    { "place": "Kaune" },
    {
      "participant": {
        "all": [
          {
            "field": "participant.category",
            "op": "in",
            "value": ["Vairuotojas"]
          },
          { "field": "participant.blood_alcohol", "op": "gte", "value": 0.41 }
        ]
      }
    }
  ]
}
```

`count_crashes` and `list_crashes` take the same tree. The model never writes SQL. Every field, operator and value is checked against a catalog before the data side sees the query, and [`demo/match.ts`](demo/match.ts) spells out what each node means on plain records.

### Errors a model can act on

A refused call says what to do next: `unknown field "participant.drunk"; did you mean participant.blood_alcohol, participant.age, participant.injury?` Slips that can only mean one thing are repaired instead, since each refusal costs another model call. A place name that fits several places returns the candidates, so the assistant asks which one is meant.

### No numbers from memory

A wrong count that sounds right is the worst thing this assistant could say, so the loop checks for it:

- An answer written before any tool ran is held back. If it contains a number found in nothing the model was given, it goes back to the model once, and the visitor never sees that draft.
- An answer keeps only links that appeared in tool results. A made-up link loses its target.
- The tools return totals with their nouns and the selection in words, so the answer can quote them.

### Texts written by others

Police reports reach the model inside `<untrusted_source>`, as data. The evals plant instructions in them and check that the answer ignores them.

## Evals

Each case is one real question to the real model, scored by rules rather than by a second model. The rules check that the right tool ran, the right numbers are given, the links are kept, the language is right and every number has a source. Cases hold no expected numbers. They say how to look each number up, and it is looked up when the evals run, because the data keeps growing and being corrected.

The live assistant's last full run, on 24 December 2026 with Qwen3 235B:

| Cases passed | Cost of the run | Median answer | 90th percentile |
| ------------ | --------------- | ------------- | --------------- |
| 77 of 78     | $0.43           | 3.5 s         | 7.8 s           |

The set covers Lithuanian place names as people write them, names that fit several places, questions the data can't answer, requests to dump the register, and attempts to turn the assistant against its rules. A pre-push check asks for a new run when the prompt, the tools or the model have changed since the last one.

The questions themselves are private, as the lookups behind them show how the database is laid out. `npm run evals` runs eight of the same kinds on the invented data.

## What isn't here

The database and its queries, place matching, the corrections to the register, accounts, limits, the chat's prompt and its interface stay in the private app. They sit behind `CrashData` and the handler's `admit` callback, which decides whether a caller's tool call may run.

This is published to be read and run, not as an npm package, and each release is copied here from the private repository. Issues are welcome. Pull requests are turned off.

## License

[MIT](LICENSE), for the code. The crash data is not included.

Made by [Weax](https://weax.lt).
