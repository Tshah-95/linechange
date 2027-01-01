import { resolve } from "node:path";
import { connect, start, work } from "linechange/hatchet";
import { outlineDocuments } from "./outline.js";

// The same as a workflow, which needs a Hatchet engine and its HATCHET_CLIENT_TOKEN. In one terminal:
//   bun examples/workflow.ts work
// and in another:
//   bun examples/workflow.ts README.md docs/WINDOWS.md

const [first, ...others] = process.argv.slice(2);
if (!first) throw new Error("Say `work`, or name Markdown documents.");
const hatchet = connect();
if (first === "work") await work(hatchet, [outlineDocuments], { name: "outlines" });
else {
  const files = [first, ...others].map((file) => resolve(file));
  const { id, answer } = await start(hatchet, outlineDocuments, { files });
  console.log(`started ${id}`);
  console.log(await answer());
  process.exit(0);
}
