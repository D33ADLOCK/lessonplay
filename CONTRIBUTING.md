# Contributing to LessonPlay

Thanks for your interest in LessonPlay. This guide covers how to get the
repository running and what a good contribution looks like.

## Repository layout

```text
my-app/       LessonPlay Next.js product
packages/     Shared Learn Loop engine and lab UI (@learn-loop/core)
games/        Minimal chemistry-lab reference template
.agents/      Chemistry game-design and implementation skills
```

`AGENTS.md` is a symlink to `CLAUDE.md`, so Claude Code and Codex read the same
guidance. If you change one, you change both.

## Getting set up

The workspace root and the product application use different package managers.

```bash
# Engine packages and the reference game template (npm workspaces)
npm install

# Product application
cd my-app
pnpm install
cp .env.example .env.local   # fill in your own credentials
```

## Running checks

Before opening a pull request, run the checks that cover what you touched.

```bash
# Engine packages + reference template
npm test
npm run typecheck

# Product application
cd my-app && pnpm test
```

Note that `my-app` is intentionally not part of the root npm workspaces, so
`npm test` at the root does not cover it. Run its suite separately.

## Resetting data

To return a deployment to a clean slate — empty tables and an empty bucket:

```bash
cd my-app
pnpm db:reset               # dry run: reports what would be deleted
pnpm db:reset --yes         # actually delete, after typing the DB host to confirm
pnpm db:reset --yes --keep-storage
```

It purges R2 **before** truncating Postgres, because the database holds the only
record of which objects exist. Truncating first would orphan every file in the
bucket with nothing left to say what to delete.

## Generated games

Generated games are working artifacts and are **not** committed. Only
`games/chemistry-lab-bench/` is retained, as a minimal consumer of the current
template. If your work produces a game under `games/<slug>/`, remove it before
committing.

Games are validated at publish time, not by a separate command: the publish gate
runs `validateExperimentMission` or `validateSandboxLabMission` and solves the
game to prove it is winnable. A game the validator cannot solve is refused.

## Skill files must stay in sync

Runtime skills are read by the agent from `process.cwd()/skills`. The copies in
`.agents/skills/`, `.claude/skills/`, and `my-app/skills/` must remain
byte-identical.

A skill is only visible to the agent if it is listed in `REQUIRED_SKILLS`
(`my-app/lib/agent/skills.ts`). Adding a skill directory without adding it there
ships a skill the agent never learns exists.

## Pull requests

- Keep one concern per pull request; unrelated cleanups belong in their own.
- Match the surrounding code's naming, comment density, and idiom.
- Include tests for behavior changes to the engine or the agent pipeline.
- Describe what you changed and how you verified it.

## Reporting bugs and requesting features

Open an issue with steps to reproduce, what you expected, and what happened.
For anything security-related, follow [SECURITY.md](SECURITY.md) instead of
opening a public issue.

## License

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE) that covers this project.
