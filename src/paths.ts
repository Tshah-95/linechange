import { realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";

// Paths as people write them and files as we write them, on Windows too.

export const WINDOWS = process.platform === "win32";

/** What runs a command of a package. Windows lets PowerShell run no scripts until somebody changes that,
 * and its `npx` is one. */
export const NPX = WINDOWS ? "npx.cmd" : "npx";

/** Where a path really is. Only the system's own answer puts a whole name in place of one Windows has
 * shortened, such as `RUNNER~1`. */
export const realPath = (path: string) =>
  WINDOWS ? realpathSync.native(path) : realpathSync(path);

/** A path that begins with `~`, from the home folder. */
export const fromHome = (path: string) => path.replace(/^~(?=[\\/]|$)/, () => homedir());

/** As it is shown and written down: from `~`, with forward slashes, which TOML takes as they are. */
export function short(path: string): string {
  const home = homedir();
  if (!path.startsWith(home) || !/^[\\/]./.test(path.slice(home.length))) return path;
  const rest = path.slice(home.length);
  return `~${WINDOWS ? rest.replaceAll("\\", "/") : rest}`;
}

const BUSY = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Puts a file in another's place. Windows refuses while anybody has the other open, which a virus
 * scanner or another worker does for a moment. */
export function putInPlace(from: string, to: string) {
  for (let left = 20; ; left--)
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!WINDOWS || !left || !BUSY.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
}
/** Writes a file whole, so that nobody reads half of it. */
export function writeWhole(file: string, text: string, mode?: number) {
  writeFileSync(`${file}.part`, text, { mode });
  putInPlace(`${file}.part`, file);
}
