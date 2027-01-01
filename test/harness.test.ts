import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { rulesFor } from "../src/access.js";
import { defineAgent } from "../src/agent.js";
import { asRule } from "../src/claude.js";
import { around, profile } from "../src/codex.js";
import { added, codexCompactions } from "../src/compactions.js";
import { config } from "../src/config.js";
import { once } from "../src/hatchet.js";
import { claudeCalls, codexCalls, PRICES, priceOf, rateOf } from "../src/price.js";
import { areThere, family, me, parse, parseStat, parseWindows, Watched } from "../src/processes.js";
import { outputSchema } from "../src/schema.js";

// What costs nothing to check. Whether an agent is really held to its folders is proven on a
// machine, with both providers, by `check`.

const agent = (output: z.ZodType) =>
  defineAgent({
    name: "one",
    description: "",
    instructions: "",
    input: z.object({}),
    output,
    prompt: () => "",
    grade: "fast",
    effort: "low",
    limits: { minutes: 1 },
  });

describe("an agent's answer", () => {
  it("takes a type both providers accept", () => {
    const type = z.object({ verdict: z.enum(["done", "again"]), why: z.string().nullable() });
    expect(outputSchema(type, "one")).toMatchObject({
      additionalProperties: false,
      required: ["verdict", "why"],
    });
  });

  it("is refused when it is written, not on the first run", () => {
    expect(() =>
      agent(z.object({ list: z.array(z.object({ why: z.string().optional() })) })),
    ).toThrow(/why is optional/);
    expect(() => agent(z.object({ by: z.record(z.string(), z.string()) }))).toThrow(/record/);
    expect(() => agent(z.string())).toThrow(/object/);
  });
});

describe("what an agent may touch", () => {
  const root = mkdtempSync(join(tmpdir(), "agents-"));
  const [work, shelf] = ["work", "shelf"].map((name) => {
    mkdirSync(join(root, name));
    return join(root, name);
  }) as [string, string];

  // Codex gets no folder rules on Windows, where it has no sandbox we use.
  const rulesOfCodex = it.skipIf(process.platform === "win32");
  rulesOfCodex("names everything around what is closed, and nothing in it", () => {
    const root = mkdtempSync(join(tmpdir(), "around-"));
    for (const path of ["home/me/.ssh", "home/you", "usr/bin"])
      mkdirSync(join(root, path), { recursive: true });
    const open = around(root, [join(root, "home/me")]).map((p) => p.slice(root.length));
    expect(open.sort()).toEqual(["/home/you", "/usr"]);
  });

  it("is said to Claude the way its rules write a path", () => {
    expect(asRule("C:\\Users\\me\\a b", true)).toBe("/c/Users/me/a b");
    expect(asRule("/Users/me", false)).toBe("/Users/me");
  });

  it("closes the home folder and opens only what is named", () => {
    const rules = rulesFor({ read: [shelf] }, work);
    expect(rules.closed).toContain(homedir());
    expect(rules.read).toContain(shelf);
    expect(rules.write.some((p) => basename(p) === "shelf")).toBe(false);
  });

  it("names a linked folder by both its paths", () => {
    const link = join(root, "link");
    symlinkSync(shelf, link);
    const { read } = rulesFor({ read: [link] }, work);
    expect(read).toContain(link);
    expect(read.some((p) => basename(p) === "shelf")).toBe(true);
  });

  it("fails on a folder that is not there", () => {
    expect(() => rulesFor({ read: [join(root, "typo")] }, work)).toThrow(/not there/);
  });

  rulesOfCodex("keeps .env files from Codex, and denies last", () => {
    const text = profile(rulesFor({ read: [shelf], deny: [shelf] }, work));
    expect(text).toContain(`"${shelf}"="deny"`);
    expect(text).toContain(`"${shelf}/**/.env.*"="deny"`);
  });
});

describe("a step handed out twice", () => {
  const kept = mkdtempSync(join(tmpdir(), "steps-"));
  const slow = (log: string[]) => (signal: AbortSignal) =>
    new Promise<{ n: number }>((done, fail) => {
      log.push("started");
      const timer = setTimeout(() => done({ n: 1 }), 30);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        log.push("stopped");
        fail(signal.reason);
      });
    });

  it("runs its agent once, even if the first handing out is cancelled", async () => {
    const log: string[] = [];
    const first = new AbortController();
    const a = once("a", first.signal, slow(log), kept);
    const b = once("a", new AbortController().signal, slow(log), kept);
    first.abort(new Error("given away"));
    expect(await Promise.all([a, b])).toEqual([{ n: 1 }, { n: 1 }]);
    expect(await once("a", new AbortController().signal, slow(log), kept)).toEqual({ n: 1 });
    expect(log).toEqual(["started"]);
  });

  it("stops its agent when nobody waits any more, and starts over after", async () => {
    const log: string[] = [];
    const only = new AbortController();
    const a = once("b", only.signal, slow(log), kept);
    only.abort(new Error("cancelled"));
    await expect(a).rejects.toThrow("cancelled");
    expect(await once("b", new AbortController().signal, slow(log), kept)).toEqual({ n: 1 });
    expect(log).toEqual(["started", "stopped", "started"]);
  });
});

