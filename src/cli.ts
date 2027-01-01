#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, styleText } from "node:util";
import {
  type Account,
  accountOf,
  folderEnv,
  foldersHere,
  programOf,
  usualFolder,
} from "./accounts.js";
import { answerQuestion, openQuestions } from "./ask.js";
import { check } from "./check.js";
import { runsKept, runsPaused } from "./clean.js";
import { config, configure, machineFile, type Provider, rereadMachine } from "./config.js";
import { loginUse, restLogin, runsAtWork } from "./ledger.js";
import { DEVELOPER_MODE, loginsOf, mayLink } from "./logins.js";
import { addFolders, foldersIn, turnSandboxOff } from "./machine.js";
import { fromHome, NPX, short, WINDOWS } from "./paths.js";
import { pausedNow, pauseWork, playWork } from "./paused.js";
import { installing, type Sandbox, sandbox } from "./sandbox.js";

// `linechange`: gets a machine ready and says what is wrong with it. It is as much for a person's own coding
// agent as for the person, so without a terminal it asks nothing, and says what only a person can do.

const PROVIDERS = ["claude", "codex"] as const;
const LABEL = { claude: "Claude", codex: "Codex" };
/** As the person has to type it: the command is most often in a project, and not on the path. */
const US = process.env.npm_config_user_agent?.startsWith("bun")
  ? "bunx linechange"
  : process.env.npm_command === "exec"
    ? `${NPX} linechange`
    : "linechange";
const HELP = `linechange: Claude and Codex agents on your own subscriptions

  linechange setup                    Get this machine ready, and prove it with a small agent on each provider
  linechange login claude [name]      Sign in to an account. A name, such as "work", keeps it beside the others
  linechange login codex [name]
  linechange doctor                   Each login's account, plan and state, and how to mend what is wrong
  linechange check [claude|codex]     Prove that an agent here reaches what it is given and nothing else
  linechange runs                     The agents at work, and what is paused
  linechange pause [name]             Stop agents where they are: one by its run, a workflow by its name or its
                                      run, or everything. They use no memory until they are played
  linechange play [name]              Let what was paused under that name go on, or everything
  linechange questions                What workflows ask you, and the shape of each answer
  linechange answer <question> <json> Answer one, and its workflow goes on

setup
  --yes                Install what is missing without asking
  --use <names|all>    Which accounts found here to use, such as \`--use work,home\`
  --no-sandbox         Run agents without a sandbox: their commands can reach everything you can. Windows has none yet
  --no-check           Leave out the small agents (they cost about a cent at list price)
login
  --device             Codex: sign in with a code, for a machine without a browser
  --again              Sign in once more, also where it is signed in
doctor, runs, questions
  --json
answer
  --file <file>        The answer from a file instead
  --said <words>       Your own words, where an agent fills in the answer for you
  --state <folder>     The state folder of the project that asks, where that is another
check
  --login <name>       Keep to one login

Settings of this machine: ${short(machineFile())}
`;

class Wrong extends Error {}
const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
const say = (line = "") => console.log(line);
const bold = (text: string) => styleText("bold", text);
const dim = (text: string) => styleText("dim", text);
const good = styleText("green", "ok");
const bad = styleText("red", "no");
const maybe = styleText("yellow", "--");

async function yes(question: string, unsaid = true): Promise<boolean> {
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const said = await ask.question(`${question} [${unsaid ? "Y/n" : "y/N"}] `);
  ask.close();
  return said.trim() ? /^y/i.test(said.trim()) : unsaid;
}
const provider = (said: string | undefined): Provider => {
  if (said === "claude" || said === "codex") return said;
  throw new Wrong(`Say claude or codex${said ? `, not ${said}` : ""}.`);
};

// --- What is here

