# LessonPlay

[![CI](https://github.com/D33ADLOCK/lessonplay/actions/workflows/ci.yml/badge.svg)](https://github.com/D33ADLOCK/lessonplay/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)

**Turn any lesson into a playable game.**

LessonPlay is an AI-assisted educational-game studio for teachers and educational creators. Describe a concept or textbook chapter, choose a focused game idea, and follow the build from conversation to a playable, published experience.

The product application lives in [`my-app/`](my-app/). Its [README](my-app/README.md) covers product capabilities, architecture, setup, limitations, and the portfolio launch plan.

![LessonPlay](my-app/public/brand/lessonplay-social.png)

## Repository layout

```text
my-app/       LessonPlay Next.js product
packages/     Shared Learn Loop engine and UI
games/        Minimal current chemistry-lab starter
scripts/      Game validation and development utilities
.agents/      Reusable game-design and implementation skills
```

## Run LessonPlay

```bash
cd my-app
cp .env.example .env
pnpm install
pnpm db:migrate
pnpm dev
```

See [`my-app/.env.example`](my-app/.env.example) for required services and placeholders.

## Verify

Shared engine and chemistry starter:

```bash
npm install
npm test
npm run typecheck
npm run build
```

Product application:

```bash
cd my-app
pnpm install
pnpm test
pnpm build
```

## Game-creation system

LessonPlay combines several constrained generation paths:

- self-contained arcade mini-games;
- Learn Loop chapter games using shared engine and UI packages;
- ChemQuest chemistry investigations using a fixed mobile lab template.

Reusable skills under [`.agents/skills/`](.agents/skills/) define design, educational accuracy, gameplay invariants, balance, and implementation rules. The only checked-in game folder is [`games/chemistry-lab-bench/`](games/chemistry-lab-bench/), a minimal consumer of the same `@learn-loop/core` engine and `SandboxLabViewport` used by generated ChemQuest games. Generated and showcase games are published artifacts rather than repository source.

## Status

LessonPlay is an actively developed project, released publicly as a portfolio and research project. There is no hosted public instance yet — run it locally with the steps above. Expect the agent pipeline and game archetypes to keep moving.

## Contributing

Contributions are welcome. [`CONTRIBUTING.md`](CONTRIBUTING.md) covers setup, the checks to run, and the conventions this repository follows — in particular that generated games are not committed, and that runtime skills must stay byte-identical across their three locations. Participation is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).

For security issues, follow [`SECURITY.md`](SECURITY.md) rather than opening a public issue.

## License

Licensed under the [Apache License 2.0](LICENSE).

The product application began from Vercel's Apache-2.0-licensed v0 clone example. Game-design skills and the validation harness were adapted from [`abagames/claude-one-button-game-creation`](https://github.com/abagames/claude-one-button-game-creation). See [`NOTICE`](NOTICE) for full attribution.
