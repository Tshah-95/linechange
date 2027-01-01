import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WINDOWS } from "./paths.js";

// The providers' own programs, as the SDKs bring them and found the way the SDKs find them. So nobody has
// to install Claude Code or Codex to sign in, and a login is made by the version that will use it.

const beside = (name: string) => createRequire(fileURLToPath(import.meta.resolve(name)));

export function codexProgram(): string {
  const codex = beside("@openai/codex-sdk").resolve("@openai/codex/package.json");
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const [name, triple] =
    process.platform === "darwin"
      ? [`darwin-${process.arch}`, `${arch}-apple-darwin`]
      : WINDOWS
        ? [`win32-${process.arch}`, `${arch}-pc-windows-msvc`]
        : [`linux-${process.arch}`, `${arch}-unknown-linux-musl`];
  const vendor = dirname(createRequire(codex).resolve(`@openai/codex-${name}/package.json`));
  return join(vendor, "vendor", triple, "bin", WINDOWS ? "codex.exe" : "codex");
}

export function claudeProgram(): string {
  const sdk = beside("@anthropic-ai/claude-agent-sdk");
  const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  for (const one of [name, `${name}-musl`])
    try {
      return join(dirname(sdk.resolve(`${one}/package.json`)), WINDOWS ? "claude.exe" : "claude");
    } catch {
      // The other, or none for this machine.
    }
  throw new Error(`Claude has no program for ${process.platform} on ${process.arch}.`);
}