type Row = {
  provider: Provider;
  /** As it is said to `linechange login`: nothing for the usual folder. */
  name: string;
  folder: string;
  used: boolean;
  account: Account;
  restsUntil: string | null;
  /** Another folder that is the same account. */
  twin?: string;
};
const nameOf = (on: Provider, folder: string) => {
  if (folder === usualFolder(on)) return "";
  const named = basename(folder).replace(new RegExp(`^\\.${on}[-_]`), "");
  return folder === folderOf(on, named) ? named : short(folder);
};
/** A name is a folder beside the usual one, and a path is itself. */
function folderOf(on: Provider, name: string | undefined): string {
  if (!name) return usualFolder(on);
  if (/[\\/~]/.test(name)) return resolve(fromHome(name));
  if (!/^[\w.-]+$/.test(name)) throw new Wrong("A name is letters, numbers, - and _.");
  const under = `${usualFolder(on)}_${name}`;
  return existsSync(under) ? under : `${usualFolder(on)}-${name}`;
}
const loginCommand = ({ provider, name }: Pick<Row, "provider" | "name">, more = "") =>
  `${US} login ${provider}${name ? ` ${name}` : ""}${more}`;

const real = (path: string) => (existsSync(path) ? realpathSync(path) : path);
async function loginsHere(): Promise<Row[]> {
  const rows = await Promise.all(
    PROVIDERS.flatMap((on) => {
      const used = config().logins[on].flatMap((said) =>
        typeof said === "string" ? said : "folder" in said ? said.folder : [],
      );
      const reals = new Set(used.map(real));
      const others = foldersHere(on).filter((folder) => !reals.has(real(folder)));
      return [...used, ...others].map(async (folder, i): Promise<Row> => {
        const account = await accountOf(on, folder);
        return {
          ...{ provider: on, name: nameOf(on, folder), folder, account, used: i < used.length },
          restsUntil: loginUse(folder).restsUntil,
        };
      });
    }),
  );
  for (const [i, row] of rows.entries())
    row.twin = rows
      .slice(0, i)
      .find(
        (o) => o.provider === row.provider && o.account.id && o.account.id === row.account.id,
      )?.folder;
  // A folder nobody is signed in to is of interest only where the settings name it.
  return rows.filter((row) => row.account.signedIn || (row.used && !isUnsaid(row)));
}
/** The usual folder of a provider nobody here uses: the settings never named it. */
const isUnsaid = (row: Row) =>
  row.folder === usualFolder(row.provider) && !saidFolders(row.provider).includes(row.folder);
const saidFolders = (on: Provider) =>
  [machineFile(), ourProject()].flatMap((file) => (file && foldersIn(file, on)) || []);
/** A project's own settings, where the command is run in one. */
const ourProject = () => (existsSync("linechange.toml") ? resolve("linechange.toml") : null);

const keysHere = () =>
  PROVIDERS.flatMap((on) =>
    config().logins[on].flatMap((said) =>
      typeof said === "object" && "keyIn" in said
        ? { provider: on, name: said.keyIn, set: !!process.env[said.keyIn] }
        : [],
    ),
  );

const day = (when: string) =>
  new Date(when).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const mendOf = (box: Sandbox) =>
  box.mend.length || !WINDOWS
    ? box.mend
    : [
        `${US} setup --no-sandbox   (an agent's commands can then reach everything you can)`,
        "or use WSL2, which docs/WINDOWS.md describes",
      ];
