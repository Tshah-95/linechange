# Windows

linechange is made to run on Windows itself, without a sandbox. This is new, and no real agent has run there yet. Claude's does not run there, and Codex's has [open reports](https://github.com/openai/codex/issues/65402) of agents reading folders they were denied. So an agent's commands can reach everything you can: read [what that means](HOW-IT-WORKS.md#without-a-sandbox) first.

```powershell
npx linechange setup --no-sandbox
```

| You need | Why |
| --- | --- |
| Developer Mode (Settings, System, For developers), for Codex | Codex agents share your sign-in through a link to it, and Windows lets a program make one only then. An API key needs none |
| [Git for Windows](https://git-scm.com/downloads/win), if you like | It gives Claude a Bash shell beside PowerShell |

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
