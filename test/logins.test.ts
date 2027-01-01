import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineAgent } from "../src/agent.js";
import { configure } from "../src/config.js";
import type { Job } from "../src/events.js";
import { claudeEnv, LoginLimited, loginsOf, SignedOut } from "../src/logins.js";
import { PROVIDERS, runAgent } from "../src/run.js";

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

let logins: string[];
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "logins-"));
  // As Claude Code makes them: each has conversations of its own, and nothing is linked.
  logins = ["work", "home"].map((name) => join(root, name));
  for (const login of logins) mkdirSync(join(login, "projects"), { recursive: true });
  configure({
    folder: join(root, "kept"),
    state: join(root, "state"),
    logins: { claude: logins, codex: [] },
  });
});

/** Where Claude Code would have this run's conversation on this login. */
const conversation = (job: Job, session = "s1") =>
  join(job.login.path, "projects", "-its-folder", `${session}.jsonl`);
const says = (job: Job, line: string) => {
  mkdirSync(join(conversation(job), ".."), { recursive: true });
  appendFileSync(conversation(job), `${JSON.stringify({ line })}\n`);
};
const acts = (job: Job) => {
  job.onSession("s1");
  job.onEvent({ type: "uses", id: "1", tool: "Bash", input: {} });
};
const answer = { session: "s1", output: { done: true } };

describe("a run whose login reaches its limit", () => {
  it("goes on from where it was, on another ordinary login", async () => {
    const asked: { login: string; session?: string; prompt: string; held: string }[] = [];
    PROVIDERS.claude = async (job) => {
      const file = conversation(job);
      asked.push({
        login: job.login.name,
        session: job.session,
        prompt: job.prompt,
        held: existsSync(file) ? readFileSync(file, "utf8") : "",
      });
      if (asked.length === 2) return answer;
      acts(job);
      says(job, "half the work");
      mkdirSync(join(conversation(job).replace(".jsonl", ""), "tool-results"), { recursive: true });
      writeFileSync(join(conversation(job).replace(".jsonl", ""), "tool-results", "a.txt"), "long");
      throw new LoginLimited(job.login.name, Date.now() + 3_600_000, true);
    };
    const run = await runAgent(worker, {});
    expect(asked.map((a) => a.login)).toEqual(["work", "home"]);
    expect(asked[1]).toMatchObject({ session: "s1" });
    expect(asked[1]?.held).toContain("half the work");
    expect(asked[1]?.prompt).toMatch(/moved to another account/);
    expect(
      existsSync(join(logins[1] as string, "projects/-its-folder/s1/tool-results/a.txt")),
    ).toBe(true);
    expect(run).toMatchObject({ login: "home", session: "s1", output: { done: true }, starts: 2 });
  });

  it("comes back later with what it did in between", async () => {
    let held = "";
    let n = 0;
    PROVIDERS.claude = async (job) => {
      n++;
      if (n === 3) {
        held = readFileSync(conversation(job), "utf8");
        return answer;
      }
      acts(job);
      says(job, `part ${n}`);
      // The first is open again by the time the second gives out.
      if (n === 2) await new Promise((done) => setTimeout(done, 1550));
      throw new LoginLimited(job.login.name, Date.now() + (n === 1 ? 1500 : 3_600_000), true);
    };
    const run = await runAgent(worker, {});
    expect(run.login).toBe("work");
    expect(held).toMatch(/part 1[\s\S]*part 2/);
  });

  it("is not taken for one that keeps dying, however often it moves", async () => {
    const root = join(logins[0] as string, "..");
    const many = [1, 2, 3, 4, 5, 6, 7].map((n) => join(root, `l${n}`));
    for (const login of many) mkdirSync(join(login, "projects"), { recursive: true });
    configure({ logins: { claude: many, codex: [] } });
    const mark = join(root, "one.mark.json");
    const worked = new AbortController();
    let n = 0;
    PROVIDERS.claude = async (job) => {
      n++;
      if (n === 8) return answer;
      acts(job);
      if (n < 7) throw new LoginLimited(job.login.name, Date.now() + 3_600_000, true);
      // Six moves later its worker is stopped, once.
      worked.abort(new Error("stopped"));
      throw job.signal.reason;
    };
    await expect(runAgent(worker, {}, { mark, signal: worked.signal })).rejects.toThrow("stopped");
    const run = await runAgent(worker, {}, { mark });
    expect(run).toMatchObject({ output: { done: true }, starts: 8 });
  });

  it("starts afresh on another if it had done nothing", async () => {
    const asked: Job[] = [];
    PROVIDERS.claude = async (job) => {
      asked.push(job);
      if (asked.length === 1) throw new SignedOut(job.login.name);
      return answer;
    };
    await runAgent(worker, {});
    expect(asked.map((job) => job.session)).toEqual([undefined, undefined]);
    expect(asked[1]?.prompt).toBe("Do it.");
  });

  it("is left alone where two logins keep one folder between them", async () => {
    const third = join(logins[0] as string, "..", "third");
    mkdirSync(third);
    symlinkSync(join(logins[0] as string, "projects"), join(third, "projects"));
    configure({ logins: { claude: [logins[0] as string, third], codex: [] } });
    let n = 0;
    let held = "";
    PROVIDERS.claude = async (job) => {
      if (n++) {
        held = readFileSync(conversation(job), "utf8");
        return answer;
      }
      acts(job);
      says(job, "once");
      throw new LoginLimited(job.login.name, Date.now() + 3_600_000, true);
    };
    await runAgent(worker, {});
    expect(held.match(/once/g)).toHaveLength(1);
  });
});

