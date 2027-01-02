import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { defineAgent } from "../src/agent.js";
import { config, configure, type Open } from "../src/config.js";
import {
  keepWeek,
  leavePlace,
  limitsInUse,
  loginUse,
  mayBegin,
  tellUsed,
  turnOf,
} from "../src/ledger.js";
import { freshen } from "../src/left.js";
import { LoginLimited, LoginsFull, loginsOf, nextLogin, rest } from "../src/logins.js";
import { PROVIDERS, runAgent } from "../src/run.js";
import type { Settings } from "../src/settings.js";

let root: string;
const HOUR = 3_600_000;
const START = Date.parse("2027-01-01T12:00:00Z");
const set = (settings: Settings) => configure(settings);
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "limits-"));
  const claude = ["one", "two", "three"].map((name) => join(root, name));
  for (const path of claude) mkdirSync(path);
  set({
    folder: join(root, "kept"),
    state: join(root, "state"),
    logins: { claude, codex: [], atOnce: 15, spread: "even" },
  });
});
afterEach(() => vi.useRealTimers());

const from = (n: number, workflow = "w") => ({ run: `${workflow}${n}`, workflow });
const claude = (n: number, workflow = "w") => ({
  ...from(n, workflow),
  provider: "claude" as const,
});
const codex = (n: number, workflow = "w") => ({ ...from(n, workflow), provider: "codex" as const });

describe("a limit over time", () => {
  beforeEach(() => vi.useFakeTimers({ now: START, toFake: ["Date"] }));
  const began = (n: number, workflow?: string) => mayBegin(claude(n, workflow)) === null;

  it("lets so many begin in any stretch, and gives the others the time of their turn", () => {
    set({ limits: { workflows: { two: { perHour: { agents: 2 } } } } });
    expect(began(1, "two")).toBe(true);
    vi.setSystemTime(START + HOUR / 2);
    expect(began(2, "two")).toBe(true);
    expect(mayBegin(claude(3, "two"))).toBe(START + HOUR);
    expect(mayBegin(claude(4, "two"))).toBe(START + 1.5 * HOUR);
    expect(mayBegin(claude(5, "two"))).toBe(START + 2 * HOUR);
    // Another workflow is not held up, and one that began is not asked again.
    expect(began(1, "other")).toBe(true);
    expect(began(1, "two")).toBe(true);
    // Nobody goes before the first in the line, and it goes in its time.
    vi.setSystemTime(START + HOUR - 60_000);
    for (const n of [3, 4, 5]) expect(mayBegin(claude(n, "two"))).not.toBeNull();
    vi.setSystemTime(START + HOUR);
    expect(mayBegin(claude(4, "two"))).not.toBeNull();
    expect(began(3, "two")).toBe(true);
    expect(limitsInUse()).toMatchObject({ waiting: 2 });
  });

  it("holds over every workflow, and over one provider of it", () => {
    set({ limits: { perHour: { agents: 3 }, codex: { perHour: { agents: 1 } } } });
    expect(mayBegin(codex(1, "a"))).toBeNull();
    expect(mayBegin(codex(1, "b"))).toBe(START + HOUR);
    expect(began(1, "c")).toBe(true);
    // The one that waits is counted too, or those after it would take its turn.
    expect(mayBegin(claude(1, "d"))).toBe(START + HOUR);
    set({ limits: { perHour: { agents: 1000 }, codex: { perHour: { agents: 1000 } } } });
  });

  it("stops new agents when the dollars are used, until enough of them are an hour old", () => {
    set({ limits: { workflows: { dear: { perHour: { dollars: 10 } } } } });
    expect(began(1, "dear")).toBe(true);
    tellUsed(claude(1, "dear"), 4);
    vi.setSystemTime(START + 10 * 60_000);
    tellUsed(claude(1, "dear"), 9);
    expect(began(2, "dear")).toBe(true);
    vi.setSystemTime(START + 20 * 60_000);
    tellUsed(claude(2, "dear"), 3);
    // 4, 5 and 3 dollars: the first has to go.
    expect(mayBegin(claude(3, "dear"))).toBe(START + HOUR);
    expect(began(1, "cheap")).toBe(true);
    vi.setSystemTime(START + HOUR);
    expect(began(3, "dear")).toBe(true);
    const row = limitsInUse().limits.find((l) => l.what === "dear");
    expect(row).toMatchObject({ per: "hour", dollars: 8, mostDollars: 10 });
  });

  it("that is raised lets those who wait go at once", async () => {
    set({ limits: { workflows: { slow: { perWeek: { agents: 1 } } } } });
    expect(began(1, "slow")).toBe(true);
    expect(mayBegin(claude(2, "slow"))).toBe(START + 7 * 24 * HOUR);
    set({ limits: { workflows: { slow: { perWeek: { agents: 2 } } } } });
    await turnOf(claude(2, "slow"));
    expect(began(2, "slow")).toBe(true);
  });
});

