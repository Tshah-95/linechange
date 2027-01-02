import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { answerQuestion, inT3, type Opens, openQuestions, type Question } from "../src/ask.js";
import { config, configure } from "../src/config.js";
import { bind, defineWorkflow, type Flow, type Hatchet, type Uses } from "../src/hatchet.js";

// biome-ignore lint/suspicious/noExplicitAny: what Hatchet is given, as it is given
type Any = any;
const engine = { task: (t: Any) => t, durableTask: (t: Any) => t } as unknown as Hatchet;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ask-"));
  configure({ folder: join(root, "kept"), state: join(root, "state"), ask: { t3: undefined } });
});

const next = z.object({
  next: z.enum(["go", "stop", "again"]),
  groups: z.array(z.string()),
  note: z.string().nullable(),
});
type Next = z.infer<typeof next>;

/** A workflow on a stand-in engine, which gives back what a step answered under the same key. */
const starts = <Out>(
  build: (uses: Uses) => (input: object, flow: Flow) => Promise<Out>,
  answers = new Map<string, Any>(),
  cancel = new AbortController(),
) => {
  const { flows } = bind(engine, [defineWorkflow({ name: "read", description: "", build })]);
  const ctx = {
    workflowRunId: () => "w1",
    abortController: cancel,
    runChild: async (task: Any, given: Any, { key }: { key: string }) => {
      if (!answers.has(key))
        answers.set(
          key,
          JSON.parse(JSON.stringify((await task.fn(given, { abortController: cancel })) ?? null)),
        );
      return answers.get(key);
    },
  };
  return { out: flows.get("read").fn({}, ctx) as Promise<Out>, answers, cancel };
};
const asked = async (n = 1) => {
  await vi.waitFor(() => expect(openQuestions()).toHaveLength(n), { timeout: 3000 });
  return openQuestions();
};
const given = { question: "Is this good enough?", context: "92.6% is held." };
const once = (opens?: Opens) => (uses: Uses) => {
  const coverage = uses.ask("coverage", { answer: next, opens });
  return (_: object, flow: Flow) => flow.ask(coverage, given);
};
const good: Next = { next: "again", groups: ["internal-medicine"], note: "Leave out 2013." };

describe("a question to a person", () => {
  it("opens something, waits, and goes on with the typed answer", async () => {
    const seen: Question[] = [];
    const { out, answers } = starts(
      once((question) => {
        seen.push(question);
        return "thread-1";
      }),
    );
    const [open] = await asked();
    expect(open).toMatchObject({ ...given, title: "coverage", workflow: "read", run: "w1" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.schema).toMatchObject({ type: "object", required: ["next", "groups", "note"] });
    expect(await answerQuestion(open?.ref as string, good, "redo medicine, skip 2013")).toBe(
      "taken",
    );
    const answer = await out;
    expect(answer).toEqual(good);
    expect(openQuestions()).toEqual([]);
    // Its worker stops, and the workflow starts over: the same answer, and nothing is opened again.
    expect(
      await starts(
        once(() => "no"),
        answers,
      ).out,
    ).toEqual(good);
    expect(seen).toHaveLength(1);
  });

  it("refuses an answer of another shape, and still waits", async () => {
    const { out } = starts(once());
    const ref = (await asked())[0]?.ref as string;
    await expect(answerQuestion(ref, { ...good, next: "maybe" })).rejects.toThrow(/does not fit/);
    await expect(answerQuestion("coverage-none", good)).rejects.toThrow(/no question/);
    expect(openQuestions()).toHaveLength(1);
    await answerQuestion(ref, good);
    await out;
    await expect(answerQuestion(ref, good)).rejects.toThrow(/has an answer already/);
  });

  it("is looked at by the whole type too, which a schema cannot always say", async () => {
    const some = next.refine((n) => n.next !== "again" || n.groups.length, "Say which groups.");
    const { out } = starts((uses) => {
      const coverage = uses.ask("coverage", { answer: some });
      return (_, flow) => flow.ask(coverage, given);
    });
    const ref = (await asked())[0]?.ref as string;
    await expect(answerQuestion(ref, { ...good, groups: [] })).rejects.toThrow(/Say which groups/);
    await answerQuestion(ref, good);
    expect(await out).toEqual(good);
  });

  it("gives null when its time is over, also to a workflow that starts over", async () => {
    const late = (uses: Uses) => {
      const coverage = uses.ask("coverage", { answer: next });
      return (_: object, flow: Flow) => flow.ask(coverage, { ...given, within: "1s" });
    };
    const { out, answers } = starts(late);
    const ref = (await asked())[0]?.ref as string;
    expect(await out).toBeNull();
    await expect(answerQuestion(ref, good)).rejects.toThrow(/time for .* is over/);
    expect(await starts(late, answers).out).toBeNull();
  });

  it("does not hold up other work until its answer is needed", async () => {
    const did: string[] = [];
    const { out } = starts((uses) => {
      const coverage = uses.ask("coverage", { answer: next });
      const other = uses.code("other", () => void did.push("other"));
      return async (_, flow) => {
        const answer = flow.ask(coverage, given);
        await flow.code(other, {});
        return answer;
      };
    });
    const ref = (await asked())[0]?.ref as string;
    await vi.waitFor(() => expect(did).toEqual(["other"]));
    await answerQuestion(ref, good);
    expect(await out).toEqual(good);
  });

  it("nobody waited for goes with its workflow, and takes nothing down with it", async () => {
    const { out } = starts((uses) => {
      const coverage = uses.ask("coverage", { answer: next });
      const other = uses.code("other", () => "done");
      return async (_, flow) => {
        void flow.ask(coverage, given);
        await asked();
        return flow.code(other, {});
      };
    });
    expect(await out).toBe("done");
    await vi.waitFor(() => expect(openQuestions()).toEqual([]));
  });

  it("stays in the list when nothing could be opened, and when its worker was replaced", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const fails = once(() => {
      throw new Error("T3 is not running");
    });
    const first = starts(fails);
    await asked();
    expect(said.mock.calls[0]?.[0]).toMatch(/T3 is not running/);
    said.mockRestore();
    first.cancel.abort(new Error("gone"));
    await expect(first.out).rejects.toThrow("gone");
    expect(openQuestions()).toEqual([]);
    const second = starts(fails, first.answers);
    const ref = (await asked())[0]?.ref as string;
    await answerQuestion(ref, good);
    expect(await second.out).toEqual(good);
  });
});

