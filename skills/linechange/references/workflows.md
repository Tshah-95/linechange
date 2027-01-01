# Workflows of agents

A workflow is plain code that runs agents and decides what happens with their answers. It runs on [Hatchet](https://docs.hatchet.run), which queues the work and remembers finished steps, so a workflow goes on after a crash or a restart.

Use one for many agents at once, for work one agent checks for another, or for anything that runs for hours.

## Start an engine

This needs Docker. Hatchet's own command starts an engine on this machine ([their guide](https://docs.hatchet.run/reference/cli/running-hatchet-locally)):

```bash
curl -fsSL https://install.hatchet.run/install.sh | bash
hatchet server start
eval "$(hatchet profile env --name local)"
npm install @hatchet-dev/typescript-sdk
```

`HATCHET_CLIENT_TOKEN` has to be set in every shell that starts a worker or a workflow. An engine on this machine without TLS also needs `HATCHET_CLIENT_TLS_STRATEGY=none`. Check both after the `eval`.

On Windows, have the person install [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/) and start it. Then, in PowerShell:

```powershell
npm.cmd install -g @hatchet-dev/cli
hatchet.cmd server start
hatchet.cmd profile env --name local --no-export | Out-File -Encoding ascii hatchet.env
npm.cmd install @hatchet-dev/typescript-sdk
```

`hatchet.env` holds the token, so keep it out of git. Start each worker and workflow with it: `node --env-file=hatchet.env worker.js`. If the engine has no TLS, the file also needs the line `HATCHET_CLIENT_TLS_STRATEGY=none`.

## Write one

This writes an outline of each document, and a second agent, on the other provider, checks it:

```ts
import { defineWorkflow } from "linechange/hatchet";

export const outlineDocuments = defineWorkflow({
  name: "outline-documents",
  description: "Outline documents, check each, and fix what the check finds",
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

| Part | What it does |
| --- | --- |
| `uses.agent(agent, { retries?, stage?, aPart? })` | Names an agent the workflow uses. Workers learn it from here, so there is no list to keep |
| `uses.code(name, fn)` | A step that is plain code. It starts over if it is cut off, so it must be safe to run twice |
| `flow.step(task, { input, on?, grade?, effort? })` | Runs one agent and gives its typed answer |
| `flow.fanOut(task, steps)` | Runs one agent over many inputs at once. Each answer comes back beside its input. One that fails is listed under `failed` and stops nothing |
| `check` on a step | Looks at the work and returns a line for each thing that is wrong. Those go back to the same agent, which still remembers its work, for up to `rounds` rounds |
| `flow.mend(task, run, { input, check })` | The same check for work done earlier |
| `flow.code(task, input)` | Runs a code step |
| `flow.waitFor(event, { within?, type? })` | Waits for an event, such as a person's answer ([below](#wait-for-a-person-or-an-event)) |
| `flow.sleep("2h")` | Waits for a time |
| `flow.dollars` | What its agents have cost so far, at list price |

A step that used up its rounds still returns. What is left is in its `wrong`, so look at it.

## Start by itself

`startsOn` starts a workflow on a schedule or an event, as well as by `start`:

```ts
defineWorkflow({
  name: "morning-report",
  startsOn: {
    schedules: [{ cron: "0 7 * * 1-5", timeZone: "America/New_York", input: { team: "sales" } }],
    events: ["file:added"],
  },
  // ...
});
```

For one agent, no workflow has to be written:

```ts
import { agentWorkflow, work } from "linechange/hatchet";

const nightly = agentWorkflow(reviewer, {
  startsOn: { schedules: [{ cron: "0 2 * * *", timeZone: "America/New_York", input: { project } }] },
});
await work(hatchet, [nightly], { name: "nightly" });
```

- **An event** is sent with `await tell(hatchet, "file:added", { path })`. What it carries is the workflow's input. Anything on the machine with the engine's token can send one, so check what it carries before you trust it.
- **The clock** is UTC unless `timeZone` is set.
- **Still going:** a schedule's next run is left out (Hatchet shows it as cancelled) while its last one is still going. `overlap: true` starts it all the same. Runs started by hand or by an event are never left out.
- **No worker is up:** the run waits for one. **The engine is down:** that time is passed over, and the next one counts.
- **The machine must be awake** for both the engine and a worker. Tell the person so if it is a laptop.
- **To take a schedule away,** remove it from `startsOn` and restart the worker. Do this before you delete the workflow's code: the engine keeps the schedule of a workflow it no longer hears of.

## Wait for a person or an event

An agent can end its step with a question. The workflow then waits, for days if need be and with no agent running, and the same agent goes on with the answer:

```ts
const draft = await flow.step(write, { input });
// Show draft.output to the person, with flow.id.
const said = await flow.waitFor(`approve:${flow.id}`, {
  type: z.object({ ok: z.boolean(), note: z.string() }),
  within: "48h",
});
if (!said) return { late: true };
const final = await flow.step(write, {
  input,
  resume: { run: draft, say: `The person said: ${said.note}` },
});
```

Whoever has the answer sends it, with the `id` that `start` gave:

```ts
await tell(hatchet, `approve:${id}`, { ok: true, note: "Shorter" });
```

- It gives `null` once `within` is over. Without `within` it waits as long as the workflow may take, which is a week unless the workflow's own `within` or `workflow_time` in the settings says more.
- An answer sent before the wait began still counts. Waiting for the same event again waits for a new one.
- Wait in the workflow itself, not inside a `check`.

## Three rules

A workflow that restarts runs its code again from the top and gets the finished answers back in the order they were asked for. So:

1. **Ask for steps by what the input and the answers say,** never by the clock, a random number, or which step finished first.
2. **Inside a `check`, use the `flow` it is given,** not the outer one.
3. **Give every loop a last round.**

## Run it

```ts
import { connect, start, work } from "linechange/hatchet";

const hatchet = connect();

// In one process, until stopped:
await work(hatchet, [outlineDocuments], { name: "outlines" });

// From another:
const { id, answer } = await start(hatchet, outlineDocuments, { files });
console.log(await answer());
```

- One worker can take everything. With `takes: "code"` in one and `takes: "agents"` in others, long agents never hold up the workflow's own steps.
- `stop(hatchet, id)` ends a workflow and every agent it started. Cancelling in Hatchet's dashboard leaves the agents running.
- `npx linechange pause <id>` stops a workflow where it is, with every agent it started, and `play <id>` lets it go on. With the workflow's name it is every run of it, and with no name everything. Run it in the project's folder, so that it reads the project's settings. In code: `pauseWork(id)`, `playWork(id)` and `pausedNow()`, from `linechange`.
- `connect("v2-")` puts a name in front of everything, so two versions of a workflow can run side by side.
- After changing an agent or a workflow, restart its workers.
- Each Claude agent is a process of about 180 MB.

When places are short, steps with `stage: "last"` go before `"middle"` and `"first"`, so nearly finished work is completed before new work begins. `part` names what a step belongs to, such as one customer, so that no one of them takes every place.
