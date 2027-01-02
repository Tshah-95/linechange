import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { answerQuestion, openQuestions, sayInT3 } from "../src/ask.js";
import { configure } from "../src/config.js";
import { bind, defineWorkflow, type Flow, type Hatchet, type Uses } from "../src/hatchet.js";

// biome-ignore lint/suspicious/noExplicitAny: what Hatchet is given, as it is given
type Any = any;
const engine = { task: (t: Any) => t, durableTask: (t: Any) => t } as unknown as Hatchet;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tell-"));
  configure({ folder: join(root, "kept"), state: join(root, "state"), ask: { t3: undefined } });
});

type Kept = Map<string, { task: string; out: Any }>;
/** As the engine does it: a step asked for under a key it has answered gives that answer, and it must be the same
 * step. */
const runs = <Out>(
  build: (uses: Uses) => (input: object, flow: Flow) => Promise<Out>,
  kept: Kept = new Map(),
) => {
  const { flows } = bind(engine, [defineWorkflow({ name: "read", description: "", build })]);
  const cancel = new AbortController();
  const ctx = {
    workflowRunId: () => "w1",
    abortController: cancel,
    runChild: async (task: Any, given: Any, { key }: { key: string }) => {
      const had = kept.get(key);
      if (had) {
        expect(had.task).toBe(task.name);
        return had.out;
      }
      const out = (await task.fn(given, { abortController: cancel })) ?? null;
      kept.set(key, { task: task.name, out: JSON.parse(JSON.stringify(out)) });
      return out;
    },
  };
  return { out: flows.get("read").fn({}, ctx) as Promise<Out>, kept, cancel };
};

const Next = z.object({ next: z.enum(["go", "again", "stop"]) });
/** Parts that are read side by side, each until somebody is content with it. */
const parts = (names: string[], did: string[], tell?: string) => (uses: Uses) => {
  const part = uses.ask("part", { answer: Next });
  const read = uses.code("read", async ({ name, round }: { name: string; round: number }) => {
    if (name === "slow") await new Promise((done) => setTimeout(done, 300));
    if (name === "broken") throw new Error("no pages");
    did.push(`${name} ${round}`);
    return `${name} ${round}`;
  });
  return async (_: object, flow: Flow) => {
    const over = new AbortController();
    return flow.each(names, async (name, flow) => {
      for (let round = 1; ; round++) {
        const out = await flow.code(read, { name, round });
        const said = await flow.ask(part, {
          ...{ title: name, question: `Is ${name} good?`, context: out },
          ...{ tell, unless: over.signal },
        });
        if (said?.next === "stop") over.abort();
        if (said?.next !== "again") return `${out} ${said?.next ?? "as it is"}`;
      }
    });
  };
};
const refOf = async (title: string, context: string) => {
  let ref = "";
  await vi.waitFor(
    () => {
      ref = openQuestions().find((q) => q.title === title && q.context === context)?.ref ?? "";
      expect(ref).not.toBe("");
    },
    { timeout: 4000 },
  );
  return ref;
};

describe("work side by side, each at its own pace", () => {
  it("goes on with each answer by itself, and starts over to the same", async () => {
    const did: string[] = [];
    const build = parts(["slow", "quick", "broken"], did);
    const first = runs(build);
    // The quick one goes round twice before the slow one is there at all, or after: each counts for itself.
    await answerQuestion(await refOf("quick", "quick 1"), { next: "again" });
    await answerQuestion(await refOf("slow", "slow 1"), { next: "go" });
    const last = await refOf("quick", "quick 2");
    first.cancel.abort(new Error("the worker stops"));
    await first.out;
    const second = runs(build, first.kept);
    await refOf("quick", "quick 2");
    await answerQuestion(last, { next: "go" });
    expect(await second.out).toEqual({
      done: [
        { input: "slow", out: "slow 1 go" },
        { input: "quick", out: "quick 2 go" },
      ],
      failed: [{ input: "broken", why: "Error: no pages" }],
    });
    expect(did.sort()).toEqual(["quick 1", "quick 2", "slow 1"]);
  });

  it("can be asked no more, and goes on without an answer", async () => {
    const { out } = runs(parts(["a", "b"], []));
    const b = await refOf("b", "b 1");
    await answerQuestion(await refOf("a", "a 1"), { next: "stop" });
    expect((await out).done.map((d) => d.out)).toEqual(["a 1 stop", "b 1 as it is"]);
    expect(openQuestions()).toEqual([]);
    await expect(answerQuestion(b, { next: "go" })).rejects.toThrow(/asked no more/);
  });
});

