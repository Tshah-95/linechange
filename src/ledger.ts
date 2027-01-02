import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { type Amount, config, type Limit, type Provider } from "./config.js";
import { thisWorker } from "./mark.js";
import { areThere, type Proc } from "./processes.js";

// What every worker on this machine has to agree on: who is at work on which login, which logins rest,
// and how many agents began and what they used, by the minute. The engine holds the limits on agents at
// once (src/hatchet.ts); those over a stretch of time are held here, since only here is it known what a
// run cost.

const MINUTE = 60_000;
const WINDOWS = {
  perMinute: MINUTE,
  perHour: 60 * MINUTE,
  perDay: 1440 * MINUTE,
  perWeek: 7 * 1440 * MINUTE,
} as const;
/** One that waits says so each time it looks. After this long without a word it has gone. */
const GONE = 5 * MINUTE;

const TABLES = `
create table if not exists places (run text primary key, login text not null, provider text not null, workflow text not null, pid integer not null, began text not null) strict;
create table if not exists rests (login text primary key, until real not null, out integer not null) strict;
create table if not exists weeks (login text primary key, used real, resets real, at real not null) strict;
create table if not exists turns (provider text primary key, turn integer not null) strict;
create table if not exists begun (n integer primary key, run text not null unique, workflow text not null, provider text not null, at real not null, went integer not null, seen real not null) strict;
create index if not exists begun_at on begun (at);
create table if not exists used (run text not null, workflow text not null, provider text not null, at real not null, dollars real not null) strict;
create index if not exists used_at on used (at);
create index if not exists used_run on used (run);
create table if not exists held (what text primary key, at real not null) strict;
create table if not exists asks (ref text primary key, at real not null, seen real not null, until real, state text not null, workflow text not null, run text not null, title text not null, question text not null, context text not null, schema text not null, answer text, said text, wrong text, opened text, tell text, told real) strict;
create table if not exists cleaned (n integer primary key check (n = 1), at real not null) strict;
`;

/** Columns a ledger of an earlier version has not. Of two workers that start at once, the second finds them there. */
function later(d: DatabaseSync) {
  const has = (
    d.prepare("select name from pragma_table_info('asks')").all() as { name: string }[]
  ).map(({ name }) => name);
  for (const [name, type] of [
    ["tell", "text"],
    ["told", "real"],
  ] as const)
    if (!has.includes(name))
      try {
        d.exec(`alter table asks add column ${name} ${type}`);
      } catch (error) {
        if (!/duplicate column/.test((error as Error).message)) throw error;
      }
}

/** Node 22 warns that its SQLite is new each time it is loaded, which is nothing a person can act on. */
function sqlite() {
  const warn = process.emitWarning;
  process.emitWarning = () => {};
  try {
    return createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  } finally {
    process.emitWarning = warn;
  }
}

const open = new Map<string, DatabaseSync>();
export function db(): DatabaseSync {
  const { state } = config();
  let one = open.get(state);
  if (!one) {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    one = new (sqlite().DatabaseSync)(join(state, "ledger.db"));
    one.exec(
      "pragma busy_timeout = 10000; pragma journal_mode = wal; pragma synchronous = normal;",
    );
    one.exec(TABLES);
    later(one);
    open.set(state, one);
  }
  return one;
}

/** Reads and writes as one: of two that want the last place, one gets it. */
function alone<T>(work: (d: DatabaseSync) => T): T {
  const d = db();
  d.exec("begin immediate");
  try {
    const done = work(d);
    d.exec("commit");
    return done;
  } catch (error) {
    d.exec("rollback");
    throw error;
  }
}

// --- Logins

