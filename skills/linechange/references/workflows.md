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
| `flow.dollars` | What its agents have cost so far, at list price |

A step that used up its rounds still returns. What is left is in its `wrong`, so look at it.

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
- `connect("v2-")` puts a name in front of everything, so two versions of a workflow can run side by side.
- After changing an agent or a workflow, restart its workers.
- Each Claude agent is a process of about 180 MB.

When places are short, steps with `stage: "last"` go before `"middle"` and `"first"`, so nearly finished work is completed before new work begins. `part` names what a step belongs to, such as one customer, so that no one of them takes every place.
