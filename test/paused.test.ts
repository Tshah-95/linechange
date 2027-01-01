import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineAgent } from "../src/agent.js";
import { clean, runsPaused } from "../src/clean.js";
import { config, configure, runsFolder, stepsFolder } from "../src/config.js";
import type { Job } from "../src/events.js";
import { bind, defineWorkflow, type Hatchet } from "../src/hatchet.js";
import { cleaningIsDue, loginUse, runsAtWork } from "../src/ledger.js";
import { codexSessions } from "../src/logins.js";
import { Paused, pausedNow, pauseWork, playWork } from "../src/paused.js";
import { type AgentRun, PROVIDERS, runAgent } from "../src/run.js";

const worker = defineAgent({
  name: "worker",
  description: "",
  instructions: "",
  input: z.object({}),
  output: z.object({ done: z.boolean() }),
  prompt: () => "Do it.",
  grade: "fast",
  effort: "low",
  limits: { minutes: 1 },
});
const answer = { session: "s1", output: { done: true } };
const DAY = 86_400_000;

let login: string;
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "paused-"));
  login = join(root, "work");
  mkdirSync(join(login, "projects"), { recursive: true });
  configure({
    folder: join(root, "kept"),
    state: join(root, "state"),
    logins: { claude: [login], codex: [] },
  });
});