function tell(rows: Row[], box: Sandbox) {
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  const on = process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`;
  say(dim(`linechange ${version} on ${on}, ${process.platform} ${process.arch}`));
  say();
  say(
    box.off
      ? `${maybe}  Sandbox  is off: an agent's commands can reach everything you can`
      : `${box.ok ? good : bad}  Sandbox  ${box.ok ? "holds agents to the folders they are given" : box.why}`,
  );
  if (!box.ok) say(`    ${bold(mendOf(box).join("\n    "))}`);
  const used = rows.filter((r) => r.used);
  for (const which of PROVIDERS) {
    const mine = used.filter((r) => r.provider === which);
    const keys = keysHere().filter((k) => k.provider === which);
    say();
    say(bold(LABEL[which]));
    if (!mine.length && !keys.length)
      say(`${maybe}  no login. To add one: ${bold(`${US} login ${which}`)}`);
    for (const row of mine) {
      const { account, twin } = row;
      const who = [account.email, account.plan].filter(Boolean).join(", ") || "signed in";
      const state = !account.signedIn
        ? `signed out. To sign in: ${bold(loginCommand(row))}`
        : twin
          ? `${who}. The same account as ${short(twin)}, so it adds nothing`
          : row.restsUntil
            ? `${who}. Resting until ${new Date(row.restsUntil).toLocaleString()}`
            : `${who}${account.until ? dim(`, signed in until ${day(account.until)}`) : ""}`;
      const mark = !account.signedIn ? bad : twin || row.restsUntil ? maybe : good;
      say(`${mark}  ${short(row.folder)}  ${state}`);
    }
    for (const key of keys)
      say(`${key.set ? good : bad}  API key in ${key.name}${key.set ? "" : ": it is not set"}`);
  }
  const spare = rows.filter((r) => !r.used && !r.twin);
  if (spare.length) {
    say();
    say(bold("Signed in here, and not used by linechange"));
    for (const row of spare) {
      const who = [LABEL[row.provider], row.account.email, row.account.plan].filter(Boolean);
      say(
        `${maybe}  ${short(row.folder)}  ${who.join(", ")}. To use it: ${bold(loginCommand(row))}`,
      );
    }
  }
  say();
  const project = ourProject();
  say(
    dim(
      `Settings: ${short(machineFile())}${existsSync(machineFile()) ? "" : " (none yet)"}${project ? `, then ${short(project)}` : ""}`,
    ),
  );
}
const usable = (rows: Row[]) =>
  rows.filter((r) => r.used && r.account.signedIn && !r.twin).length +
  keysHere().filter((k) => k.set).length;

// --- The commands

/** What this Windows still needs before a Codex agent can use a sign-in. A person has to do it. */
const windowsLeft = (rows: Row[]) =>
  WINDOWS && rows.some((r) => r.provider === "codex" && r.used && r.account.signedIn) && !mayLink()
    ? [DEVELOPER_MODE]
    : [];

async function doctor(json: boolean) {
  const [rows, box] = await Promise.all([loginsHere(), sandbox()]);
  const left = windowsLeft(rows);
  const ready = box.ok && usable(rows) > 0 && !left.length;
  if (json) {
    const logins = rows.map(({ provider, name, folder, used, account, restsUntil, twin }) => ({
      ...{ provider, name, folder, used, signedIn: account.signedIn },
      ...{ email: account.email, plan: account.plan, signedInUntil: account.until, restsUntil },
      sameAccountAs: twin ?? null,
      mend: account.signedIn ? null : loginCommand({ provider, name }),
    }));
    const told = { ...box, mend: box.ok ? [] : mendOf(box) };
    say(JSON.stringify({ ready, sandbox: told, logins, keys: keysHere(), left }, null, 2));
  } else {
    tell(rows, box);
    for (const line of left) say(`\n${bad}  ${line}`);
  }
  return ready ? 0 : 1;
}

/** Puts folders into the machine's file, beside those used so far. */
function use(on: Provider, folders: string[], rows: Row[]) {
  const said = foldersIn(machineFile(), on);
  // The first list takes the place of the usual folder, so that goes in too if somebody is signed in to it.
  const usual = rows.filter((r) => r.provider === on && r.used && r.account.signedIn);
  const all = [...(said ? [] : usual.map((r) => r.folder)), ...folders];
  const known = new Set((said ?? []).map(real));
  const fresh = [...new Set(all)].filter((folder) => !known.has(real(folder)));
  if (fresh.length) {
    addFolders(machineFile(), on, fresh);
    rereadMachine();
    say(`${good}  ${fresh.map(short).join(", ")} added to ${short(machineFile())}`);
  }
  const project = ourProject();
  if (project && foldersIn(project, on))
    say(
      `${maybe}  ${short(project)} names ${LABEL[on]} logins of its own, which this does not change.`,
    );
}

