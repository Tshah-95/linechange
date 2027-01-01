import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provider } from "./config.js";
import { claudeProgram, codexProgram } from "./programs.js";

// Which account a folder is signed in to, as its provider's own program says. Nothing here reads, copies or
// prints a credential.

export type Account = {
  signedIn: boolean;
  /** The address it is under, where that is known. */
  email: string | null;
  plan: string | null;
  /** When it has to be signed in again, where the provider says. */
  until: string | null;
  /** The same for two folders that are one account. */
  id: string | null;
};
const NOBODY: Account = { signedIn: false, email: null, plan: null, until: null, id: null };

/** The folder a provider uses when it is told of no other. */
export const usualFolder = (provider: Provider) => join(homedir(), `.${provider}`);

const KEYS = [
  ...["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE"],
  ...["OPENAI_API_KEY", "CODEX_API_KEY", "CLAUDE_CONFIG_DIR", "CODEX_HOME"],
];
/** What a provider's program is run with, so that it speaks of this folder and of no key in the environment. */
export function folderEnv(provider: Provider, folder: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of KEYS) delete env[key];
  if (provider === "codex") env.CODEX_HOME = folder;
  // macOS keeps the usual folder's sign-in under a name of its own, found only when it is not named.
  else if (folder !== usualFolder("claude")) env.CLAUDE_CONFIG_DIR = folder;
  return env;
}
export const programOf = (provider: Provider) =>
  provider === "claude" ? claudeProgram() : codexProgram();

const asked = (provider: Provider, folder: string, args: string[]) =>
  new Promise<{ ok: boolean; out: string }>((done) =>
    execFile(
      programOf(provider),
      args,
      { env: folderEnv(provider, folder), timeout: 20_000 },
      (error, out) => done({ ok: !error, out }),
    ),
  );

/** What a Codex sign-in says of its account. Only its address, plan and id are taken. */
function codexClaims(folder: string) {
  try {
    const { tokens } = JSON.parse(readFileSync(join(folder, "auth.json"), "utf8"));
    const said = JSON.parse(Buffer.from(tokens.id_token.split(".")[1], "base64url").toString());
    const openai = said["https://api.openai.com/auth"] ?? {};
    return {
      email: said.email ?? null,
      plan: openai.chatgpt_plan_type ?? null,
      id: openai.chatgpt_account_id ?? null,
    };
  } catch {
    return { email: null, plan: null, id: null }; // An API key, or a form we do not know.
  }
}

export async function accountOf(provider: Provider, folder: string): Promise<Account> {
  if (!existsSync(folder)) return NOBODY;
  if (provider === "codex") {
    const { ok } = await asked("codex", folder, ["login", "status"]);
    return ok ? { signedIn: true, until: null, ...codexClaims(folder) } : NOBODY;
  }
  const { out } = await asked("claude", folder, ["auth", "status"]);
  try {
    const said = JSON.parse(out);
    if (!said.loggedIn) return NOBODY;
    const { email = null, orgId = "" } = said;
    return {
      signedIn: true,
      email,
      plan: said.planTier ?? said.subscriptionType ?? null,
      until: said.loginExpiresAt ?? null,
      id: email && `${email} ${orgId}`,
    };
  } catch {
    return NOBODY;
  }
}

const inHome = (path: string) => path.replace(/^~(?=\/|$)/, homedir());
/** Folders T3 Code has been given, which it keeps in the same way. */
function t3Folders(provider: Provider): string[] {
  try {
    const file = join(homedir(), ".t3/userdata/settings.json");
    const { providerInstances = {} } = JSON.parse(readFileSync(file, "utf8"));
    const driver = provider === "claude" ? "claudeAgent" : "codex";
    return Object.values(
      providerInstances as Record<string, { driver?: string; config?: Record<string, string> }>,
    )
      .filter((one) => one.driver === driver)
      .flatMap(({ config = {} }) => config.shadowHomePath || config.homePath || [])
      .map(inHome);
  } catch {
    return [];
  }
}
/** Folders on this machine that look like a login: the usual one, `~/.claude-work` and its like, and T3's. */
export function foldersHere(provider: Provider): string[] {
  const named = new RegExp(`^\\.${provider}[-_].+`);
  const beside = readdirSync(homedir(), { withFileTypes: true })
    .filter((entry) => named.test(entry.name) && (entry.isDirectory() || entry.isSymbolicLink()))
    .map((entry) => join(homedir(), entry.name))
    .sort();
  const seen = new Set<string>();
  return [usualFolder(provider), ...beside, ...t3Folders(provider)].filter((folder) => {
    if (!existsSync(folder)) return false;
    const real = realpathSync(folder);
    return !seen.has(real) && seen.add(real);
  });
}
