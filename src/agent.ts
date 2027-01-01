import type { z } from "zod";
import type { Effort, Grade, Provider } from "./config.js";
import { outputSchema } from "./schema.js";
import type { Tool } from "./tools.js";

// What an agent is, in terms both SDKs can honour. Everything a provider does its own way is in
// claude.ts and codex.ts.

export type Access = {
  /** Folders and files it may read, beside its own folder. */
  read?: string[];
  /** Folders and files it may read and change, beside its own folder. */
  write?: string[];
  /** Kept from it even inside a folder it may read. `.env` files always are. */
  deny?: string[];
};

export type Agent<In = unknown, Out = unknown> = {
  name: string;
  /** One line, for whoever looks for an agent. */
  description: string;
  /** Its whole system prompt: the same words on every run. What differs by run goes in `prompt`. */
  instructions: string;
  input: z.ZodType<In>;
  /** What it must hand back. Code decides the next step from this, never from its prose. */
  output: z.ZodType<Out>;
  /** The first message: this run's data. `folder` is the run's own folder, its to write in. */
  prompt: (input: In, run: { folder: string }) => string;
  grade: Grade;
  effort: Effort;
  /** The provider it runs on unless a caller says otherwise. */
  on: Provider;
  /** A shell and files, inside `access`. Without it the agent has only its tools. */
  computer: boolean;
  access?: (input: In) => Access;
  /** Refuse to run where the sandbox is off, for one whose answer is worth nothing if it could look where
   * `access` does not say, such as a solver who must not see the answers. */
  mustBeSandboxed?: boolean;
  /** Whether its shell commands may reach the network. Its tools run in our process and may. */
  network: boolean;
  /** The provider's own web search, and opening what it finds. */
  web: boolean;
  /** A list, or one worked out from the input. */
  tools: Tool[] | ((input: In) => Tool[]);
  /** Puts what the agent starts from into its folder, before its first word. */
  prepare?: (input: In, run: { folder: string }) => void;
  /** Where commands run; the run's own folder unless named. */
  cwd?: (input: In) => string;
  limits: {
    minutes: number;
    /** List-price dollars. A run past them is ended. */
    dollars?: number;
  };
};

type Defaults = "on" | "computer" | "network" | "web" | "tools";

export function defineAgent<In, Out>(
  agent: Omit<Agent<In, Out>, Defaults> & Partial<Pick<Agent<In, Out>, Defaults>>,
): Agent<In, Out> {
  if (!/^[a-z][a-z0-9-]*$/.test(agent.name))
    throw new Error(`An agent's name is lower case with dashes: ${agent.name}`);
  // Both fail here, when the agent is written, rather than on its first run.
  outputSchema(agent.output, agent.name);
  return { on: "claude", computer: true, network: false, web: false, tools: [], ...agent };
}
