import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { durationToMs } from "@hatchet-dev/typescript-sdk/v1/client/duration.js";
import {
  ConcurrencyLimitStrategy,
  type DurableContext,
  type Duration,
  HatchetClient,
  NonRetryableError,
  Or,
  Priority,
} from "@hatchet-dev/typescript-sdk/v1/index.js";
import { z } from "zod";
import type { Agent } from "./agent.js";
import { type Asking, type Opens, putQuestion, settled, takenAnswer, usually } from "./ask.js";
import { cleanNowAndThen } from "./clean.js";
import { config, type Effort, type Grade, type Provider, stepsFolder } from "./config.js";
import { limitOf, mayBegin, turnOf } from "./ledger.js";
import { NoLogin, placesOf } from "./logins.js";
import { dropMark, sweep } from "./mark.js";
import { WINDOWS, writeWhole } from "./paths.js";
import { isPaused, Paused, played } from "./paused.js";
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
        writeWhole(file, JSON.stringify(answer));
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
  /** How often the work is looked at, the first time counted. `steps.rounds` in the config unless said. */
  rounds?: number;
  /** What the agent is told, where a plain list of what is wrong will not do. */
  say?: (wrong: string[]) => string;
};

/** An agent's run as a workflow gets it: its last, with the price and the time of every round. */
export type StepRun<Out = unknown> = AgentRun<Out> & {
  /** What its check still finds wrong. */
  wrong: string[];
  /** How often it was looked at. */
  rounds: number;
};

/** Later stages go first: work that is nearly done is finished before more is begun. */
export type Stage = "first" | "middle" | "last";
const PRIORITY = { first: Priority.LOW, middle: Priority.MEDIUM, last: Priority.HIGH };
/** What is not said is as `steps` in the config has it. */
export type AgentOptions = {
  retries?: number;
  stage?: Stage;
  /** How many runs one part may have at once. */
  aPart?: number;
};

export type AgentTask<In, Out> = {
  agent: Agent<In, Out>;
  stage: Stage;
  aPart?: number;
  task: Json;
};
/** A step that is code: what a workflow does between agents. It runs again from its beginning if it is
 * cut off, so it must be safe to run twice. */
export type CodeTask<In, Out> = { task: Json; readonly types?: [In, Out] };

/** A question to a person, by the type of its answer. */
export type AskTask<T> = { task: Json; name: string; answer: z.ZodType<T> };
/** What is asked this time. */
export type Asked = {
  title?: string;
  question: string;
  /** All that somebody needs to look into it: what was done, what is not clear, and where everything is. */
  context?: string;
  /** How long it waits for an answer, such as "48h". As long as the workflow may take unless said. */
  within?: Duration;
  /** A thread of T3 Code that is told of it, such as the one that started the workflow, in place of what would be
   * opened. What comes while that thread is at work is told in one message, once it can hear it. */
  tell?: string;
  /** Once this is aborted it is asked no more, and the answer is null. */
  unless?: AbortSignal;
};

/** The engine's id of a workflow, in the space of this connection. The client's own lookup leaves the space out and takes
 * a name that is only like it, so it finds another version's workflow and says nothing. */
async function idOf(hatchet: Hatchet, workflow: string): Promise<string | undefined> {
  const name = `${hatchet.config.namespace ?? ""}${workflow}`;
  // It gives every name that begins so, each step's among them, and fifty unless told.
  const { rows } = await hatchet.workflows.list({ name, limit: 1000 });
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
  // By its id. Its own client looks a name up among the first fifty that begin so, and takes another where it
  // is not there: a long workflow's workers then saw nobody at work, and left while it ran.
  const { data } = await hatchet.api.v1WorkflowRunList(hatchet.tenantId, {
    workflow_ids: [id],
    // As long as one may take.
    since: new Date(Date.now() - 8 * 86_400_000).toISOString(),
    statuses: ["QUEUED", "RUNNING"] as never,
    include_payloads: false,
    only_tasks: false,
    limit: 100,
  });
  return data.rows.length;
}

