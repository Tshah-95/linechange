import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { AgentEvent } from "./events.js";

// When Codex cuts an agent's memory down. Its SDK does not say so; the conversation it writes down does.

type Compacts = Extract<AgentEvent, { type: "compacts" }>;

/** Takes the conversation's lines as they come, and gives each compaction once its size after is known. */
export function codexCompactions() {
  let last = { tokens: 0, at: 0 };
  let open: Compacts | null = null;
  return {
    take(text: string): Compacts[] {
      const found: Compacts[] = [];
      for (const line of text.split("\n")) {
        // Most lines are long answers of tools, and need no reading.
        if (!line.includes('"compacted"') && !line.includes('"token_count"')) continue;
        let entry: {
          type?: string;
          timestamp: string;
          payload?: {
            type?: string;
            info?: { last_token_usage?: { total_tokens: number } } | null;
          };
        };
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        const at = Date.parse(entry.timestamp);
        if (entry.type === "compacted") {
          const seconds = last.at ? Math.round((at - last.at) / 1000) : null;
          open = { type: "compacts", before: last.tokens, after: null, seconds };
        }
        const now = entry.payload?.type === "token_count" && entry.payload.info?.last_token_usage;
        if (!now) continue;
        if (open) found.push({ ...open, after: now.total_tokens });
        open = null;
        last = { tokens: now.total_tokens, at };
      }
      return found;
    },
    /** One the turn ended on. */
    rest(): Compacts[] {
      const found = open ? [open] : [];
      open = null;
      return found;
    },
  };
}

/** What was added to a file since the last look, in whole lines. */
export function added(file: () => string | null) {
  let at = 0;
  return (): string => {
    const path = file();
    if (!path) return "";
    const open = openSync(path, "r");
    try {
      const fresh = Buffer.alloc(Math.max(0, fstatSync(open).size - at));
      const whole =
        fresh.subarray(0, readSync(open, fresh, 0, fresh.length, at)).lastIndexOf(10) + 1;
      at += whole;
      return fresh.toString("utf8", 0, whole);
    } finally {
      closeSync(open);
    }
  };
}
