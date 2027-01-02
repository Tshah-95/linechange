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
| `flow.each(inputs, async (input, flow) => ...)` | The same for work of several steps, each input at its own pace ([below](#many-at-once-each-at-its-own-pace)) |
| `check` on a step | Looks at the work and returns a line for each thing that is wrong. Those go back to the same agent, which still remembers its work, for up to `rounds` rounds |
| `flow.mend(task, run, { input, check })` | The same check for work done earlier |
| `flow.code(task, input)` | Runs a code step |
| `uses.ask(name, { answer, opens? })`, `flow.ask(ask, { question, context?, title?, within?, tell?, unless? })` | Asks a person, and gives their typed answer ([below](#ask-a-person)) |
| `flow.waitFor(event, { within?, type? })` | Waits for an event ([below](#wait-for-an-event)) |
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

## Ask a person

A workflow can stop at a question and go on with a typed answer. Something can be opened for the question, so that the person can look into it for as long as they like before they answer:

```ts
import { inT3 } from "linechange";

build: (uses) => {
  const review = uses.ask("review", {
    answer: z.object({
      next: z.enum(["go", "again", "stop"]),
      files: z.array(z.string()).describe("With `again`: the files to do over"),
      note: z.string().describe("What the writers should know, in the person's words"),
    }),
    opens: inT3({ project: "/home/me/code/shop" }),
  });
  return async ({ files }, flow) => {
    const { done } = await flow.fanOut(write, files.map((file) => ({ input: { file } })));
    const said = await flow.ask(review, {
      title: "Outlines of the docs",
      question: "Are these outlines good enough to publish?",
      context: `Every outline and the folder of the agent that wrote it:\n${list(done)}`,
      within: "72h",
    });
    if (!said || said.next === "stop") return { published: false };
    // ...
  };
}
```

- **With `inT3`** the question opens a thread in T3 Code, with the context and how to answer. The person talks it over with the agent there. It can read anything, and start other work for them. When they have decided, it fills in the answer for them and their words are kept beside it. Questions of one run share a thread. T3 Code has to run on this machine, with its `t3` command.
- **The answer can say where to go on.** The workflow continues at the question, and your code reads the answer. So put in its type what a person may want: which steps to do over, what to fetch, a note to pass on.
- **Put into `context` all that someone new needs:** what was done, the numbers, what is not clear, and the paths of everything. The agent in the thread knows only that.
- **`opens` is any function.** It gets the question, and can show a notification or send a message. What it returns is kept, and given to the run's next question as `before`. If it fails, the question is still in the list.
- **Without `opens`** the settings decide (`[ask.t3]`), and otherwise it is only in the list: `npx linechange questions`, then `npx linechange answer <question> '<json>'`. Run both in the project's folder.
- **An answer that does not fit its type** is refused with what is wrong, and the question stays open.
- **`null`** means that `within` was over, or that `unless` was aborted. Without `within` it waits as long as the workflow may take, which is a week unless the workflow's own `within` or `workflow_time` in the settings says more.
- **To go on meanwhile,** leave out the `await`, and wait for the answer where it is needed.
- The answer has to be given on the machine where the worker runs. Ask in the workflow itself, not inside a `check`.

## Many at once, each at its own pace

`flow.each` does several steps for each of many inputs, side by side. Each gets a `flow` of its own, so one can be asked about while the others still work, and go round again without holding them up:

```ts
return async ({ files, thread }, flow) => {
  const over = new AbortController();
  const { done, failed } = await flow.each(files, async (file, flow) => {
    let draft = await flow.step(write, { input: { file } });
    for (let round = 1; round <= 5; round++) {
      const said = await flow.ask(review, {
        title: file,
        question: "Is this one good?",
        context: draft.output.summary,
        tell: thread,
        unless: over.signal,
      });
      if (said?.next === "stop") over.abort();
      if (said?.next !== "again") break;
      draft = await flow.step(write, { input: { file, note: said.note } });
    }
    return draft.output;
  });
  // `done` has each input with its answer, once all are through.
};
```

- **`tell`** is a thread in T3 Code that hears of the question, in place of what `opens` would open. Give it the one that starts the workflow: a command run by an agent in T3 Code finds it in `T3CODE_THREAD_ID`, and puts it in the workflow's input. So one thread can look after many at once, and nobody has to keep looking.
- **What comes together is told together.** While that thread is at work its questions wait, and then it gets them in one message. Nothing is sent while it waits for its person, because T3 Code would take the message for their answer.
- **If the thread was archived or deleted,** a new one opens in its project, with the same model.
- **`unless`** takes back a question that no longer matters, such as all the others once somebody said to stop.
- **To say how it ended,** run `sayInT3(thread, text)` from `linechange` in a code step.
- **Use the `flow` each one is given,** not the outer one.
- **A new agent or the same?** `resume` sends work back to the agent that did it. After hours of work its memory has been cut down to a summary, so a new one that gets the files, what was left open and the person's note often does better.

## Wait for an event

`waitFor` waits for something a program tells, for days if need be and with no agent running:

```ts
const paid = await flow.waitFor(`paid:${flow.id}`, {
  type: z.object({ amount: z.number() }),
  within: "48h",
});
```

Whoever knows of it sends it, with the `id` that `start` gave:

```ts
await tell(hatchet, `paid:${id}`, { amount: 20 });
```

- It gives `null` once `within` is over, and waits as long as a question does without it.
- One sent before the wait began still counts. Waiting for the same event again waits for a new one.
- Wait in the workflow itself, not inside a `check`.

An agent that finished can go on with what came, and still remembers its work: `flow.step(write, { input, resume: { run: draft, say: "..." } })`.

## Three rules

A workflow that restarts runs its code again from the top and gets the finished answers back in the order they were asked for. So:

1. **Ask for steps by what the input and the answers say,** never by the clock, a random number, or which step finished first.
2. **Inside a `check` or `each`, use the `flow` it is given,** not the outer one.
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
