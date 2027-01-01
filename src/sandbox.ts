import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, join } from "node:path";

// Whether an agent's shell can be held to its folders on this machine. macOS has what it needs. Linux needs
// two programs, and a kernel that lets them make a space of their own, which containers and some
// distributions forbid.

export type Sandbox = {
  ok: boolean;
  why: string | null;
  /** Commands or settings that put it right. */
  mend: string[];
  /** Packages that are missing, which `linechange setup` can install. */
  missing: string[];
};

export const onPath = (program: string) =>
  (process.env.PATH ?? "").split(delimiter).some((folder) => {
    try {
      accessSync(join(folder, program), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

const MANAGERS = [
  ["apt-get", "apt-get install -y"],
  ["dnf", "dnf install -y"],
  ["pacman", "pacman -S --noconfirm"],
  ["zypper", "zypper install -y"],
  ["apk", "apk add"],
] as const;
/** How packages are installed here, or null where we do not know. */
export function installing(packages: string[]): string | null {
  const manager = MANAGERS.find(([program]) => onPath(program));
  if (!manager) return null;
  const command = `${manager[1]} ${packages.join(" ")}`;
  const whole = manager[0] === "apt-get" ? `apt-get update && ${command}` : command;
  return process.getuid?.() === 0 ? whole : whole.replace(/(^|&& )/g, "$1sudo ");
}

const tried = () =>
  new Promise<string | null>((done) =>
    execFile(
      "bwrap",
      ["--ro-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "true"],
      { timeout: 10_000 },
      (error, _, said) => done(error ? said.trim() || error.message : null),
    ),
  );

export async function sandbox(): Promise<Sandbox> {
  const fine = { ok: true, why: null, mend: [], missing: [] };
  if (process.platform === "darwin") return fine;
  if (process.platform !== "linux")
    return {
      ...{ ok: false, missing: [], why: `does not run on ${process.platform} yet` },
      mend: ["Use macOS or Linux"],
    };
  const missing = [
    ["bwrap", "bubblewrap"],
    ["socat", "socat"],
  ].flatMap(([program = "", name = ""]) => (onPath(program) ? [] : [name]));
  if (missing.length)
    return {
      ...{ ok: false, missing, why: `needs ${missing.join(" and ")}` },
      mend: [installing(missing) ?? `Install ${missing.join(" and ")}`],
    };
  const why = await tried();
  if (!why) return fine;
  const inContainer = existsSync("/.dockerenv") || existsSync("/run/.containerenv");
  return {
    ok: false,
    missing: [],
    why: `is not allowed here: ${why.split("\n")[0]}`,
    mend: inContainer
      ? [
          "This is a container. Start it again with both of these:",
          "  --security-opt seccomp=unconfined --security-opt systempaths=unconfined",
        ]
      : existsSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")
        ? ["sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0"]
        : ["sudo sysctl -w kernel.unprivileged_userns_clone=1"],
  };
}