/** When a workflow was asked for. The engine can take a moment to show one that is new. */
async function beganAt(hatchet: Hatchet, id: string): Promise<Date> {
  for (let left = 20; ; left--)
    try {
      const { run } = await hatchet.runs.get(id);
      return new Date(run.createdAt ?? run.metadata.createdAt);
    } catch (error) {
      if (!left) throw error;
      await new Promise((done) => setTimeout(done, 500));
    }
}

/** What the engine counts a step by, and how many it lets through at once. They go with each step, so a
 * limit that is changed holds from the next step on, with no worker started again. */
type Counted = {
  workflow: string;
  /** This run of the workflow. */
  of?: string;
  /** Its name in the ledger, where it was asked for before and had to wait. */
  asked?: string;
  most: { part: number; workflow: number; workflowOn: number; on: number; all: number };
};
const NONE = 1_000_000;
function mostOf(workflow: string, on: Provider, aPart?: number): Counted["most"] {
  const { limits, steps } = config();
  const one = limitOf(workflow);
  return {
    part: aPart ?? steps.eachPart,
    workflow: one.atOnce ?? NONE,
    workflowOn: one[on]?.atOnce ?? NONE,
    // No more than its logins take: one beyond that would hold a place and do nothing.
    on: Math.max(1, Math.min(limits[on]?.atOnce ?? NONE, placesOf(on))),
    all: limits.atOnce ?? NONE,
  };
}
/** A limit that every agent shares, whatever its workflow, space or kind. Each of them names these in the
 * same order, which the engine needs. */
const shared = (name: string, expression: string, most: keyof Counted["most"]) => ({
  name,
  isTenantScoped: true,
  expression,
  maxRuns: `int(input.most.${most})`,
  limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
});

/** What a step answers when its workflow, or all of them, has had its share for now, or when it is paused,
 * under one of the names in `paused`. It gives its place back, and its workflow asks for it again when its turn
 * comes. */
type Later = { later: string; paused?: string[] };

