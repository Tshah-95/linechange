import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

// An agent's own tools: functions of ours it calls with typed input. They run in this process,
// outside the agent's sandbox, so a tool can write to a database the agent itself cannot reach.
// Both SDKs reach them the same way, over MCP on loopback, for as long as the run lasts.

/** What both providers know our tools' server by. */
export const SERVER = "tools";

export type Tool = {
  name: string;
  description: string;
  input: z.ZodType;
  run: (input: never, run: ToolRun) => Promise<unknown> | unknown;
};
export type ToolRun = { folder: string; signal: AbortSignal };

export function defineTool<In>(tool: {
  name: string;
  /** What it answers and when to use it; say how to ask for more when an answer is cut. */
  description: string;
  input: z.ZodType<In>;
  run: (input: In, run: ToolRun) => Promise<unknown> | unknown;
}): Tool {
  if (!/^[a-z][a-z0-9_]*$/.test(tool.name))
    throw new Error(`A tool's name is lower case with underscores: ${tool.name}`);
  return tool as Tool;
}

type Picture = { picture: string; says: string };
/** A tool's answer that is a picture, from a .png file, with a line that says what it shows. */
export const picture = (file: string, says: string): Picture => ({ picture: file, says });
const isPicture = (value: unknown): value is Picture =>
  typeof value === "object" && value !== null && "picture" in value && "says" in value;

/** One program of ours as a tool: typed input in, its output back. No shell reads the arguments. */
export function commandTool<In>(tool: {
  name: string;
  description: string;
  input: z.ZodType<In>;
  command: (input: In, run: ToolRun) => string[];
  cwd?: string;
  stdin?: (input: In) => string;
}): Tool {
  return defineTool({
    name: tool.name,
    description: tool.description,
    input: tool.input,
    run: async (input, run) => {
      const child = Bun.spawn(tool.command(input, run), {
        cwd: tool.cwd ?? run.folder,
        stdin: tool.stdin ? new Blob([tool.stdin(input)]) : "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal: run.signal,
      });
      const [out, err, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0) throw new Error(`exit ${code}\n${err || out}`);
      return out;
    },
  });
}

/** About 10,000 tokens. Of a longer answer the agent gets the beginning, and the whole as a file. */
const ANSWER_CHARS = 40_000;

export type ToolServer = { url: string; close(): void };

/** `files`: whether the agent can open files, so that a long answer can be left in its folder. */
export function serveTools(tools: Tool[], run: ToolRun, files: boolean): ToolServer | null {
  if (!tools.length) return null;
  if (new Set(tools.map((t) => t.name)).size !== tools.length)
    throw new Error("Two tools have one name.");
  const text = (value: unknown, tool: string) => {
    const whole = typeof value === "string" ? value : (JSON.stringify(value) ?? "done");
    if (whole.length <= ANSWER_CHARS) return whole;
    const start = whole.slice(0, whole.lastIndexOf("\n", ANSWER_CHARS) + 1 || ANSWER_CHARS);
    if (!files) return `${start}\n[cut here: ${whole.length} characters in all; ask for less]`;
    mkdirSync(join(run.folder, "answers"), { recursive: true });
    const file = join(run.folder, "answers", `${tool}-${randomUUID().slice(0, 8)}.txt`);
    writeFileSync(file, whole);
    return `${start}\n[This is lines 1 to ${start.split("\n").length - 1} of ${whole.split("\n").length}. The whole answer is in ${file}: read on from there, in parts.]`;
  };
  // The path is a secret of this run, since any process on the machine can reach loopback.
  const path = `/${randomUUID()}`;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      if (new URL(request.url).pathname !== path) return new Response(null, { status: 404 });
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = (await request.json()) as {
        id?: string | number;
        method: string;
        params?: { name?: string; arguments?: unknown; protocolVersion?: string };
      };
      if (message.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      const say = (said: string, isError = false) =>
        reply({ content: [{ type: "text", text: said }], isError });
      switch (message.method) {
        case "initialize":
          return reply({
            protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: SERVER, version: "1" },
          });
        case "ping":
          return reply({});
        case "tools/list":
          return reply({
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: z.toJSONSchema(t.input, { io: "input" }),
            })),
          });
        case "tools/call": {
          const tool = tools.find((t) => t.name === message.params?.name);
          if (!tool) return say(`There is no tool ${message.params?.name}.`, true);
          const input = tool.input.safeParse(message.params?.arguments ?? {});
          if (!input.success) return say(z.prettifyError(input.error), true);
          try {
            const answer = await tool.run(input.data as never, run);
            if (!isPicture(answer)) return say(text(answer, tool.name));
            const data = readFileSync(answer.picture).toString("base64");
            return reply({
              content: [
                { type: "text", text: answer.says },
                { type: "image", data, mimeType: "image/png" },
              ],
            });
          } catch (error) {
            return say(
              text(error instanceof Error ? error.message : String(error), tool.name),
              true,
            );
          }
        }
        default:
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: `No method ${message.method}.` },
          });
      }
    },
  });
  return { url: `http://127.0.0.1:${server.port}${path}`, close: () => server.stop(true) };
}