describe.skipIf(process.platform === "win32")("a thread that is told", () => {
  const log = () => readFileSync(join(root, "t3.log"), "utf8");
  const sent = () =>
    log()
      .split("\n")
      .filter((l) => l.startsWith("ARGS"))
      .map((l) => l.slice(5));
  const thread = (said: object) =>
    writeFileSync(
      join(root, "thread.json"),
      JSON.stringify({
        thread: {
          projectId: "p-1",
          status: "idle",
          archived: false,
          pendingRequestCount: 0,
          ...said,
        },
      }),
    );
  beforeEach(() => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(root, "t3.log"), "");
    writeFileSync(
      join(bin, "t3"),
      `#!/bin/sh\nif [ "$2" = show ]; then [ "$3" = new ] && echo '{"thread":{"status":"idle"}}' || cat "${root}/thread.json"; exit; fi\necho "ARGS $*" >> "${root}/t3.log"\ncat >> "${root}/t3.log"\necho >> "${root}/t3.log"\necho '{"threadId":"new"}'\n`,
    );
    chmodSync(join(bin, "t3"), 0o755);
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    return () => vi.unstubAllEnvs();
  });

  it("hears in one message what came while it was at work, and nothing while it waits for its person", async () => {
    thread({ status: "running" });
    const { out } = runs(parts(["slow", "quick"], [], "t-1"));
    const refs = [await refOf("slow", "slow 1"), await refOf("quick", "quick 1")];
    await new Promise((done) => setTimeout(done, 6500));
    thread({ status: "waiting", pendingRequestCount: 1 });
    await new Promise((done) => setTimeout(done, 10_500));
    expect(sent()).toEqual([]);
    thread({});
    await vi.waitFor(() => expect(sent()).toEqual(["thread send t-1 - --json"]), {
      timeout: 12_000,
    });
    // Its words are in the log a moment after its name.
    await vi.waitFor(() => {
      for (const ref of refs) expect(log()).toContain(` answer ${ref} --state `);
      expect(log().match(/"enum"/g)).toHaveLength(1);
    });
    await vi.waitFor(() => expect(openQuestions().map((q) => q.opened)).toEqual(["t-1", "t-1"]));
    for (const ref of refs) await answerQuestion(ref, { next: "go" });
    expect((await out).done).toHaveLength(2);
  }, 45_000);

  it("is a new one where it was archived, also for what comes later", async () => {
    thread({ archived: true, providerInstanceId: "claude", model: "best" });
    const { out } = runs(parts(["a"], [], "t-2"));
    const first = await refOf("a", "a 1");
    await vi.waitFor(() => expect(openQuestions()[0]?.opened).toBe("new"), { timeout: 9000 });
    await answerQuestion(first, { next: "again" });
    const second = await refOf("a", "a 2");
    await vi.waitFor(() => expect(sent()).toHaveLength(2), { timeout: 20_000 });
    expect(sent()).toEqual([
      "thread start p-1 - --title a --provider claude --model best --json",
      "thread send new - --json",
    ]);
    await answerQuestion(second, { next: "go" });
    await out;
    await expect(sayInT3("t-2", "It is done.")).rejects.toThrow(/archived or gone/);
    await sayInT3("new", "It is done.");
    expect(log()).toContain("It is done.");
  }, 45_000);
});

it("adds what a ledger of an earlier version has not", async () => {
  const { DatabaseSync } = createRequire(import.meta.url)(
    "node:sqlite",
  ) as typeof import("node:sqlite");
  mkdirSync(join(root, "state"), { recursive: true });
  const old = new DatabaseSync(join(root, "state", "ledger.db"));
  old.exec(
    "create table asks (ref text primary key, at real not null, seen real not null, until real, state text not null, workflow text not null, run text not null, title text not null, question text not null, context text not null, schema text not null, answer text, said text, wrong text, opened text) strict",
  );
  old.close();
  const { out } = runs(parts(["a"], []));
  await answerQuestion(await refOf("a", "a 1"), { next: "go" });
  expect((await out).done).toHaveLength(1);
});
