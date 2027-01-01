import { execFile, execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { WINDOWS } from "./paths.js";
import { askNoMore, listedNow, listedSoon } from "./windows.js";

// Which processes belong to a run, so none outlives it. An agent whose worker is killed goes on by
// itself (one finished its command and wrote its line a second time beside the agent
// that took over), and a command an agent put in the background outlives the agent. A process is told
// by its id and the second it started, since ids are used again.

export type Proc = { pid: number; began: string };
type Row = Proc & { parent: number };

const PS = ["-Ao", "pid=,ppid=,lstart="];

export function parse(text: string): Row[] {
  return text.split("\n").flatMap((line) => {
    const [, pid, parent, began] = /^\s*(\d+)\s+(\d+)\s+(\S.*\S)\s*$/.exec(line) ?? [];
    return pid && parent && began ? [{ pid: +pid, parent: +parent, began }] : [];
  });
}

/** One line of /proc/<pid>/stat. The program's name, in brackets, can hold spaces and brackets. */
export function parseStat(line: string): Row | null {
  const after = line.slice(line.lastIndexOf(")") + 2).split(" ");
  const [pid, parent, began] = [Number.parseInt(line, 10), Number(after[1]), after[19]];
  return pid && began ? { pid, parent, began } : null;
}
/** Linux says when a process started in ticks since the machine did. `ps` makes a time of day of it,
 * which can come out a second different from one look to the next. */
const inProc = (): Row[] => {
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return readdirSync("/proc").flatMap((name) => {
    if (!/^\d+$/.test(name)) return [];
    try {
      const row = parseStat(readFileSync(`/proc/${name}/stat`, "utf8"));
      return row ? { ...row, began: `${boot} ${row.began}` } : [];
    } catch {
      return []; // It ended as we looked.
    }
  });
};
/** Windows gives a process the id of its parent for good, also once that id is another's. Nobody is
 * older than their parent. */
export function parseWindows(text: string): Row[] {
  const rows = parse(text);
  const began = new Map(rows.map((row) => [row.pid, Number(row.began)]));
  return rows.map((row) =>
    (began.get(row.parent) ?? 0) > Number(row.began) ? { ...row, parent: 0 } : row,
  );
}
const LINUX = process.platform === "linux";
const listed = () =>
  LINUX
    ? inProc()
    : WINDOWS
      ? parseWindows(listedNow())
      : parse(execFileSync("/bin/ps", PS, { encoding: "utf8" }));
const listing = async () =>
  LINUX
    ? inProc()
    : WINDOWS
      ? parseWindows(await listedSoon())
      : new Promise<Row[]>((done) =>
          execFile("/bin/ps", PS, { maxBuffer: 1 << 26 }, (_, out) => done(parse(out ?? ""))),
        );

const same = (a: Proc, b: Proc) => a.pid === b.pid && a.began === b.began;

/** Those of `known` still there, and everything started under them. */
export function family(rows: Row[], known: Proc[]): Proc[] {
  const under = new Map<number, Row[]>();
  for (const row of rows) under.set(row.parent, [...(under.get(row.parent) ?? []), row]);
  const found = new Map<number, Proc>();
  const todo = rows.filter((row) => known.some((k) => same(k, row)));
  for (let row = todo.pop(); row; row = todo.pop()) {
    if (found.has(row.pid)) continue;
    found.set(row.pid, { pid: row.pid, began: row.began });
    todo.push(...(under.get(row.pid) ?? []));
  }
  return [...found.values()];
}

let mine: Proc | null = null;
export const me = (): Proc => {
  mine ??= {
    pid: process.pid,
    began: listed().find((r) => r.pid === process.pid)?.began ?? "",
  };
  return mine;
};
/** Those of them that still run. */
export function areThere(known: Proc[]): Proc[] {
  // We are here, which needs no look.
  if (known.every((proc) => mine && same(proc, mine))) return known;
  const rows = listed();
  return known.filter((proc) => rows.some((row) => same(row, proc)));
}
export const isThere = (proc: Proc) => areThere([proc]).length > 0;

/** Stop them and what they started, and say how many there were. */
export function stopAll(known: Proc[]): number {
  let stopped = 0;
  // Twice: one may have started another as it was stopped.
  for (let i = 0; i < 2 && known.length; i++)
    for (const { pid } of family(listed(), known)) {
      if (pid === process.pid || pid <= 1) continue;
      try {
        process.kill(pid, "SIGKILL");
        stopped++;
      } catch {
        // Gone by itself.
      }
    }
  return stopped;
}

/** Keeps the list of a run's processes as it changes. One look at the machine serves every run. */
export class Watched {
  static readonly #all = new Set<Watched>();
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: it is read by ??= below
  static #timer: ReturnType<typeof setTimeout> | null = null;
  procs: Proc[] = [];
  readonly #pids = new Set<number>();
  readonly #changed: (procs: Proc[]) => void;

  constructor(changed: (procs: Proc[]) => void) {
    this.#changed = changed;
    Watched.#all.add(this);
    Watched.#look();
  }
  /** The agent's own process, as soon as it is known. */
  add(pid: number | undefined) {
    if (pid) this.#pids.add(pid);
  }
  static #look() {
    Watched.#timer ??= setTimeout(async () => {
      const rows = await listing();
      // A look that failed says nothing of who is there.
      if (rows.length) for (const run of Watched.#all) run.#take(rows);
      Watched.#timer = null;
      if (Watched.#all.size) Watched.#look();
      else if (WINDOWS) askNoMore();
    }, 1000);
  }
  #take(rows: Row[]) {
    const mine = rows.filter((r) => this.#pids.has(r.pid) && r.parent === process.pid);
    const now = family(rows, [...this.procs, ...mine]);
    const was = new Set(this.procs.map((p) => p.pid));
    if (now.length === was.size && now.every((p) => was.has(p.pid))) return;
    this.procs = now;
    this.#changed(now);
  }
  /** The run is over: nothing of it stays. */
  end(): number {
    Watched.#all.delete(this);
    this.#take(listed());
    return stopAll(this.procs);
  }
  /** This worker is going: stop every agent, leaving each its mark to go on from. */
  static endAll() {
    for (const run of Watched.#all) run.end();
  }
}
