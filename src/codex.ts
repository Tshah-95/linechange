import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Codex, type ThreadItem } from "@openai/codex-sdk";
import type { Rules } from "./access.js";
import { added, codexCompactions } from "./compactions.js";
import { type Answer, type Job, plainEnv } from "./events.js";
import { codexHome, keyOf, LoginLimited, SignedOut } from "./logins.js";
import { written } from "./price.js";
import { SERVER } from "./tools.js";

// An agent on the Codex SDK, in a home of its own (codexHome). Its ways that this file settles:
//   - Its instructions replace Codex's, and everything Codex would add (skills, project files,
//     apps, other agents) is off, or the agent reads this machine's guidance as its own.
//   - A permission profile, not `sandboxMode`, says which folders it may read. The shell and the
//     patch tool both obey it. The two cannot be used together.
//   - The SDK does not say which process it started, so ours (bin/codex) writes it down.

const LIMIT = /usage[ _]limit|hit your limit|quota|insufficient[ _]credits/i;
const CROWDED = /\b429\b|too many requests|rate[ _]limit/i;
const SIGNED_OUT = /\b401\b|unauthorized|incorrect api key|sign in again/i;

const OFF = [
  "apps",
  "browser_use",
  "code_mode",
  "computer_use",
  "goals",
  "hooks",
  "image_generation",
  "in_app_browser",
  "memories",
  "multi_agent",
  "plugins",
  "shell_snapshot",
  "tool_suggest",
];

/** Everything under a folder but what is closed, in as few paths as say it. */
export function around(folder: string, closed: string[]): string[] {
  if (closed.includes(folder)) return [];
  if (!closed.some((p) => p.startsWith(folder === "/" ? folder : `${folder}/`))) return [folder];
  return readdirSync(folder).flatMap((name) => around(join(folder, name), closed));
}

/** The folder rules as Codex writes them: the more specific path wins, whatever the order. */
export function profile(rules: Rules, program?: string): string {
  const paths = new Map<string, string>();
  if (process.platform === "linux") {
    // There, a folder that may be read stays hidden inside one that may not. So what is hidden is left
    // out, and everything else named.
    paths.set(":minimal", "read");
    for (const p of around("/", [...rules.closed, "/dev", "/proc", "/sys"])) paths.set(p, "read");
    // Its sandbox starts Codex again inside itself.
    if (program) paths.set(dirname(program), "read");
  } else {
    paths.set(":root", "read");
    for (const p of rules.closed) paths.set(p, "deny");
  }
  for (const p of rules.read) paths.set(p, "read");
  for (const p of rules.write) paths.set(p, "write");
  for (const p of rules.deny) paths.set(p, "deny");
  for (const p of [...rules.read, ...rules.write]) {
    paths.set(`${p}/**/.env`, "deny");
    paths.set(`${p}/**/.env.*`, "deny");
  }
  return `{${[...paths].map(([p, may]) => `${JSON.stringify(p)}=${JSON.stringify(may)}`).join(",")}}`;
}

/** The program the SDK's own package brings, found the way the SDK finds it. */
function codexProgram(): string {
  const sdk = fileURLToPath(import.meta.resolve("@openai/codex-sdk"));
  const codex = createRequire(sdk).resolve("@openai/codex/package.json");
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const [name, triple] =
    process.platform === "darwin"
      ? [`darwin-${process.arch}`, `${arch}-apple-darwin`]
      : [`linux-${process.arch}`, `${arch}-unknown-linux-musl`];
  const vendor = dirname(createRequire(codex).resolve(`@openai/codex-${name}/package.json`));
  return join(vendor, "vendor", triple, "bin", "codex");
}

const cut = (value: unknown) => (typeof value === "string" ? value : (JSON.stringify(value) ?? ""));

