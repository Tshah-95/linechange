import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { rulesFor } from "./access.js";
import type { Agent } from "./agent.js";
import { askClaude } from "./claude.js";
import { cleanNowAndThen, PAUSED, type PausedRun } from "./clean.js";
import { askCodex } from "./codex.js";
import { config, type Effort, type Grade, type Provider, runsFolder } from "./config.js";
import type { AgentEvent, Answer, Job } from "./events.js";
import {
  type About,
  leavePlace,
  mayBegin,
  pause,
  tellUsed,
  turnOf,
  watchesDollars,
} from "./ledger.js";
import { freshen } from "./left.js";
import {
  carry,
  type Login,
  LoginLimited,
  LoginsFull,
  NoLogin,
  nextLogin,
  rest,
  SignedOut,
} from "./logins.js";
import { dropMark, type Mark, readMark, thisWorker, writeMark } from "./mark.js";
import { NPX, realPath } from "./paths.js";
import { isPaused, LOOK_MS, Paused, played } from "./paused.js";
import { rateOf, type Spent, spent } from "./price.js";
import { stopAll, Watched } from "./processes.js";
import { isSandboxed } from "./sandbox.js";
import { outputSchema } from "./schema.js";
import { serveTools } from "./tools.js";

/** What runs an agent on each provider. A test puts its own here. */
export const PROVIDERS: Record<Provider, (job: Job) => Promise<Answer>> = {
  claude: askClaude,
  codex: askCodex,
};

export type RunOptions = {
  on?: Provider;
  grade?: Grade;
  effort?: Effort;
  /** Keep to this login, by its folder's name or its key's. */
  login?: string;
  /** Go on with an earlier run that finished: the agent remembers it, and `say` is what it hears next. */
  resume?: { run: Pick<AgentRun, "on" | "login" | "session" | "folder">; say: string };
  /** A file that says where an unfinished run got to. Given one that is there, the run goes on from it. */
  mark?: string;
  /** What its limits are counted under, where a workflow started it: the workflow's name, and its own in
   * the ledger. `of` is that run of the workflow, which a person can pause. */
  counted?: { run: string; workflow: string; of?: string };
  /** Throw `Paused` when it is paused, for whoever gave the `mark` to ask again. Otherwise it waits here. */
  leaves?: boolean;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
};

export type AgentRun<Out = unknown> = {
  id: string;
  agent: string;
  on: Provider;
  model: string;
  effort: Effort;
  /** Whether the system held its commands to its `access`. True too where it had no shell. */
  sandboxed: boolean;
  login: string;
  session: string;
  /** The agent's own folder. `../events.jsonl` beside it is everything it did. */
  folder: string;
  output: Out;
  /** Model calls and tokens, with every start of the run counted. */
  usage: Omit<Spent, "dollars">;
  /** List price. */
  dollars: number;
  seconds: number;
  /** How often it was started: more than once if a worker or a login gave out under it. */
  starts: number;
  /** How often its memory was full and cut down to a summary, every start counted. */
  compactions: number;
};

/** A run that must not be tried again: it would end the same way, or cost as much again. */
export class RunOver extends Error {}

const PRICED_EVERY_MS = 5_000;
/** How long the minutes it worked can go unwritten, and so be given again to one that is cut off. */
const NOTED_EVERY_MS = 5_000;
/** Where every login that is open is full, and one of them may have a place again at any moment. */
const FULL_MS = 2_000;

const AGAIN = {
  stopped:
    "Your process was stopped while you worked, and has been started again. If a command was running, it may have done part of its work, or finished it: look before you repeat it.",
  paused:
    "Your work was paused for a while, and goes on now. If a command was running, it may have done part of its work, or finished it: look before you repeat it.",
  limit: "Your work was moved to another account, and nothing you did is lost.",
};
const goOn = (why: keyof typeof AGAIN) =>
  `${AGAIN[why]} Go on from where you were. Your task and the shape of your answer are as they were.`;

const stamp = () => {
  const at = new Date().toISOString();
  return `${at.slice(0, 10)}-${at.slice(11, 19).replaceAll(":", "")}-${randomBytes(3).toString("hex")}`;
};