describe.skipIf(process.platform === "win32")("a question in T3 Code", () => {
  const log = () => readFileSync(join(root, "t3.log"), "utf8");
  beforeEach(() => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "t3"),
      `#!/bin/sh\necho "ARGS $*" >> "${root}/t3.log"\ncat >> "${root}/t3.log"\n[ "$3" = gone ] && exit 1\necho '{"threadId":"t-9"}'\n`,
    );
    chmodSync(join(bin, "t3"), 0o755);
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    return () => vi.unstubAllEnvs();
  });

  it("has one thread for a run, which is told what it is about and how to answer", async () => {
    const { out } = starts((uses) => {
      const coverage = uses.ask("coverage", {
        answer: next,
        opens: inT3({ project: "/code/shop", provider: "claude", model: "best" }),
      });
      return async (_, flow) => [
        await flow.ask(coverage, { ...given, title: "Baylor" }),
        await flow.ask(coverage, { ...given, question: "And now?" }),
      ];
    });
    await vi.waitFor(() => expect(openQuestions()[0]?.opened).toBe("t-9"), { timeout: 3000 });
    const first = openQuestions()[0];
    expect(log()).toContain(
      "ARGS thread start /code/shop - --title Baylor --provider claude --model best --json",
    );
    expect(log()).toContain("92.6% is held.");
    expect(log()).toContain('"again"');
    expect(log()).toContain(` answer ${first?.ref} --state ${config().state} --file`);
    await answerQuestion(first?.ref as string, good);
    await vi.waitFor(() => expect(openQuestions()[0]?.question).toBe("And now?"), {
      timeout: 3000,
    });
    await vi.waitFor(() => expect(log()).toContain("ARGS thread send t-9 - --json"), {
      timeout: 3000,
    });
    await answerQuestion(openQuestions()[0]?.ref as string, { ...good, next: "go" });
    expect((await out).map((answer) => answer?.next)).toEqual(["again", "go"]);
  });

  it("gets a new thread where the old one is gone", async () => {
    const opens = inT3({ project: "/code/shop" });
    const question = { title: "x", schema: {}, before: "gone" } as unknown as Question;
    expect(await opens(question)).toBe("t-9");
    expect(config().ask.t3).toBeUndefined();
  });
});
