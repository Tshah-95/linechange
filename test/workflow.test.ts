import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineAgent } from "../src/agent.js";
import { configure } from "../src/config.js";
import {
  agentWorkflow,
  bind,
  defineWorkflow,
  type Hatchet,
  type StartsOn,
  start,
  unfinished,
} from "../src/hatchet.js";

// The engine, as far as a workflow can tell: it gives back what a step answered under the same key.

const agent = (name: string) =>
  defineAgent({
    name,
    description: "",
    instructions: "",
    input: z.object({ n: z.number() }),
    output: z.object({ n: z.number() }),
    prompt: () => "",
    grade: "fast",
    effort: "low",
    limits: { minutes: 1 },
  });
const writer = agent("writer");
const reader = agent("reader");
// biome-ignore lint/suspicious/noExplicitAny: what Hatchet is given, as it is given
type Any = any;
const engine = { task: (t: Any) => t, durableTask: (t: Any) => t } as unknown as Hatchet;

const run = async (workflow: Any, input: Any, answers = new Map<string, Any>(), cost = 1) => {
  const { flows } = bind(engine, [workflow]);
  const asked: { key: string; name: string; input: Any }[] = [];
  const ctx = {
    workflowRunId: () => "w1",
    runChild: async (task: Any, given: Any, { key }: { key: string }) => {
      if (answers.has(key)) return answers.get(key);
      asked.push({ key, name: task.name, input: given });
      await new Promise((done) => setTimeout(done, Math.random() * 5));
      const answer = task.name.startsWith("agent-")
        ? {
            output: { n: (given.resume?.run.output.n ?? given.input.n) + 1 },
            dollars: cost,
            seconds: 10,
            on: given.on,
          }
        : await task.fn(given, { abortController: new AbortController() });
      answers.set(key, answer);
      return answer;
    },
  };
  return { out: await flows.get(workflow.name).fn(input, ctx), asked, answers };
};

describe("a step with a check", () => {
  const mends = defineWorkflow({
    name: "mends",
    description: "",
    build: (uses) => {
      const write = uses.agent(writer);
      const read = uses.agent(reader);
      const enough = uses.code("enough", ({ n }: { n: number }) =>
        n < 3 ? [`${n} is too few`] : [],
      );
      return async ({ from, rounds }: { from: number[]; rounds: number }, flow) => {
        const { done } = await flow.fanOut(
          write,
          from.map((n) => ({
            input: { n },
            rounds,
            check: async (run, flow) => {
              await flow.step(read, { input: run.output });
              return flow.code(enough, run.output);
            },
          })),
        );
        const { dollars } = flow;
        return { runs: done.map((d) => d.run), dollars };
      };
    },
  });

  it("sends the work back until nothing is wrong, and counts every round's price", async () => {
    const { out, asked } = await run(mends, { from: [0], rounds: 5 });
    expect(out.runs[0]).toMatchObject({
      output: { n: 3 },
      wrong: [],
      rounds: 3,
      dollars: 3,
      seconds: 30,
    });
    // The checker's three as well.
    expect(out.dollars).toBe(6);
    const back = asked.filter((a) => a.name === "agent-writer" && a.input.resume);
    expect(back[0]?.input.resume.say).toContain("- 1 is too few");
  });

  it("says what is still wrong when its rounds are over", async () => {
    const { out } = await run(mends, { from: [0], rounds: 2 });
    expect(out.runs[0]).toMatchObject({ wrong: ["2 is too few"], rounds: 2 });
  });

  it("asks for the same steps by the same keys however the others are timed", async () => {
    const input = { from: [0, 1, 2, 0], rounds: 5 };
    const first = await run(mends, input);
    const keys = first.asked.map((a) => a.key);
    expect(new Set(keys).size).toBe(keys.length);
    // Started over with half of its steps done, it asks for the other half and no more.
    const half = new Map([...first.answers].filter((_, i) => i % 2 === 0));
    const again = await run(mends, input, new Map(half));
    expect(again.asked.map((a) => a.key).sort()).toEqual(keys.filter((k) => !half.has(k)).sort());
    expect(again.out).toEqual(first.out);
  });
});

