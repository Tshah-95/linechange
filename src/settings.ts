import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "smol-toml";
import { z } from "zod";
import type { Config } from "./config.js";
import { fromHome } from "./paths.js";

// The settings as a TOML file says them: the same names as in config.ts, in snake case. A name it does not
// know, or a value of the wrong kind, is refused with its place, since a limit that is misspelled is a
// limit that is not there.

type Part<T> = T extends unknown[] | ((...args: never[]) => unknown)
  ? T
  : T extends object
    ? { [K in keyof T]?: Part<T[K]> }
    : T;
/** Any part of the config, as deep as wanted. */
export type Settings = Part<Config>;

const plain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function merged<T>(was: T, said: unknown): T {
  if (said === undefined) return was;
  if (!plain(was) || !plain(said)) return said as T;
  const all: Record<string, unknown> = { ...was };
  for (const [name, value] of Object.entries(said)) all[name] = merged(all[name], value);
  return all as T;
}
/** Settings with others over them. Lists are replaced whole, but for the two that protect. */
export function amended(was: Config, said: Settings): Config {
  const beside = (a: string[], b: string[] = []) => [...new Set([...a, ...b])];
  return {
    ...merged(was, said),
    hide: beside(was.hide, said.hide),
    programs: beside(was.programs, said.programs),
  };
}

const count = z.int().positive();
const time = z.string().regex(/^(\d+[hms])+$/, 'a length of time, such as "90m" or "2h"');
const amount = z.strictObject({ agents: count, dollars: z.number().positive() }).partial();
const most = z
  .strictObject({
    atOnce: count,
    perMinute: amount,
    perHour: amount,
    perDay: amount,
    perWeek: amount,
  })
  .partial();
const limit = most.extend({ claude: most.optional(), codex: most.optional() });
const rate = z.strictObject({
  input: z.number(),
  cached: z.number(),
  write: z.number(),
  writeHour: z.number(),
  output: z.number(),
});

const shape = (path: z.ZodType<string>) => {
  const login = z.union(
    [
      path,
      z.strictObject({ folder: path, atOnce: count.optional() }),
      z.strictObject({
        keyIn: z.string().regex(/^\w+$/, "the name of an environment variable, not the key itself"),
        atOnce: count.optional(),
      }),
    ],
    "a folder, { folder, at_once } or { key_in, at_once }, where key_in names an environment variable",
  );
  const model = z.strictObject({ claude: z.string(), codex: z.string() }).partial();
  return z
    .strictObject({
      folder: path,
      keepDays: z.union([count, z.literal("forever")], 'a number of days, or "forever"'),
      state: path,
      logins: z
        .strictObject({
          claude: z.array(login),
          codex: z.array(login),
          atOnce: count,
          spread: z.enum(["even", "turns", "fill", "left"]),
        })
        .partial(),
      limits: limit.extend({
        eachWorkflow: limit.optional(),
        workflows: z.record(z.string(), limit).optional(),
      }),
      ask: z
        .strictObject({
          t3: z.strictObject({
            project: path,
            provider: z.string().optional(),
            model: z.string().optional(),
          }),
        })
        .partial(),
      steps: z
        .strictObject({
          retries: z.int().nonnegative(),
          starts: count,
          repairs: z.int().nonnegative(),
          rounds: count,
          eachPart: count,
          queue: time,
          codeRetries: z.int().nonnegative(),
          codeTime: time,
          workflowTime: time,
        })
        .partial(),
      workers: z.strictObject({ agents: count, code: count, workflows: count }).partial(),
      models: z.strictObject({ best: model, good: model, fast: model }).partial(),
      prices: z.record(
        z.string(),
        rate.extend({ long: rate.extend({ over: z.number() }).optional() }),
      ),
      sandbox: z.enum(["on", "off"]),
      hide: z.array(path),
      programs: z.array(path),
    })
    .partial();
};

/** Tables whose names are yours, and stay as they are written. */
const NAMED = new Set(["limits.workflows", "prices"]);
const camel = (name: string) => name.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
function renamed(value: unknown, at = ""): unknown {
  if (Array.isArray(value)) return value.map((one) => renamed(one, at));
  if (!plain(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => [
      NAMED.has(at) ? name : camel(name),
      renamed(inner, at ? `${at}.${name}` : name),
    ]),
  );
}

export function readSettings(file: string): Settings {
  const from = dirname(resolve(file));
  const path = z
    .string()
    .min(1)
    .transform((said) => resolve(from, fromHome(said)));
  let said: unknown;
  try {
    said = parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} cannot be read: ${(error as Error).message}`);
  }
  const read = shape(path as unknown as z.ZodType<string>).safeParse(renamed(said));
  if (read.success) return read.data as Settings;
  const wrong = read.error.issues.map((issue) => {
    const keys = issue.code === "unrecognized_keys" ? issue.keys : [];
    const at = issue.path.map((p) => snake(String(p))).join(".");
    return keys.length
      ? `  ${at || "the top"}: there is no setting called ${keys.map(snake).join(" or ")}`
      : `  ${at}: ${issue.message}`;
  });
  throw new Error(`${file} is not right:\n${wrong.join("\n")}`);
}