const soon = async (so: () => boolean | Promise<boolean>) => {
  for (let left = 200; !(await so()); left--) {
    if (!left) throw new Error("It never came.");
    await new Promise((done) => setTimeout(done, 25));
  }
};
const acts = (job: Job) => {
  job.onSession("s1");
  job.onEvent({ type: "uses", id: "1", tool: "Bash", input: {} });
};
/** Works until it is stopped the first time, and answers the next. */
const stopsOnce = (first: (job: Job) => void = acts) => {
  const asked: Job[] = [];
  PROVIDERS.claude = (job) => {
    asked.push(job);
    if (asked.length > 1) return Promise.resolve(answer);
    first(job);
    return new Promise((_, fail) =>
      job.signal.addEventListener("abort", () => fail(job.signal.reason)),
    );
  };
  return asked;
};
const eventsOf = (run: AgentRun) =>
  readFileSync(join(run.folder, "..", "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

describe("an agent that is paused", () => {
  it("stops and gives its place back, and goes on with its conversation when it is played", async () => {
    const asked = stopsOnce();
    const run = runAgent(worker, {});
    await soon(() => asked.length === 1);
    pauseWork(runsAtWork()[0]?.id);
    await soon(async () => (await runsPaused()).length === 1);
    expect(loginUse(login).atWork).toBe(0);
    expect(asked).toHaveLength(1);
    expect(playWork()).toBe(true);
    const done = await run;
    expect(asked[1]).toMatchObject({ session: "s1" });
    expect(asked[1]?.prompt).toMatch(/was paused for a while/);
    expect(done).toMatchObject({ output: { done: true }, starts: 1 });
    expect(eventsOf(done).map((e) => e.why ?? e.type)).toEqual(["uses", "paused", "it was paused"]);
    expect(await runsPaused()).toEqual([]);
  });

  it("hears the same words again if it had done nothing", async () => {
    const asked = stopsOnce((job) => job.onSession("lost"));
    const run = runAgent(worker, {});
    await soon(() => asked.length === 1);
    pauseWork();
    await soon(async () => (await runsPaused()).length === 1);
    playWork();
    await run;
    expect(asked[1]).toMatchObject({ session: undefined, prompt: "Do it." });
  });

  it("is said to have been paused also when it is played before it has stopped", async () => {
    let n = 0;
    PROVIDERS.claude = (job) => {
      if (n++) return Promise.resolve(answer);
      acts(job);
      pauseWork();
      return new Promise((_, fail) =>
        job.signal.addEventListener("abort", () => {
          playWork();
          setTimeout(() => fail(job.signal.reason), 50);
        }),
      );
    };
    const why = eventsOf(await runAgent(worker, {})).map((e) => e.why ?? e.type);
    expect(why).toEqual(["uses", "paused", "it was paused"]);
  });

  it("does not begin while everything is paused, and can still be cancelled", async () => {
    const asked = stopsOnce();
    pauseWork();
    const cancel = new AbortController();
    const run = runAgent(worker, {}, { signal: cancel.signal });
    await soon(async () => (await runsPaused()).length === 1);
    cancel.abort(new Error("cancelled"));
    await expect(run).rejects.toThrow("cancelled");
    expect(asked).toHaveLength(0);
  });

  it("spends none of its minutes", async () => {
    const short = { ...worker, limits: { minutes: 0.03 } };
    const asked = stopsOnce();
    const run = runAgent(short, {});
    await soon(() => asked.length === 1);
    pauseWork();
    await new Promise((done) => setTimeout(done, 2500));
    playWork();
    expect((await run).output).toEqual({ done: true });
  });

  it("is left alone by a pause of something else", async () => {
    const asked = stopsOnce();
    const run = runAgent(worker, {}, { counted: { run: "r", workflow: "one", of: "w1" } });
    await soon(() => asked.length === 1);
    pauseWork("two");
    await new Promise((done) => setTimeout(done, 1300));
    expect(asked[0]?.signal.aborted).toBe(false);
    pauseWork("w1");
    await soon(() => !!asked[0]?.signal.aborted);
    // Both have to be gone before one that both hold goes on.
    playWork("w1");
    await run;
    expect(pausedNow().map((p) => p.what)).toEqual(["two"]);
  });

  it("can be paused more often than its worker may die", async () => {
    const mark = join(config().folder, "one.mark.json");
    configure({ steps: { starts: 2 } });
    let n = 0;
    PROVIDERS.claude = (job) => {
      if (++n > config().steps.starts + 1) return Promise.resolve(answer);
      acts(job);
      pauseWork();
      return new Promise((_, fail) =>
        job.signal.addEventListener("abort", () => fail(job.signal.reason)),
      );
    };
    let run: AgentRun | null = null;
    while (!run)
      run = await runAgent(worker, {}, { mark, leaves: true }).catch((error) => {
        expect(error).toBeInstanceOf(Paused);
        playWork();
        return null;
      });
    expect(n).toBe(config().steps.starts + 2);
    expect(run.starts).toBe(1);
  });
});

describe("a workflow that is paused", () => {
  // biome-ignore lint/suspicious/noExplicitAny: what Hatchet is given, as it is given
  type Any = any;
  const engine = { task: (t: Any) => t, durableTask: (t: Any) => t } as unknown as Hatchet;
  const flow = defineWorkflow({
    name: "two-steps",
    description: "",
    build: (uses) => {
      const write = uses.agent(worker);
      const after = uses.code("after", ({ done }: { done: boolean }) => `after ${done}`);
      return async (_: object, flow) => {
        const { output } = await flow.step(write, { input: {} });
        pauseWork("two-steps");
        setTimeout(() => playWork("two-steps"), 300);
        return flow.code(after, output);
      };
    },
  });

  it("gives its steps back, finds each where it stopped, and begins no new one", async () => {
    const asked = stopsOnce();
    const { flows } = bind(engine, [flow]);
    const keys: string[] = [];
    let n = 0;
    const ctx = {
      workflowRunId: () => "w1",
      runChild: async (task: Any, given: Any, { key }: { key: string }) => {
        keys.push(key);
        if (task.name === "two-steps-after") expect(pausedNow()).toEqual([]);
        // Each time it is handed out, the engine gives it another id.
        const id = `step-${n++}`;
        return task.fn(given, {
          taskRunExternalId: () => id,
          abortController: new AbortController(),
          logger: { info: () => {} },
        });
      },
    };
    const run = flows.get("two-steps")?.fn({}, ctx);
    await soon(() => asked.length === 1);
    pauseWork("w1");
    await soon(async () => (await runsPaused()).length === 1);
    expect(runsAtWork()).toEqual([]);
    playWork("w1");
    expect(await run).toBe("after true");
    expect(asked[1]).toMatchObject({ session: "s1" });
    expect(keys).toEqual(["0", "0~1", "1"]);
  });
});

describe("old runs", () => {
  const old = (path: string, days: number) => {
    const at = new Date(Date.now() - days * DAY);
    utimesSync(path, at, at);
  };
  const kept = (id: string, days: number, more: Record<string, unknown> = {}) => {
    const folder = join(runsFolder(), "worker", id);
    mkdirSync(join(folder, "work"), { recursive: true });
    for (const [name, value] of Object.entries({ "run.json": {}, ...more })) {
      writeFileSync(join(folder, name), JSON.stringify(value));
      old(join(folder, name), days);
    }
    for (const path of [join(folder, "work"), folder]) old(path, days);
    return folder;
  };
  const id = (n: number) => `2026-01-01-00000${n}-abcdef`;

  it("are deleted, and nothing else is", async () => {
    const gone = kept(id(1), 31);
    const young = kept(id(2), 29);
    const notOurs = kept("notes", 400);
    pauseWork("held");
    const held = kept(id(3), 400, { "paused.json": { names: ["held"], session: "s-held" } });
    const played = kept(id(4), 400, { "paused.json": { names: ["other"], session: "s-other" } });
    // A later run went on in its folder.
    const inUse = kept(id(5), 400);
    utimesSync(join(inUse, "work"), new Date(), new Date());
    mkdirSync(stepsFolder(), { recursive: true });
    const sessions = join(codexSessions(), "2026", "01", "01");
    mkdirSync(sessions, { recursive: true });
    const files = [
      join(stepsFolder(), "a.json"),
      join(stepsFolder(), "a.mark.json"),
      join(sessions, "rollout-1-s-held.jsonl"),
      join(sessions, "rollout-1-s-other.jsonl"),
    ];
    for (const file of files) {
      writeFileSync(file, "{}");
      old(file, 31);
    }
    expect(await clean(30)).toBe(2);
    expect([gone, played].map(existsSync)).toEqual([false, false]);
    expect([young, notOurs, held, inUse].map(existsSync)).toEqual([true, true, true, true]);
    expect(files.map(existsSync)).toEqual([false, true, true, false]);
  });

  it("are looked for once a day, by one worker", () => {
    expect([cleaningIsDue(DAY), cleaningIsDue(DAY), cleaningIsDue(0)]).toEqual([true, false, true]);
  });

  it("go by themselves when a run begins, unless they are kept forever", async () => {
    PROVIDERS.claude = async () => answer;
    const first = kept(id(1), 31);
    configure({ keepDays: "forever" });
    const run = await runAgent(worker, {});
    expect(existsSync(first)).toBe(true);
    configure({ keepDays: 30 });
    await runAgent(worker, {});
    await soon(() => !existsSync(first));
    expect(existsSync(dirname(run.folder))).toBe(true);
  });
});
