# Working on linechange

`bun install`, then `bun run lint`, `typecheck`, `build` and `test`. The package has to run on Node 22.18 as well as on Bun, so don't use Bun's own APIs in `src`.

linechange adds nothing to an agent's prompt. How an agent should work is for the person who writes it.

When a setting, command or behavior changes, change the skill in `skills/linechange` with it. The README links to its reference pages.

## Versions

- **Every release goes up by a patch:** 0.1.1, 0.1.2, 0.1.3. That holds for fixes, new features and breaking changes alike while we are on 0.x.
- **Only Tejas decides on a minor or major version.** Don't raise one on your own, whatever semver would say. If a release seems to deserve it, say why and ask.
- **A breaking change is named first in the release notes,** with what people have to change, since the number won't tell them.
- **The number goes up once per release,** not once per commit. Work that isn't published yet stays under the next patch.

Publish only committed work, from a clean clone. Each publish needs Tejas's approval on npm.