function taskOf(hatchet: Hatchet, agent: Agent<Json, Json>, options: AgentOptions) {
  return hatchet.task<Json, Json>({
    name: `agent-${agent.name}`,
    description: agent.description,
    // Hatchet's own defaults end a step after a minute, and give up a queued one after five.
    // An agent's own minutes end it; they stand still while it waits for a login.
    executionTimeout: "168h",
    scheduleTimeout: config().steps.queue as Duration,
    // After a failure the agent goes on from its last action.
    retries: options.retries ?? config().steps.retries,
    concurrency: [
      {
        expression: "input.part",
        maxRuns: "int(input.most.part)",
        limitStrategy: ConcurrencyLimitStrategy.GROUP_ROUND_ROBIN,
      },
      shared("agents-workflow-on", "input.workflow + ' ' + input.on", "workflowOn"),
      shared("agents-workflow", "input.workflow", "workflow"),
      shared("logins", "input.on", "on"),
      shared("agents-all", "'all'", "all"),
    ],
    backoff: { factor: 4, maxSeconds: 1800 },
    fn: async (step: Step<Json> & Counted, ctx): Promise<AgentRun<Json> | Later> => {
      const { input, part: _, most: __, workflow, of, asked, ...chosen } = step;
      // The same each time it is asked for, so that a run that was paused is found by it.
      const run = asked ?? ctx.taskRunExternalId();
      const provider = chosen.on ?? agent.on;
      const paused = [run, workflow, of ?? ""].filter(Boolean);
      if (isPaused(paused)) return { later: run, paused };
      if (mayBegin({ run, workflow, provider }) !== null) return { later: run };
      return once<AgentRun<Json> | Later>(run, ctx.abortController.signal, (signal, mark) =>
        runAgent(agent, input, {
          ...chosen,
          counted: { run, workflow, of },
          leaves: true,
          signal,
          mark,
          onEvent: (event) => {
            if (event.type === "uses") void ctx.logger.info(`uses ${event.tool}`);
          },
        }),
      ).catch((error) => {
        if (error instanceof Paused) return { later: run, paused: error.names };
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
 * check has a `flow` of its own, and so has each input of `each`: what goes on side by side does not count into
 * each other's numbers. */
export class Flow {
  #asked = 0;
  constructor(
    readonly ctx: DurableContext<Json>,
    private readonly workflow: string,
    private readonly prefix = "",
    private readonly spent = { dollars: 0 },
    /** When this workflow began, as the engine has it. */
    private readonly began: () => Promise<Date> = async () => new Date(0),
    /** For each event that was waited for, when that was over. */
    private readonly heard = new Map<string, Date>(),
    /** Aborted as this workflow ends, for a question nobody waited for. */
    private readonly over = new AbortController(),
  ) {}
  readonly #key = () => `${this.prefix}${this.#asked++}`;
  /** A part of this workflow that counts its own steps, since what goes on side by side ends in any order. */
  readonly #own = (prefix: string) =>
    new Flow(this.ctx, this.workflow, prefix, this.spent, this.began, this.heard, this.over);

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
    { agent, task, stage, aPart }: AgentTask<In, Out>,
    { input, part, on: asks, grade, effort, resume }: Step<In>,
  ) {
    const on = resume?.run.on ?? asks ?? agent.on;
    const { workflow } = this;
    let asked: string | undefined;
    for (let again = 0; ; again++) {
      const run: AgentRun<Out> | Later = await this.ctx.runChild<Json, Json>(
        task,
        // `on`, `part` and those after are what the engine counts by, so all are always there.
        {
          ...{ input, grade, effort, resume, on, part: part ?? this.id },
          ...{ workflow, of: this.id, asked, most: mostOf(workflow, on, aPart) },
        },
        { priority: PRIORITY[stage], key: again ? `${key}~${again}` : key },
      );
      if (!("later" in run)) {
        this.spent.dollars += run.dollars;
        return run;
      }
      asked = run.later;
      const signal = this.ctx.abortController?.signal;
      if (run.paused) await played(run.paused, signal);
      else await turnOf({ run: asked, workflow, provider: on }, signal);
    }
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
    return this.#mend(this.#key(), task, { ...run, dollars: 0, seconds: 0 }, given);
  }

  async #mend<In, Out>(
    key: string,
    task: AgentTask<In, Out>,
    first: AgentRun<Out>,
    given: Omit<Step<In>, "resume" | "on"> & Check<Out>,
  ): Promise<StepRun<Out>> {
    const { check, say, rounds: most = config().steps.rounds, ...rest } = given;
    let run = first;
    let { dollars, seconds } = first;
    for (let rounds = 1; ; rounds++) {
      const wrong = await check(run, this.#own(`${key}.${rounds}.`));
      if (!wrong.length || rounds >= most) return { ...run, dollars, seconds, wrong, rounds };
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
      seconds += run.seconds;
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

  /** Does something for many inputs side by side, where that is several steps, or a question and what follows from
   * its answer. Each goes at its own pace with a `flow` of its own. One that fails is told apart and stops no other. */
  async each<In, Out>(
    inputs: In[],
    work: (input: In, flow: Flow) => Promise<Out>,
  ): Promise<{ done: { input: In; out: Out }[]; failed: { input: In; why: string }[] }> {
    const key = this.#key();
    const all = await Promise.allSettled(
      inputs.map(async (input, i) => work(input, this.#own(`${key}.${i}.`))),
    );
    const done: { input: In; out: Out }[] = [];
    const failed: { input: In; why: string }[] = [];
    for (const [i, s] of all.entries()) {
      const input = inputs[i] as In;
      if (s.status === "fulfilled") done.push({ input, out: s.value });
      else failed.push({ input, why: String(s.reason).slice(0, 500) });
    }
    return { done, failed };
  }

  /** Runs a step that is code. One that has begun is not paused; the next waits. */
  code<In, Out>({ task }: CodeTask<In, Out>, input: In): Promise<Out> {
    const key = this.#key();
    const run = () => this.ctx.runChild<Json, Json>(task, input, { key }) as Promise<Out>;
    const names = [this.workflow, this.id];
    return isPaused(names) ? played(names, this.ctx.abortController?.signal).then(run) : run();
  }

  /** Asks a person, and gives their typed answer; null if `within` is over first. What was opened for it can be
   * a place to look into things for days, and to start other work: only the answer makes this go on. Without
   * `await` the workflow goes on meanwhile, and waits where it needs the answer. */
  ask<T>(task: AskTask<T>, asked: Asked): Promise<T | null> {
    const answer = this.#ask(this.#key(), task, asked);
    // Whoever waits for it hears of a failure. Where nobody does, it must not end the worker.
    answer.catch(() => {});
    return answer;
  }
  async #ask<T>(
    key: string,
    { task, name, answer }: AskTask<T>,
    { title = name, question, context = "", within, tell, unless }: Asked,
  ): Promise<T | null> {
    const { signal: over } = this.over;
    const stopped = this.ctx.abortController?.signal;
    const signal = stopped ? AbortSignal.any([stopped, over]) : over;
    const names = [this.workflow, this.id];
    if (isPaused(names)) await played(names, signal);
    // The same each time this workflow comes by here, and short enough to type.
    const ref = `${name}-${createHash("sha256").update(`${this.id} ${key}`).digest("hex").slice(0, 6)}`;
    const { $schema: _, ...schema } = z.toJSONSchema(answer, { io: "input" });
    const asking: Asking = {
      ...{ ref, title, question, context, schema, workflow: this.workflow, run: this.id },
      within: within === undefined ? undefined : durationToMs(within),
      tell,
    };
    await this.ctx.runChild<Json, Json>(task, { asking }, { key });
    await settled(ref, answer, signal, unless);
    // Through the engine, so that it is the same answer whenever this workflow starts over.
    const taken = await this.ctx.runChild<Json, Json>(task, { take: ref }, { key: `${key}.said` });
    return taken.said ? answer.parse(taken.said.answer) : null;
  }

  /** Waits until somebody tells of this event, with `tell`, and gives what they said; null once `within` is
   * over. One that came since the workflow began counts, so an answer can be quicker than the question's
   * own step. Waiting for the same event again is for the next one. Put `flow.id` in its name where more than
   * one workflow may wait. */
  async waitFor<T = Json>(
    event: string,
    options: { within?: Duration; type?: z.ZodType<T> } = {},
  ): Promise<T | null> {
    const { within, type } = options;
    const since = this.heard.get(event) ?? (await this.began());
    const comes = { eventKey: event, scope: event, considerEventsSince: since.toISOString() };
    const got = await this.ctx.waitFor(within ? Or(comes, { sleepFor: within }) : comes, event);
    this.heard.set(event, await this.ctx.now());
    const said = (got.CREATE?.[event] as Json[] | undefined)?.[0];
    if (said === undefined) return null;
    const fits = type?.safeParse(said);
    if (fits && !fits.success)
      throw new NonRetryableError(
        `${event} came with something else: ${z.prettifyError(fits.error)}`,
      );
    return fits ? fits.data : said;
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
  /** A question for a person, answered in this type. `opens` is where they look into it, such as `inT3(...)`;
   * the `ask` of the settings unless said. */
  ask<T>(name: string, options: { answer: z.ZodType<T>; opens?: Opens }): AskTask<T>;
};

/** A time it starts by itself. */
export type Scheduled<In> = {
  /** Minute, hour, day, month and day of the week: "0 7 * * 1-5" is seven on weekdays. */
  cron: string;
  /** Whose clock that is, such as "America/New_York"; UTC unless said. */
  timeZone?: string;
} & (object extends In ? { input?: In } : { input: In });
export type StartsOn<In> = {
  /** Events by name. What comes with one is the workflow's input. */
  events?: string[];
  schedules?: Scheduled<In>[];
  /** Start one of a schedule also while its last is still going. It is left out unless this is set. */
  overlap?: boolean;
};

const BY_CRON = "hatchet__cron_expression";
const cronOf = ({ cron, timeZone }: Scheduled<Json>) =>
  timeZone ? `CRON_TZ=${timeZone} ${cron}` : cron;
/** What the engine is told of when a workflow starts by itself. */
function startsOf(name: string, { events, schedules = [], overlap }: StartsOn<Json>) {
  const crons = schedules.map(cronOf);
  if (new Set(crons).size !== crons.length)
    throw new Error(`${name} has two schedules at the same times, which cannot be told apart.`);
  for (const { timeZone } of schedules)
    try {
      new Intl.DateTimeFormat("en", { timeZone });
    } catch {
      throw new Error(`${name} is on the clock of ${timeZone}, which is no time zone.`);
    }
  const scheduled = `has(additional_metadata.${BY_CRON})`;
  return {
    ...(events?.length ? { onEvents: events } : {}),
    ...(crons.length ? { onCrons: crons } : {}),
    // Each schedule is counted by itself, and what a person or an event starts is not counted.
    ...(crons.length && !overlap
      ? {
          concurrency: {
            expression: `${scheduled} ? 'at ' + string(additional_metadata.${BY_CRON}) : 'other'`,
            maxRuns: `${scheduled} ? 1 : ${NONE}`,
            limitStrategy: ConcurrencyLimitStrategy.CANCEL_NEWEST,
          },
        }
      : {}),
  };
}

export type Workflow<In = Json, Out = Json> = {
  name: string;
  description: string;
  /** How long it may take in all, with what it waits; `steps.workflowTime` in the config unless said. */
  within?: Duration;
  /** What starts it beside `start`. */
  startsOn?: StartsOn<In>;
  /** Names what it uses, and gives the code that uses it. */
  build: (uses: Uses) => (input: In, flow: Flow) => Promise<Out>;
};
export const defineWorkflow = <In, Out>(workflow: Workflow<In, Out>) => workflow;

/** One agent as a workflow of its own, so that it can run on a schedule or an event. It gives back the run,
 * with its answer in `output`. */
export const agentWorkflow = <In, Out>(
  agent: Agent<In, Out>,
  options: Pick<Workflow<In>, "startsOn" | "within"> & {
    /** The agent's own name unless said. */
    name?: string;
    on?: Provider;
    grade?: Grade;
    effort?: Effort;
  } = {},
): Workflow<In, StepRun<Out>> => {
  const { name = agent.name, startsOn, within, ...chosen } = options;
  return {
    ...{ name, description: agent.description, startsOn, within },
    build: (uses) => {
      const task = uses.agent(agent);
      return (input, flow) => flow.step(task, { ...chosen, input });
    },
  };
};

/** Workflows as Hatchet knows them. An agent that several use is one task. */
export function bind(hatchet: Hatchet, workflows: Workflow[]) {
  const agents = new Map<string, { agent: Agent<Json, Json>; options: string; task: Json }>();
  const codes = new Map<string, Json>();
  const flows = new Map<string, Json>();
  for (const { name, description, within, startsOn = {}, build } of workflows) {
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
        return { agent, stage, aPart: rest.aPart, task };
      },
      code: (step, fn) => {
        const whole = `${name}-${step}`;
        if (codes.has(whole)) throw new Error(`${name} has two steps called ${step}.`);
        const task = hatchet.task<Json, Json>({
          name: whole,
          executionTimeout: config().steps.codeTime as Duration,
          scheduleTimeout: config().steps.queue as Duration,
          retries: config().steps.codeRetries,
          fn: async (input: Json, ctx) => await fn(input, ctx.abortController.signal),
        });
        codes.set(whole, task);
        return { task };
      },
      ask: (step, { answer, opens }) => {
        const whole = `${name}-${step}`;
        if (codes.has(whole)) throw new Error(`${name} has two steps called ${step}.`);
        const task = hatchet.task<Json, Json>({
          name: whole,
          executionTimeout: config().steps.codeTime as Duration,
          scheduleTimeout: config().steps.queue as Duration,
          retries: config().steps.codeRetries,
          fn: async ({ asking, take }: { asking?: Asking; take?: string }) => {
            if (asking) await putQuestion(asking, opens ?? usually());
            return { said: take ? takenAnswer(take) : null };
          },
        });
        codes.set(whole, task);
        return { task, name: step, answer };
      },
    });
    flows.set(
      name,
      hatchet.durableTask<Json, Json>({
        name,
        description,
        executionTimeout: within ?? (config().steps.workflowTime as Duration),
        ...startsOf(name, startsOn),
        fn: (input: Json, ctx) => {
          // A schedule brings no input. The engine says which it was.
          const cron = startsOn.schedules && ctx.additionalMetadata()[BY_CRON];
          const given = cron
            ? (startsOn.schedules?.find((s) => cronOf(s) === cron)?.input ?? {})
            : input;
          const began = () => beganAt(hatchet, ctx.workflowRunId());
          const over = new AbortController();
          const flow = new Flow(ctx, name, "", { dollars: 0 }, began, new Map(), over);
          return run(given, flow).finally(() => over.abort(new Error("The workflow is over.")));
        },
      }),
    );
  }
  return { flows, codes: [...codes.values()], agents: [...agents.values()].map((a) => a.task) };
}

/** Starts one workflow, once a worker has taken it up, and gives its id and its answer to come. */
export async function start<In, Out>(hatchet: Hatchet, workflow: Workflow<In, Out>, input: In) {
  // First, so that one that cannot be built says why here and not in a worker's log alone.
  const { flows } = bind(hatchet, [workflow]);
  await known(hatchet, workflow.name);
  const started = await flows.get(workflow.name).runNoWait(input);
  return {
    id: (await started.getWorkflowRunId()) as string,
    answer: () => started.output as Promise<Out>,
  };
}

/** Tells of an event. It starts the workflows that start on it, and goes to those that wait for it. */
export async function tell(hatchet: Hatchet, event: string, said: object = {}) {
  // A wait finds what came before it began only by the scope.
  await hatchet.events.push(event, said, { scope: event });
}

export type Takes = "code" | "agents" | "all";
/** Takes the steps of these workflows until it is stopped. One worker can take all; with one for code and
 * others for agents, a long agent never keeps a second's work waiting. */
export async function work(
  hatchet: Hatchet,
  workflows: Workflow[],
  options: { name: string; takes?: Takes; slots?: number },
) {
  const { name, takes = "all" } = options;
  const { workers } = config();
  const slots = options.slots ?? (takes === "code" ? workers.code : workers.agents);
  const swept = sweep(stepsFolder());
  if (swept.processes)
    console.log(`stopped ${swept.processes} processes left by ${swept.runs} runs`);
  // Before Hatchet's own handlers, which would wait for every agent to finish. An agent stopped here
  // goes on from its mark in the next worker.
  // Windows has no SIGTERM: it says so when its window is closed.
  for (const signal of [
    "SIGTERM",
    "SIGINT",
    ...(WINDOWS ? (["SIGHUP", "SIGBREAK"] as const) : []),
  ] as const)
    process.prependListener(signal, () => {
      Watched.endAll();
      process.exit(0);
    });
  cleanNowAndThen();
  const { flows, codes, agents } = bind(hatchet, workflows);
  const worker = await hatchet.worker(name, {
    workflows: [
      ...(takes === "agents" ? [] : [...flows.values(), ...codes]),
      ...(takes === "code" ? [] : agents),
    ],
    slots,
    ...(takes === "agents" ? {} : { durableSlots: workers.workflows }),
  });
  await worker.start();
}
