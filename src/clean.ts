import { readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { config, runsFolder, stepsFolder } from "./config.js";
import { cleaningIsDue, db, runsAtWork } from "./ledger.js";
import { codexSessions } from "./logins.js";
import { isPaused } from "./paused.js";

// Old runs are deleted, `keep_days` after anything last happened in them: an agent's folder, the answers kept
// for its workflow, and Codex's conversations, which are in our own folder. Claude clears its own.

const DAY = 86_400_000;
/** What runAgent calls a run. Anything else in the folder is not ours to delete. */
const RUN = /^\d{4}-\d{2}-\d{2}-\d{6}-[0-9a-f]{6}$/;

/** In a run's folder while it is paused: what it is paused under, and its conversation. */
export const PAUSED = "paused.json";
export type PausedRun = { names: string[]; session: string | null };

const inside = (folder: string) => readdir(folder, { withFileTypes: true }).catch(() => []);
const changed = (path: string) =>
  stat(path).then(
    (s) => s.mtimeMs,
    () => 0,
  );
const pausedIn = async (folder: string): Promise<PausedRun | null> => {
  const said = await readFile(join(folder, PAUSED), "utf8").catch(() => null);
  const run = said === null ? null : (JSON.parse(said) as PausedRun);
  return run && isPaused(run.names) ? run : null;
};

/** Every run there is, by its agent. */
export async function runsKept(): Promise<{ agent: string; id: string; folder: string }[]> {
  const found = [];
  for (const agent of await inside(runsFolder())) {
    if (!agent.isDirectory()) continue;
    const of = join(runsFolder(), agent.name);
    for (const run of await inside(of))
      if (run.isDirectory() && RUN.test(run.name))
        found.push({ agent: agent.name, id: run.name, folder: join(of, run.name) });
  }
  return found;
}
/** Those a pause holds now. */
export async function runsPaused() {
  const found = [];
  for (const run of await runsKept()) {
    const paused = await pausedIn(run.folder);
    if (paused) found.push({ ...run, ...paused });
  }
  return found;
}

/** Deletes what is older, and says how many runs that were. One at work or paused stays, however old. */
export async function clean(days: number): Promise<number> {
  const before = Date.now() - days * DAY;
  const atWork = new Set(runsAtWork().map((run) => run.id));
  const paused = new Set<string>();
  let deleted = 0;
  for (const { id, folder } of await runsKept()) {
    const held = await pausedIn(folder);
    if (held?.session) paused.add(held.session);
    if (held || atWork.has(id)) continue;
    // Its own folder too: a later run can have gone on in it.
    const files = [
      folder,
      join(folder, "work"),
      ...(await inside(folder)).map((f) => join(folder, f.name)),
    ];
    if (Math.max(...(await Promise.all(files.map(changed)))) >= before) continue;
    await rm(folder, { recursive: true, force: true });
    deleted++;
  }
  for (const file of await inside(stepsFolder())) {
    const path = join(stepsFolder(), file.name);
    // A mark says where an unfinished run got to. The worker that takes it up looks after those.
    if (!file.isFile() || !file.name.endsWith(".json") || file.name.endsWith(".mark.json"))
      continue;
    if ((await changed(path)) < before) await rm(path, { force: true });
  }
  const conversations = async (folder: string): Promise<void> => {
    for (const one of await inside(folder)) {
      const path = join(folder, one.name);
      if (one.isDirectory()) await conversations(path);
      else if (
        /^rollout-.*\.jsonl$/.test(one.name) &&
        ![...paused].some((session) => one.name.includes(session)) &&
        (await changed(path)) < before
      )
        await rm(path, { force: true });
    }
  };
  await conversations(codexSessions());
  // One whose workflow still waits says so each minute.
  db().prepare("delete from asks where at < ? and seen < ?").run(before, before);
  return deleted;
}

/** Cleans up once a day, beside whatever began. A run never waits for it, nor fails by it. */
export function cleanNowAndThen() {
  const { keepDays } = config();
  if (keepDays === "forever" || !cleaningIsDue(DAY)) return;
  clean(keepDays).catch((error) => console.error(`Old runs were not deleted: ${error.message}`));
}