describe("what a workflow uses", () => {
  const uses = (name: string, options?: { retries: number }) =>
    defineWorkflow({
      name,
      description: "",
      build: (uses) => {
        const write = uses.agent(writer, options);
        uses.code("tidy", () => null);
        return async (_: object, flow) => (await flow.step(write, { input: { n: 1 } })).output;
      },
    });

  it("is given to the workers without being listed, an agent of two workflows once", () => {
    const { flows, codes, agents } = bind(engine, [uses("a"), uses("b")]);
    expect([...flows.keys()]).toEqual(["a", "b"]);
    expect(codes.map((c) => c.name)).toEqual(["a-tidy", "b-tidy"]);
    expect(agents.map((a) => a.name)).toEqual(["agent-writer"]);
  });

  it("is refused where two would set one agent differently", () => {
    expect(() => bind(engine, [uses("a"), uses("b", { retries: 1 })])).toThrow(/two ways/);
  });
});

describe("the limits on agents at once", () => {
  const one = (name: string, aPart?: number) =>
    defineWorkflow({
      name,
      description: "",
      build: (uses) => {
        const write = uses.agent(writer, { aPart });
        return async (_: object, flow) => (await flow.step(write, { input: { n: 1 } })).output;
      },
    });
  const asks = async (name: string, aPart?: number) => {
    const { asked } = await run(one(name, aPart), {});
    return asked[0]?.input;
  };
  const three = [1, 2, 3].map(() => mkdtempSync(join(tmpdir(), "claude-")));
  configure({ logins: { claude: three, codex: [{ keyIn: "HOME" }], atOnce: 15 } });

  it("are as many as the logins take, and go with each step", async () => {
    expect(await asks("one")).toMatchObject({
      workflow: "one",
      most: { part: 8, on: 45, workflow: 1_000_000, all: 1_000_000 },
    });
    const [first, ...others] = three as [string, string, string];
    configure({ logins: { claude: [{ folder: first, atOnce: 30 }, ...others], codex: [] } });
    const { most } = await asks("one", 3);
    expect(most).toMatchObject({ part: 3, on: 60 });
  });

  it("can be lower for everything, a provider, any workflow, and one by its name", async () => {
    configure({
      limits: {
        atOnce: 40,
        claude: { atOnce: 12 },
        eachWorkflow: { atOnce: 10, claude: { atOnce: 9 } },
        workflows: { big: { atOnce: 30 } },
      },
    });
    expect((await asks("small")).most).toMatchObject({
      ...{ all: 40, on: 12, workflow: 10, workflowOn: 9 },
    });
    // What is not said of it is as for any other.
    expect((await asks("big")).most).toMatchObject({ workflow: 30, workflowOn: 9 });
  });

  it("are shared by every agent there is, but for that on a part", () => {
    const { concurrency } = bind(engine, [one("one")]).agents[0] as Any;
    expect(concurrency[0].name).toBeUndefined();
    for (const entry of concurrency.slice(1)) expect(entry.isTenantScoped).toBe(true);
  });
});

describe("a step that is told to come later", () => {
  it("gives its place back, and is asked for again when its turn comes", async () => {
    configure({
      state: mkdtempSync(join(tmpdir(), "state-")),
      limits: { workflows: { slow: { perMinute: { agents: 1 } } } },
    });
    const slow = defineWorkflow({
      name: "slow",
      description: "",
      build: (uses) => {
        const write = uses.agent(writer);
        return async (_: object, flow) => (await flow.step(write, { input: { n: 1 } })).output;
      },
    });
    const { flows } = bind(engine, [slow]);
    const keys: string[] = [];
    const ctx = {
      workflowRunId: () => "w1",
      runChild: async (_: Any, given: Any, { key }: { key: string }) => {
        keys.push(`${key} ${given.asked}`);
        return keys.length === 1 ? { later: "a" } : { output: { n: 2 }, dollars: 1 };
      },
    };
    expect(await flows.get("slow").fn({}, ctx)).toEqual({ n: 2 });
    expect(keys).toEqual(["0 undefined", "0~1 a"]);
  });
});

