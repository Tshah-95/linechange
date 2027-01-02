# How it works

linechange starts Claude or Codex through its own SDK, with your instructions and nothing of your machine's: no CLAUDE.md, AGENTS.md, skills, memory or connectors. It then looks after the run until there is an answer.

Each run has a folder, `~/.linechange/runs/<agent>/<run>/`:

| File | What is in it |
| --- | --- |
| `run.json` | What the agent was given |
| `events.jsonl` | Everything it did, in order |
| `result.json` | Its answer, cost, time and login, or why it failed |
| `work/` | The agent's own folder |

## When a login runs out

The login rests until its limit resets. The agent goes on with another login, in the same conversation, from where it was. If every login is resting, it waits, and its time limit stands still.

A login that is signed out is passed over and tried again after half an hour. An API key that is refused for too many calls rests for a minute.

Claude reads its whole conversation again after a move, since its cache belongs to one account. That makes the first call after a move cost more.

## When something dies

Both SDKs write the conversation down as it happens. When a run is picked up again, whatever it left running is stopped first, and then the agent goes on from its last action. At most, the action it was in the middle of is done twice, and the agent is told to look before repeating it.

In a workflow this happens by itself. With `runAgent` alone, give it a `mark`, a file to keep its place in. A run is picked up five times at most, and its time limit counts all of them together.

Every process an agent starts is stopped when its run ends. A command begun in the last second before a hard kill can be missed.

## When you pause it

`npx linechange pause` stops every agent on the machine within a few seconds. Add a name to pause less: a workflow's name, one run of it by its id, or one agent's run. `npx linechange runs` lists what is at work and what is paused, and `npx linechange play` lets it go on.

A paused agent has no process. It gives its login's place to others, and its minutes stand still. When it goes on, it has the same conversation and folder, and is told that it was paused. In a workflow, a step of code that has begun finishes, and the next one waits.

- The pause is written down, so it holds when a worker or the machine restarts.
- The action it was in the middle of can be done twice, as after a crash.
- After a long pause its first call costs more, since the provider's cache of its conversation is gone.
- A workflow's own time goes on, a week unless you set `workflow_time`. And Claude deletes conversations after a while: 30 days unless `cleanupPeriodDays` in Claude's settings says otherwise. An agent can't go on without its conversation.

## When a workflow asks you something

The question and its type are kept on this machine, and then whatever goes with it is opened, such as a thread in T3 Code. No agent of the workflow runs while it waits. Its worker has to be up to hear the answer; one that comes while it is down is kept.

`npx linechange answer` checks the answer against the type before the workflow goes on, so an agent can fill it in for you without a password to the engine. It is told to wait until you have decided, and to keep your own words with the answer. Nothing but that instruction stops it from answering early: don't let a question alone guard something you couldn't undo.

A question can also go to a thread that is there already, such as the one that started the workflow. The worker that waits for the answer looks whether that thread is free, and tells it of every question that waits, in one message. It looks again every ten seconds while the thread is at work or waits for its person. If T3 Code is down, the questions stay in the list and are told once it is back.

## When a run gets old

Runs are deleted 30 days after anything last happened in them, with the answers their workflow kept and Codex's conversations. Set `keep_days` to another number, or to `"forever"`. A run that is at work or paused stays. linechange looks once a day, when something starts.

Claude's conversations are in Claude's own folders, and Claude deletes those itself.

## When its memory fills up

The provider cuts the conversation down to a summary: Claude near 370,000 tokens, Codex near 450,000 on its larger models (January 2027). Each time is a `compacts` line in `events.jsonl`. The instructions and the folder stay, and what the agent only meant to remember may not. linechange adds nothing to the prompt about this. For long work, tell the agent in `instructions` to keep notes in its folder.

## What a run costs

`dollars` is list price on both providers, worked out from each model call. On a subscription it isn't a bill, but it lets you compare runs and set limits. A run that failed is priced too. A model without a known price is refused before it starts; add it under `prices` in the [settings](../skills/linechange/references/settings.md).

## What the sandbox stops

This is with the sandbox on, as it is unless you turn it off. [Without one](#without-a-sandbox) says what is left.

An agent sees the system's programs, the folders in its `access`, and its own run folder. The rest of your home folder, other drives and every `.env` file are out of its sight. Its shell has no network unless you allow it, and never sees your keys.

Your own tools run in your process, outside the sandbox. That is the safer way to let an agent act: give it one tool that saves, not the database's password.

The sandbox stops mistakes. It is not a wall against an attacker, so don't give an agent that reads hostile pages anything worth stealing.

`npx linechange check` proves this on your machine. It has a small agent try fourteen things it should and shouldn't be able to do, and judges by the files left behind, not by what the agent says. Run it again after updating.

### Without a sandbox

`sandbox = "off"` in the settings runs agents without one. Windows has no sandbox that both providers can use yet, so there an agent with a shell runs only this way. linechange never turns it off by itself.

An agent's commands can then read, change and delete everything you can, and use the network. Claude's file tools still keep to `access`, but its shell doesn't, and nothing of Codex does. So:

- Work on copies, and keep a backup.
- Put what an agent needs into its own folder with `prepare`, and don't tell it where the rest is. That stops accidents, not an agent that goes looking.
- Set `mustBeSandboxed: true` on an agent whose answer is worth nothing if it could look elsewhere, such as one that must not see an answer key. It then refuses to run.

`run.json` and `result.json` say whether a run was `sandboxed`.

On Linux the sandbox needs `bubblewrap` and `socat`, which `setup` installs. In a container it also needs `--security-opt seccomp=unconfined --security-opt systempaths=unconfined`.
