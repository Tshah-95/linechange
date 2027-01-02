import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { amended, readSettings, type Settings } from "./settings.js";

// What differs between one person's machine and another's, in one place. Everything has a value that
// works with one Claude login and one Codex login. The machine's own file goes over that, where there is
// one, and `configure` over both, from a TOML file or from code.

export type Provider = "claude" | "codex";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export type Grade = "best" | "good" | "fast";

/** Dollars a million tokens. `long` applies to a whole call whose prompt is over that many tokens. */
export type Rate = {
  input: number;
  cached: number;
  write: number;
  writeHour: number;
  output: number;
};
export type Price = Rate & { long?: Rate & { over: number } };

/** A subscription, by the folder its provider's command signed in to (CLAUDE_CONFIG_DIR, CODEX_HOME). */
export type Subscription = { folder: string; atOnce?: number };
/** An API key, by the name of the environment variable it is in: the key itself is never written here. */
export type ApiKey = { keyIn: string; atOnce?: number };

/** A login that can take an agent now, and how many it has. */
export type Open = {
  provider: Provider;
  name: string;
  path: string;
  atWork: number;
  atOnce: number;
  /** The percentage of its week it had used when last asked, and when that week ends. Only known with
   * `spread = "left"`, or to whoever calls `usageLeft`. */
  used: number | null;
  resetsAt: number | null;
};
/** Which login the next agent goes to. `even`: the one with the smallest share of its places taken.
 * `turns`: each in turn. `fill`: the first that has a place, in the order they are listed.
 * `left`: by what each has left of its week and how soon that ends. Or your own. */
export type Spread = "even" | "turns" | "fill" | "left" | ((open: Open[]) => Open);

/** In any stretch of this length, and not by the clock. Dollars are at list price, as runs are priced. */
export type Amount = { agents?: number; dollars?: number };
export type Most = {
  /** Agents at work at the same moment. */
  atOnce?: number;
  perMinute?: Amount;
  perHour?: Amount;
  perDay?: Amount;
  perWeek?: Amount;
};
/** Over both providers, and over each of them. What is not said is not limited. */
export type Limit = Most & Partial<Record<Provider, Most>>;

export type Config = {
  /** Where runs and workflow steps are kept. What agents read can be private, so it stays here. */
  folder: string;
  /** How many days a run is kept after anything last happened in it. */
  keepDays: number | "forever";
  /** Which logins are resting, who is at work and what was used; and the homes Codex agents run in. */
  state: string;
  /** Your own logins: subscriptions by folder, or API keys. A run whose login reaches its limit goes on
   * with another. A key is billed by use, so it is taken only while every subscription rests. */
  logins: Record<Provider, (string | Subscription | ApiKey)[]> & {
    /** Agents at once on each login that does not say its own. */
    atOnce: number;
    spread: Spread;
  };
  /** Over every workflow together; `eachWorkflow` is for any one of them, and `workflows` for those named,
   * where what is not said is as in `eachWorkflow`. */
  limits: Limit & { eachWorkflow: Limit; workflows: Record<string, Limit> };
  /** What is opened when a workflow asks a person something, unless the question says its own: a thread of T3
   * Code. Without it a question is only in the list of `linechange questions`. */
  ask: { t3?: { project: string; provider?: string; model?: string } };
  /** What a step gets that does not say otherwise. */
  steps: {
    /** Tries after a failure. An agent goes on from its last action. */
    retries: number;
    /** How often one run is picked up, when its workers keep dying. */
    starts: number;
    /** How often an answer that does not fit its type goes back to the agent. */
    repairs: number;
    /** How often a step's `check` looks at its work. */
    rounds: number;
    /** Runs of one agent at once for one `part`. */
    eachPart: number;
    /** How long a step may wait for a place. */
    queue: string;
    codeRetries: number;
    codeTime: string;
    workflowTime: string;
  };
  /** Steps one worker takes at once, by what they are. */
  workers: { agents: number; code: number; workflows: number };
  /** An agent asks for a grade, never a model, so moving every agent to a new model is one line, and the
   * same agent can run on either provider. */
  models: Record<Grade, Record<Provider, string>>;
  /** List prices beside those of src/price.ts, by model. A model without one is refused. */
  prices: Record<string, Price>;
  /** Whether the system holds an agent's commands to its `access` and keeps them off the network. "off" lets
   * them reach whatever you can. Windows has none yet, so an agent with a shell runs there only when this
   * is "off". */
  sandbox: "on" | "off";
  /** Folders out of every agent's sight, unless its `access` names something inside them. Yours are added
   * to the home folder and the drives, which always are. */
  hide: string[];
  /** Folders inside those that hold programs its commands need. Yours are added too. */
  programs: string[];
};