describe("a login", () => {
  const take = (n: number) => nextLogin("claude", { id: `r${n}`, workflow: "" });
  const many = (n: number, first = 0) => {
    const on: Record<string, number> = {};
    for (let i = first; i < first + n; i++) {
      const { name } = take(i);
      on[name] = (on[name] ?? 0) + 1;
    }
    return on;
  };
  const folders = () => loginsOf("claude").map((l) => l.path) as [string, string, string];

  it("takes no more than it may, also while another rests", () => {
    rest(loginsOf("claude")[2] as never, new LoginLimited("three", Date.now() + HOUR, false));
    expect(many(30)).toEqual({ one: 15, two: 15 });
    expect(() => take(30)).toThrow(LoginsFull);
    leavePlace("r4");
    expect(take(30).name).toMatch(/one|two/);
  });

  it("gets agents by how many it takes, where that differs", () => {
    const [one, two, three] = folders();
    set({ logins: { claude: [{ folder: one, atOnce: 30 }, two, three] } });
    expect(many(20)).toEqual({ one: 10, two: 5, three: 5 });
  });

  it("is the first with a place where they are filled, and any you like with your own way", () => {
    set({ logins: { spread: "fill" } });
    expect(many(20)).toEqual({ one: 15, two: 5 });
    const last = (open: Open[]) => open[open.length - 1] as Open;
    set({ logins: { spread: last } });
    expect(many(3, 20)).toEqual({ three: 3 });
  });

  it("is another each time when they take turns, also one agent after another", () => {
    for (const spread of ["even", "turns"] as const) {
      set({ logins: { spread } });
      const names = [1, 2, 3].map((n) => {
        const { name } = take(n);
        leavePlace(`r${n}`);
        return name;
      });
      expect(new Set(names).size).toBe(3);
    }
  });

  it("gets agents by what is left of its week and how soon that ends", async () => {
    set({ logins: { spread: "left" } });
    // Codex says nothing, and neither may Claude: then by their places.
    await freshen("claude", async () => ({ used: null, resetsAt: null }));
    expect(many(6)).toEqual({ one: 2, two: 2, three: 2 });
    for (let i = 0; i < 6; i++) leavePlace(`r${i}`);
    // 60% in 12 hours, 10% in 12 hours, and a week that ended and began anew: 5, 0.8 and 0.6 an hour.
    const [one, two, three] = folders();
    keepWeek(one, { used: 40, resetsAt: Date.now() + 12 * HOUR });
    keepWeek(two, { used: 90, resetsAt: Date.now() + 12 * HOUR });
    keepWeek(three, { used: 99, resetsAt: Date.now() - HOUR });
    expect(many(13)).toEqual({ one: 11, two: 1, three: 1 });
    // One that is full sends the rest on.
    expect(many(10, 13).one).toBe(4);
  });

  it("is asked what it has left every ten minutes, and only where that is what counts", async () => {
    let asked = 0;
    const ask = async () => {
      asked++;
      return { used: 1, resetsAt: null };
    };
    await freshen("claude", ask);
    expect(asked).toBe(0);
    set({ logins: { spread: "left" } });
    await Promise.all([freshen("claude", ask), freshen("claude", ask)]);
    await freshen("claude", ask);
    expect(asked).toBe(3);
  });

  it("is free again when its run is over, however it ended", async () => {
    PROVIDERS.claude = async ({ login }) => {
      expect(loginUse(login.path).atWork).toBe(1);
      throw new Error("no");
    };
    await expect(runAgent(agent(1), {})).rejects.toThrow("no");
    expect(folders().map((f) => loginUse(f).atWork)).toEqual([0, 0, 0]);
  });
});