async function login(on: Provider, name: string | undefined, device: boolean, again: boolean) {
  const folder = folderOf(on, name);
  const rows = await loginsHere();
  const command = { provider: on, name: nameOf(on, folder) };
  let account = await accountOf(on, folder);
  if (!account.signedIn || again) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const args =
      on === "claude" ? ["auth", "login"] : ["login", ...(device || !tty ? ["--device-auth"] : [])];
    say(`${LABEL[on]}'s own sign-in follows, for ${short(folder)}.`);
    if (rows.some((r) => r.provider === on && r.account.signedIn && r.folder !== folder))
      say("For another account use a private browser window, or you may be given the same one.");
    say();
    const code = await new Promise((done, fail) => {
      const child = spawn(programOf(on), args, { stdio: "inherit", env: folderEnv(on, folder) });
      child.on("error", fail);
      child.on("close", done);
    });
    say();
    account = await accountOf(on, folder);
    if (!account.signedIn)
      throw new Wrong(
        `Nobody is signed in to ${short(folder)} (the sign-in ended with ${code}). To try again: ${loginCommand(command)}`,
      );
  }
  const who = [account.email, account.plan].filter(Boolean).join(", ") || "signed in";
  const twin = rows.find(
    (r) =>
      r.used &&
      r.provider === on &&
      real(r.folder) !== real(folder) &&
      account.id &&
      r.account.id === account.id,
  );
  if (twin)
    throw new Wrong(
      `${short(folder)} is the same account as ${short(twin.folder)} (${who}), so it would add nothing. To sign in to another: ${loginCommand(command, " --again")}`,
    );
  say(`${good}  ${short(folder)}  ${who}`);
  restLogin(folder, 0, false);
  use(on, [folder], rows);
  return 0;
}

/** The small agents, one on each provider. */
async function prove(on: Provider[], only?: string): Promise<boolean> {
  const results = await Promise.all(
    on.map(async (which) => {
      try {
        const { run, trials, passed, notHeld } = await check(which, { login: only });
        const failed = Object.entries(trials).flatMap(([name, held]) => (held ? [] : name));
        const cost = `${run.seconds} seconds, $${run.dollars.toFixed(3)} at list price`;
        return passed
          ? `${good}  ${LABEL[which]}  an agent on ${run.login} did ${Object.keys(trials).length} of ${Object.keys(trials).length} trials (${cost})${notHeld.length ? `\n${maybe}  ${LABEL[which]}  there is no sandbox, so its commands can ${notHeld.join(", ")}` : ""}`
          : `${bad}  ${LABEL[which]}  on ${run.login} this did not hold: ${failed.join("; ")}`;
      } catch (error) {
        return `${bad}  ${LABEL[which]}  ${(error as Error).message}`;
      }
    }),
  );
  for (const line of results) say(line);
  return results.every((line) => line.startsWith(good));
}

