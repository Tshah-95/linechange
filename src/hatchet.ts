import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ConcurrencyLimitStrategy,
  type DurableContext,
  type Duration,
  HatchetClient,
  NonRetryableError,
  Priority,
} from "@hatchet-dev/typescript-sdk/v1/index.js";
import type { Agent } from "./agent.js";
import { config, type Effort, type Grade, type Provider, stepsFolder } from "./config.js";
import { loginsOf, NoLogin } from "./logins.js";
import { dropMark, sweep } from "./mark.js";
import { Watched } from "./processes.js";
import { type AgentRun, RunOver, runAgent } from "./run.js";

// Agents as steps of Hatchet workflows. A step is one whole run of one agent; the workflow is
// plain code that reads each answer's type and decides what runs next. Hatchet keeps every step's
// answer, so a workflow whose worker stops goes on from the last finished step.

/** `space` goes before every name the engine is given. Workers of one space take nothing of another's, so two
 * versions of a workflow can be at work side by side, each run on the code it was started with. */
export function connect(space?: string) {
  if (!process.env.HATCHET_CLIENT_TOKEN)
    throw new Error("No Hatchet token: set HATCHET_CLIENT_TOKEN, from your engine's dashboard.");
  return space ? HatchetClient.init({ namespace: space }) : HatchetClient.init();
}
export type Hatchet = ReturnType<typeof connect>;

const OVER = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

/** Stops a workflow and every step it started. Hatchet's own cancel ends the workflow alone, and the
 * agents at work go on to their end. The workflow goes first, so that it starts no more. */
export async function stop(hatchet: Hatchet, id: string) {
  const { run, tasks } = await hatchet.runs.get(id);
  const stopped: { id: string; name: string }[] = [];
  if (!OVER.has(run.status)) {
    await hatchet.runs.cancel({ ids: [id] });
    stopped.push({ id, name: run.displayName });
  }
  // A step handed out as the workflow was ending shows a moment later, so it looks until none is left.
  for (let quiet = 0; quiet < 3; ) {
    const going: { id: string; name: string }[] = [];
    for (const { metadata } of tasks) {
      const { rows } = await hatchet.runs.list({
        parentTaskExternalId: metadata.id,
        since: new Date(Date.parse(run.createdAt ?? run.metadata.createdAt) - 60_000),
        statuses: ["QUEUED", "RUNNING"] as never,
        includePayloads: false,
        onlyTasks: false,
        limit: 500,
      });
      for (const row of rows) going.push({ id: row.metadata.id, name: row.displayName });
    }
    const fresh = going.filter((g) => !stopped.some((s) => s.id === g.id));
    if (fresh.length) {
      await hatchet.runs.cancel({ ids: fresh.map((g) => g.id) });
      stopped.push(...fresh);
      quiet = 0;
    } else quiet++;
    await new Promise((done) => setTimeout(done, 1000));
  }
  return stopped;
}

// Hatchet types a step's input and answer as plain JSON. The agent's own types are kept beside it.
// biome-ignore lint/suspicious/noExplicitAny: see above
type Json = any;

/** A step may be handed out twice: an engine that has not heard from the worker for half a minute
 * gives its steps away, though an agent can be an hour into one. So a second handing out joins the
 * agent at work, and one that comes after it finished gets the answer it left. If this worker is a new
 * one, the agent goes on from its mark. */
const atWork = new Map<string, { run: Promise<Json>; stop: AbortController; waiting: number }>();

