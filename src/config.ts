import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// What differs between one person's machine and another's, in one place. Everything has a value that
// works with one Claude login and one Codex login; `configure` changes what should be otherwise.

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

/** An API key, by the name of the environment variable it is in: the key itself is never written here. */
export type ApiKey = { keyIn: string };

export type Config = {
  /** Where runs and workflow steps are kept. What agents read can be private, so it stays here. */
  folder: string;
  /** Which logins are resting and whose turn is next; and the homes Codex agents run in. */
  state: string;
  /** Your own logins: a subscription by the folder its provider's command signed in to (CLAUDE_CONFIG_DIR,
   * CODEX_HOME), or an API key. They are taken in turn, and a run whose login reaches its limit goes on
   * with the next. A key is billed by use, so it is taken only while every subscription rests. */
  logins: Record<Provider, (string | ApiKey)[]>;
  /** Agents at once on each login. */
  atOnce: Record<Provider, number>;
  /** Places on each provider that one kind of agent leaves to the others, however many of it wait. */
  leave: Record<Provider, number>;
  /** An agent asks for a grade, never a model, so moving every agent to a new model is one line, and the
   * same agent can run on either provider. */
  models: Record<Grade, Record<Provider, string>>;
  /** List prices beside those of src/price.ts, by model. A model without one is refused. */
  prices: Record<string, Price>;
  /** Folders out of every agent's sight, unless its `access` names something inside them. */
  hide: string[];
  /** Folders inside those that hold programs its commands need. */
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

const usual = (): Config => ({
  folder: home(".linechange"),
  state: home(".linechange/state"),
  logins: { claude: [home(".claude")], codex: [home(".codex")] },
  atOnce: { claude: 15, codex: 15 },
  leave: { claude: 0, codex: 0 },
  models: {
    /** Judgment, reading that others rely on, settling a disagreement. */
    best: { claude: "claude-opus-5-6", codex: "gpt-6.2-sol" },
    /** Steady work over many items. */
    good: { claude: "claude-sonnet-5-6", codex: "gpt-6.1-terra" },
    /** Small, plain jobs. */
    fast: { claude: "claude-haiku-5-5", codex: "gpt-6-luna" },
  },
  prices: {},
  hide: [homedir(), "/Volumes", "/media", ...drives()],
  programs: [
    ".local/share/mise",
    ".local/bin",
    ".bun/bin",
    ".cargo/bin",
    ".rustup",
    ".nvm",
    ".volta",
  ].map((path) => home(path)),
});

let now: Config | null = null;
export function config(): Config {
  now ??= usual();
  return now;
}
/** Called once, before anything runs. What is not given stays as it is. */
export function configure(given: Partial<Config>): Config {
  for (const login of Object.values(given.logins ?? {}).flat())
    if (typeof login === "object" && !/^\w+$/.test(login.keyIn))
      throw new Error("`keyIn` is the name of an environment variable, not the key itself.");
  now = { ...config(), ...given };
  return now;
}

export const runsFolder = () => join(config().folder, "runs");
export const stepsFolder = () => join(config().folder, "steps");
