import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Access } from "./agent.js";
import { config } from "./config.js";

// One rule for both providers. An agent sees the system and the programs `config` names, nothing else
// of the home folder or the other drives, then what its access names. The most specific path wins.

export type Rules = {
  /** Whole trees out of sight unless a path inside them is named. */
  closed: string[];
  read: string[];
  write: string[];
  deny: string[];
};

/** A path as it was said and as it is: where a folder is a link to another drive, the sandboxes go by
 * the real place, and the file tools by the words. */
const both = (path: string) => {
  const said = resolve(path.replace(/^~(?=\/|$)/, homedir()));
  if (!existsSync(said)) throw new Error(`An agent was given a path that is not there: ${path}`);
  return [...new Set([said, realpathSync(said)])];
};

export function rulesFor(access: Access, folder: string): Rules {
  const { hide, programs } = config();
  return {
    closed: hide.filter(existsSync).flatMap(both),
    read: [...programs.filter(existsSync).flatMap(both), ...(access.read ?? []).flatMap(both)],
    write: [folder, ...(access.write ?? [])].flatMap(both),
    deny: (access.deny ?? []).flatMap(both),
  };
}

export const isFolder = (path: string) => statSync(path).isDirectory();