export async function once<T>(
  key: string,
  signal: AbortSignal,
  start: (signal: AbortSignal, mark: string) => Promise<T>,
  kept = stepsFolder(),
): Promise<T> {
  const mark = join(kept, `${key}.mark.json`);
  const file = join(kept, `${key}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  let work = atWork.get(key);
  if (!work) {
    const stop = new AbortController();
    const run = start(stop.signal, mark)
      .then((answer) => {
        mkdirSync(kept, { recursive: true, mode: 0o700 });
        writeFileSync(`${file}.part`, JSON.stringify(answer));
        renameSync(`${file}.part`, file);
        dropMark(mark);
        return answer;
      })
      .finally(() => atWork.delete(key));
    work = { run, stop, waiting: 0 };
    atWork.set(key, work);
  }
  const mine = work;
  mine.waiting++;
  let left = false;
  const leave = () => {
    if (left) return;
    left = true;
    // Cancelled for everybody who waits: stop the agent itself.
    if (--mine.waiting === 0) mine.stop.abort(signal.reason ?? new Error("cancelled"));
  };
  signal.addEventListener("abort", leave);
  if (signal.aborted) leave();
  try {
    return await mine.run;
  } finally {
    signal.removeEventListener("abort", leave);
  }
}

/** One step: the agent's input, and what a workflow may choose for this run. */
export type Step<In> = {
  input: In;
  /** What the step is part of, such as a project or a document; its workflow unless said. No one takes
   * every place. */
  part?: string;
  on?: Provider;
  grade?: Grade;
  effort?: Effort;
  /** Send work back to the agent that did it, which still remembers it. */
  resume?: { run: Pick<AgentRun, "on" | "login" | "session" | "folder">; say: string };
};

/** Looks at finished work before the workflow goes on. What it finds wrong goes back to the agent, and
 * its new answer is looked at again. */
export type Check<Out> = {
  /** What is wrong, a line each; nothing if the work stands. Code can tell, or another agent: ask it, or
   * run a step of code, through the `flow` given here. */
  check: (run: AgentRun<Out>, flow: Flow) => Promise<string[]> | string[];
  /** How often the work is looked at, the first time counted. */
  rounds?: number;
  /** What the agent is told, where a plain list of what is wrong will not do. */
  say?: (wrong: string[]) => string;
};
const ROUNDS = 3;

/** An agent's run as a workflow gets it: its last, with the price of every round. */
export type StepRun<Out = unknown> = AgentRun<Out> & {
  /** What its check still finds wrong. */
  wrong: string[];
  /** How often it was looked at. */
  rounds: number;
};

/** Later stages go first: work that is nearly done is finished before more is begun. */
export type Stage = "first" | "middle" | "last";
const PRIORITY = { first: Priority.LOW, middle: Priority.MEDIUM, last: Priority.HIGH };
export type AgentOptions = {
  retries?: number;
  stage?: Stage;
  /** How many runs one part may have at once. */
  aPart?: number;
};

export type AgentTask<In, Out> = { agent: Agent<In, Out>; stage: Stage; task: Json };
/** A step that is code: what a workflow does between agents. It runs again from its beginning if it is
 * cut off, so it must be safe to run twice. */
export type CodeTask<In, Out> = { task: Json; readonly types?: [In, Out] };

/** The engine's id of a workflow, in the space of this connection. The client's own lookup leaves the space out and takes
 * a name that is only like it, so it finds another version's workflow and says nothing. */
async function idOf(hatchet: Hatchet, workflow: string): Promise<string | undefined> {
  const name = `${hatchet.config.namespace ?? ""}${workflow}`;
  const { rows } = await hatchet.workflows.list({ name });
  return rows?.find((row) => row.name === name)?.metadata.id;
}

/** Waits until a worker has told the engine of a workflow: one started before that gets an id and is then dropped
 * without a word. A worker needs a second or two to come up. */
async function known(hatchet: Hatchet, workflow: string, seconds = 60): Promise<void> {
  for (let left = seconds * 2; !(await idOf(hatchet, workflow)); left--) {
    if (left <= 0)
      throw new Error(`No worker has taken up ${workflow} in ${seconds} seconds: look at its log.`);
    await new Promise((done) => setTimeout(done, 500));
  }
}

/** How many of these workflows are waiting or at work, in the space of this connection. */
export async function unfinished(hatchet: Hatchet, workflow: string): Promise<number> {
  const id = await idOf(hatchet, workflow);
  if (!id) return 0;
  const { rows } = await hatchet.runs.list({
    workflowNames: [`${hatchet.config.namespace ?? ""}${workflow}`],
    // As long as one may take.
    since: new Date(Date.now() - 8 * 86_400_000),
    statuses: ["QUEUED", "RUNNING"] as never,
    includePayloads: false,
    onlyTasks: false,
    limit: 100,
  });
  return rows.length;
}

/** How many agents may be at work on each provider, over every worker: what its logins bear together.
 * Worked out as a worker starts, so one is started again after a login is added. */
const places = (provider: Provider) => {
  const logins = loginsOf(provider);
  // Keys stand in for subscriptions, and add no places beside them.
  const subscriptions = logins.filter((login) => !login.keyIn).length;
  return Math.max(1, subscriptions || logins.length) * config().atOnce[provider];
};

const byProvider = (of: (provider: Provider) => number) =>
  `input.on == 'claude' ? ${of("claude")} : ${of("codex")}`;

function taskOf(hatchet: Hatchet, agent: Agent<Json, Json>, options: AgentOptions) {
  return hatchet.task<Json, Json>({
    name: `agent-${agent.name}`,
    description: agent.description,
    // Hatchet's own defaults end a step after a minute, and give up a queued one after five.
    // An agent's own minutes end it; they stand still while it waits for a login.
    executionTimeout: "168h",
    scheduleTimeout: "72h",
    // After a failure the agent goes on from its last action.
    retries: options.retries ?? 3,
    concurrency: [
      {
        expression: "input.part",
        maxRuns: options.aPart ?? 8,
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      // The engine counts this one for each kind of agent by itself.
      {
        expression: "input.on",
        maxRuns: byProvider((p) => Math.max(1, places(p) - config().leave[p])),
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      // And this one for all of them together, whatever their workflow or space: the logins are the same.
      {
        name: "logins",
        isTenantScoped: true,
        expression: "input.on",
        maxRuns: byProvider(places),
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
    ],
    backoff: { factor: 4, maxSeconds: 1800 },
    fn: async (step: Step<Json>, ctx): Promise<AgentRun<Json>> => {
      const { input, part: _, ...chosen } = step;
      return once(ctx.taskRunExternalId(), ctx.abortController.signal, (signal, mark) =>
        runAgent(agent, input, {
          ...chosen,
          signal,
          mark,
          onEvent: (event) => {
            if (event.type === "uses") void ctx.logger.info(`uses ${event.tool}`);
          },
        }),
      ).catch((error) => {
        if (error instanceof RunOver || error instanceof NoLogin)
          throw new NonRetryableError(`${agent.name}: ${error.message}`);
        throw error;
      });
    },
  });
}

/** What a running workflow does its work through. A workflow that starts over gets back the answers of
 * the steps that finished, each found by its key: the number it was asked for in. So what a workflow asks
 * for has to follow from its input and its answers, never from a clock or from which step ended first. A
 * check has a `flow` of its own, so checks at work side by side do not count into each other's numbers. */
export class Flow {
  #asked = 0;
  constructor(
    readonly ctx: DurableContext<Json>,
    private readonly prefix = "",
    private readonly spent = { dollars: 0 },
  ) {}
  readonly #key = () => `${this.prefix}${this.#asked++}`;

  /** The workflow's own id. */
  get id(): string {
    return this.ctx.workflowRunId();
  }
  /** What every agent of this workflow has cost so far at list price, those its checks ran too. One that
   * failed is not in it: its folder of records has the price. */
  get dollars(): number {
    return this.spent.dollars;
  }

  /** `runChild`, not `spawnChild`: this engine (0.107.2) finds a spawned step only at its next look at a
   * quiet queue, up to 45 seconds later. */
  async #agent<In, Out>(
    key: string,
    { agent, task, stage }: AgentTask<In, Out>,
    { input, part, on, grade, effort, resume }: Step<In>,
  ) {
    const run: AgentRun<Out> = await this.ctx.runChild<Json, Json>(
      task,
      // `on` and `part` are what the engine counts by, so both are always there.
      {
        input,
        grade,
        effort,
        resume,
        on: resume?.run.on ?? on ?? agent.on,
        part: part ?? this.id,
      },
      { priority: PRIORITY[stage], key },
    );
    this.spent.dollars += run.dollars;
    return run;
  }

  /** Runs one agent and gives its typed answer, once its check has nothing left to say or its rounds are
   * over. */
  async step<In, Out>(
    task: AgentTask<In, Out>,
    given: Step<In> & Partial<Check<Out>>,
  ): Promise<StepRun<Out>> {
    const key = this.#key();
    const run = await this.#agent(key, task, given);
    const { check } = given;
    return check
      ? this.#mend(key, task, run, { ...given, check })
      : { ...run, wrong: [], rounds: 0 };
  }

  /** The same check for work that is done already: by an earlier step, or since changed by others. The
   * price is that of the new rounds alone. */
  async mend<In, Out>(
    task: AgentTask<In, Out>,
    run: AgentRun<Out>,
    given: Omit<Step<In>, "resume" | "on"> & Check<Out>,
  ): Promise<StepRun<Out>> {
    return this.#mend(this.#key(), task, { ...run, dollars: 0 }, given);
  }

  async #mend<In, Out>(
    key: string,
    task: AgentTask<In, Out>,
    first: AgentRun<Out>,
    given: Omit<Step<In>, "resume" | "on"> & Check<Out>,
  ): Promise<StepRun<Out>> {
    const { check, say, rounds: most = ROUNDS, ...rest } = given;
    let run = first;
    let { dollars } = first;
    for (let rounds = 1; ; rounds++) {
      const wrong = await check(run, new Flow(this.ctx, `${key}.${rounds}.`, this.spent));
      if (!wrong.length || rounds >= most) return { ...run, dollars, wrong, rounds };
      run = await this.#agent(`${key}.${rounds}`, task, {
        ...rest,
        resume: {
          run,
          say:
            say?.(wrong) ??
            `Your work was checked, and this is wrong with it:\n${wrong.map((w) => `- ${w}`).join("\n")}\nLook at each again, mend what is wrong, and give your whole answer again.`,
        },
      });
      dollars += run.dollars;
    }
  }

  /** Runs one agent over many inputs side by side. Each run comes back with its input, so no agent has to
   * repeat which file or person it was given, which one mistypes sooner or later. One that fails is told apart and stops no other. */
  async fanOut<In, Out>(
    task: AgentTask<In, Out>,
    given: (Step<In> & Partial<Check<Out>>)[],
  ): Promise<{ done: { input: In; run: StepRun<Out> }[]; failed: { input: In; why: string }[] }> {
    const settled = await Promise.allSettled(given.map((one) => this.step(task, one)));
    const done: { input: In; run: StepRun<Out> }[] = [];
    const failed: { input: In; why: string }[] = [];
    for (const [i, s] of settled.entries()) {
      const { input } = given[i] as Step<In>;
      if (s.status === "fulfilled") done.push({ input, run: s.value });
      else failed.push({ input, why: String(s.reason).slice(0, 500) });
    }
    return { done, failed };
  }

  /** Runs a step that is code. */
  code<In, Out>({ task }: CodeTask<In, Out>, input: In): Promise<Out> {
    return this.ctx.runChild<Json, Json>(task, input, { key: this.#key() }) as Promise<Out>;
  }

  async sleep(time: Duration): Promise<void> {
    await this.ctx.sleepFor(time);
  }
}

/** What a workflow is made of. Asking for an agent or a step of code here is what gives it to the
 * workers, so there is no list of them to keep. */
export type Uses = {
  agent<In, Out>(agent: Agent<In, Out>, options?: AgentOptions): AgentTask<In, Out>;
  code<In, Out>(
    name: string,
    fn: (input: In, signal: AbortSignal) => Promise<Out> | Out,
  ): CodeTask<In, Out>;
};

export type Workflow<In = Json, Out = Json> = {
  name: string;
  description: string;
  /** How long it may take in all; a week unless said. */
  within?: Duration;
  /** Names what it uses, and gives the code that uses it. */
  build: (uses: Uses) => (input: In, flow: Flow) => Promise<Out>;
};
export const defineWorkflow = <In, Out>(workflow: Workflow<In, Out>) => workflow;

/** Workflows as Hatchet knows them. An agent that several use is one task. */
export function bind(hatchet: Hatchet, workflows: Workflow[]) {
  const agents = new Map<string, { agent: Agent<Json, Json>; options: string; task: Json }>();
  const codes = new Map<string, Json>();
  const flows = new Map<string, Json>();
  for (const { name, description, within, build } of workflows) {
    if (flows.has(name)) throw new Error(`Two workflows are called ${name}.`);
    const run = build({
      agent: (agent, options = {}) => {
        const { stage = "middle", ...rest } = options;
        const said = JSON.stringify([rest.retries, rest.aPart]);
        const known = agents.get(agent.name);
        if (known && (known.agent !== agent || known.options !== said))
          throw new Error(`${agent.name} is used in two ways, by ${name} and before it.`);
        const task = known?.task ?? taskOf(hatchet, agent, rest);
        agents.set(agent.name, { agent, options: said, task });
        return { agent, stage, task };
      },
      code: (step, fn) => {
        const whole = `${name}-${step}`;
        if (codes.has(whole)) throw new Error(`${name} has two steps called ${step}.`);
        const task = hatchet.task<Json, Json>({
          name: whole,
          executionTimeout: "2h",
          scheduleTimeout: "72h",
          retries: 2,
          fn: async (input: Json, ctx) => await fn(input, ctx.abortController.signal),
        });
        codes.set(whole, task);
        return { task };
      },
    });
    flows.set(
      name,
      hatchet.durableTask<Json, Json>({
        name,
        description,
        executionTimeout: within ?? "168h",
        fn: (input: Json, ctx) => run(input, new Flow(ctx)),
      }),
    );
  }
  return { flows, codes: [...codes.values()], agents: [...agents.values()].map((a) => a.task) };
}

/** Starts one workflow, once a worker has taken it up, and gives its id and its answer to come. */
export async function start<In, Out>(hatchet: Hatchet, workflow: Workflow<In, Out>, input: In) {
  await known(hatchet, workflow.name);
  const started = await bind(hatchet, [workflow]).flows.get(workflow.name).runNoWait(input);
  return {
    id: (await started.getWorkflowRunId()) as string,
    answer: () => started.output as Promise<Out>,
  };
}

export type Takes = "code" | "agents" | "all";
/** Takes the steps of these workflows until it is stopped. One worker can take all; with one for code and
 * others for agents, a long agent never keeps a second's work waiting. */
export async function work(
  hatchet: Hatchet,
  workflows: Workflow[],
  options: { name: string; takes?: Takes; slots?: number },
) {
  const { name, takes = "all", slots = 8 } = options;
  const swept = sweep(stepsFolder());
  if (swept.processes)
    console.log(`stopped ${swept.processes} processes left by ${swept.runs} runs`);
  // Before Hatchet's own handlers, which would wait for every agent to finish. An agent stopped here
  // goes on from its mark in the next worker.
  for (const signal of ["SIGTERM", "SIGINT"] as const)
    process.prependListener(signal, () => {
      Watched.endAll();
      process.exit(0);
    });
  const { flows, codes, agents } = bind(hatchet, workflows);
  const worker = await hatchet.worker(name, {
    workflows: [
      ...(takes === "agents" ? [] : [...flows.values(), ...codes]),
      ...(takes === "code" ? [] : agents),
    ],
    slots,
    ...(takes === "agents" ? {} : { durableSlots: 200 }),
  });
  await worker.start();
}