const home = (...path: string[]) => join(homedir(), ...path);

/** The Windows drives, as WSL shows them. The rest of /mnt holds what its network needs. */
const drives = () =>
  existsSync("/mnt")
    ? readdirSync("/mnt")
        .filter((name) => !name.startsWith("wsl"))
        .map((name) => join("/mnt", name))
    : [];

/** Where everything of ours is on this machine, its settings file first. */
export const ourHome = () => process.env.LINECHANGE_HOME ?? home(".linechange");
export const machineFile = () => join(ourHome(), "settings.toml");

const usual = (): Config => ({
  folder: ourHome(),
  keepDays: 30,
  state: join(ourHome(), "state"),
  logins: { claude: [home(".claude")], codex: [home(".codex")], atOnce: 15, spread: "even" },
  limits: { eachWorkflow: {}, workflows: {} },
  ask: {},
  steps: {
    retries: 3,
    starts: 6,
    repairs: 2,
    rounds: 3,
    eachPart: 8,
    queue: "72h",
    codeRetries: 2,
    codeTime: "2h",
    workflowTime: "168h",
  },
  workers: { agents: 30, code: 8, workflows: 200 },
  models: {
    /** Judgment, reading that others rely on, settling a disagreement. */
    best: { claude: "claude-opus-5-6", codex: "gpt-6.2-sol" },
    /** Steady work over many items. */
    good: { claude: "claude-sonnet-5-6", codex: "gpt-6.1-terra" },
    /** Small, plain jobs. */
    fast: { claude: "claude-haiku-5-5", codex: "gpt-6-luna" },
  },
  prices: {},
  sandbox: "on",
  hide: [homedir(), "/Volumes", "/media", ...drives()],
  programs: [
    ".local/share/mise",
    ".local/bin",
    ".bun/bin",
    ".cargo/bin",
    ".rustup",
    ".nvm",
    ".volta",
    ".local/share/fnm",
  ]
    .map((path) => home(path))
    // And the one this runs on, wherever that is.
    .concat(dirname(process.execPath)),
});

/** What was given, in order: the later has the last word. */
type Given = { said: Settings; file?: string; changed?: number };
const given: Given[] = [];
let now: Config | null = null;
let looked = 0;

const fromFile = (file: string): Given => ({
  said: readSettings(file),
  file,
  changed: statSync(file, { throwIfNoEntry: false })?.mtimeMs,
});
let begun = false;
function build(): Config {
  if (!begun) {
    begun = true;
    if (existsSync(machineFile())) given.unshift(fromFile(machineFile()));
  }
  return given.reduce((all, { said }) => amended(all, said), usual());
}

/** A file is looked at again when it has changed, so a limit can be moved while agents work. Where runs
 * and state are kept stays as it was until a restart. One that no longer reads is passed over. */
function look(was: Config): Config {
  if (Math.abs(Date.now() - looked) < 1000) return was;
  looked = Date.now();
  let changed = false;
  for (const one of given) {
    const { file } = one;
    const at = file && statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (!file || !at || at === one.changed) continue;
    one.changed = at;
    try {
      one.said = readSettings(file);
      changed = true;
    } catch (error) {
      console.error(`${(error as Error).message}\nThe settings stay as they were.`);
    }
  }
  return changed ? { ...build(), folder: was.folder, state: was.state } : was;
}

export function config(): Config {
  now = now ? look(now) : build();
  return now;
}
/** Takes up the machine's file as it is now, also where it was not there before. */
export function rereadMachine() {
  const at = given.findIndex((one) => one.file === machineFile());
  if (at >= 0) given.splice(at, 1);
  begun = false;
  now = build();
}
/** Called before anything runs, with a TOML file or the settings themselves. What is not given stays as
 * it is, down to the single number. */
export function configure(settings: string | Settings): Config {
  if (typeof settings === "string") {
    given.push(fromFile(settings));
  } else {
    for (const login of [settings.logins?.claude, settings.logins?.codex].flatMap((l) => l ?? []))
      if (typeof login === "object" && "keyIn" in login && !/^\w+$/.test(login.keyIn))
        throw new Error("`keyIn` is the name of an environment variable, not the key itself.");
    given.push({ said: settings });
  }
  now = build();
  return now;
}

export const runsFolder = () => join(config().folder, "runs");
export const stepsFolder = () => join(config().folder, "steps");
