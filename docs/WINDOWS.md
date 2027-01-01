# Windows

linechange runs on Windows itself, without a sandbox. This is new: on one Windows 10 machine, agents on both providers passed `check`, went on after their worker was killed, and ran a workflow with checks. Claude's does not run there, and Codex's has [open reports](https://github.com/openai/codex/issues/65402) of agents reading folders they were denied. So an agent's commands can reach everything you can: read [what that means](HOW-IT-WORKS.md#without-a-sandbox) first.

```powershell
npx.cmd linechange setup --no-sandbox
```

Type `npx.cmd`, since Windows keeps PowerShell from running plain `npx` until its script policy is changed.

| You need | Why |
| --- | --- |
| Developer Mode (search Settings for "developer"), for Codex | Codex agents share your sign-in through a link to it, and Windows lets a program make one only then. An API key needs none |
| [Git for Windows](https://git-scm.com/downloads/win), if you like | It gives Claude a Bash shell beside PowerShell |
| [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/), for workflows | The [Hatchet](https://docs.hatchet.run) engine they run on needs it here. [How to start one](../skills/linechange/references/workflows.md#start-an-engine). Agents by themselves need none |

## With a sandbox: WSL2

WSL2 runs Linux, where both providers' sandboxes work. Nobody has proven it with linechange yet. Install Node there, sign in there, and run `npx linechange setup`.

An agent must not be able to leave through Windows. WSL lets Linux start Windows programs, which run outside the sandbox, and shows the Windows drives. Give linechange a distribution of its own with both turned off in `/etc/wsl.conf`, and keep the projects inside it:

```ini
[interop]
enabled = false
appendWindowsPath = false

[automount]
enabled = false
```
