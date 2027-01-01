import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "smol-toml";
import type { Provider } from "./config.js";
import { fromHome, short, writeWhole } from "./paths.js";

// This machine's own settings file, which every project here starts from. The logins are in it, since they
// belong to a person and a machine and not to a project.

const NEW = `# linechange on this machine. Every project here starts from this file, and its own settings go over it.
# All there is to set: https://github.com/Tshah-95/linechange/blob/main/skills/linechange/references/settings.md
`;

type Logins = Partial<Record<Provider, unknown[]>>;
const loginsIn = (text: string): Logins => (parse(text).logins ?? {}) as Logins;

const folderOf = (said: unknown): string | null => {
  const path = typeof said === "string" ? said : (said as { folder?: string })?.folder;
  return path ? resolve(fromHome(path)) : null;
};
/** The folders a file names for a provider, or null where it leaves that to the usual one. */
export function foldersIn(file: string, provider: Provider): string[] | null {
  if (!existsSync(file)) return null;
  const list = loginsIn(readFileSync(file, "utf8"))[provider];
  return list ? list.flatMap((said) => folderOf(said) ?? []) : null;
}

/** Where the list that opens at `from` closes. Brackets in strings and comments are not its own. */
function closing(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "#") i = (text.indexOf("\n", i) + 1 || text.length + 1) - 1;
    else if (c === '"' || c === "'") {
      for (i++; i < text.length && text[i] !== c; i++) if (c === '"' && text[i] === "\\") i++;
    } else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return i;
  }
  return -1;
}

/** The text with these folders added to a provider's list, and everything else in it, comments too, as it
 * was. Null where it is written in a way this does not follow. */
export function withFolders(text: string, provider: Provider, folders: string[]): string | null {
  const before = loginsIn(text);
  const words = folders.map((f) => JSON.stringify(short(f))).join(", ");
  const line = `${provider} = [${words}]`;
  const table = /^[ \t]*\[logins\][ \t]*(#.*)?$/m.exec(text);
  const start = table ? table.index + table[0].length : text.length;
  const next = /^[ \t]*\[/m.exec(text.slice(start));
  const key = new RegExp(`^[ \\t]*${provider}[ \\t]*=[ \\t]*\\[`, "m").exec(
    text.slice(start, next ? start + next.index : undefined),
  );
  let after: string;
  if (!table) after = `${text.trimEnd()}\n\n[logins]\n${line}\n`.trimStart();
  else if (!key) after = `${text.slice(0, start)}\n${line}${text.slice(start)}`;
  else {
    const from = start + key.index + key[0].length;
    const end = closing(text, from - 1);
    if (end < 0) return null;
    const list = text.slice(from, end).trimEnd();
    // Behind a comment at the end of the list it would be part of the comment.
    after =
      list && !/#[^\n]*$/.test(list)
        ? `${text.slice(0, from)}${list}${list.endsWith(",") ? "" : ","} ${words}${text.slice(from + list.length)}`
        : `${text.slice(0, from)}${words}${before[provider]?.length ? ", " : ""}${text.slice(from)}`;
  }
  const same = (a: Logins, b: Logins) => JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));
  try {
    const all = [...(before[provider] ?? []), ...folders.map(short)];
    return same(loginsIn(after), { ...before, [provider]: all }) ? after : null;
  } catch {
    return null;
  }
}
const ordered = (logins: Logins) =>
  Object.entries(logins)
    .map(([name, list]) => [
      name,
      Array.isArray(list) ? list.map((one) => JSON.stringify(one)).sort() : list,
    ])
    .sort();

/** Adds logins to the file, and makes it if it is not there. */
export function addFolders(file: string, provider: Provider, folders: string[]) {
  const text = existsSync(file) ? readFileSync(file, "utf8") : NEW;
  const after = withFolders(text, provider, folders);
  if (!after)
    throw new Error(
      `${file} could not be changed safely. Add this to \`${provider}\` under [logins] in it: ${folders.map((f) => JSON.stringify(short(f))).join(", ")}`,
    );
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeWhole(file, after, 0o600);
}

/** The text with the sandbox turned off. Null where it is written in a way this does not follow. */
export function withoutSandbox(text: string): string | null {
  const line = 'sandbox = "off"';
  const said = /^[ \t]*sandbox[ \t]*=[ \t]*"(on|off)"/m;
  const table = /^[ \t]*\[/m.exec(text)?.index ?? text.length;
  const top = text.slice(0, table);
  const after = said.test(top)
    ? `${top.replace(said, line)}${text.slice(table)}`
    : `${top.trimEnd()}\n\n${line}\n${table < text.length ? "\n" : ""}${text.slice(table)}`.trimStart();
  try {
    const rest = (all: object) => JSON.stringify({ ...all, sandbox: "" });
    const now = parse(after);
    const was = { ...parse(text) };
    delete was.sandbox;
    const { sandbox, ...others } = now;
    return sandbox === "off" && rest(others) === rest(was) ? after : null;
  } catch {
    return null;
  }
}
export function turnSandboxOff(file: string) {
  const after = withoutSandbox(existsSync(file) ? readFileSync(file, "utf8") : NEW);
  if (!after)
    throw new Error(`${file} could not be changed safely. Put \`sandbox = "off"\` at its top.`);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeWhole(file, after, 0o600);
}
