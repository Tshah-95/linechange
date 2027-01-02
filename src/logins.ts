import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { config, type Open, type Provider } from "./config.js";
import { type Desk, restLogin, takePlace, weekOf } from "./ledger.js";
import { NPX, putInPlace, WINDOWS } from "./paths.js";

// The logins agents run on: your own, each signed in by its provider's own command. Which one an agent
// gets is `spread` in the config. A run stays on one login while it can; one that is refused rests until
// its window resets, and the run goes on, from where it was, with another.

/** `path` is the folder it is signed in to, and `name` that folder's own name. One that is an API key has
 * a folder here for its conversations; `keyIn`, and its name, is the environment variable it is in. */
export type Login = {
  provider: Provider;
  name: string;
  path: string;
  keyIn?: string;
  /** Agents at once on it. */
  atOnce: number;
};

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
/** Each login that is open has as many agents as it takes. */
export class LoginsFull extends Error {}

export const loginsOf = (provider: Provider): Login[] => {
  const { logins } = config();
  return logins[provider].flatMap((said) => {
    const login = typeof said === "string" ? { folder: said } : said;
    const { atOnce = logins.atOnce } = login;
    if ("keyIn" in login) {
      const { keyIn } = login;
      const path = join(config().state, "keys", provider, keyIn);
      return process.env[keyIn] ? [{ provider, name: keyIn, path, keyIn, atOnce }] : [];
    }
    const path = login.folder;
    return existsSync(provider === "codex" ? join(path, "auth.json") : path)
      ? [{ provider, name: basename(path), path, atOnce }]
      : [];
  });
};
/** Agents a provider's logins take together. Keys stand in for subscriptions, and add none beside them. */
export const placesOf = (provider: Provider): number => {
  const all = loginsOf(provider);
  const subscriptions = all.filter((l) => !l.keyIn);
  return (subscriptions.length ? subscriptions : all).reduce((n, l) => n + l.atOnce, 0);
};

/** The key of a login that is one. It goes to the provider's program and to nothing the agent runs. */
export const keyOf = (login: Login) => (login.keyIn ? process.env[login.keyIn] : undefined);

export function rest(login: Login, limited: LoginLimited) {
  const until =
    limited.resetsAt && limited.resetsAt > Date.now()
      ? limited.resetsAt
      : Date.now() + (limited.crowded ? REST_CROWDED_MS : REST_WITHOUT_RESET_MS);
  restLogin(login.path, until, limited instanceof SignedOut);
}

const HOUR = 3_600_000;
/** How fast a login has to be used for its week to end with nothing left: percent an hour. One that is not known,
 * or whose week is over, has a whole week. */
function pace({ used, resetsAt }: Open): number {
  const now = Date.now();
  if (used === null || resetsAt === null || resetsAt <= now) return 100 / 168;
  return Math.max(100 - used, 0.1) / Math.max((resetsAt - now) / HOUR, 1);
}

/** One of those that have a place, as `spread` says. */
function spreadOver(logins: Login[], desk: Desk): Login {
  const { spread } = config().logins;
  const open: Open[] = logins.map(({ provider, name, path, atOnce }) => ({
    ...{ provider, name, path, atOnce },
    atWork: desk.atWork(path),
    used: weekOf(path)?.used ?? null,
    resetsAt: weekOf(path)?.resetsAt ?? null,
  }));
  // Beginning each time with another, so that equals take turns.
  const from = desk.turn % open.length;
  const turned = [...open.slice(from), ...open.slice(0, from)];
  // Where no login says what it has left, by their places.
  const byPace = spread === "left" && open.some((o) => o.used !== null);
  const share = (o: Open) => (byPace ? (o.atWork + 1) / pace(o) : o.atWork / o.atOnce);
  const chosen =
    typeof spread === "function"
      ? spread(open)
      : spread === "fill"
        ? open[0]
        : spread === "turns"
          ? turned[0]
          : turned.reduce((a, b) => (share(b) < share(a) ? b : a));
  const login = logins.find((l) => l.path === chosen?.path);
  if (!login) throw new Error("`spread` has to give back one of the logins it was given.");
  return login;
}

/** The login a run works on, with a place on it that is the run's until `leavePlace`. `last` is the one
 * its conversation is on: it stays there while that is open, where its prompt is still cached, unless
 * that is a key and a subscription is open again. */
export function nextLogin(
  provider: Provider,
  run: { id: string; workflow: string },
  may: (login: Login) => boolean = () => true,
  last?: string,
): Login {
  const all = loginsOf(provider).filter(may);
  return takePlace(provider, run, (desk) => {
    const every = all.filter((l) => (desk.rest(l.path)?.until ?? 0) <= Date.now());
    const subscriptions = every.filter((l) => !l.keyIn);
    const open = subscriptions.length ? subscriptions : every;
    const room = open.filter((l) => desk.mine === l.path || desk.atWork(l.path) < l.atOnce);
    if (room.length) return room.find((l) => l.name === last) ?? spreadOver(room, desk);
    if (open.length) throw new LoginsFull(`Every open ${provider} login has all it takes.`);
    // One that is signed out comes back by a person's hand and by no wait.
    const resting = all.filter((l) => !desk.rest(l.path)?.out);
    if (!resting.length)
      throw new NoLogin(
        all.length
          ? `Nobody is signed in to ${provider} here (${all.map((l) => l.name).join(", ")}). \`${NPX} linechange doctor\` says how to sign in.`
          : `There is no ${provider} login here${loginsOf(provider).length ? " that it may use" : ""}. Sign in with \`${NPX} linechange login ${provider}\`.`,
      );
    const until = Math.min(...resting.map((l) => desk.rest(l.path)?.until ?? 0));
    throw new LoginLimited(`Every ${provider} login`, until, false);
  });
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
  putInPlace(`${file}.part`, file);
}

/** What a person has to do before Windows lets a program make a link to a file. */
export const DEVELOPER_MODE =
  'Turn on Developer Mode in Windows (search Settings for "developer"), so that Codex agents can share your sign-in through a link';
function linkTo(real: string, link: string) {
  try {
    symlinkSync(real, link, "file");
  } catch (error) {
    if (!WINDOWS || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    throw new NoLogin(`${DEVELOPER_MODE}.`);
  }
}
/** Whether this machine lets us make such a link. */
export function mayLink(): boolean {
  mkdirSync(codexState(), { recursive: true, mode: 0o700 });
  const link = join(codexState(), `link-${process.pid}`);
  try {
    symlinkSync(join(codexState(), "nothing"), link, "file");
    rmSync(link, { force: true });
    return true;
  } catch {
    return false;
  }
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
    if (!there) linkTo(join(login.path, file), link);
  }
  const sessions = join(home, "sessions");
  const there = lstatSync(sessions, { throwIfNoEntry: false });
  if (there && !there.isSymbolicLink()) {
    // From before they were shared.
    cpSync(sessions, codexSessions(), { recursive: true });
    renameSync(sessions, `${sessions}-before`);
  }
  if (!there?.isSymbolicLink()) symlinkSync(codexSessions(), sessions, "junction");
  return home;
}
