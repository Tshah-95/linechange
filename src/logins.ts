import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { config, type Provider } from "./config.js";

// The logins agents run on, taken in turn: your own, each signed in by its provider's own command. A run
// stays on one login while it can; one that is refused rests until its window resets, and the run goes
// on, from where it was, with the next.

/** `path` is the folder it is signed in to, and `name` that folder's own name. One that is an API key has
 * a folder here for its conversations; `keyIn`, and its name, is the environment variable it is in. */
export type Login = { provider: Provider; name: string; path: string; keyIn?: string };

const REST_WITHOUT_RESET_MS = 30 * 60_000;
/** Too many requests at once passes by itself. */
const REST_CROWDED_MS = 60_000;

/** A login refused for its limit. `began` says the agent had already acted. */
export class LoginLimited extends Error {
  constructor(
    readonly login: string,
    readonly resetsAt: number | null,
    readonly began: boolean,
    readonly crowded = false,
  ) {
    super(
      `${login} is at its limit${resetsAt ? ` until ${new Date(resetsAt).toLocaleString()}` : ""}.`,
    );
  }
}

/** A login whose sign-in has ended, or a key that is refused. It is tried again after half an hour. */
export class SignedOut extends LoginLimited {
  constructor(login: string) {
    super(login, null, false);
    this.message = `${login} is signed out, or its key is refused.`;
  }
}

export class NoLogin extends Error {}

export const loginsOf = (provider: Provider): Login[] =>
  config().logins[provider].flatMap((login) => {
    if (typeof login === "object") {
      const { keyIn } = login;
      const path = join(config().state, "keys", provider, keyIn);
      return process.env[keyIn] ? { provider, name: keyIn, path, keyIn } : [];
    }
    return existsSync(provider === "codex" ? join(login, "auth.json") : login)
      ? { provider, name: basename(login), path: login }
      : [];
  });

/** The key of a login that is one. It goes to the provider's program and to nothing the agent runs. */
export const keyOf = (login: Login) => (login.keyIn ? process.env[login.keyIn] : undefined);

/** What every worker knows of the logins: which rest until when, and whose turn is next. A file, since
 * one worker's refusal is news to the others. Two that write at once lose a turn, and no more. */
type Known = {
  rest: Record<string, { until: number; out: boolean }>;
  turn: Record<string, number>;
};
const knownFile = () => join(config().state, "logins.json");
const known = (): Known => {
  try {
    return JSON.parse(readFileSync(knownFile(), "utf8"));
  } catch {
    return { rest: {}, turn: {} };
  }
};
const tell = (change: (now: Known) => void) => {
  const now = known();
  change(now);
  const file = knownFile();
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const part = `${file}.${process.pid}`;
  writeFileSync(part, JSON.stringify(now));
  renameSync(part, file);
};

export function rest(login: Login, limited: LoginLimited) {
  const out = limited instanceof SignedOut;
  const until =
    limited.resetsAt && limited.resetsAt > Date.now()
      ? limited.resetsAt
      : Date.now() + (limited.crowded ? REST_CROWDED_MS : REST_WITHOUT_RESET_MS);
  tell((now) => {
    now.rest[login.path] = { until, out };
  });
}

const openIn = (now: Known, login: Login) => (now.rest[login.path]?.until ?? 0) <= Date.now();

/** Whose turn it is. `last` is the login a conversation is on: it stays there while that is open, where
 * its prompt is still cached, unless that is a key and a subscription is open again. */
