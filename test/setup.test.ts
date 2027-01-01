import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { folderEnv, foldersHere } from "../src/accounts.js";
import { config, configure, machineFile, rereadMachine } from "../src/config.js";
import { addFolders, foldersIn, withFolders, withoutSandbox } from "../src/machine.js";
import { fromHome, short } from "../src/paths.js";
import { commandTool, defineTool, serveTools } from "../src/tools.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "home-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
});
afterEach(() => vi.unstubAllEnvs());

describe("the machine's settings", () => {
  const add = (text: string) => withFolders(text, "claude", [join(home, ".claude-work")]);

  it("are made with the first login, and then added to", () => {
    const file = join(home, ".linechange/settings.toml");
    expect(foldersIn(file, "claude")).toBeNull();
    addFolders(file, "claude", [join(home, ".claude"), join(home, ".claude-work")]);
    addFolders(file, "codex", [join(home, ".codex")]);
    expect(foldersIn(file, "claude")).toEqual([join(home, ".claude"), join(home, ".claude-work")]);
    expect(foldersIn(file, "codex")).toEqual([join(home, ".codex")]);
    expect(readFileSync(file, "utf8")).toContain('claude = ["~/.claude", "~/.claude-work"]');
  });

  it("hold as soon as they are written, and under a project's own", () => {
    vi.stubEnv("LINECHANGE_HOME", join(home, "ours"));
    configure({ limits: { atOnce: 7 } });
    for (const name of [".claude-work", ".claude-home"]) {
      addFolders(machineFile(), "claude", [join(home, name)]);
      rereadMachine();
    }
    expect(config().logins.claude).toEqual([
      join(home, ".claude-work"),
      join(home, ".claude-home"),
    ]);
    expect(config().limits.atOnce).toBe(7);
  });

  it("keep everything else in the file, however it is written", () => {
    expect(add('[logins]\nclaude = ["~/.claude"] # mine\nat_once = 5\n')).toBe(
      '[logins]\nclaude = ["~/.claude", "~/.claude-work"] # mine\nat_once = 5\n',
    );
    expect(add('[logins]\nclaude = [\n  "~/.claude", # a ] in a comment\n]\n')).toBe(
      '[logins]\nclaude = ["~/.claude-work", \n  "~/.claude", # a ] in a comment\n]\n',
    );
    expect(add('[logins]\nclaude = [\n  { folder = "~/a]b", at_once = 2 },\n]\n')).toBe(
      '[logins]\nclaude = [\n  { folder = "~/a]b", at_once = 2 }, "~/.claude-work"\n]\n',
    );
    expect(add('[logins]\ncodex = ["~/.codex"]\n\n[limits]\nclaude = { at_once = 3 }\n')).toBe(
      '[logins]\nclaude = ["~/.claude-work"]\ncodex = ["~/.codex"]\n\n[limits]\nclaude = { at_once = 3 }\n',
    );
    expect(add("# mine\n[limits]\nat_once = 3\n")).toBe(
      '# mine\n[limits]\nat_once = 3\n\n[logins]\nclaude = ["~/.claude-work"]\n',
    );
  });

  it("turn the sandbox off in one line at the top, and nothing else", () => {
    expect(withoutSandbox("")).toBe('sandbox = "off"\n');
    expect(withoutSandbox("# mine\n[limits]\nat_once = 3\n")).toBe(
      '# mine\n\nsandbox = "off"\n\n[limits]\nat_once = 3\n',
    );
    expect(withoutSandbox('sandbox = "on" # for now\n[limits]\nat_once = 3\n')).toBe(
      'sandbox = "off" # for now\n[limits]\nat_once = 3\n',
    );
  });

  it("say a folder from home, with slashes TOML takes", () => {
    expect(short(join(home, ".claude-work"))).toBe("~/.claude-work");
    expect(short(`${home}-other`)).toBe(`${home}-other`);
    expect(fromHome("~/.claude")).toBe(`${home}/.claude`);
    expect(fromHome("~other/x")).toBe("~other/x");
  });

  it("are left alone where that cannot be done safely", () => {
    expect(add('logins.claude = ["~/.claude"]\n')).toBeNull();
  });
});

