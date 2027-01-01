import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineAgent } from "../src/agent.js";
import { configure } from "../src/config.js";
import { bind, defineWorkflow, type Hatchet } from "../src/hatchet.js";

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
    expect(out.runs[0]).toMatchObject({ output: { n: 3 }, wrong: [], rounds: 3, dollars: 3 });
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

  it("has more places the more logins there are", () => {
    const root = mkdtempSync(join(tmpdir(), "places-"));
    const claude = ["a", "b", "c"].map((name) => join(root, name));
    for (const path of claude) mkdirSync(path);
    configure({ logins: { claude, codex: [] }, atOnce: { claude: 20, codex: 7 } });
    const { agents } = bind(engine, [uses("a")]);
    expect(agents[0].concurrency[1].maxRuns).toBe("input.on == 'claude' ? 60 : 7");
  });
});

describe("the limits on agents", () => {
  const given = (leave: number) => {
    configure({
      logins: {
        claude: [1, 2, 3].map(() => mkdtempSync(join(tmpdir(), "claude-"))),
        codex: [{ keyIn: "HOME" }],
      },
      atOnce: { claude: 15, codex: 15 },
      leave: { claude: leave, codex: leave },
    });
    const one = defineWorkflow({
      name: "one",
      description: "",
      build: (uses) => {
        uses.agent(writer);
        return async () => null;
      },
    });
    return (bind(engine, [one]).agents[0] as Any).concurrency as Any[];
  };
  it("count every workflow's agents together by login, and leave places for other kinds", () => {
    const [, kind, all] = given(10);
    expect(all).toMatchObject({ name: "logins", isTenantScoped: true });
    expect(all.maxRuns).toBe("input.on == 'claude' ? 45 : 15");
    expect(kind.maxRuns).toBe("input.on == 'claude' ? 35 : 5");
    expect(given(20)[1].maxRuns).toBe("input.on == 'claude' ? 25 : 1");
  });
});