describe("an API key", () => {
  beforeEach(() => {
    process.env.TEST_KEY = "sk-not-a-key";
    configure({ logins: { claude: [{ keyIn: "TEST_KEY" }, logins[0] as string], codex: [] } });
  });

  it("is taken only while every subscription rests, and the run goes back when one is open", async () => {
    const asked: string[] = [];
    PROVIDERS.claude = async (job) => {
      asked.push(job.login.name);
      if (asked.length === 4) return answer;
      acts(job);
      says(job, `part ${asked.length}`);
      if (asked.length === 1) throw new LoginLimited(job.login.name, Date.now() + 2000, true);
      // An answer that does not fit brings it round again: on the key, and then after the rest.
      if (asked.length === 3) await new Promise((done) => setTimeout(done, 2050));
      return { session: "s1", output: {} };
    };
    const run = await runAgent(worker, {});
    expect(asked).toEqual(["work", "TEST_KEY", "TEST_KEY", "work"]);
    expect(run.login).toBe("work");
  });

  it("reaches the provider's program, and is written nowhere", async () => {
    configure({ logins: { claude: [{ keyIn: "TEST_KEY" }], codex: [] } });
    let env: Record<string, string> = {};
    PROVIDERS.claude = async (job) => {
      env = claudeEnv(job.login);
      acts(job);
      return answer;
    };
    const run = await runAgent(worker, {});
    expect(env.ANTHROPIC_API_KEY).toBe("sk-not-a-key");
    expect(JSON.stringify([run, loginsOf("claude")])).not.toContain("sk-not-a-key");
    for (const file of ["run.json", "events.jsonl", "result.json"])
      expect(readFileSync(join(run.folder, "..", file), "utf8")).not.toContain("sk-not-a-key");
  });

  it("is passed over when it is not set, and refused when it is pasted in", () => {
    process.env.TEST_KEY = "";
    expect(loginsOf("claude").map((l) => l.name)).toEqual(["work"]);
    const pasted = () => configure({ logins: { claude: [{ keyIn: "sk-ant-secret" }], codex: [] } });
    expect(pasted).toThrow(/name of an environment variable/);
    expect(pasted).not.toThrow(/secret/);
  });
});

describe("before a run", () => {
  it("a model without a price is refused, and nothing is asked", async () => {
    let asked = 0;
    PROVIDERS.claude = async () => {
      asked++;
      return answer;
    };
    const { models } = configure({});
    configure({ models: { ...models, fast: { claude: "claude-new", codex: "x" } } });
    await expect(runAgent(worker, {})).rejects.toThrow(/No price for claude-new/);
    expect(asked).toBe(0);
    configure({
      prices: { "claude-new": { input: 1, cached: 1, write: 1, writeHour: 1, output: 1 } },
    });
    await runAgent(worker, {});
    expect(asked).toBe(1);
    configure({ models });
  });

  it("only logins that are there are counted", () => {
    configure({ logins: { claude: [...logins, "/nowhere"], codex: [logins[0] as string] } });
    expect(loginsOf("claude").map((l) => l.name)).toEqual(["work", "home"]);
    // A Codex folder nobody has signed in to.
    expect(loginsOf("codex")).toEqual([]);
  });
});

describe("an agent where the sandbox is off", () => {
  const seen = async (agent: typeof worker) => {
    const jobs: Job[] = [];
    PROVIDERS.claude = async (job) => {
      jobs.push(job);
      return answer;
    };
    return { run: await runAgent(agent, {}), job: jobs[0] };
  };

  it("runs, and its record says so", async () => {
    configure({ sandbox: "off" });
    const { run, job } = await seen(worker);
    expect(run.sandboxed).toBe(false);
    expect(job?.sandboxed).toBe(false);
    const kept = JSON.parse(readFileSync(join(run.folder, "..", "run.json"), "utf8"));
    expect(kept.sandboxed).toBe(false);
    // One without a shell has nothing to be held to.
    expect((await seen({ ...worker, computer: false })).run.sandboxed).toBe(true);
  });

  it("is refused if its answer would be worth nothing so", async () => {
    configure({ sandbox: "off" });
    await expect(runAgent({ ...worker, mustBeSandboxed: true }, {})).rejects.toThrow(
      /must be sandboxed/,
    );
  });

  it.runIf(process.platform === "win32")("is refused on Windows unless that is said", async () => {
    configure({ sandbox: "on" });
    await expect(runAgent(worker, {})).rejects.toThrow(/no sandbox on Windows/);
  });
});