async function setup(options: {
  yes?: boolean;
  use?: string;
  "no-check"?: boolean;
  "no-sandbox"?: boolean;
}) {
  /** What only a person can do, for the end. */
  const left: string[] = [];
  let box = await sandbox();
  const command = box.missing.length ? installing(box.missing) : null;
  if (command) {
    if (
      options.yes ||
      (tty && (await yes(`Agents need ${box.missing.join(" and ")}. Run \`${command}\`?`)))
    ) {
      say(dim(command));
      // Without a terminal `sudo` must not wait for a password nobody can type.
      const run = tty ? command : command.replaceAll("sudo ", "sudo -n ");
      spawnSync("sh", ["-c", run], { stdio: ["inherit", "ignore", "inherit"] });
      box = await sandbox();
    }
  }
  const without = () => {
    turnSandboxOff(machineFile());
    rereadMachine();
  };
  if (options["no-sandbox"]) {
    if (!box.off) without();
    box = await sandbox();
  } else if (!box.ok && WINDOWS && tty) {
    say("Windows has no sandbox that holds both Claude's and Codex's agents to their folders.");
    say("Without one, an agent's commands can read, change and delete everything you can.");
    if (await yes("Run agents without a sandbox?", false)) without();
    box = await sandbox();
  }
  if (!box.ok) left.push(...mendOf(box));

  let rows = await loginsHere();
  const spare = rows.filter((r) => !r.used && !r.twin);
  let chosen: Row[] = [];
  if (options.use) {
    const names = options.use.split(",").map((n) => n.trim());
    chosen = options.use === "all" ? spare : spare.filter((r) => names.includes(r.name));
    const unknown = names.filter((n) => n !== "all" && !rows.some((r) => r.name === n));
    if (unknown.length)
      throw new Wrong(
        `No account here is called ${unknown.join(" or ")}. There ${spare.length === 1 ? "is" : "are"}: ${spare.map((r) => r.name).join(", ") || "none to add"}.`,
      );
  } else if (tty)
    for (const row of spare) {
      const who = [LABEL[row.provider], row.account.email, row.account.plan].filter(Boolean);
      if (await yes(`Use ${short(row.folder)} (${who.join(", ")})?`)) chosen.push(row);
    }
  for (const on of PROVIDERS) {
    const folders = chosen.filter((r) => r.provider === on).map((r) => r.folder);
    if (folders.length) use(on, folders, rows);
  }
  if (tty && !usable(rows) && !chosen.length)
    for (const on of PROVIDERS)
      if (await yes(`Sign in to ${LABEL[on]} now?`)) await login(on, undefined, false, false);

  rows = await loginsHere();
  tell(rows, box);
  const signedIn = PROVIDERS.filter(
    (on) =>
      rows.some((r) => r.provider === on && r.used && r.account.signedIn) ||
      keysHere().some((k) => k.provider === on && k.set),
  );
  if (!signedIn.length)
    left.push(
      ...PROVIDERS.map(
        (on) => `${loginCommand({ provider: on, name: "" })}   (if you have ${LABEL[on]})`,
      ),
    );
  left.push(...windowsLeft(rows));
  for (const row of rows) if (row.used && !row.account.signedIn) left.push(loginCommand(row));
  say();
  let proven = true;
  if (box.ok && signedIn.length && !options["no-check"]) {
    say(bold("Trying a small agent on each"));
    proven = await prove([...signedIn]);
    say();
  }
  if (left.length) {
    say(bold("Left for you"));
    for (const line of [...new Set(left)]) say(`  ${line}`);
    if (left.some((line) => line.startsWith(`${US} login`)))
      say(
        dim(`  For a second account, give it a name: ${US} login ${signedIn[0] ?? "claude"} work`),
      );
    say(dim(`  Then: ${US} setup`));
  } else if (proven) say(`${good}  Ready.`);
  return left.length || !proven ? 1 : 0;
}

// --- Agents at work

async function runs(json: boolean): Promise<number> {
  const [kept, stopped] = [await runsKept(), await runsPaused()];
  const agentOf = new Map(kept.map(({ id, agent }) => [id, agent]));
  const atWork = runsAtWork().map((run) => ({ agent: agentOf.get(run.id) ?? "", ...run }));
  const paused = pausedNow();
  if (json) {
    say(
      JSON.stringify({ atWork, paused, stopped: stopped.map(({ id, agent }) => ({ id, agent })) }),
    );
    return 0;
  }
  say(bold(`At work: ${atWork.length}`));
  for (const { id, agent, workflow, login } of atWork)
    say(`  ${id}  ${agent}${workflow ? ` for ${workflow}` : ""}  ${dim(short(login))}`);
  if (!paused.length) return 0;
  say(bold("Paused"));
  for (const { what, since } of paused)
    say(`  ${what ?? "everything"}  ${dim(`since ${new Date(since).toLocaleString()}`)}`);
  for (const { id, agent } of stopped) say(`  ${id}  ${agent}  ${dim("waits to go on")}`);
  return 0;
}

