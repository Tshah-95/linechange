# linechange

Run Claude and Codex agents from your own code, on the subscriptions you already pay for. When one login hits its limit,
the next takes over, and the agent goes on from where it was.

In hockey a line change swaps tired players for fresh ones while the puck is still in play. This does that with logins.

```ts
import { configure, defineAgent, runAgent } from "linechange";
import { z } from "zod";

configure({
  logins: {
    claude: ["/home/me/.claude", "/home/me/.claude-2"],
    codex: ["/home/me/.codex", "/home/me/.codex-2"],
  },
});

const reviewer = defineAgent({
  name: "reviewer",
  description: "Finds the riskiest file in a project",
  instructions: "You read a project's source and say which one file is most likely to break, and why.",
  input: z.object({ project: z.string() }),
  output: z.object({ file: z.string(), why: z.string() }),
  prompt: ({ project }) => `Project: ${project}`,
  access: ({ project }) => ({ read: [project] }),
  grade: "good",
  effort: "medium",
  on: "claude",
  limits: { minutes: 20, dollars: 3 },
});

const run = await runAgent(reviewer, { project: "/home/me/code/shop" });
run.output.file; // typed
run.dollars; // what it would have cost at list price
```

- **One definition, either provider.** An agent runs on the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk)
  or the [Codex SDK](https://www.npmjs.com/package/@openai/codex-sdk) by changing `on`.
- **Several logins, shared out evenly** or your own way, and API keys for when every one of them is resting.
- **Limits you set in one file**: agents at once, and agents or dollars an hour, day or week, over everything, a provider or one workflow.
- **Typed answers.** One that does not fit goes back to the agent.
- **It sees only what you name** of your home folder. The rest of it, and every `.env` file, stays out of its reach.
- **Nothing is lost to a crash.** A run goes on from its last action, and no process outlives its run.
- **Workflows of agents**, if you want them, as steps of [Hatchet](https://docs.hatchet.run): many at once, each checked by code or by another
  agent, and sent back with what is wrong.

**Use an agent** where the work is reading files, running commands and deciding what to look at next. **Use a plain model
call** where everything it needs fits in one prompt and the answer is one typed object. A workflow mixes both.

## Setting up

```bash
bun add linechange zod
```

It needs [Bun](https://bun.sh) 1.4 or later, on macOS or Linux. On Linux the sandboxes need `bubblewrap` and `socat`.
[Windows is not supported yet](docs/WINDOWS.md).

Sign in with each provider's own command, once for every account, each in a folder of its own:

```bash
claude                                # the first
CLAUDE_CONFIG_DIR=~/.claude-2 claude  # and another
codex login
mkdir -p ~/.codex-2 && CODEX_HOME=~/.codex-2 codex login
```

Then name those folders, once, before anything runs: in code, as above, or in a [file of settings](#settings), `configure("linechange.toml")`. With one
login of each there is nothing to configure.

An API key goes in the same list, by the name of the environment variable it is in: `claude: ["/home/me/.claude", { keyIn: "ANTHROPIC_API_KEY" }]`.
It costs money for each call, so it is taken only while every subscription is resting, and a run goes back to a subscription when one is open. With
keys alone they are shared out like subscriptions. The agent's shell cannot see the key.

The logins are your own accounts, for your own work: nothing here signs anybody in, or copies or shares a sign-in.

**Check it first.** `check` has an agent try what it should and should not be able to do on this machine, and judges by the files left behind:

```ts
import { check } from "linechange";
console.log(await check("claude"), await check("codex")); // passed: true, and each trial
```

Run it again after moving either SDK.

## Settings

Everything about *running* agents is in one place ([src/config.ts](src/config.ts)). Agents and workflows are code, since their prompts, types and tools are.
What is only the engine's own (its database, ports, how long it keeps runs) is set in Hatchet.

```toml
folder = "~/agents"                 # where runs are kept
state = "~/agents/state"            # who is at work, what was used
hide = ["/data"]                    # out of every agent's sight, beside the home folder and the drives

[logins]
claude = ["~/.claude", { folder = "~/.claude-home", at_once = 30 }, { key_in = "ANTHROPIC_API_KEY" }]
codex = ["~/.codex"]
at_once = 15                        # agents on each login that does not say its own
spread = "even"                     # or "turns", or "fill"

[limits]                            # every workflow together
at_once = 60
per_hour = { agents = 200 }
per_day = { dollars = 500 }
codex = { at_once = 20 }            # the same settings, for one provider

[limits.each_workflow]              # any one workflow
at_once = 30

[limits.workflows.outline-documents]    # this one; what it leaves out is as in each_workflow
per_day = { agents = 100, dollars = 50 }

[steps]                             # where an agent or a workflow does not say its own
retries = 3                         # tries after a failure
starts = 6                          # how often one run is picked up, when its workers keep dying
repairs = 2                         # how often an answer that does not fit its type goes back
rounds = 3                          # how often a check looks at the work
each_part = 8                       # runs of one agent at once for one part
queue = "72h"                       # how long a step may wait for a place
code_retries = 2
code_time = "2h"
workflow_time = "168h"

[workers]                           # how many steps one worker takes at once
agents = 30
code = 8
workflows = 200

[models.best]                       # best, good and fast
claude = "claude-opus-5-6"

[prices."some-new-model"]           # dollars a million tokens
input = 1
cached = 0.1
write = 1.25
write_hour = 2
output = 5
```

Everything can be left out, and nothing is limited over time unless you say so. A name it does not know is refused. The same settings in code are in camel case (`limits: { perDay: { dollars: 500 } }`).
The file is read again when it changes, so a limit can be moved while agents work: one over time holds within a minute, and `at_once` from the next agent a workflow asks
for (those queued before it go by the newest number too).
`folder`, `state`, `[steps]` and `[workers]` need the workers started again. `limitsInUse()` says how much of each limit is used.

- **`at_once`** holds over all workers, on every machine. No provider gets more than its logins take together.
- **`per_minute`, `per_hour`, `per_day`, `per_week`** count any stretch of that length, not from midnight, over the workers that share one `state` folder.
  An agent that has to wait gives its place to others meanwhile. Each round of a check is an agent more.
- **Dollars** are list price, on a subscription too. When they are used no new agent begins; those at work go on to their end, so it can end somewhat over.
  To stop one agent in the middle, give it `limits.dollars`.
- **`spread`** is which login the next agent goes to. `even` is the one with the smallest share of its `at_once` taken, so a login that takes twice as many gets twice as many. `turns` is
  each after the other, and `fill` the first in the list until it is full. In code it can be a function: `spread: (open) => open[0]`. A conversation stays on its login while it can, whatever this says.

## An agent

`defineAgent` ([src/agent.ts](src/agent.ts)); [examples/outline.ts](examples/outline.ts) has two, and `bun examples/one.ts README.md` runs one.

| Setting | What it is |
| --- | --- |
| `instructions` | Its whole system prompt, the same on every run. Nothing of this machine's is added: no CLAUDE.md, AGENTS.md, skills, memory or connectors |
| `input`, `prompt` | This run's data, typed, and the first message made from it |
| `output` | What it must hand back, typed. Code decides from this. A field that may be missing is `.nullable()`, never `.optional()` |
| `grade`, `effort`, `on` | `best`, `good` or `fast` (`models` in the config names each provider's model), how hard it thinks, and the provider it runs on unless a caller says otherwise |
| `access` | Folders and files it may `read`, those it may `write`, and what to `deny` inside them, worked out from the input. It sees no other part of the home folder or other drives, and never an `.env` file. Its own run folder is always its to write |
| `tools` | Functions of yours with typed input (`defineTool`, or `commandTool` for a program). They run in your process, outside the sandbox, so a tool can write to a database the agent cannot reach |
| `network`, `web`, `computer` | Whether its shell reaches the network; the provider's web search; whether it has a shell and files at all |
| `limits` | `minutes` of work, over all its starts, and `dollars` at list price. A run that reaches either ends, and is not tried again |

A tool is the better grant: give an agent the one command that saves, not the folder and network the command needs.

`runAgent(agent, input)` gives its typed answer, what it cost, and the folder with everything it did.

## A workflow

This part needs `bun add @hatchet-dev/typescript-sdk` and a Hatchet engine, [on your own machine](https://docs.hatchet.run/self-hosting) or theirs.

It is plain code in a Hatchet durable task, where a step is one whole run of one agent ([src/hatchet.ts](src/hatchet.ts)). This one writes an
outline of each document, and a second agent, on the other provider, checks it:

```ts
import { defineWorkflow } from "linechange/hatchet";

export const outlineDocuments = defineWorkflow({
  name: "outline-documents",
  description: "Outline documents, check each, and mend what the check finds",
  build: (uses) => {
    const write = uses.agent(outliner);
    const check = uses.agent(outlineChecker);
    return async ({ files }: { files: string[] }, flow) => {
      const { done, failed } = await flow.fanOut(write, files.map((file) => ({
        input: { file },
        rounds: 3,
        check: async (run, flow) =>
          (await flow.step(check, { input: { file, outline: run.output } })).output.wrong,
      })));
      return { done, failed, dollars: flow.dollars };
    };
  },
});
```

- **`uses.agent` and `uses.code`** name what the workflow is made of, and that gives it to the workers: there is no list to keep.
- **`flow.step(task, { input, on?, grade?, effort? })`** runs one agent and gives its typed answer. What to do next is an `if` on it.
- **`check`** looks at the work before the workflow goes on, by code or by another agent, and gives a line for each thing that is wrong. Those go
  back to the agent that did it, which still remembers it, and its new answer is looked at again: `rounds` times in all, three unless said.
  The step's `wrong` is what was left at the end, so look at it. `flow.mend(task, run, { input, check })` does the same for work done earlier.
- **`flow.fanOut(task, steps)`** runs one agent over many inputs. Each run comes back beside its input; failures are listed and stop nothing.
- **`flow.code(task, input)`** runs a step that is code. It starts over if it is cut off, so it must be safe to run twice.
- **`resume: { run, say }`** on a step sends an agent back to its work with words of your own.
- **`flow.dollars`** is what all of them have cost so far.

Give every loop a last round, and let code, not an agent, carry file names and ids. A workflow that starts over gets back the answers of its
finished steps, found by the number each was asked for in: so ask for steps by what the input and the answers say, never by a clock or by which
ended first. Inside a `check`, use the `flow` it is given.

## Workers

```ts
import { connect, start, work } from "linechange/hatchet";

const hatchet = connect();                                    // HATCHET_CLIENT_TOKEN
await work(hatchet, [outlineDocuments], { name: "mine" });    // in one process, until stopped
const { id, answer } = await start(hatchet, outlineDocuments, { files }); // from another
```

[examples/workflow.ts](examples/workflow.ts) has both. One worker can take everything. With `takes: "code"` in one and `takes: "agents"` in others,
a long agent never keeps a second's work waiting. Keep them running however your machine does that. Each agent is a process of its own (some 180 MB
for Claude). `stop(hatchet, id)` ends a workflow and every agent it started, which the dashboard's own cancel does not.

The [limits](#settings) say how many agents are at work. `stage` says who goes first when places are short: later stages do, so that work nearly done is finished before
more is begun. `part` and `aPart` keep one project or document from taking every place of a workflow.

Two versions of a workflow can be at work side by side. `connect("v2-")` puts a name before all that the engine is given, and workers and
starts that say the same one find each other and nothing else. `start` waits until a worker has taken the
workflow up, since the engine drops one it does not know and says nothing. `unfinished(hatchet, workflow)` counts what is waiting or at work, which tells a worker of an old version when it can go.

## What it settles, so an agent need not

Each run keeps `~/.linechange/runs/<agent>/<run>/`: `run.json` (what it was given), `events.jsonl` (all it did), `result.json`, and `work/`, its folder.

- **A run that is cut off goes on from its last action.** Both SDKs write the conversation down as it happens; `src/mark.ts` keeps which
  one it is. When a step comes round again, whatever was left running is stopped first, then the agent goes on in its own folder. At most
  the action it was in the middle of is done twice, and it is told to look before repeating it. So a tool that writes must be safe to
  call twice. A run is picked up five times, no more, and its minutes go on from where they were. In a workflow this is done for you; with `runAgent` alone, give it a `mark`, a file to keep its place in.
- **Logins** are shared out by `spread`, and a conversation stays on its own while it can. None gets more agents than its `at_once`, also while another rests. One refused for its limit rests until it resets and the
  agent goes on, mid-task, on another, its conversation brought along. An API key refused for too many calls rests a minute. When all of them rest
  the run waits, and its minutes stand still. One that is signed out is passed over, and tried again after half an hour.
- **Nothing outlives its run.** Every process an agent starts is noted each second and stopped when the run ends, however it ends. A command
  begun in the last second before a hard kill, by an agent that then died too, can be missed.
- **A full memory** is cut down by the provider itself, to a summary: Claude near 370,000 tokens, Codex near 450,000 on its larger models (Jan 1,
  2027). Each time is a `compacts` line in `events.jsonl`, with the tokens before and after, and `compactions` in the result counts them. The
  instructions and the folder stay, and what the agent only meant to remember may not. Nothing is added to its prompt about it: whether it keeps
  notes, and how, is yours to say in `instructions`.
- **Every run has a price**, on both providers: `src/price.ts` reads each model call from the written conversation and prices it from its
  table, so a run that failed or was cut off is priced too, and `limits.dollars` holds on both. It is list price: about
  what an API key is billed, and for comparing on a subscription. A model without a price is refused before it starts: add it to `prices`. Claude's own
  figure is a little higher (5% on very small runs), since it counts helper calls the conversation leaves out.
- **An answer that does not fit its type** goes back to the agent, twice at most.
- **A step handed out twice** (the engine gives a step away after half a minute without word from the worker) joins the agent at work.
- **Codex** keeps its patch tool without a `computer`, with nowhere to write.
- The sandbox stops mistakes, not an attacker: do not give an agent that reads hostile pages anything worth stealing.

## How far it has been tried

It has run some 350 real agents on subscriptions on macOS, over half of them Codex. On Linux its access checks pass for both providers with scripted replies in place of a model. API keys
have been tried against a stand-in server, not with a paid key; whether a Codex conversation begun on a ChatGPT login can go on with an API key is not known.

## License

[MIT](LICENSE)