describe("what a run costs", () => {
  it("has a price for every model an agent may run on", () => {
    for (const models of Object.values(config().models))
      for (const model of Object.values(models)) expect(PRICES[model], model).toBeDefined();
    // Without one a run would seem to cost nothing, and never reach its limit.
    expect(() => rateOf("claude-new")).toThrow(/No price for claude-new/);
  });

  it("counts a Claude message once, however many lines it stands on", () => {
    const line = (id: string, output: number) =>
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-31T09:00:00Z",
        message: {
          id,
          model: "claude-opus-5-6",
          usage: {
            input_tokens: 1000,
            cache_read_input_tokens: 100_000,
            cache_creation_input_tokens: 10_000,
            cache_creation: { ephemeral_1h_input_tokens: 10_000 },
            output_tokens: output,
          },
        },
      });
    const calls = claudeCalls(
      [line("a", 500), line("a", 500), '{"half'].join("\n"),
      "claude-opus-5-6",
    );
    expect(calls).toHaveLength(1);
    // $4 in, $0.20 cached, $8 written for an hour, $20 out, a million.
    expect(priceOf(calls[0] as never)).toBeCloseTo(0.004 + 0.02 + 0.08 + 0.01, 6);
  });

  it("prices a Claude model under a name we do not know as the run's own", () => {
    const line = (model: string) =>
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-31T09:00:00Z",
        message: { id: model, model, usage: { input_tokens: 1000, output_tokens: 0 } },
      });
    const text = [line("claude-opus-5-6-20270101"), line("<synthetic>")].join("\n");
    expect(claudeCalls(text, "claude-opus-5-6").map(priceOf)).toEqual([0.004]);
  });

  it("prices a long Codex call as long, and passes over a count said twice", () => {
    const line = (input: number, total: number) =>
      JSON.stringify({
        timestamp: "2026-12-31T09:00:00Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { total_tokens: total },
            last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1000 },
          },
        },
      });
    const text = [line(100_000, 101_000), line(100_000, 101_000), line(300_000, 402_000)].join(
      "\n",
    );
    const calls = codexCalls(text, "gpt-6.2-sol");
    expect(calls.map(priceOf).map((n) => +n.toFixed(4))).toEqual([0.21, 1.215]);
  });
});

describe("a run's processes", () => {
  const rows = parse(`  10     1 Thu Dec 31 04:00:00 2026
  11    10 Thu Dec 31 04:00:01 2026
  12    11 Thu Dec  3 04:00:02 2026
  20     1 Thu Dec 31 04:00:03 2026
`);
  const began = "Thu Dec 31 04:00:00 2026";

  it("are the ones it is known by and all they started", () => {
    expect(
      family(rows, [{ pid: 10, began }])
        .map((p) => p.pid)
        .sort(),
    ).toEqual([10, 11, 12]);
  });

  it("are not another's that was given the same number since", () => {
    expect(family(rows, [{ pid: 10, began: "Wed Dec 30 01:00:00 2026" }])).toEqual([]);
  });

  it("are found and stopped on this machine, with what they started", async () => {
    const waits = "setInterval(() => {}, 1000)";
    const child = spawn(process.execPath, [
      "-e",
      `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(waits)}]); ${waits}`,
    ]);
    let seen = [me()];
    const watched = new Watched((procs) => {
      seen = procs;
    });
    watched.add(child.pid);
    await expect.poll(() => seen.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    const were = seen;
    expect(were.map((p) => p.pid)).toContain(child.pid);
    expect(watched.end()).toBeGreaterThanOrEqual(2);
    await expect.poll(() => areThere(were), { timeout: 10_000, interval: 500 }).toEqual([]);
    expect(areThere([me()])).toEqual([me()]);
  });

  it("on Windows are not those of whoever had a parent's number before", () => {
    const rows = parseWindows("10 4 200\r\n11 10 300\r\n12 10 100\r\n");
    expect(family(rows, [{ pid: 10, began: "200" }]).map((p) => p.pid)).toEqual([10, 11]);
  });

  it("are told on Linux by the tick they started in, whatever their program is called", () => {
    const stat = "4242 (a (b) c) S 17 4242 4242 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 98765 0 0";
    expect(parseStat(stat)).toEqual({ pid: 4242, parent: 17, began: "98765" });
  });
});

describe("an agent whose memory fills", () => {
  const line = (type: string, second: number, payload: object) =>
    `${JSON.stringify({ timestamp: `2027-01-01T08:00:${second}Z`, type, payload })}\n`;
  const count = (second: number, total_tokens: number) =>
    line("event_msg", second, {
      type: "token_count",
      info: { last_token_usage: { total_tokens } },
    });

  it("is noted on Codex once, with its size before and after", () => {
    const seen = codexCompactions();
    expect(seen.take(count(10, 449_000) + line("compacted", 40, { message: "" }))).toEqual([]);
    expect(seen.take(count(41, 20_000) + count(50, 30_000))).toEqual([
      { type: "compacts", before: 449_000, after: 20_000, seconds: 30 },
    ]);
    expect(seen.rest()).toEqual([]);
  });

  it("is not noted where a page only speaks of it", () => {
    const seen = codexCompactions();
    const page = line("response_item", 10, { output: 'the word "compacted" and "token_count"' });
    expect([...seen.take(page), ...seen.rest()]).toEqual([]);
  });

  it("reads a file from where it left off, and no half line", () => {
    const file = join(mkdtempSync(join(tmpdir(), "added-")), "a.jsonl");
    const fresh = added(() => file);
    writeFileSync(file, "é one\ntw");
    expect(fresh()).toBe("é one\n");
    appendFileSync(file, "o\n");
    expect(fresh()).toBe("two\n");
    expect(fresh()).toBe("");
  });
});