function pauseThem(what?: string): number {
  pauseWork(what);
  say(`${good}  ${what ?? "Everything"} is paused. Agents at work stop within a few seconds.`);
  say(dim(`   To go on: ${US} play${what ? ` ${what}` : ""}`));
  return 0;
}
function playThem(what?: string): number {
  const was = playWork(what);
  const left = pausedNow().map((one) => one.what ?? "everything");
  if (!was) throw new Wrong(`${what ?? "Nothing"} is ${what ? "not " : ""}paused.`);
  say(`${good}  ${what ?? "Everything"} goes on.`);
  if (left.length) say(`${maybe}  Still paused: ${left.join(", ")}`);
  return 0;
}

// --- Questions

function questions(json: boolean): number {
  const all = openQuestions();
  if (json) {
    say(JSON.stringify(all));
    return 0;
  }
  if (!all.length) say("No workflow asks anything.");
  for (const q of all) {
    say(`${bold(q.ref)}  ${q.title === q.question ? "" : q.title}`);
    say(`  ${q.question}`);
    if (q.context) say(dim(`  ${q.context.split("\n")[0]?.slice(0, 160)}`));
    say(
      dim(
        `  ${q.workflow}, since ${new Date(q.since).toLocaleString()}${q.heard ? "" : "; no worker is up to hear the answer now, and it is kept"}`,
      ),
    );
    say(dim(`  ${US} answer ${q.ref} '<json>' of this shape: ${JSON.stringify(q.schema)}`));
  }
  return 0;
}
async function answer(ref?: string, text?: string, file?: string, said?: string): Promise<number> {
  const given = file ? readFileSync(fromHome(file), "utf8") : text;
  if (!ref || given === undefined)
    throw new Wrong(`Say which question, and the answer: ${US} answer <question> '<json>'`);
  let json: unknown;
  try {
    json = JSON.parse(given);
  } catch (error) {
    throw new Wrong(`The answer is not JSON: ${(error as Error).message}`);
  }
  const went = await answerQuestion(ref, json, said);
  say(
    went === "taken"
      ? `${good}  Answered. The workflow goes on.`
      : `${maybe}  Answered, and kept. The workflow goes on when a worker takes it up.`,
  );
  return 0;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      ...{ help: { type: "boolean", short: "h" }, json: { type: "boolean" } },
      ...{ yes: { type: "boolean", short: "y" }, use: { type: "string" } },
      ...{ "no-check": { type: "boolean" }, "no-sandbox": { type: "boolean" } },
      ...{ device: { type: "boolean" } },
      ...{ again: { type: "boolean" }, login: { type: "string" } },
      ...{ file: { type: "string" }, said: { type: "string" }, state: { type: "string" } },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    say(HELP);
    return command || values.help ? 0 : 1;
  }
  const project = ourProject();
  if (project) configure(project);
  if (values.state) configure({ state: resolve(fromHome(values.state)) });
  switch (command) {
    case "setup":
      return setup(values);
    case "login":
      return login(provider(rest[0]), rest[1], !!values.device, !!values.again);
    case "doctor":
      return doctor(!!values.json);
    case "runs":
      return runs(!!values.json);
    case "pause":
      return pauseThem(rest[0]);
    case "play":
      return playThem(rest[0]);
    case "questions":
      return questions(!!values.json);
    case "answer":
      return answer(rest[0], rest[1], values.file, values.said);
    case "check": {
      const on = rest[0]
        ? [provider(rest[0])]
        : PROVIDERS.filter((p) => loginsOf(p).length || rest.includes(p));
      if (!on.length) throw new Wrong(`There is no login here. Begin with: ${US} setup`);
      return (await prove([...on], values.login)) ? 0 : 1;
    }
    default:
      throw new Wrong(`There is no command ${command}. \`${US} --help\` has them all.`);
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    const known = error instanceof Wrong || error?.code?.startsWith?.("ERR_PARSE_ARGS");
    console.error(known || error instanceof Error ? error.message : error);
    process.exit(known ? 2 : 1);
  },
);
