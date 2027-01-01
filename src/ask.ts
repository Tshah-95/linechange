import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { config } from "./config.js";
import { db, pause } from "./ledger.js";

// A question a workflow puts to a person. It is kept on this machine until it is answered, and something can
// be opened for it, such as a thread where the person looks into it with an agent first and the agent then
// fills in the answer. The answer has a type, so the workflow goes on from it as from any step's.

const LOOK_MS = 500;
/** How often a workflow says that it still waits. */
const SEEN_MS = 60_000;

/** What is opened for a question, or told of it. */
export type Question = {
  /** Its name for `linechange answer`. */
  ref: string;
  title: string;
  question: string;
  /** All that a person, or an agent beside them, needs to look into it. */
  context: string;
  /** JSON Schema of the answer. */
  schema: Record<string, unknown>;
  workflow: string;
  /** This run of the workflow. */
  run: string;
  /** When it goes on without an answer. */
  until: string | null;
  /** The command that answers, to which `--said` and the answer are added. */
  answer: string;
  /** What was opened for the last question of this run, so that the same can be used again. */
  before: string | null;
};
/** Opens something for a question and gives its name, or only tells of it. */
export type Opens = (question: Question) => Promise<string | undefined> | string | undefined;

type State = "open" | "answered" | "taken" | "late" | "stopped";
type Row = {
  ref: string;
  at: number;
  seen: number;
  until: number | null;
  state: State;
  workflow: string;
  run: string;
  title: string;
  question: string;
  context: string;
  schema: string;
  answer: string | null;
  said: string | null;
  wrong: string | null;
  opened: string | null;
};
const row = (ref: string) =>
  db().prepare("select * from asks where ref = ?").get(ref) as Row | undefined;
const change = (ref: string, from: State[], to: State, more: Partial<Row> = {}) => {
  const all = Object.entries({ state: to, ...more });
  const { changes } = db()
    .prepare(
      `update asks set ${all.map(([name]) => `${name} = ?`).join(", ")} where ref = ? and state in (${from.map(() => "?").join(", ")})`,
    )
    .run(...all.map(([, value]) => value ?? null), ref, ...from);
  return Number(changes) > 0;
};

/** As a shell takes it. */
const quoted = (text: string) =>
  /^[\w@%+=:,./\\-]+$/.test(text) ? text : `"${text.replace(/(["$`])/g, "\\$1")}"`;
function answerWith(ref: string): string {
  // Beside this file, as it was built or as it is written.
  const cli = ["cli.js", "cli.ts"]
    .map((name) => fileURLToPath(new URL(name, import.meta.url)))
    .find((path) => existsSync(path));
  return [process.execPath, cli ?? "linechange", "answer", ref, "--state", config().state]
    .map(quoted)
    .join(" ");
}

