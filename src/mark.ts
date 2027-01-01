import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Effort, Provider } from "./config.js";
import { isThere, me, type Proc, stopAll } from "./processes.js";

// Where an unfinished run got to. Both SDKs write a conversation down as it happens, so a run whose
// worker died, whose login ran out or whose provider failed goes on from its last action; the mark says
// which conversation, and which processes may still be running.

export type Mark = {
  agent: string;
  id: string;
  /** The run's folder of records, and the agent's own. */
  kept: string;
  folder: string;
  on: Provider;
  model: string;
  effort: Effort;
  login: string;
  /** Set once the agent has acted; before that there is nothing to go on from. */
  session: string | null;
  /** When the run first began, and how often a worker has taken it up. */
  since: string;
  starts: number;
  /** How often it went on with another login: what a long run does, and no sign that it keeps dying. */
  moves?: number;
  /** Milliseconds of its minutes it has used, over all its starts. */
  worked?: number;
  worker: Proc;
  procs: Proc[];
};

export const readMark = (file: string): Mark | null =>
  existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;

export function writeMark(file: string, mark: Mark) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.part`, JSON.stringify(mark));
  renameSync(`${file}.part`, file);
}
export const dropMark = (file: string) => rmSync(file, { force: true });

let worker: Proc | null = null;
export const thisWorker = () => {
  worker ??= me();
  return worker;
};

const OLD_MS = 14 * 86_400_000;

/** As a worker starts: stop the agents of workers that are gone. Their runs go on when their steps
 * come round again, half a minute later. */
export function sweep(folder: string): { runs: number; processes: number } {
  const swept = { runs: 0, processes: 0 };
  if (!existsSync(folder)) return swept;
  for (const name of readdirSync(folder).filter((n) => n.endsWith(".mark.json"))) {
    const file = join(folder, name);
    const mark = readMark(file);
    if (!mark || isThere(mark.worker)) continue;
    const stopped = stopAll(mark.procs);
    if (stopped) swept.runs++;
    swept.processes += stopped;
    if (Date.now() - statSync(file).mtimeMs > OLD_MS) dropMark(file);
  }
  return swept;
}
