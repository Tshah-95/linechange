# Windows

Not supported yet. There are two ways to it, and the first is probably a day's testing with little to build.

## First: inside WSL2

WSL2 runs Linux, and both providers' sandboxes work on Linux. So this is mostly proving it.

1. In an Ubuntu WSL2 shell: `sudo apt install bubblewrap socat`, then install [Bun](https://bun.sh), Claude Code and Codex there, not on the Windows side.
2. Sign in to each account inside WSL2. A sign-in from another machine must not be copied over.
3. `git clone` this repository into the WSL2 home folder (not under `/mnt/c`, which is slow), then `bun install` and `bun run test`.
4. `check("claude")` and `check("codex")`, as in the README. All the trials should pass.
5. `bun examples/one.ts README.md`, then the workflow example against a Hatchet engine.

What is most likely to go wrong:

| Look at | Why |
| --- | --- |
| Ubuntu 24.04 refusing `bubblewrap` its user namespaces | AppArmor limits them there; Claude's sandbox then says it is unavailable, and the run fails rather than going on without it |
| Whether `/mnt/c` is hidden from an agent | `drives()` in [src/config.ts](../src/config.ts) hides what is under `/mnt`; it has never met a real Windows drive |
| Whether an agent's shell can start Windows programs | WSL lets Linux start `.exe` files, which run outside the Linux sandbox. An agent must not be able to. This one decides whether WSL2 can be called supported |
| A project on a Windows drive | File permissions and links behave differently there |

## Then, if it is worth it: Windows itself

`runAgent` refuses `win32` today. The blocker is the first row; the rest is ordinary work.

| What | Where | What is needed |
| --- | --- | --- |
| Claude's shell has no sandbox on Windows | [src/claude.ts](../src/claude.ts) | Either Claude agents there have no shell (`computer: false`, or file tools alone), or they stay in WSL2. Without a sandbox `access` would not hold for commands |
| Codex has a Windows sandbox of its own | [src/codex.ts](../src/codex.ts) `profile` | Find out which folder rules it honours, then write the Windows form of the profile. `check` says if it holds |
| The wrapper that records Codex's process id is a shell script | [bin/codex](../bin/codex) | A `.cmd`, or a small Bun program |
| Where Codex's program is | `codexProgram` in src/codex.ts | The Windows package and `codex.exe` |
| Listing and stopping an agent's processes | [src/processes.ts](../src/processes.ts) | It reads `ps` or `/proc`, and sends signals. Windows needs a job object, or `taskkill /T` by process id |
| A Codex home made of links | `codexHome` in [src/logins.ts](../src/logins.ts) | Links need Developer Mode on Windows; junctions do for folders, but not for `auth.json` |
| Paths and the environment | [src/access.ts](../src/access.ts), `plainEnv` in [src/events.ts](../src/events.ts) | Drive letters, `USERPROFILE`, `TEMP`, `SystemRoot` |
| The refusal itself | `runAgent` in [src/run.ts](../src/run.ts) | Lift it last, when `check` passes on both |