export async function askCodex(job: Job): Promise<Answer> {
  const instructions = join(job.folder, "..", "instructions.md");
  writeFileSync(instructions, job.instructions);
  const pid = join(job.folder, "..", "codex.pid");
  const program = codexProgram();
  const rules: Rules = job.computer ? job.rules : { ...job.rules, read: [], write: [] };
  const codex = new Codex({
    apiKey: keyOf(job.login),
    codexPathOverride: join(import.meta.dirname, "../bin/codex"),
    env: {
      ...plainEnv(job.folder),
      CODEX_HOME: codexHome(job.login),
      LINECHANGE_PID: pid,
      LINECHANGE_CODEX: program,
    },
    config: {
      model_instructions_file: instructions,
      project_doc_max_bytes: 0,
      include_apps_instructions: false,
      include_collaboration_mode_instructions: false,
      skills: { include_instructions: false, bundled: { enabled: false } },
      default_permissions: "agent",
      shell_environment_policy: { exclude: ["CODEX_API_KEY"] },
      features: {
        ...Object.fromEntries(OFF.map((name) => [name, false])),
        ...(job.computer ? {} : { shell_tool: false }),
      },
      ...(job.tools
        ? {
            mcp_servers: {
              [SERVER]: {
                url: job.tools.url,
                required: true,
                tool_timeout_sec: 3600,
                default_tools_approval_mode: "approve",
              },
            },
          }
        : {}),
    },
    configOverrides: [
      `permissions.agent.filesystem=${profile(rules, program)}`,
      `permissions.agent.network.enabled=${job.network}`,
    ],
  });
  const options = {
    model: job.model,
    modelReasoningEffort: job.effort,
    workingDirectory: job.cwd,
    skipGitRepoCheck: true,
    approvalPolicy: "never",
    webSearchMode: job.web ? "live" : "disabled",
  } as const;
  const thread = job.session
    ? codex.resumeThread(job.session, options)
    : codex.startThread(options);

  const compactions = codexCompactions();
  const fresh = added(() => (thread.id ? written(job.login, thread.id) : null));
  // What an earlier turn already told.
  if (job.session) compactions.take(fresh());

  let began = false;
  let said = "";
  const fail = (message: string): never => {
    if (LIMIT.test(message)) throw new LoginLimited(job.login.name, null, began);
    if (CROWDED.test(message)) throw new LoginLimited(job.login.name, null, began, true);
    if (SIGNED_OUT.test(message)) throw new SignedOut(job.login.name);
    throw new Error(`Codex stopped: ${message}`.slice(0, 1000));
  };
  const note = (item: ThreadItem, done: boolean) => {
    const uses = (tool: string, input: unknown) => {
      began = true;
      if (!done) job.onEvent({ type: "uses", id: item.id, tool, input });
    };
    const gets = (ok: boolean, output: unknown) => {
      if (done) job.onEvent({ type: "gets", id: item.id, ok, output: cut(output) });
    };
    if (item.type === "command_execution") {
      uses("shell", { command: item.command });
      gets(item.exit_code === 0, item.aggregated_output);
    } else if (item.type === "mcp_tool_call") {
      uses(item.tool, item.arguments);
      gets(
        item.status === "completed",
        item.error?.message ??
          item.result?.content.map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n"),
      );
    } else if (item.type === "file_change") {
      uses("patch", item.changes);
      gets(item.status === "completed", item.status);
    } else if (item.type === "web_search" && done) {
      began = true;
      job.onEvent({ type: "uses", id: item.id, tool: "web_search", input: { query: item.query } });
    } else if (item.type === "reasoning" && done) job.onEvent({ type: "thinks", text: item.text });
    else if (item.type === "agent_message" && done) {
      said = item.text;
      job.onEvent({ type: "says", text: item.text });
    } else if (item.type === "error" && done)
      job.onEvent({ type: "says", text: `[codex ${item.severity ?? "error"}] ${item.message}` });
  };
  try {
    const { events } = await thread.runStreamed(job.prompt, {
      outputSchema: job.schema,
      signal: job.signal,
    });
    for await (const event of events) {
      for (const compacts of compactions.take(fresh())) job.onEvent(compacts);
      if (event.type === "thread.started") {
        job.onProcess(Number(readFileSync(pid, "utf8")));
        job.onSession(event.thread_id);
      } else if (event.type === "item.started") note(event.item, false);
      else if (event.type === "item.completed") note(event.item, true);
      else if (event.type === "turn.failed") fail(event.error.message);
      // It says so each time it tries again, and fails the turn if none of them works.
      else if (event.type === "error" && !/^reconnecting/i.test(event.message)) fail(event.message);
    }
    for (const compacts of [...compactions.take(fresh()), ...compactions.rest()])
      job.onEvent(compacts);
  } catch (error) {
    if (job.signal.aborted) throw job.signal.reason;
    if (error instanceof LoginLimited) throw error;
    fail(error instanceof Error ? error.message : String(error));
  }
  if (!thread.id) throw new Error("Codex ended without a session.");
  let output: unknown;
  try {
    output = JSON.parse(said);
  } catch {
    output = undefined;
  }
  return { session: thread.id, output };
}
