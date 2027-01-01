import { db, pause } from "./ledger.js";

// What a person has paused: everything, a workflow by its name, one run of a workflow, or one agent's run.
// It is written down for the whole machine, so it reaches every worker, and holds after a restart. An agent
// that is paused stops, gives its login's place back and uses no memory; it goes on from its last action.

const EVERYTHING = "*";
/** How soon an agent at work hears of it. */
export const LOOK_MS = 500;

/** An agent was stopped by a pause. `names` is what it would be paused under: itself, and what it is part of. */
export class Paused extends Error {
  constructor(readonly names: string[]) {
    super("It was paused.");
  }
}

/** Pauses an agent's run or a workflow's by its id, every run of a workflow by its name, or everything. */
export function pauseWork(what: string = EVERYTHING) {
  db().prepare("insert or ignore into held values (?, ?)").run(what, Date.now());
}
/** Lets go on what was paused under this name, or everything there is. Says whether anything was. */
export function playWork(what?: string): boolean {
  const { changes } = what
    ? db().prepare("delete from held where what = ?").run(what)
    : db().prepare("delete from held").run();
  return Number(changes) > 0;
}
/** What is paused now, the oldest first. `what` is null where it is everything. */
export const pausedNow = (): { what: string | null; since: string }[] =>
  (
    db().prepare("select what, at from held order by at").all() as { what: string; at: number }[]
  ).map(({ what, at }) => ({
    what: what === EVERYTHING ? null : what,
    since: new Date(at).toISOString(),
  }));

export const isPaused = (names: string[]): boolean =>
  pausedNow().some(({ what }) => what === null || names.includes(what));

/** Waits until none of these is paused. */
export async function played(names: string[], signal?: AbortSignal): Promise<void> {
  while (isPaused(names)) await pause(LOOK_MS, signal);
}
