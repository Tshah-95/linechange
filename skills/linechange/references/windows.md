# On Windows

linechange runs on Windows itself. Tell the person each of these before you go on, in your own words, and wait for their answer where it says to ask.

| Tell them | What to do |
| --- | --- |
| **There is no sandbox.** An agent's commands can read, change and delete everything they can, and use the network. `access` holds only Claude's file tools | Ask. Only if they agree: `npx.cmd linechange setup --no-sandbox`. Suggest working on copies, with a backup |
| **Codex needs Developer Mode.** Codex agents share the sign-in through a link, which Windows lets programs make only then | They turn it on themselves: search Settings for "developer". Claude doesn't need it, and neither does an API key |
| **They sign in themselves,** as on any system | Give them `npx.cmd linechange login claude` or `login codex` to run in their own PowerShell window |

`npx.cmd linechange setup --yes` ends with "Left for you": what is still open and only they can do. Pass all of it on, word for word. In `doctor --json`, `sandbox.off` is whether they agreed to go without a sandbox.

- **Type `npx.cmd` and `npm.cmd`.** PowerShell refuses plain `npx` until its script policy is changed. Don't change the policy for this.
- **Git for Windows** is optional. With it Claude has a Bash shell beside PowerShell.
- **An agent that must not see something on the machine,** such as an answer key: without a sandbox nothing stops it from looking. Put what it needs in its own folder with `prepare`, don't say where the rest is, and set `mustBeSandboxed: true` if its answer would be worth nothing otherwise. It then refuses to run here.
- **Workflows** need a Hatchet engine, and on Windows that needs Docker Desktop, which the person installs: see [workflows.md](workflows.md#start-an-engine). One agent, or a few from one script, doesn't.

With a sandbox, linechange can run inside WSL2, but nobody has proven that yet: [what is known](https://github.com/Tshah-95/linechange/blob/main/docs/WINDOWS.md#with-a-sandbox-wsl2).
