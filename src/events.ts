import type { Rules } from "./access.js";
import type { Effort } from "./config.js";
import type { Login } from "./logins.js";
import { WINDOWS } from "./paths.js";

/** What happened in a run, said the same way for both providers. */
export type AgentEvent =
  | { type: "says" | "thinks"; text: string }
  | { type: "uses"; id: string; tool: string; input: unknown }
  | { type: "gets"; id: string; ok: boolean; output: string }
  /** Ours: the run went on after a stop, or on another login. */
  | { type: "goes on"; why: string }
  /** Ours: somebody paused it, and it was stopped. */
  | { type: "paused" }
  /** Its memory was full, and its provider put a summary in place of the older part. In tokens. */
  | { type: "compacts"; before: number; after: number | null; seconds: number | null };

/** What a provider is given: an agent's settings, worked out for one run. */
export type Job = {
  instructions: string;
  prompt: string;
  schema: Record<string, unknown>;
  model: string;
  effort: Effort;
  login: Login;
  /** The run's own folder. */
  folder: string;
  cwd: string;
  rules: Rules;
  computer: boolean;
  /** Whether the system holds its commands to `rules` (src/sandbox.ts). */
  sandboxed: boolean;
  network: boolean;
  web: boolean;
  tools: { url: string; names: string[] } | null;
  /** A conversation to go on with, instead of a new one. */
  session?: string;
  signal: AbortSignal;
  onEvent: (event: AgentEvent) => void;
  /** Told as soon as they are known: a run that dies is picked up by them. */
  onSession: (session: string) => void;
  onProcess: (pid: number | undefined) => void;
};

export type Answer = {
  session: string;
  output: unknown;
};

/** Without these most programs on Windows do not start, or do not find their own folders. */
const OF_WINDOWS = [
  ...["Path", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "PSModulePath", "OS"],
  ...["USERPROFILE", "HOMEDRIVE", "HOMEPATH", "USERNAME", "USERDOMAIN", "COMPUTERNAME"],
  ...["APPDATA", "LOCALAPPDATA", "ProgramData", "ALLUSERSPROFILE", "PUBLIC"],
  ...["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles"],
  ...["NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "CLAUDE_CODE_GIT_BASH_PATH"],
];
/** The settings a command may see. Everything else in our environment (keys, tokens) stays here. */
export function plainEnv(folder: string): Record<string, string> {
  if (WINDOWS) {
    const env: Record<string, string> = { TEMP: folder, TMP: folder };
    for (const name of OF_WINDOWS) if (process.env[name]) env[name] = process.env[name] as string;
    return env;
  }
  // zsh keeps the text of a here-document in a file of its own, under /tmp unless told where.
  const env: Record<string, string> = { TMPDIR: folder, TMPPREFIX: `${folder}/.zsh` };
  for (const name of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "SHELL"])
    if (process.env[name]) env[name] = process.env[name] as string;
  return env;
}
