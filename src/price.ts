import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { config, type Price } from "./config.js";
import { codexSessions, conversationOf, type Login } from "./logins.js";

// What a run used and what that costs at list price, from the conversation each SDK writes down: a line
// a model call. So it is the same measure for both providers, it is there while a run goes on, and a run
// that died is priced too. On a subscription it is for comparing, not a bill.

const rate = (input: number, cached: number, write: number, writeHour: number, output: number) => ({
  input,
  cached,
  write,
  writeHour,
  output,
});

/** Read Dec 31, 2026 from platform.claude.com/docs/en/about-claude/pricing and
 * developers.openai.com/api/docs/pricing. `prices` in the config adds to it. */
export const PRICES: Record<string, Price> = {
  "claude-opus-5-6": rate(4, 0.2, 5, 8, 20),
  "claude-sonnet-5-6": rate(2, 0.1, 2.5, 4, 10),
  "claude-haiku-5-5": {
    ...rate(0.1, 0.01, 0.125, 0.2, 0.5),
    long: { over: 100_000, ...rate(0.5, 0.05, 0.625, 1, 2.5) },
  },
  "gpt-6.2-sol": {
    ...rate(2, 0.1, 2.5, 2.5, 10),
    long: { over: 272_000, ...rate(4, 0.2, 5, 5, 15) },
  },
  "gpt-6.1-terra": {
    ...rate(1, 0.05, 1.25, 1.25, 5),
    long: { over: 272_000, ...rate(2, 0.1, 2.5, 2.5, 7.5) },
  },
  "gpt-6-luna": {
    ...rate(0.1, 0.01, 0.125, 0.125, 0.5),
    long: { over: 272_000, ...rate(0.2, 0.02, 0.25, 0.25, 0.75) },
  },
};

/** One model call. `input` leaves out what was read from the cache or written to it. */
export type Call = {
  at: string;
  model: string;
  input: number;
  cached: number;
  write: number;
  writeHour: number;
  output: number;
};

/** Refuses a model without a price. Its runs would seem to cost nothing, and never reach a limit. */
export function rateOf(model: string): Price {
  const price = config().prices[model] ?? PRICES[model];
  if (!price) throw new Error(`No price for ${model}: add it to \`prices\` in configure().`);
  return price;
}
const hasPrice = (model: string) => model in config().prices || model in PRICES;

export function priceOf(call: Call): number {
  const price = rateOf(call.model);
  const prompt = call.input + call.cached + call.write + call.writeHour;
  const r = price.long && prompt > price.long.over ? price.long : price;
  return (
    (call.input * r.input +
      call.cached * r.cached +
      call.write * r.write +
      call.writeHour * r.writeHour +
      call.output * r.output) /
    1e6
  );
}

const lines = (text: string) =>
  text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return []; // The last line, half written.
    }
  });

/** A message stands on a line for each of its parts, every one with the usage of the whole. One by a
 * model under a name we have no price for (a dated one, say) is priced as `model`, the run's own. */
export function claudeCalls(text: string, model: string): Call[] {
  const by = new Map<string, Call>();
  for (const line of lines(text)) {
    const u = line.type === "assistant" && line.message?.usage;
    // Claude Code's own words, such as a notice that a limit was reached.
    if (!u || line.message.model === "<synthetic>") continue;
    const hour = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    by.set(line.message.id, {
      at: line.timestamp,
      model: hasPrice(line.message.model) ? line.message.model : model,
      input: u.input_tokens,
      cached: u.cache_read_input_tokens ?? 0,
      write: (u.cache_creation_input_tokens ?? 0) - hour,
      writeHour: hour,
      output: u.output_tokens,
    });
  }
  return [...by.values()];
}

/** A count is written again when only the login's limits have changed; its total then stands still. */
export function codexCalls(text: string, model: string): Call[] {
  const calls: Call[] = [];
  let total = 0;
  for (const line of lines(text)) {
    const info = line.payload?.type === "token_count" && line.payload.info;
    if (!info || info.total_token_usage.total_tokens === total) continue;
    total = info.total_token_usage.total_tokens;
    const u = info.last_token_usage;
    const write = u.cache_write_input_tokens ?? 0;
    calls.push({
      at: line.timestamp,
      model,
      input: u.input_tokens - u.cached_input_tokens - write,
      cached: u.cached_input_tokens,
      write,
      writeHour: 0,
      output: u.output_tokens,
    });
  }
  return calls;
}

const found = new Map<string, string>();
/** The file a login's conversation is written down in. */
export function written(login: Login, session: string): string | null {
  // By login too: a conversation that moved is longer where it went.
  const key = `${login.path} ${session}`;
  const known = found.get(key);
  if (known) return known;
  const file =
    login.provider === "claude"
      ? conversationOf(login, session)
      : globSync(join(codexSessions(), "*/*/*", `*${session}.jsonl`))[0];
  if (file) found.set(key, file);
  return file ?? null;
}

export type Spent = {
  calls: number;
  input: number;
  cached: number;
  output: number;
  dollars: number;
};

/** What a conversation has used since a moment; the calls before it belong to an earlier run. */
export function spent(login: Login, session: string | null, model: string, since: string): Spent {
  const sum: Spent = { calls: 0, input: 0, cached: 0, output: 0, dollars: 0 };
  const file = session && written(login, session);
  if (!file) return sum;
  const text = readFileSync(file, "utf8");
  const calls = login.provider === "claude" ? claudeCalls(text, model) : codexCalls(text, model);
  for (const call of calls) {
    if (call.at < since) continue;
    sum.calls++;
    sum.input += call.input + call.cached + call.write + call.writeHour;
    sum.cached += call.cached;
    sum.output += call.output;
    sum.dollars += priceOf(call);
  }
  return sum;
}
