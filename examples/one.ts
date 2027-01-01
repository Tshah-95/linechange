import { resolve } from "node:path";
import { runAgent } from "linechange";
import { outliner } from "./outline.js";

// One agent on one document, without Hatchet: bun examples/one.ts README.md

const [file] = process.argv.slice(2);
if (!file) throw new Error("Name a Markdown document.");
const run = await runAgent(
  outliner,
  { file: resolve(file) },
  { onEvent: (event) => console.log(event) },
);
console.log(run.output, `$${run.dollars.toFixed(4)} at list price, on ${run.login}`);
