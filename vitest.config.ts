import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "vitest/config";

// The settings file of whoever runs the tests is not theirs to read.
export default defineConfig({
  test: {
    testTimeout: 20_000,
    env: { LINECHANGE_HOME: mkdtempSync(join(tmpdir(), "linechange-")) },
  },
});
