import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { join } from "node:path";

// What Windows says of its processes. It has no `ps` and no /proc, and starting PowerShell takes half a
// second or more, so one PowerShell stays and is asked again for as long as agents are at work.

const POWERSHELL = join(
  process.env.SystemRoot ?? "C:\\Windows",
  "System32/WindowsPowerShell/v1.0/powershell.exe",
);
const ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"];
/** Id, parent and the moment it began, in tenths of a microsecond. */
const LIST = `Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToFileTimeUtc() } }`;
const END = "--";

export const listedNow = () =>
  execFileSync(POWERSHELL, [...ARGS, LIST], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 1 << 26,
  });

let asked: { child: ChildProcess; said: string; done: (text: string) => void } | null = null;
/** Nothing where it could not be asked. */
export function listedSoon(): Promise<string> {
  return new Promise((done) => {
    if (!asked) {
      const child = spawn(
        POWERSHELL,
        [...ARGS, `while ($null -ne [Console]::In.ReadLine()) { ${LIST}; '${END}' }`],
        { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
      );
      const one = { child, said: "", done };
      asked = one;
      const over = () => {
        if (asked === one) asked = null;
        one.done("");
      };
      child.on("error", over);
      child.on("exit", over);
      child.stdin?.on("error", () => {});
      child.stdout?.setEncoding("utf8").on("data", (text: string) => {
        one.said += text;
        const end = one.said.lastIndexOf(`\n${END}`);
        if (end < 0) return;
        const all = one.said.slice(0, end);
        one.said = "";
        one.done(all);
      });
    }
    asked.done = done;
    asked.child.stdin?.write("\n");
  });
}
/** Nobody is watched any more. It also ends by itself when we do. */
export function askNoMore() {
  asked?.child.stdin?.end();
  asked = null;
}

/** The Codex we started for a run. Its SDK does not say which process that is, and on Windows it cannot
 * start the script that writes it down; the run's id is in its command line. */
export const codexOf = (run: string) =>
  new Promise<number | undefined>((done) =>
    execFile(
      POWERSHELL,
      [
        ...ARGS,
        `Get-CimInstance Win32_Process -Filter "ParentProcessId=${process.pid} and Name='codex.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${run.replaceAll("'", "''")}') } | ForEach-Object { $_.ProcessId }`,
      ],
      { windowsHide: true },
      (_, out) => done(Number.parseInt(out, 10) || undefined),
    ),
  );
