# Settings

Everything about running agents can be set in a TOML file. Nothing has to be: every setting has a value that works.

There are two files, and both are optional:

| File | For | Read |
| --- | --- | --- |
| `~/.linechange/settings.toml` | This machine: the logins. `linechange login` and `linechange setup` write it | Always |
| `linechange.toml` in a project | That project: its limits, models and folders | When the project calls `configure("linechange.toml")` before it runs anything |

The project's file goes over the machine's, down to the single number. Lists are replaced whole, except `hide` and `programs`, which are added to. Leave the logins out of a project's file, so that it works on other machines too.

```toml
[limits]                            # everything together
at_once = 60
per_hour = { agents = 200 }
per_day = { dollars = 500 }
codex = { at_once = 20 }            # the same settings, for one provider

[limits.each_workflow]              # any one workflow
at_once = 30

[limits.workflows.outline-documents]    # this one; what it leaves out is as in each_workflow
per_day = { agents = 100, dollars = 50 }

[logins]
claude = ["~/.claude", { folder = "~/.claude-work", at_once = 30 }, { key_in = "ANTHROPIC_API_KEY" }]
codex = ["~/.codex"]
at_once = 15                        # agents on each login that does not say its own
spread = "even"                     # or "turns", "fill" or "left"

[models.best]                       # best, good and fast
claude = "claude-opus-5-6"
codex = "gpt-6.2-sol"

[ask.t3]                            # where a workflow's questions open, unless one says its own
project = "~/code/shop"             # a project of T3 Code; provider and model as T3 has them, if said

[steps]                             # where an agent or a workflow does not say its own
retries = 3                         # tries after a failure
starts = 6                          # how often one run is picked up, when its workers keep dying
repairs = 2                         # how often an answer of the wrong shape goes back
rounds = 3                          # how often a check looks at the work
each_part = 8                       # runs of one agent at once for one part
queue = "72h"                       # how long a step may wait for a place
code_retries = 2
code_time = "2h"
workflow_time = "168h"

[workers]                           # how many steps one worker takes at once
agents = 30
code = 8
workflows = 200

[prices."some-new-model"]           # dollars a million tokens, for a model linechange has no price for
input = 1
cached = 0.1
write = 1.25
write_hour = 2
output = 5
```

`keep_days = 30` at the top of the file says how long a run is kept after anything last happened in it. `"forever"` keeps them all. One at work or paused is never deleted.

`folder` and `state` say where runs are kept (`~/.linechange` unless set), and `hide = ["/data"]` puts more folders out of every agent's sight. `sandbox = "off"` runs agents without a sandbox, which Windows needs for now: their commands can then reach everything the person can, so ask them first. A name the file doesn't know is refused, with where it is.

In code the same settings are in camel case: `configure({ limits: { perDay: { dollars: 500 } } })`.

## How limits behave

- **`at_once`** holds over every worker on the same Hatchet engine. The limits on a provider, a workflow or everything need Hatchet; a login's own `at_once` always holds.
- **`per_minute`, `per_hour`, `per_day`, `per_week`** count any stretch of that length, not from midnight. They are counted on one machine. An agent that has to wait gives its place to others.
- **Dollars** are list price, on a subscription too. When they are used up no new agent starts, and those at work finish, so it can end a little over. To stop one agent in the middle, give it `limits.dollars`.
- **Changes** to a file are picked up while agents work. `folder`, `state`, `[steps]` and `[workers]` need a restart.

## Logins

- **`even`** gives the next agent to the login with the smallest share of its places taken. A login with `at_once = 30` gets twice as many as one with 15. **`turns`** goes round them, and **`fill`** uses the first until it is full. **`left`** goes by how much of its week each has left and how soon that ends, so that nothing is left over when it does: one with 60% left until noon gets most of the agents, and one with 10% left until evening gets few. Claude says how much it has used (asked every ten minutes, at no cost); Codex does not yet, so its logins are spread evenly. In code it can be a function: `spread: (open) => open[0]`.
- A conversation stays on its login while it can, since its prompt is cached there.
- A login at its limit rests until it resets, and its agents go on with another. When all of them rest, agents wait and their minutes stand still.
- An API key costs money for each call, so it is used only while every subscription rests. Name the environment variable it is in, never the key itself.
