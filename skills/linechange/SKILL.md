---
name: linechange
description: Set up and use linechange, the TypeScript library that runs Claude and Codex agents on a person's own subscriptions and moves them to another login when one hits its limit. Use when asked to install or set up linechange, add or fix a Claude or Codex login for it, write an agent or a workflow of agents with it, set limits on agents, or find out why a linechange run failed.
---

# linechange

linechange runs agents from code. An agent is defined once in TypeScript and runs on the Claude Agent SDK or the Codex SDK, using the person's own logins.

The `linechange` command does the setup. Use it instead of working the steps out by hand. Nothing else has to be installed first: Claude's and Codex's own programs come with the package.

## Set up

Needs Node 22.18 or later (or Bun 1.4 or later), on macOS, Linux or Windows. **On Windows read [references/windows.md](references/windows.md) before anything else:** it has things only the person can agree to or do.

1. **Add it to the project.** In a new folder run `npm init -y && npm pkg set type=module` first. Then `npm install linechange zod`.
2. **See what is there:** `npx linechange doctor`. It lists every login with its account and plan, and the command that fixes each problem. `--json` gives the same as data.
3. **Ask which accounts to use.** `doctor` may find accounts that linechange isn't using yet. One of them may belong to an employer. Name them to the person and ask; never add one on your own.
4. **Get the machine ready:** `npx linechange setup --yes`, with `--use work,home` for the accounts they picked. It installs what is missing, then runs one tiny agent on each provider to prove it works. That takes up to a minute.
5. **Hand over what is under "Left for you".** That is what you could not do.

`setup` and `doctor` are safe to run again at any time. They exit with 0 when everything is ready.

### Signing in

Only the person can sign in. Never ask for a password or a token, never open or copy a credentials file, and never copy a sign-in from another machine.

Each account has its own folder. The name is the person's choice:

```bash
npx linechange login claude          # the usual account, in ~/.claude
npx linechange login claude work     # another one, in ~/.claude-work
npx linechange login codex
```

Give them the exact commands to run in their own terminal, one for each account. For a second account, tell them to use a private browser window, or the browser may sign them in to the first one again. On a machine with no browser, `login claude` prints a link to open anywhere and then waits for the code that page gives, and `login codex --device` shows a code to enter on another device.

When they say it is done, run `npx linechange setup --yes` again.

## Write an agent

Read [references/agents.md](references/agents.md) first. It has a complete agent to start from and every setting.

Then run it on something small, read its answer, and check that answer against the source yourself before you call it working.

## Go further

| The person wants | Read |
| --- | --- |
| Many agents at once, one checking another, work that survives a restart, an agent on a schedule or an event, waiting for a person | [references/workflows.md](references/workflows.md) |
| To run on Windows | [references/windows.md](references/windows.md) |
| Limits per hour or day, more agents per login, other models | [references/settings.md](references/settings.md) |

One agent, or a few started from one script, needs no workflow engine. Don't set up Hatchet unless the work calls for it.

## When something fails

- **A login problem, or an agent that won't start:** `npx linechange doctor`. It says what to do.
- **The person wants their machine or logins back for a while:** `npx linechange pause` stops every agent, and `npx linechange play` lets them go on from where they were. `npx linechange runs` shows both.
- **An agent did the wrong thing:** read its folder, `~/.linechange/runs/<agent>/<run>/`. `events.jsonl` is everything it did, `run.json` what it was given, `result.json` how it ended.
- **"An agent was given a path that is not there":** `access` names a file or folder that doesn't exist.
- **An agent can't see a file:** that is on purpose. It sees only what its `access` names. Add the folder; don't widen it to the home folder.
- **In a container:** agents need `--security-opt seccomp=unconfined --security-opt systempaths=unconfined` on `docker run`. This loosens the container, so ask first.