const agent = (minutes: number) =>
  defineAgent({
    name: "worker",
    description: "",
    instructions: "",
    input: z.object({}),
    output: z.object({ done: z.boolean() }),
    prompt: () => "Do it.",
    grade: "fast",
    effort: "low",
    limits: { minutes },
  });

describe("an agent's minutes", () => {
  it("are counted over all its starts", async () => {
    // Three starts of 1.1 are more than 3, and two are 0.8 less: that much, times `slow`, is there for what a start
    // takes beside. Asking Windows for its processes takes a second and more, which is the agent's time too.
    const slow = process.platform === "win32" ? 5 : 1;
    const mark = join(root, "mark.json");
    let starts = 0;
    PROVIDERS.claude = (job) =>
      new Promise((_, fail) => {
        starts++;
        job.onSession("s");
        setTimeout(() => {
          job.onEvent({ type: "uses", id: "1", tool: "x", input: {} });
          fail(new Error("worker died"));
        }, 1100 * slow);
        job.signal.addEventListener("abort", () => fail(job.signal.reason));
      });
    const again = () => runAgent(agent(0.05 * slow), {}, { mark });
    const began = Date.now();
    await expect(again()).rejects.toThrow("worker died");
    await expect(again()).rejects.toThrow("worker died");
    await expect(again()).rejects.toThrow(/minutes, and they are over/);
    expect(starts).toBe(3);
    expect(Date.now() - began).toBeLessThan(6000 * slow);
  });
});

describe("a file of settings", () => {
  const file = (text: string) => {
    const at = join(root, "settings.toml");
    writeFileSync(at, text);
    return at;
  };

  it("changes what it names and nothing beside it", () => {
    const { models, steps } = config();
    configure(
      file(`
folder = "~/agents"
hide = ["/data"]
[logins]
claude = ["~/.claude", { folder = "logins/big", at_once = 30 }, { key_in = "MY_KEY" }]
spread = "fill"
[limits]
per_day = { dollars = 200 }
claude = { at_once = 5 }
[limits.workflows.read_all]
per_hour = { agents = 40 }
[models.best]
claude = "claude-new"
`),
    );
    const now = config();
    expect(now.folder).toBe(join(homedir(), "agents"));
    expect(now.logins.claude).toEqual([
      join(homedir(), ".claude"),
      { folder: join(root, "logins/big"), atOnce: 30 },
      { keyIn: "MY_KEY" },
    ]);
    expect(now.logins).toMatchObject({ codex: [], atOnce: 15, spread: "fill" });
    expect(now.limits).toMatchObject({ claude: { atOnce: 5 }, perDay: { dollars: 200 } });
    expect(now.limits.workflows.read_all).toEqual({ perHour: { agents: 40 } });
    expect(now.models).toEqual({ ...models, best: { ...models.best, claude: "claude-new" } });
    expect(now.steps).toEqual(steps);
    // What is closed stays closed.
    expect(now.hide).toEqual(expect.arrayContaining([homedir(), resolve(root, "/data")]));
  });

  it("is refused where a name or a value is wrong, and says where", () => {
    expect(() => configure(file("[limits]\nat_onse = 5"))).toThrow(
      /limits: there is no setting called at_onse/,
    );
    expect(() => configure(file("[limits.claude]\nat_once = 0"))).toThrow(/limits.claude.at_once/);
    const pasted = () => configure(file('[logins]\nclaude = [{ key_in = "sk-ant-secret" }]'));
    expect(pasted).toThrow(/logins.claude.0/);
    expect(pasted).not.toThrow(/secret/);
    expect(() => configure(file("[limits"))).toThrow(/cannot be read/);
  });

  it("is read again when it changes, and kept as it was when it no longer reads", () => {
    vi.useFakeTimers({ now: Date.now() + 10_000, toFake: ["Date"] });
    const at = file("[limits]\nat_once = 5");
    configure(at);
    const later = (text: string, s: number) => {
      writeFileSync(at, text);
      utimesSync(at, new Date(), new Date(Date.now() + s * 1000));
      vi.setSystemTime(Date.now() + 2000);
      return config();
    };
    const { folder } = config();
    expect(later('folder = "/elsewhere"\n[limits]\nat_once = 9', 1)).toMatchObject({
      folder,
      limits: { atOnce: 9 },
    });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(later("[limits]\nat_once = ", 2).limits.atOnce).toBe(9);
    expect(said).toHaveBeenCalledOnce();
    said.mockRestore();
  });
});