/** What is known of a provider's logins as an agent looks for one. */
export type Desk = {
  atWork: (login: string) => number;
  rest: (login: string) => { until: number; out: boolean } | undefined;
  turn: number;
  /** The login this run has a place on already. */
  mine?: string;
};
let swept = 0;
/** Gives `choose` the desk, and the run the place it chooses. */
export function takePlace<T extends { path: string }>(
  provider: Provider,
  run: { id: string; workflow: string },
  choose: (desk: Desk) => T,
): T {
  // Places of workers that are gone. It asks the system for its processes, so not each time.
  if (Date.now() - swept > 5_000) {
    swept = Date.now();
    const held = db().prepare("select distinct pid, began from places").all() as Proc[];
    const here = new Set(areThere(held).map((p) => `${p.pid} ${p.began}`));
    for (const { pid, began } of held)
      if (!here.has(`${pid} ${began}`))
        db().prepare("delete from places where pid = ? and began = ?").run(pid, began);
  }
  const { pid, began } = thisWorker();
  return alone((d) => {
    const held = d.prepare("select run, login from places where provider = ?").all(provider) as {
      run: string;
      login: string;
    }[];
    const others = held.filter((h) => h.run !== run.id);
    const turn = (d.prepare("select turn from turns where provider = ?").get(provider) as
      | { turn: number }
      | undefined) ?? { turn: 0 };
    const chosen = choose({
      atWork: (login) => others.filter((h) => h.login === login).length,
      rest: (login) => {
        const row = d.prepare("select until, out from rests where login = ?").get(login) as
          | { until: number; out: number }
          | undefined;
        return row && { until: row.until, out: !!row.out };
      },
      turn: turn.turn,
      mine: held.find((h) => h.run === run.id)?.login,
    });
    if (held.find((h) => h.run === run.id)?.login !== chosen.path)
      d.prepare(
        "insert into turns values (?, 1) on conflict (provider) do update set turn = turn + 1",
      ).run(provider);
    d.prepare("insert or replace into places values (?, ?, ?, ?, ?, ?)").run(
      run.id,
      chosen.path,
      provider,
      run.workflow,
      pid,
      began,
    );
    return chosen;
  });
}
/** Another worker may have taken the run over, and its place is then theirs. */
export const leavePlace = (run: string) =>
  db().prepare("delete from places where run = ? and pid = ?").run(run, process.pid);

export const restLogin = (login: string, until: number, out: boolean) =>
  db()
    .prepare("insert or replace into rests values (?, ?, ?)")
    .run(login, until, out ? 1 : 0);

/** How much of its week a login had used when it was last asked, by `at`. */
export const weekOf = (login: string) =>
  db().prepare("select used, resets as resetsAt, at from weeks where login = ?").get(login) as
    | { used: number | null; resetsAt: number | null; at: number }
    | undefined;
export const keepWeek = (login: string, week: { used: number | null; resetsAt: number | null }) => {
  db()
    .prepare("insert or replace into weeks values (?, ?, ?, ?)")
    .run(login, week.used, week.resetsAt, Date.now());
};

/** Agents at work now, as this machine's workers say. */
export const runsAtWork = () =>
  (
    db().prepare("select run, workflow, login from places order by rowid").all() as {
      run: string;
      workflow: string;
      login: string;
    }[]
  ).map(({ run, ...rest }) => ({ id: run, ...rest }));

/** Whether nobody has cleaned up for this long. Whoever is told so is the one to do it. */
export const cleaningIsDue = (every: number): boolean =>
  alone((d) => {
    const last = d.prepare("select at from cleaned").get() as { at: number } | undefined;
    if (last && Date.now() - last.at < every) return false;
    d.prepare("insert or replace into cleaned values (1, ?)").run(Date.now());
    return true;
  });

// --- Limits over time

/** What a run is counted under. One that no workflow started has an empty name there. */
export type About = { run: string; workflow: string; provider: Provider };

const filled = (a: Limit = {}, b: Limit = {}): Limit => ({
  ...a,
  ...b,
  claude: { ...a.claude, ...b.claude },
  codex: { ...a.codex, ...b.codex },
});
/** The limit on one workflow: what is said of it by name, and of every workflow where that says nothing. */
export function limitOf(workflow: string): Limit {
  const { eachWorkflow, workflows } = config().limits;
  return workflow ? filled(eachWorkflow, workflows[workflow]) : {};
}

