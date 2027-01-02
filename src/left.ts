import { tmpdir } from "node:os";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { folderEnv } from "./accounts.js";
import { config, type Provider } from "./config.js";
import { keepWeek, weekOf } from "./ledger.js";
import { loginsOf } from "./logins.js";

// How much of its week a subscription has used, as Claude Code's `/usage` shows it. Asking sends no message, so it
// costs nothing. Codex has no such answer yet.

/** `used` is a percentage of the week, or of the five hours where that is further; null where it is not known. */
export type Left = { used: number | null; resetsAt: number | null };
const UNKNOWN: Left = { used: null, resetsAt: null };
const ANSWER_MS = 30_000;
const FRESH_MS = 10 * 60_000;

export async function usageLeft(provider: Provider, folder: string): Promise<Left> {
  if (provider !== "claude") return UNKNOWN;
  let end = () => {};
  const open = new Promise<void>((done) => {
    end = done;
  });
  let late: NodeJS.Timeout | undefined;
  const asked = query({
    // It says nothing, and stays open until there is an answer.
    // biome-ignore lint/correctness/useYield: see above
    prompt: (async function* () {
      await open;
    })(),
    options: {
      env: folderEnv(provider, folder),
      cwd: tmpdir(),
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
    },
  });
  try {
    (async () => {
      for await (const _ of asked);
    })().catch(() => {});
    // The SDK calls this unfinished, so whatever goes wrong with it is only "not known".
    const said = await Promise.race([
      asked.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      new Promise<null>((done) => {
        late = setTimeout(() => done(null), ANSWER_MS);
      }),
    ]);
    const { seven_day, five_hour } = said?.rate_limits ?? {};
    const [furthest] = [seven_day, five_hour]
      .flatMap((w) => (w && typeof w.utilization === "number" ? [w] : []))
      .sort((a, b) => (b.utilization ?? 0) - (a.utilization ?? 0));
    if (!furthest) return UNKNOWN;
    const resetsAt = Date.parse(furthest.resets_at ?? "");
    return { used: furthest.utilization, resetsAt: Number.isNaN(resetsAt) ? null : resetsAt };
  } catch {
    return UNKNOWN;
  } finally {
    clearTimeout(late);
    end();
    asked.close();
  }
}

const asking = new Map<string, Promise<void>>();
/** Asks again where the last answer is ten minutes old. Only `spread = "left"` needs it. */
export async function freshen(provider: Provider, ask = usageLeft): Promise<void> {
  if (config().logins.spread !== "left") return;
  await Promise.all(
    loginsOf(provider)
      .filter((l) => !l.keyIn && Date.now() - (weekOf(l.path)?.at ?? 0) > FRESH_MS)
      .map(({ path }) => {
        const now =
          asking.get(path) ??
          ask(provider, path)
            .catch(() => UNKNOWN)
            .then((left) => keepWeek(path, left))
            .finally(() => asking.delete(path));
        asking.set(path, now);
        return now;
      }),
  );
}