/** An agent's minutes, over all its starts. They stand still while it waits for a login. */
class Minutes {
  readonly #over = new AbortController();
  #left: number;
  #since = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly signal = this.#over.signal;
  #going = false;
  constructor(
    readonly minutes: number,
    worked = 0,
  ) {
    this.#left = minutes * 60_000 - worked;
    this.go();
  }
  /** Milliseconds, those of its earlier starts too. */
  get worked() {
    return this.minutes * 60_000 - this.#left + (this.#going ? Date.now() - this.#since : 0);
  }
  go() {
    this.#going = true;
    this.#since = Date.now();
    this.#timer = setTimeout(
      () => this.stop(new RunOver(`It had ${this.minutes} minutes, and they are over.`)),
      Math.max(0, this.#left),
    );
  }
  hold() {
    clearTimeout(this.#timer);
    this.#left -= Date.now() - this.#since;
    this.#going = false;
  }
  stop(why: Error) {
    clearTimeout(this.#timer);
    this.#over.abort(why);
  }
  end() {
    clearTimeout(this.#timer);
  }
}

export async function runAgent<In, Out>(
  agent: Agent<In, Out>,
  given: In,
  options: RunOptions = {},
): Promise<AgentRun<Out>> {
  const sandboxed = isSandboxed();
  if (agent.computer && !sandboxed) {
    if (agent.mustBeSandboxed)
      throw new RunOver(`${agent.name} must be sandboxed, and the sandbox is off here.`);
    if (config().sandbox !== "off")
      throw new RunOver(
        `There is no sandbox on Windows yet, so an agent's commands would reach everything you can. To run it all the same, put \`sandbox = "off"\` in the settings, or run \`${NPX} linechange setup --no-sandbox\`.`,
      );
  }
  const input = agent.input.parse(given);
  const { resume } = options;
  cleanNowAndThen();
  const old = options.mark ? readMark(options.mark) : null;
  if (old) {
    // Its worker is gone, but the agent itself may not be.
    stopAll(old.procs);
    if (old.starts >= config().steps.starts) {
      dropMark(options.mark as string);
      throw new RunOver(`${agent.name} was started ${old.starts} times and never finished.`);
    }
  }
  const on = old?.on ?? resume?.run.on ?? options.on ?? agent.on;
  const id = old?.id ?? stamp();
  const kept = old?.kept ?? join(runsFolder(), agent.name, id);
  // A run that goes on keeps the folder its earlier work is in.
  const own = old?.folder ?? resume?.run.folder ?? join(kept, "work");
  mkdirSync(own, { recursive: true, mode: 0o700 });
  mkdirSync(kept, { recursive: true, mode: 0o700 });
  const folder = realPath(own);
  // An earlier run's folder is in use again, and is not old.
  if (resume) utimesSync(folder, new Date(), new Date());
  const wasPaused = existsSync(join(kept, PAUSED));
  rmSync(join(kept, PAUSED), { force: true });
  const mark: Mark = {
    agent: agent.name,
    id,
    kept,
    folder,
    on,
    model: old?.model ?? config().models[options.grade ?? agent.grade][on],
    effort: old?.effort ?? options.effort ?? agent.effort,
    login: old?.login ?? "",
    session: old?.session ?? null,
    since: old?.since ?? new Date().toISOString(),
    starts: (old?.starts ?? 0) + 1,
    moves: old?.moves ?? 0,
    worked: old?.worked ?? 0,
    worker: thisWorker(),
    procs: [],
  };
  const { model, effort } = mark;
  // Now, and not when its dollars should have run out.
  try {
    rateOf(model);
  } catch (error) {
    throw new RunOver((error as Error).message);
  }
  /** Whether the engine gave this run to another worker while this one was not heard from. The agent is
   * then theirs, and what this one still thinks of it must not be written over what they know. */
  const taken = () => {
    const now = options.mark ? readMark(options.mark) : null;
    return !!now && now.starts > mark.starts && now.worker.pid !== mark.worker.pid;
  };
  const noted = () => {
    if (options.mark && !taken()) writeMark(options.mark, mark);
  };
  noted();

  const { workflow = "", run: counted = id, of = "" } = options.counted ?? {};
  const names = [id, counted, workflow, of].filter(Boolean);
  const about: About = { run: counted, workflow, provider: on };
  // A step of a workflow has waited for its turn before this, and goes straight on.
  while (mayBegin(about) !== null) await turnOf(about, options.signal);

  const keep = (file: string, value: unknown) =>
    writeFileSync(join(kept, file), `${JSON.stringify(value, null, 2)}\n`);
  const minutes = new Minutes(agent.limits.minutes, mark.worked);
  const signal = options.signal
    ? AbortSignal.any([options.signal, minutes.signal])
    : minutes.signal;
  let login: Login | null = null;
  let session: string | null = mark.session ?? resume?.run.session ?? null;
  const price = () => (login ? spent(login, session, model, mark.since) : null);

  let pricedAt = 0;
  const onEvent = (event: AgentEvent) => {
    appendFileSync(
      join(kept, "events.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`,
    );
    options.onEvent?.(event);
    if (event.type === "uses" && mark.session !== session) {
      // It has acted: from here there is something to go on from.
      mark.session = session;
      noted();
    }
    const most = agent.limits.dollars;
    if (event.type !== "gets" || Date.now() - pricedAt < PRICED_EVERY_MS) return;
    const shared = watchesDollars(about);
    if (!most && !shared) return;
    pricedAt = Date.now();
    const dollars = price()?.dollars ?? 0;
    if (shared) tellUsed(about, dollars);
    if (most && dollars > most)
      minutes.stop(new RunOver(`It had $${most}, and has used $${dollars.toFixed(4)}.`));
  };

  const tools = typeof agent.tools === "function" ? agent.tools(input) : agent.tools;
  if (!old && !resume) agent.prepare?.(input, { folder });
  const server = await serveTools(tools, { folder, signal }, agent.computer);
  const started = Date.now();
  const first = resume?.say ?? agent.prompt(input, { folder });
  // One without a shell has nothing to be held to.
  const held = sandboxed || !agent.computer;
  const header = {
    id,
    agent: agent.name,
    on,
    model,
    effort,
    sandboxed: held,
    startedAt: mark.since,
  };
  if (!old)
    keep("run.json", {
      ...header,
      input,
      prompt: first,
      instructions: agent.instructions,
      rules: rulesFor(agent.access?.(input) ?? {}, folder),
    });

  /** Until it is played again. Nothing of it runs, and its minutes stand still. */
  const waitForPlay = async () => {
    onEvent({ type: "paused" });
    leavePlace(id);
    keep(PAUSED, { names, session: mark.session } satisfies PausedRun);
    if (options.leaves) throw new Paused(names);
    minutes.hold();
    await played(names, signal).finally(() => {
      minutes.go();
      rmSync(join(kept, PAUSED), { force: true });
    });
    onEvent({ type: "goes on", why: "it was paused" });
  };

  /** One turn, on whichever login can take it, however many that needs, and over every pause. */
  const ask = async (prompt: string): Promise<Answer> => {
    let say = prompt;
    // Also where it was played again before the agent had stopped.
    let stopped = false;
    for (;;) {
      if (stopped || isPaused(names)) await waitForPlay();
      stopped = false;
      const pausing = new AbortController();
      const look = setInterval(() => {
        if (isPaused(names)) pausing.abort(new Paused(names));
      }, LOOK_MS);
      try {
        return await askOnce(say, AbortSignal.any([signal, pausing.signal]));
      } catch (error) {
        if (!pausing.signal.aborted || signal.aborted) throw error;
        stopped = true;
        // What it did is kept. If that was nothing, it hears the same words again.
        session = mark.session ?? resume?.run.session ?? null;
        if (mark.session) say = goOn("paused");
      } finally {
        clearInterval(look);
      }
    }
  };
  const askOnce = async (prompt: string, signal: AbortSignal): Promise<Answer> => {
    let say = prompt;
    let full = false;
    for (;;) {
      const last = login?.name ?? (mark.login || resume?.run.login);
      const may = (l: Login) => !options.login || l.name === options.login;
      try {
        await freshen(on);
        login = nextLogin(on, { id, workflow }, may, session ? last : undefined);
        full = false;
      } catch (error) {
        const limited = error instanceof LoginLimited && error.resetsAt !== null;
        if (!limited && !(error instanceof LoginsFull)) throw error;
        if (limited || !full) onEvent({ type: "goes on", why: `waits: ${error.message}` });
        full = !limited;
        const wait = limited ? (error.resetsAt as number) - Date.now() + 5_000 : FULL_MS;
        minutes.hold();
        await pause(wait, signal).finally(() => minutes.go());
        continue;
      }
      if (session) carry(session, login);
      mark.login = login.name;
      noted();
      const watched = new Watched((procs) => {
        mark.procs = procs;
        noted();
      });
      const job: Job = {
        instructions: agent.instructions,
        prompt: say,
        schema: outputSchema(agent.output, agent.name),
        model,
        effort,
        login,
        folder,
        cwd: agent.cwd?.(input) ?? folder,
        rules: rulesFor(agent.access?.(input) ?? {}, folder),
        computer: agent.computer,
        sandboxed,
        network: agent.network,
        web: agent.web,
        tools: server && { url: server.url, names: tools.map((t) => t.name) },
        session: session ?? undefined,
        signal,
        onEvent,
        onSession: (told) => {
          session = told;
        },
        onProcess: (pid) => watched.add(pid),
      };
      try {
        const answer = await PROVIDERS[on](job);
        session = answer.session;
        return answer;
      } catch (error) {
        if (!(error instanceof LoginLimited)) throw error;
        rest(login, error);
        leavePlace(id);
        if (error instanceof SignedOut || !error.began) {
          // Nothing was done: the same words, to another. A conversation begun for them is left.
          session = mark.session ?? resume?.run.session ?? null;
        } else {
          mark.moves = (mark.moves ?? 0) + 1;
          say = goOn("limit");
        }
        onEvent({ type: "goes on", why: error.message });
      } finally {
        // Whatever the agent left running stops with it.
        watched.end();
      }
    }
  };

  /** From the file, which holds what an earlier worker saw too. */
  const compactions = () => {
    const file = join(kept, "events.jsonl");
    if (!existsSync(file)) return 0;
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line && JSON.parse(line).type === "compacts").length;
  };
  const outcome = () => {
    const { dollars, ...usage } = price() ?? {
      calls: 0,
      input: 0,
      cached: 0,
      output: 0,
      dollars: 0,
    };
    tellUsed(about, dollars);
    return {
      usage,
      dollars,
      seconds: Math.round((Date.now() - started) / 1000),
      starts: mark.starts + (mark.moves ?? 0),
      compactions: compactions(),
    };
  };
  const noteMinutes = () => {
    mark.worked = minutes.worked;
    noted();
  };
  const noting = setInterval(noteMinutes, NOTED_EVERY_MS);
  try {
    if (old)
      onEvent({
        type: "goes on",
        why: wasPaused
          ? "it was paused"
          : old.session
            ? "its worker stopped"
            : "nothing was done yet",
      });
    let answer = await ask(old?.session ? goOn(wasPaused ? "paused" : "stopped") : first);
    let fits = agent.output.safeParse(answer.output);
    for (let i = 0; !fits.success && i < config().steps.repairs; i++) {
      answer = await ask(
        `Your answer does not fit what is asked for:\n${z.prettifyError(fits.error)}\nGive it again, whole.`,
      );
      fits = agent.output.safeParse(answer.output);
    }
    if (!fits.success)
      throw new RunOver(`${agent.name}'s answer never fit: ${z.prettifyError(fits.error)}`);
    const run: AgentRun<Out> = {
      id,
      agent: agent.name,
      on,
      model,
      effort,
      sandboxed: held,
      login: mark.login,
      session: answer.session,
      folder,
      output: fits.data,
      ...outcome(),
    };
    keep("result.json", run);
    return run;
  } catch (error) {
    if (taken()) throw error;
    if (error instanceof Paused) {
      // It did not die, so this does not count as one of its starts.
      mark.starts--;
      noteMinutes();
      throw error;
    }
    keep("result.json", {
      ...header,
      login: mark.login,
      session,
      error: error instanceof Error ? error.message : String(error),
      ...outcome(),
    });
    // Without a login, or out of its limits, another try would end the same way.
    if (options.mark && (error instanceof RunOver || error instanceof NoLogin))
      dropMark(options.mark);
    else noteMinutes();
    throw error;
  } finally {
    clearInterval(noting);
    minutes.end();
    leavePlace(id);
    server?.close();
  }
}
