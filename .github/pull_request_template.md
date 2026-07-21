## What this changes

<!-- A short description of the change and why it is needed. -->

## How it was verified

<!-- Commands run, tests added, or manual steps taken. -->

- [ ] `npm test` and `npm run typecheck` pass at the workspace root
- [ ] `cd my-app && pnpm test` passes, if the app was touched

## Checklist

- [ ] One concern per pull request
- [ ] No generated games committed under `games/` (only `chemistry-lab-bench` is retained)
- [ ] Runtime skills stay byte-identical across `.agents/skills/`, `.claude/skills/`, and `my-app/skills/`
- [ ] No secrets, credentials, or private data added
