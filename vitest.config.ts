import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// The settings file of whoever runs the tests is not theirs to read. No test starts a real agent, and
// Windows has no sandbox to hold one.
const ours = mkdtempSync(join(tmpdir(), "linechange-"));
if (process.platform === "win32") writeFileSync(join(ours, "settings.toml"), 'sandbox = "off"\n');
export default defineConfig({
  test: {
    testTimeout: 20_000,
    env: { LINECHANGE_HOME: ours },
  },
});