describe("what starts a workflow by itself", () => {
  const starts = (startsOn: StartsOn<{ n: number }>) =>
    bind(engine, [agentWorkflow(writer, { startsOn })]).flows.get("writer") as Any;
  const morning = { cron: "0 7 * * *", timeZone: "America/New_York", input: { n: 7 } };

  it("is told to the engine, each schedule on its own clock and counted by itself", () => {
    const task = starts({ events: ["file:added"], schedules: [morning] });
    expect(task.onEvents).toEqual(["file:added"]);
    expect(task.onCrons).toEqual(["CRON_TZ=America/New_York 0 7 * * *"]);
    expect(task.concurrency.limitStrategy).toBeDefined();
    expect(starts({ schedules: [morning], overlap: true }).concurrency).toBeUndefined();
    expect(starts({ events: ["file:added"] }).concurrency).toBeUndefined();
  });

  it("gives a run of a schedule that schedule's input, and any other its own", async () => {
    const task = starts({ schedules: [morning, { cron: "0 9 * * *", input: { n: 9 } }] });
    const given = async (input: Any, cron?: string) => {
      let asked: Any;
      await task.fn(input, {
        workflowRunId: () => "w1",
        additionalMetadata: () => (cron ? { hatchet__cron_expression: cron } : {}),
        runChild: async (_: Any, step: Any) => {
          asked = step.input;
          return { output: { n: 1 }, dollars: 0 };
        },
      });
      return asked;
    };
    expect(await given(null, "CRON_TZ=America/New_York 0 7 * * *")).toEqual({ n: 7 });
    expect(await given({}, "0 9 * * *")).toEqual({ n: 9 });
    expect(await given({ n: 1 })).toEqual({ n: 1 });
  });

  it("is refused where two cannot be told apart, or a clock is nowhere", () => {
    expect(() => starts({ schedules: [morning, morning] })).toThrow(/told apart/);
    expect(() => starts({ schedules: [{ ...morning, timeZone: "New York" }] })).toThrow(
      /no time zone/,
    );
  });
});

describe("a workflow that waits for an event", () => {
  const waits = defineWorkflow({
    name: "waits",
    description: "",
    build: () => async (_: object, flow) => {
      const type = z.object({ ok: z.boolean() });
      return [
        await flow.waitFor("answer", { type }),
        await flow.waitFor("answer", { type, within: "1h" }),
      ];
    },
  });
  const began = "2027-01-01T12:00:00.000Z";
  const hatchet = {
    ...(engine as Any),
    runs: { get: async () => ({ run: { createdAt: began } }) },
  } as Hatchet;
  const runs = (answers: Any[]) => {
    const asked: Any[] = [];
    const { flows } = bind(hatchet, [waits]);
    const out = flows.get("waits").fn(
      {},
      {
        workflowRunId: () => "w1",
        now: async () => new Date("2027-01-01T13:00:00Z"),
        waitFor: async (conditions: Any) => {
          asked.push(JSON.parse(JSON.stringify(conditions)));
          return { CREATE: answers[asked.length - 1] };
        },
      },
    );
    return { out, asked };
  };

  it("hears what came since it began, then only what is new, and null when the time is over", async () => {
    const { out, asked } = runs([{ answer: [{ ok: true }] }, { "sleep-1h": [{}] }]);
    expect(await out).toEqual([{ ok: true }, null]);
    expect(asked[0]).toMatchObject({ scope: "answer", considerEventsSince: began });
    expect(JSON.stringify(asked[1])).toContain("2027-01-01T13:00:00.000Z");
  });

  it("does not go on with something else than it asked for", async () => {
    await expect(runs([{ answer: [{ ok: "maybe" }] }]).out).rejects.toThrow(/something else/);
  });
});

describe("starting a workflow", () => {
  const steps = (names: string[]) =>
    defineWorkflow({
      name: "long",
      description: "",
      build: (uses) => {
        for (const name of names) uses.code(name, async () => null);
        return async () => null;
      },
    });
  const named = (n: number) => Array.from({ length: n }, (_, i) => `step${i}`);
  /** As the engine lists: every name that begins so, the newest first, fifty unless told. */
  const listing = (all: string[]) =>
    ({
      config: {},
      task: (t: Any) => t,
      durableTask: (t: Any) => ({
        ...t,
        runNoWait: async () => ({ getWorkflowRunId: async () => "w1" }),
      }),
      tenantId: "t1",
      // One run of the workflow itself is at work, and none of its steps.
      api: {
        v1WorkflowRunList: async (_: string, { workflow_ids }: { workflow_ids: string[] }) => ({
          data: { rows: workflow_ids.includes("long") ? [{}] : [] },
        }),
      },
      workflows: {
        list: async ({ name, limit = 50 }: { name: string; limit?: number }) => ({
          rows: all
            .filter((n) => n.startsWith(name))
            .slice(0, limit)
            .map((n) => ({ name: n, metadata: { id: n } })),
        }),
      },
    }) as unknown as Hatchet;

  it("finds it among its own steps, however many", async () => {
    const names = named(80);
    const all = [...names.map((n) => `long-${n}`), "long"];
    expect((await start(listing(all), steps(names), {})).id).toBe("w1");
    // Its workers stay while it runs.
    expect(await unfinished(listing(all), "long")).toBe(1);
  });
  it("says at once what keeps it from being built", async () => {
    await expect(start(listing([]), steps(["part", "part"]), {})).rejects.toThrow(
      "long has two steps called part.",
    );
  });
});
