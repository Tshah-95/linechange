# Contributing

Bug reports, fixes and ideas are welcome.

- **Found a bug?** [Open an issue](https://github.com/Tshah-95/linechange/issues/new/choose). The form asks for what is needed to find it.
- **Small fix?** Send a pull request.
- **Something bigger,** such as a new setting, command or provider? Open an issue first, so you don't build something that won't fit.

## Set up

You need [Bun](https://bun.sh) 1.4 and Node 22.18 or later.

```bash
git clone https://github.com/Tshah-95/linechange.git
cd linechange
bun install
bun run lint && bun run typecheck && bun run build && bun run test
```

The tests use no login and cost nothing. To try your change with real agents, sign in and run these. They cost about a cent at list price:

```bash
node dist/cli.js doctor
node dist/cli.js check
```

Run `check` after any change to how agents are started or what they can reach. It proves that an agent still sees what it is given and nothing else.

## Where things are

| File | What it does |
| --- | --- |
| `src/agent.ts` | What an agent is |
| `src/run.ts` | One run, from its first login to its answer |
| `src/claude.ts`, `src/codex.ts` | Everything each provider does its own way |
| `src/access.ts` | What an agent can see |
| `src/logins.ts`, `src/ledger.ts` | Which login an agent gets, and the limits |
| `src/hatchet.ts` | Workflows |
| `src/cli.ts` | The `linechange` command |
| `skills/linechange` | The skill, and the reference the README links to |

## What to keep in mind

- **It runs on Node and on Bun.** Don't use Bun's own APIs in `src`.
- **It adds nothing to an agent's prompt.** How an agent should work is for the person who writes it.
- **It never reads, copies or prints a sign-in.** Signing in goes through Claude's and Codex's own programs.
- **A difference between the providers stays in `claude.ts` or `codex.ts`.** The same agent should run on both.
- **If you change a setting, a command or how something behaves,** change the skill with it, and add a test.

Leave the version number alone. It goes up when a release is made.
