import { spawn } from "node:child_process";
import { query, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { isFolder } from "./access.js";
import { type Answer, type Job, plainEnv } from "./events.js";
import { claudeEnv, LoginLimited, SignedOut } from "./logins.js";
import { WINDOWS } from "./paths.js";
import { SERVER } from "./tools.js";

// An agent on the Claude Agent SDK: a Claude Code process with none of this machine's settings.
// Its ways that this file settles:
//   - claude.ai connectors (mail, documents) join every run unless `strictMcpConfig` is on.
//   - The sandbox holds shell commands only. Its file tools obey permission rules instead, so each
//     folder is named in both.
//   - `dontAsk` refuses what no rule allows, where there is nobody to ask.
//   - A spent limit comes as an event, as an error, or as an answer in words.

const SIGNED_OUT = /not logged in|please run \/login|invalid (api key|x-api-key)/i;
const LIMIT =
  /hit your (session|weekly|usage|opus) limit|usage limit reached|credit balance is too low/i;

/** A path as its rules say it: on Windows `C:\a\b` is `/c/a/b`. */
export const asRule = (path: string, windows = WINDOWS) =>
  windows
    ? path
        .replaceAll("\\", "/")
        .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
    : path;

export async function askClaude(job: Job): Promise<Answer> {
  const { rules } = job;
  const under = (path: string) => `/${asRule(path)}${isFolder(path) ? "/**" : ""}`;
  // Git's Bash where that is installed, and PowerShell on every Windows.
  const shells = WINDOWS ? ["Bash", "PowerShell"] : ["Bash"];
  const abort = new AbortController();
  const stop = () => abort.abort(job.signal.reason);
  if (job.signal.aborted) stop();
  job.signal.addEventListener("abort", stop);

  let began = false;
  let limited: { resetsAt: number | null; crowded: boolean } | null = null;
  let result: SDKResultMessage | null = null;
  const spent = () =>
    new LoginLimited(job.login.name, limited?.resetsAt ?? null, began, limited?.crowded);
  try {
    for await (const message of query({
      prompt: job.prompt,
      options: {
        model: job.model,
        effort: job.effort,
        systemPrompt: job.instructions,
        outputFormat: { type: "json_schema", schema: job.schema },
        settingSources: [],
        settings: { autoMemoryEnabled: false },
        settingsDelivery: "initialize",
        strictMcpConfig: true,
        mcpServers: job.tools
          ? {
              [SERVER]: {
                type: "http",
                url: job.tools.url,
                // Its own limit is a minute, and bringing in a website takes ten. The run's limit ends it.
                timeout: 3_600_000,
                alwaysLoad: true,
              },
            }
          : {},
        tools: [
          ...(job.computer ? [...shells, "Read", "Write", "Edit"] : []),
          ...(job.web ? ["WebSearch", "WebFetch"] : []),
        ],
        allowedTools: [
          ...(job.tools?.names.map((name) => `mcp__${SERVER}__${name}`) ?? []),
          ...(job.web ? ["WebSearch", "WebFetch"] : []),
          // Without a sandbox there is nothing that lets a command through by itself.
          ...(job.computer && !job.sandboxed ? shells : []),
          ...(job.computer
            ? [
                ...[...rules.read, ...rules.write].map((p) => `Read(${under(p)})`),
                ...rules.write.map((p) => `Edit(${under(p)})`),
              ]
            : []),
        ],
        // From the root: without the slashes a rule covers the folder it works in and no other.
        disallowedTools: [
          "Read(//**/.env)",
          "Read(//**/.env.*)",
          ...rules.deny.flatMap((p) => [`Read(${under(p)})`, `Edit(${under(p)})`]),
        ],
        permissionMode: "dontAsk",
        sandbox: !job.sandboxed
          ? { enabled: false }
          : {
              enabled: true,
              failIfUnavailable: true,
              autoAllowBashIfSandboxed: true,
              allowUnsandboxedCommands: false,
              filesystem: {
                allowWrite: rules.write,
                denyWrite: rules.deny,
                denyRead: [...rules.closed, ...rules.deny],
                allowRead: [...rules.read, ...rules.write],
              },
              // `allowRead` outranks `denyRead`; these outrank it.
              credentials: {
                files: [...rules.read, ...rules.write]
                  .filter(isFolder)
                  .flatMap((p) => [`${p}/**/.env`, `${p}/**/.env.*`])
                  .concat(rules.deny)
                  .map((path) => ({ path, mode: "deny" as const })),
                envVars: [{ name: "ANTHROPIC_API_KEY", mode: "deny" }],
              },
              network: { allowedDomains: job.network ? ["*"] : [] },
            },
        cwd: job.cwd,
        env: {
          ...plainEnv(job.folder),
          // Its Linux sandbox keeps sockets there, and a socket's path may be about 100 letters long.
          ...(process.platform === "linux" ? { TMPDIR: "/tmp" } : {}),
          ...claudeEnv(job.login),
          ...(WINDOWS ? { CLAUDE_CODE_USE_POWERSHELL_TOOL: "1" } : {}),
          // The sandbox would keep the key from its commands.
          ...(job.login.keyIn && !job.sandboxed ? { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } : {}),
        },
        abortController: abort,
        spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) => {
          const child = spawn(command, args, {
            cwd,
            env,
            signal,
            stdio: ["pipe", "pipe", "ignore"],
            windowsHide: true,
          });
          job.onProcess(child.pid);
          return child;
        },
        ...(job.session ? { resume: job.session } : {}),
      },
    })) {
      if (message.type === "system" && message.subtype === "init")
        job.onSession(message.session_id);
      else if (message.type === "system" && message.subtype === "compact_boundary") {
        const { pre_tokens, post_tokens, duration_ms } = message.compact_metadata;
        job.onEvent({
          type: "compacts",
          before: pre_tokens,
          after: post_tokens ?? null,
          seconds: duration_ms === undefined ? null : Math.round(duration_ms / 1000),
        });
      } else if (message.type === "system" && message.subtype === "api_retry") {
        // It would try a refused key ten times, over minutes. A sign-in that is being renewed needs one.
        if (message.error === "authentication_failed" && message.attempt > 2)
          throw new SignedOut(job.login.name);
      } else if (message.type === "rate_limit_event") {
        const info = message.rate_limit_info;
        if (info.status === "rejected")
          limited = {
            resetsAt: info.resetsAt ? info.resetsAt * 1000 : null,
            crowded: String(info.rateLimitType) === "concurrents",
          };
      } else if (message.type === "assistant") {
        // A subscription says when it resets, in the event above; a key has so many calls a minute.
        if (message.error === "rate_limit")
          limited ??= { resetsAt: null, crowded: !!job.login.keyIn };
        for (const block of message.message.content) {
          if (block.type === "text") job.onEvent({ type: "says", text: block.text });
          else if (block.type === "thinking" && block.thinking)
            job.onEvent({ type: "thinks", text: block.thinking });
          else if (block.type === "tool_use") {
            began = true;
            job.onEvent({ type: "uses", id: block.id, tool: block.name, input: block.input });
          }
        }
      } else if (message.type === "user" && Array.isArray(message.message.content)) {
        for (const block of message.message.content) {
          if (typeof block !== "object" || block.type !== "tool_result") continue;
          const output =
            typeof block.content === "string"
              ? block.content
              : (block.content ?? [])
                  .map((c) => (c.type === "text" ? c.text : `[${c.type}]`))
                  .join("\n");
          job.onEvent({ type: "gets", id: block.tool_use_id, ok: !block.is_error, output });
        }
      } else if (message.type === "result") result = message;
    }
  } catch (error) {
    if (job.signal.aborted) throw job.signal.reason;
    if (error instanceof SignedOut) throw error;
    if (limited || LIMIT.test(String(error))) throw spent();
    if (SIGNED_OUT.test(String(error))) throw new SignedOut(job.login.name);
    throw error;
  } finally {
    job.signal.removeEventListener("abort", stop);
  }
  if (job.signal.aborted) throw job.signal.reason;
  if (!result) throw new Error("Claude ended without a result.");
  const said = result.subtype === "success" ? result.result : result.errors.join("; ");
  if (result.is_error && (limited || LIMIT.test(said))) throw spent();
  if (result.subtype !== "success" || result.is_error)
    throw new Error(`Claude stopped (${result.subtype}): ${said}`.slice(0, 1000));
  return { session: result.session_id, output: result.structured_output };
}