type Scope = { workflow?: string; provider?: Provider };
type Window = Scope & { per: keyof typeof WINDOWS; most: Amount };
function windows(workflow: string, provider: Provider): Window[] {
  const all = config().limits;
  const one = limitOf(workflow);
  const places: [Limit | Limit[Provider], Scope][] = [
    [all, {}],
    [all[provider], { provider }],
    [one, { workflow }],
    [one[provider], { workflow, provider }],
  ];
  return places.flatMap(([limit, scope]) =>
    (Object.keys(WINDOWS) as (keyof typeof WINDOWS)[]).flatMap((per) => {
      const most = limit?.[per];
      return most ? [{ ...scope, per, most }] : [];
    }),
  );
}
const within = ({ workflow, provider }: Scope) => ({
  where: `${workflow === undefined ? "" : " and workflow = ?"}${provider ? " and provider = ?" : ""}`,
  by: [...(workflow === undefined ? [] : [workflow]), ...(provider ? [provider] : [])],
});

/** The moment the last of these windows lets one more begin. `n` is its number in the line: those that
 * went count, and those that wait before it. */
function opensAt(d: DatabaseSync, about: About, n: number | null, now: number): number {
  let at = now;
  for (const window of windows(about.workflow, about.provider)) {
    const { where, by } = within(window);
    const length = WINDOWS[window.per];
    const { agents, dollars } = window.most;
    if (agents) {
      const before = d
        .prepare(
          `select at from begun where (went = 1 or n < ?) and run <> ?${where} order by at desc limit 1 offset ?`,
        )
        .get(n ?? Number.MAX_SAFE_INTEGER, about.run, ...by, agents - 1) as
        | { at: number }
        | undefined;
      if (before) at = Math.max(at, before.at + length);
    }
    if (dollars) {
      const rows = d
        .prepare(`select at, dollars from used where at > ?${where} order by at desc`)
        .all(now - length, ...by) as { at: number; dollars: number }[];
      let sum = 0;
      for (const row of rows) {
        sum += row.dollars;
        if (sum < dollars) continue;
        at = Math.max(at, row.at + length);
        break;
      }
    }
  }
  return at;
}

/** Whether a run may begin: null if so, and it is counted from now. Otherwise when to look again, and it
 * has its place in the line. One that began before goes on, whatever the limits say now. */
export function mayBegin(about: About): number | null {
  return alone((d) => {
    const now = Date.now();
    const old = d.prepare("select n, went from begun where run = ?").get(about.run) as
      | { n: number; went: number }
      | undefined;
    if (old?.went) return null;
    d.prepare("delete from begun where went = 0 and seen < ?").run(now - GONE);
    const at = opensAt(d, about, old?.n ?? null, now);
    const went = at <= now;
    d.prepare(
      `insert into begun (run, workflow, provider, at, went, seen) values (?, ?, ?, ?, ?, ?)
       on conflict (run) do update set at = excluded.at, went = excluded.went, seen = excluded.seen`,
    ).run(about.run, about.workflow, about.provider, at, went ? 1 : 0, now);
    return went ? null : at;
  });
}

/** Waits for a run's turn, which comes sooner if a limit is raised or one before it gives up. */
export async function turnOf(about: About, signal?: AbortSignal): Promise<void> {
  for (;;) {
    const at = alone((d) => {
      const now = Date.now();
      const old = d.prepare("select n from begun where run = ?").get(about.run) as
        | { n: number }
        | undefined;
      const at = opensAt(d, about, old?.n ?? null, now);
      d.prepare(
        `insert into begun (run, workflow, provider, at, went, seen) values (?, ?, ?, ?, 0, ?)
         on conflict (run) do update set at = excluded.at, seen = excluded.seen`,
      ).run(about.run, about.workflow, about.provider, at, now);
      return at;
    });
    const left = at - Date.now();
    if (left <= 0) return;
    await pause(Math.min(left + 5, MINUTE), signal);
  }
}