export function nextLogin(
  provider: Provider,
  may: (login: Login) => boolean = () => true,
  last?: string,
): Login {
  const all = loginsOf(provider).filter(may);
  const now = known();
  const turn = now.turn[provider] ?? 0;
  const every = all.filter((l) => openIn(now, l));
  const subscriptions = every.filter((l) => !l.keyIn);
  const open = subscriptions.length ? subscriptions : every;
  const held = last && open.find((l) => l.name === last);
  if (held) return held;
  const login = open[turn % Math.max(1, open.length)];
  if (login) {
    tell((n) => {
      n.turn[provider] = turn + 1;
    });
    return login;
  }
  // One that is signed out comes back by a person's hand and by no wait.
  const resting = all.filter((l) => !now.rest[l.path]?.out);
  if (!resting.length)
    throw new NoLogin(
      `No ${provider} login here is ${all.length ? "signed in" : "one it may use"}.`,
    );
  const until = Math.min(...resting.map((l) => now.rest[l.path]?.until ?? 0));
  throw new LoginLimited(`Every ${provider} login`, until, false);
}

/** The Claude Code settings that pick a login. macOS keeps the default folder's sign-in under a
 * name of its own, found only when the folder is not named. */
export const claudeEnv = (login: Login): Record<string, string> => {
  const key = keyOf(login);
  return {
    ...(login.path === join(homedir(), ".claude") ? {} : { CLAUDE_CONFIG_DIR: login.path }),
    ...(key ? { ANTHROPIC_API_KEY: key } : {}),
  };
};

const codexState = () => join(config().state, "codex");
/** The conversations of every Codex login, in one place, so one can go on where another ran out. */
export function codexSessions(): string {
  const shared = join(codexState(), "sessions");
  mkdirSync(shared, { recursive: true, mode: 0o700 });
  return shared;
}

/** Where a Claude login keeps a conversation: a folder for each folder worked in, a file for each. */
export function conversationOf(login: Login, session: string): string | undefined {
  const projects = join(login.path, "projects");
  if (!existsSync(projects)) return undefined;
  return readdirSync(projects)
    .map((folder) => join(projects, folder, `${session}.jsonl`))
    .find((path) => existsSync(path));
}

/** Puts a conversation where this login can go on with it. Codex's logins share theirs. Each of Claude's
 * keeps its own, so the newest copy any of them has is brought over, with the long tool answers that
 * stand in a folder beside it. */
export function carry(session: string, to: Login) {
  if (to.provider === "codex") return;
  const newest = loginsOf("claude")
    .flatMap((login) => conversationOf(login, session) ?? [])
    .map((path) => ({ path, real: realpathSync(path), at: statSync(path).mtimeMs }))
    .sort((a, b) => b.at - a.at)[0];
  // Nowhere: Claude says so itself when it is asked to go on.
  if (!newest) return;
  const folder = join(to.path, "projects", basename(dirname(newest.path)));
  const file = join(folder, basename(newest.path));
  // The two may keep one folder between them.
  if (existsSync(file) && realpathSync(file) === newest.real) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const beside = newest.path.slice(0, -".jsonl".length);
  if (existsSync(beside)) cpSync(beside, join(folder, session), { recursive: true });
  cpSync(newest.path, `${file}.part`);
  renameSync(`${file}.part`, file);
}

/** A Codex home for agents on this login: the sign-in and its lock are links to the real ones, so a
 * refreshed sign-in is saved where every other Codex reads it. The real home would also bring its
 * AGENTS.md, skills and servers into every agent. */
export function codexHome(login: Login): string {
  const home = join(codexState(), login.name);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const file of login.keyIn ? [] : ["auth.json", "auth.lock"]) {
    const link = join(home, file);
    const there = lstatSync(link, { throwIfNoEntry: false });
    if (there && !there.isSymbolicLink())
      throw new Error(`${link} should be a link to ${login.path}; look before removing it.`);
    if (!there) symlinkSync(join(login.path, file), link);
  }
  const sessions = join(home, "sessions");
  const there = lstatSync(sessions, { throwIfNoEntry: false });
  if (there && !there.isSymbolicLink()) {
    // From before they were shared.
    cpSync(sessions, codexSessions(), { recursive: true });
    renameSync(sessions, `${sessions}-before`);
  }
  if (!there?.isSymbolicLink()) symlinkSync(codexSessions(), sessions);
  return home;
}
