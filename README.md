<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.svg">
    <img src="docs/banner-light.svg" alt="linechange: reliable workflows for your subs" width="100%">
  </picture>
</p>

Run Claude and Codex agents from your own code, on the subscriptions you already pay for. When one login hits its limit, another takes over and the agent keeps going, mid-task.

In hockey, a line change swaps tired players for fresh ones while the puck is still in play. This does that with logins.

## Get started

Paste this to Claude Code, Codex or any other coding agent:

```text
Run `npx skills add Tshah-95/linechange -y`, then set up linechange for me.
```

It does everything except the sign-ins, which only you can do. To do it yourself:

```bash
npm install linechange zod
npx linechange setup
```

`setup` installs what is missing, finds the accounts you are signed in to, asks which to use, and runs a tiny agent on each provider to prove it works. You need Node 22.18 or later, or Bun, on macOS, Linux or Windows ([without a sandbox there](docs/WINDOWS.md)). You don't need Claude Code or Codex installed.

## Your first agent

```ts
import { defineAgent, runAgent } from "linechange";
import { z } from "zod";

const reviewer = defineAgent({
  name: "reviewer",
  description: "Finds the riskiest file in a project",
  instructions: "You read a project's source and say which one file is most likely to break, and why.",
  input: z.object({ project: z.string() }),
  output: z.object({ file: z.string(), why: z.string() }),
  prompt: ({ project }) => `Project: ${project}`,
  access: ({ project }) => ({ read: [project] }),
  grade: "good",
  effort: "medium",
  on: "claude", // or "codex"
  limits: { minutes: 20, dollars: 3 },
});

const run = await runAgent(reviewer, { project: "/home/me/code/shop" });
run.output.file; // typed
run.dollars; // what it would have cost at list price
```

## What you get

- **One definition, either provider.** Change `on` and the same agent runs on the [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) or the [Codex SDK](https://www.npmjs.com/package/@openai/codex-sdk).
- **All your logins, used evenly.** An agent whose login runs out goes on with the next one and remembers its work. An API key can stand in when every subscription is resting.
- **Typed answers.** You get the object you asked for. An answer of the wrong shape goes back to the agent.
- **Agents see only what you name.** The rest of your home folder, and every `.env` file, stays out of reach.
- **Crashes don't lose work.** A run picks up from its last action, and no process is left behind.
- **Pause and play.** `npx linechange pause` stops agents where they are and frees their memory. `play` lets them go on, with everything they remember.
- **A person in the loop.** A workflow can stop to ask you something and open a [T3 Code](https://github.com/pingdotgg/t3code) thread for it. Look into it there with an agent, which then fills in the typed answer, and the workflow goes on. Or run many agents from one thread and answer for each as it finishes.
- **Limits in one file.** Set how many agents run at once, or how many agents or dollars an hour, a day or a week.
- **Workflows, when you need them.** Run many agents at once, have one check another, and send work back with what is wrong. Start them on a schedule or an event, and let one wait for your answer. These run on [Hatchet](https://docs.hatchet.run).

## More accounts

```bash
npx linechange login claude work    # a second Claude account, kept in ~/.claude-work
npx linechange doctor               # every login: account, plan, state, and how to fix it
```

Each account has its own folder, signed in by Claude's or Codex's own program. Folders you already made, for T3 Code or by hand, are found for you. These are your own accounts, for your own work: linechange never copies or shares a sign-in.

## Learn more

- [Writing an agent](skills/linechange/references/agents.md): every setting, your own tools, and what makes an agent reliable
- [Workflows](skills/linechange/references/workflows.md): many agents, checks, and work that survives a restart
- [Settings](skills/linechange/references/settings.md): logins, limits, models
- [How it works](docs/HOW-IT-WORKS.md): what happens when a login runs out, a worker dies or a memory fills up, and what the sandbox does and doesn't stop
- [Examples](examples): one agent, and a workflow of two

## Where it stands

It has run over 350 real agents on macOS, more than half of them on Codex. On Linux, setup is tested in clean containers, but no real agent has run there yet. API keys have been tried only against a stand-in server. On Windows a first few have run, on both providers, [without a sandbox](docs/WINDOWS.md).

Found a problem? [Open an issue](https://github.com/Tshah-95/linechange/issues/new/choose). Want to help? Read [CONTRIBUTING.md](CONTRIBUTING.md).

[MIT](LICENSE)