export const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done, fail) => {
    if (signal?.aborted) return fail(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      fail(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      done();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });

/** Writes down what a run has used so far, all of it each time; what is new is counted from now. */
export function tellUsed(about: About, dollars: number) {
  alone((d) => {
    const { sum } = d
      .prepare("select coalesce(sum(dollars), 0) as sum from used where run = ?")
      .get(about.run) as { sum: number };
    const now = Date.now();
    if (dollars > sum)
      d.prepare("insert into used values (?, ?, ?, ?, ?)").run(
        about.run,
        about.workflow,
        about.provider,
        now,
        dollars - sum,
      );
    const old = now - WINDOWS.perWeek - 1440 * MINUTE;
    d.prepare("delete from used where at < ?").run(old);
    d.prepare("delete from begun where at < ? and went = 1").run(old);
  });
}
/** Whether a limit on dollars holds for it, so that they are counted while it works. */
export const watchesDollars = ({ workflow, provider }: About) =>
  windows(workflow, provider).some((w) => w.most.dollars);

// --- For a person to look at

export type Use = {
  /** What is limited, such as `all`, `claude`, `outline-documents` or `outline-documents on claude`. */
  what: string;
  /** `at once`, or the stretch of time. */
  per: string;
  agents: number;
  mostAgents?: number;
  dollars?: number;
  mostDollars?: number;
};
/** Each limit there is with how much of it is used, and everything at work. */
export function limitsInUse(): { limits: Use[]; waiting: number } {
  const d = db();
  const now = Date.now();
  const uses: Use[] = [];
  const names = new Set([
    ...Object.keys(config().limits.workflows),
    ...d
      .prepare("select distinct workflow from begun where workflow <> ''")
      .all()
      .map((r) => r.workflow as string),
  ]);
  const places: [string, Limit | Limit[Provider], Scope][] = [["all", config().limits, {}]];
  for (const provider of ["claude", "codex"] as const)
    places.push([provider, config().limits[provider], { provider }]);
  for (const workflow of [...names].sort()) {
    const limit = limitOf(workflow);
    places.push([workflow, limit, { workflow }]);
    for (const provider of ["claude", "codex"] as const)
      places.push([`${workflow} on ${provider}`, limit[provider], { workflow, provider }]);
  }
  for (const [what, limit, scope] of places) {
    const { where, by } = within(scope);
    const number = (sql: string, ...given: (string | number)[]) =>
      Number(Object.values(d.prepare(sql).get(...given) ?? {})[0] ?? 0);
    const atWork = number(`select count(*) from places where true${where}`, ...by);
    if (limit?.atOnce || (!scope.workflow && atWork))
      uses.push({ what, per: "at once", agents: atWork, mostAgents: limit?.atOnce });
    for (const per of Object.keys(WINDOWS) as (keyof typeof WINDOWS)[]) {
      const most = limit?.[per];
      if (!most) continue;
      const since = now - WINDOWS[per];
      uses.push({
        what,
        per: per.slice(3).toLowerCase(),
        agents: number(
          `select count(*) from begun where went = 1 and at > ?${where}`,
          since,
          ...by,
        ),
        mostAgents: most.agents,
        dollars: number(
          `select coalesce(sum(dollars), 0) from used where at > ?${where}`,
          since,
          ...by,
        ),
        mostDollars: most.dollars,
      });
    }
  }
  const { waiting } = d
    .prepare("select count(*) as waiting from begun where went = 0 and seen > ?")
    .get(now - GONE) as { waiting: number };
  return { limits: uses, waiting };
}
/** Who is at work on each login, and until when it rests. */
export function loginUse(login: string) {
  const d = db();
  const rest = d.prepare("select until from rests where login = ?").get(login) as
    | { until: number }
    | undefined;
  const { n } = d.prepare("select count(*) as n from places where login = ?").get(login) as {
    n: number;
  };
  return {
    atWork: n,
    restsUntil: rest && rest.until > Date.now() ? new Date(rest.until).toISOString() : null,
  };
}