describe("the logins on a machine", () => {
  it("are the usual folder, those named after it and T3's, each once", () => {
    for (const name of [".claude", ".claude-work", ".claude_home", "elsewhere", ".codex"])
      mkdirSync(join(home, name));
    symlinkSync(join(home, ".claude-work"), join(home, ".claude-again"));
    writeFileSync(join(home, ".claude.json"), "{}");
    mkdirSync(join(home, ".t3/userdata"), { recursive: true });
    const config = (homePath: string) => ({ driver: "claudeAgent", config: { homePath } });
    writeFileSync(
      join(home, ".t3/userdata/settings.json"),
      JSON.stringify({ providerInstances: { a: config("~/elsewhere"), b: config("~/gone") } }),
    );
    const names = foldersHere("claude").map((f) => f.slice(home.length + 1));
    expect(names.sort()).toEqual([".claude", ".claude-again", ".claude_home", "elsewhere"]);
    expect(foldersHere("codex")).toEqual([join(home, ".codex")]);
  });

  it("are asked about without the keys of the environment", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "x");
    vi.stubEnv("CLAUDE_CONFIG_DIR", "/other");
    expect(folderEnv("claude", join(home, ".claude"))).not.toHaveProperty("CLAUDE_CONFIG_DIR");
    const work = folderEnv("claude", join(home, ".claude-work"));
    expect(work.CLAUDE_CONFIG_DIR).toBe(join(home, ".claude-work"));
    expect(work).not.toHaveProperty("ANTHROPIC_API_KEY");
  });
});

describe("an agent's tools", () => {
  const signal = new AbortController().signal;
  const tools = [
    defineTool({
      name: "double",
      description: "",
      input: z.object({ n: z.number() }),
      run: ({ n }) => ({ n: n * 2 }),
    }),
    commandTool({
      name: "count",
      description: "",
      input: z.object({ text: z.string(), fails: z.boolean() }),
      command: ({ fails }) => [
        process.execPath,
        "-e",
        fails
          ? 'console.error("broken"); process.exitCode = 3'
          : 'let n = 0; process.stdin.on("data", (d) => { n += d.length }).on("end", () => console.log(n))',
      ],
      stdin: ({ text }) => text,
    }),
  ];

  it("answer over loopback, at an address of this run alone", async () => {
    const server = await serveTools(tools, { folder: home, signal }, true);
    if (!server) throw new Error("no server");
    const ask = async (method: string, params: object = {}) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
      // biome-ignore lint/suspicious/noExplicitAny: what came over the wire
      return (await fetch(server.url, { method: "POST", body })).json() as Promise<any>;
    };
    const call = async (name: string, args: object) =>
      (await ask("tools/call", { name, arguments: args })).result;
    try {
      expect((await ask("tools/list")).result.tools).toHaveLength(2);
      expect(await call("double", { n: 4 })).toMatchObject({ content: [{ text: '{"n":8}' }] });
      expect(await call("double", { n: "four" })).toMatchObject({ isError: true });
      const counted = await call("count", { text: "four", fails: false });
      expect(counted.content[0].text.trim()).toBe("4");
      const failed = await call("count", { text: "four", fails: true });
      expect(failed).toMatchObject({ isError: true, content: [{ text: "exit 3\nbroken\n" }] });
      expect((await ask("nothing")).error.code).toBe(-32601);
      const elsewhere = new URL("/", server.url);
      expect((await fetch(elsewhere, { method: "POST", body: "{}" })).status).toBe(404);
      expect((await fetch(server.url)).status).toBe(405);
      expect((await fetch(server.url, { method: "POST", body: "{" })).status).toBe(400);
    } finally {
      server.close();
    }
    await expect(fetch(server.url)).rejects.toThrow();
  });
});
