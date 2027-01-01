import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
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

async function whole(stream: AsyncIterable<Uint8Array> | null): Promise<string> {
  const parts: Uint8Array[] = [];
  for await (const part of stream ?? []) parts.push(part);
  return Buffer.concat(parts).toString("utf8");
}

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
      const [program = "", ...args] = tool.command(input, run);
      const child = spawn(program, args, {
        cwd: tool.cwd ?? run.folder,
        stdio: [tool.stdin ? "pipe" : "ignore", "pipe", "pipe"],
        signal: run.signal,
      });
      // One that ends without reading what it was given is no fault of the call.
      child.stdin?.on("error", () => {});
      child.stdin?.end(tool.stdin?.(input));
      const code = new Promise((done, fail) => {
        child.on("error", fail);
        child.on("close", (code, signal) => done(code ?? signal));
      });
      const [out, err, ended] = await Promise.all([whole(child.stdout), whole(child.stderr), code]);
      if (ended !== 0) throw new Error(`exit ${ended}\n${err || out}`);
      return out;
    },
  });
}

/** About 10,000 tokens. Of a longer answer the agent gets the beginning, and the whole as a file. */
const ANSWER_CHARS = 40_000;

export type ToolServer = { url: string; close(): void };

/** `files`: whether the agent can open files, so that a long answer can be left in its folder. */
export async function serveTools(
  tools: Tool[],
  run: ToolRun,
  files: boolean,
): Promise<ToolServer | null> {
  if (!tools.length) return null;
  if (new Set(tools.map((t) => t.name)).size !== tools.length)
    throw new Error("Two tools have one name.");
  const text = (value: unknown, tool: string) => {
    const all = typeof value === "string" ? value : (JSON.stringify(value) ?? "done");
    if (all.length <= ANSWER_CHARS) return all;
    const start = all.slice(0, all.lastIndexOf("\n", ANSWER_CHARS) + 1 || ANSWER_CHARS);
    if (!files) return `${start}\n[cut here: ${all.length} characters in all; ask for less]`;
    mkdirSync(join(run.folder, "answers"), { recursive: true });
    const file = join(run.folder, "answers", `${tool}-${randomUUID().slice(0, 8)}.txt`);
    writeFileSync(file, all);
    return `${start}\n[This is lines 1 to ${start.split("\n").length - 1} of ${all.split("\n").length}. The whole answer is in ${file}: read on from there, in parts.]`;
  };
  // The path is a secret of this run, since any process on the machine can reach loopback.
  const path = `/${randomUUID()}`;
  const answer = async (request: IncomingMessage): Promise<{ status: number; said?: unknown }> => {
    if (request.url !== path) return { status: 404 };
    if (request.method !== "POST") return { status: 405 };
    const message = JSON.parse(await whole(request)) as {
      id?: string | number;
      method: string;
      params?: { name?: string; arguments?: unknown; protocolVersion?: string };
    };
    if (message.id === undefined) return { status: 202 };
    const reply = (result: unknown) => ({
      status: 200,
      said: { jsonrpc: "2.0", id: message.id, result },
    });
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
          const given = await tool.run(input.data as never, run);
          if (!isPicture(given)) return say(text(given, tool.name));
          const data = readFileSync(given.picture).toString("base64");
          return reply({
            content: [
              { type: "text", text: given.says },
              { type: "image", data, mimeType: "image/png" },
            ],
          });
        } catch (error) {
          return say(text(error instanceof Error ? error.message : String(error), tool.name), true);
        }
      }
      default:
        return {
          status: 200,
          said: {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: `No method ${message.method}.` },
          },
        };
    }
  };
  const server = createServer((request, response) => {
    answer(request)
      .catch(() => ({ status: 400, said: undefined }))
      .then(({ status, said }) => {
        response.writeHead(status, said ? { "content-type": "application/json" } : {});
        response.end(said ? JSON.stringify(said) : undefined);
      });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${path}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
