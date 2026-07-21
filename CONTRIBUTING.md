# Contributing to LessonPlay

Thanks for your interest in LessonPlay. This guide covers how to get the
repository running and what a good contribution looks like.

## Repository layout

```text
my-app/       LessonPlay Next.js product
packages/     Shared Learn Loop engine and UI (@learn-loop/core)
games/        Minimal chemistry-lab reference template
scripts/      Game validation and development utilities
.agents/      Reusable game-design and implementation skills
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

## Generated games

Generated games are working artifacts and are **not** committed. Only
`games/chemistry-lab-bench/` is retained, as a minimal consumer of the current
template. If your work produces a game under `games/<slug>/`, remove it before
committing.

New one-button games are validated with the GA harness:

```bash
node scripts/check_generated_game.js games/<slug> --no-ga   # static checks
node scripts/check_generated_game.js games/<slug>           # full gate
```

## Skill files must stay in sync

Runtime skills are read by the agent from `process.cwd()/skills`. The copies in
`.agents/skills/`, `.claude/skills/`, and `my-app/skills/` must remain
byte-identical. Developer-only orchestration skills, such as `chapter-to-game`,
live only in `.agents/skills/` and `.claude/skills/`.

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