export type Asking = Pick<Question, "ref" | "title" | "question" | "context" | "schema"> & {
  workflow: string;
  run: string;
  within?: number;
};
/** Keeps a question, and opens what goes with it. Asked a second time it is the same question. */
export async function putQuestion(asking: Asking, opens?: Opens): Promise<void> {
  const { ref, title, question, context, schema, workflow, run, within } = asking;
  const now = Date.now();
  db()
    .prepare(
      `insert or ignore into asks (ref, at, seen, until, state, workflow, run, title, question, context, schema)
       values (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      ...[ref, now, now, within === undefined ? null : now + within],
      ...[workflow, run, title, question, context, JSON.stringify(schema)],
    );
  const kept = row(ref) as Row;
  if (kept.opened || kept.state !== "open" || !opens) return;
  const last = db()
    .prepare(
      "select opened from asks where run = ? and opened is not null order by at desc limit 1",
    )
    .get(run) as { opened: string } | undefined;
  try {
    const opened = await opens({
      ...{ ref, title, question, context, schema, workflow, run },
      until: kept.until === null ? null : new Date(kept.until).toISOString(),
      answer: answerWith(ref),
      before: last?.opened ?? null,
    });
    if (opened) db().prepare("update asks set opened = ? where ref = ?").run(opened, ref);
  } catch (error) {
    // It is in the list all the same, and can be answered from there.
    console.error(`Nothing was opened for ${ref}: ${(error as Error).message}`);
  }
}

/** Waits until a question has an answer of its type, or its time is over. */
export async function settled(ref: string, type: z.ZodType, signal?: AbortSignal): Promise<void> {
  try {
    for (;;) {
      const now = Date.now();
      const kept = row(ref);
      if (!kept) throw new Error(`The question ${ref} is not on this machine.`);
      if (kept.state === "taken" || kept.state === "late") return;
      // Its worker was told to stop, and another has taken the workflow up.
      if (kept.state === "stopped") change(ref, ["stopped"], "open");
      if (kept.state === "answered") {
        const fits = type.safeParse(JSON.parse(kept.answer as string));
        if (fits.success) change(ref, ["answered"], "taken");
        else change(ref, ["answered"], "open", { wrong: z.prettifyError(fits.error) });
        continue;
      }
      if (kept.until !== null && now >= kept.until && change(ref, ["open"], "late")) return;
      if (now - kept.seen > SEEN_MS)
        db().prepare("update asks set seen = ? where ref = ?").run(now, ref);
      await pause(LOOK_MS, signal);
    }
  } catch (error) {
    if (signal?.aborted) change(ref, ["open"], "stopped");
    throw error;
  }
}
/** What was answered, as it was given; null if nobody did in time. */
export function takenAnswer(ref: string): { answer: unknown } | null {
  const kept = row(ref);
  return kept?.state === "taken" ? { answer: JSON.parse(kept.answer as string) } : null;
}

/** Questions that wait for an answer, the oldest first. */
export const openQuestions = () =>
  (db().prepare("select * from asks where state = 'open' order by at").all() as Row[]).map(
    ({ at, until, schema, seen, ...kept }) => ({
      ...{ ref: kept.ref, title: kept.title, question: kept.question, context: kept.context },
      ...{ workflow: kept.workflow, run: kept.run, opened: kept.opened },
      schema: JSON.parse(schema) as Record<string, unknown>,
      since: new Date(at).toISOString(),
      until: until === null ? null : new Date(until).toISOString(),
      /** Whether its workflow is there to hear the answer now. */
      heard: Date.now() - seen < 3 * SEEN_MS,
    }),
  );

/** Answers a question, and says whether its workflow took it. `said` is the person's own words, where somebody
 * else fills in the answer. One that does not fit is refused, with what is wrong. */
export async function answerQuestion(
  ref: string,
  answer: unknown,
  said?: string,
): Promise<"taken" | "kept"> {
  const kept = row(ref);
  if (!kept) throw new Error(`There is no question ${ref}.`);
  const fits = z.fromJSONSchema(JSON.parse(kept.schema)).safeParse(answer);
  if (!fits.success) throw new Error(`The answer does not fit:\n${z.prettifyError(fits.error)}`);
  const more = { answer: JSON.stringify(answer), said: said ?? null, wrong: null };
  if (!change(ref, ["open"], "answered", more))
    throw new Error(
      {
        ...{ answered: `${ref} has an answer already.`, taken: `${ref} has an answer already.` },
        ...{ late: `The time for ${ref} is over, and its workflow went on without an answer.` },
        ...{ stopped: `The workflow that asked ${ref} was stopped.` },
      }[(row(ref) as Row).state as Exclude<State, "open">],
    );
  // Its workflow looks at the answer too, by the whole type.
  for (let left = 10; left; left--) {
    await pause(LOOK_MS);
    const now = row(ref) as Row;
    if (now.state === "taken") return "taken";
    if (now.wrong) throw new Error(`The answer does not fit:\n${now.wrong}`);
  }
  return "kept";
}

// --- What can be opened

export type T3 = {
  /** The project's folder, or its id. */
  project: string;
  /** A provider instance of T3 and a model of it; the project's own unless said. */
  provider?: string;
  model?: string;
  /** What the thread is told, in place of our words. */
  say?: (question: Question) => string;
};
/** What a thread is told of a question: what it is, and how the workflow goes on. */
export const opening = (q: Question) => `${q.question}

${q.context}

## How this goes on

The workflow \`${q.workflow}\` has stopped to ask this, and this thread is where the person looks into it with you. ${q.until ? `It goes on without an answer at ${q.until}.` : "It waits until there is an answer."}

Look into whatever they ask about first. Once they have told you what they want, and not before, fill in the answer for them. Show it to them if you had to guess at any part. Put it in a file and run:

\`\`\`
${q.answer} --file <answer.json> --said "<what they told you, in their own words>"
\`\`\`

The answer is JSON of this shape. If it does not fit, the command says what is wrong.

\`\`\`json
${JSON.stringify(q.schema, null, 2)}
\`\`\``;

/** Opens a thread of T3 Code for a question. The questions of one run share a thread. */
export const inT3 =
  ({ project, provider, model, say = opening }: T3): Opens =>
  async (question) => {
    const t3 = (...args: string[]) =>
      new Promise<string>((done, fail) => {
        const child = execFile(
          "t3",
          ["thread", ...args, "--json"],
          { timeout: 60_000, maxBuffer: 1 << 24 },
          (error, out, err) =>
            error ? fail(new Error(err.trim().slice(-500) || error.message)) : done(out),
        );
        child.stdin?.end(say(question));
      });
    if (question.before)
      try {
        await t3("send", question.before, "-");
        return question.before;
      } catch {
        // The thread is gone: a new one.
      }
    const chosen = [
      ...(provider ? ["--provider", provider] : []),
      ...(model ? ["--model", model] : []),
    ];
    return JSON.parse(await t3("start", project, "-", "--title", question.title, ...chosen))
      .threadId as string;
  };

/** What is opened where a question does not say its own. */
export const usually = (): Opens | undefined => {
  const { t3 } = config().ask;
  return t3 && inT3(t3);
};
