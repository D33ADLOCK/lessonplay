# LessonPlay

**Turn any lesson into a playable game.**

LessonPlay is an AI-assisted creation tool for teachers and educational creators. Give it a concept or textbook chapter, choose a game direction, and follow the build as LessonPlay generates, previews, and publishes a playable learning experience.

> Status: portfolio prototype. The core generation and publishing workflows work, but the product is not yet positioned as a production classroom service.

![LessonPlay social card](./public/brand/lessonplay-social.png)

## What it does

The product guides creators through a short workflow:

1. **Describe** what students should learn.
2. **Choose** from focused game concepts proposed by the agent.
3. **Generate** the selected experience while build progress appears in chat.
4. **Preview** the playable game without leaving the conversation.
5. **Publish** a versioned, shareable game URL.

LessonPlay supports exactly two generation paths:

- **ExperimentLab** — evidence-driven discovery and classification games.
- **ChemQuest Lab** — guided chemistry investigations on the fixed mobile lab surface.

## Why this project exists

Most AI education tools produce notes, slides, or quizzes. LessonPlay explores a different question: can curriculum become an interactive mechanic that students learn by playing?

The agent is constrained to prioritize:

1. a game that runs reliably;
2. a game that is enjoyable enough to replay;
3. one accurate, load-bearing learning concept;
4. controls simple enough for young learners.

## Product capabilities

- Chat-based game ideation and iteration
- Real-time reasoning and build progress
- Generated-file and publish-status views
- Live sandboxed game preview with restart and fullscreen controls
- Versioned game and source persistence
- Clerk authentication and per-user chat history
- Grok generation through the xAI API
- PostgreSQL persistence with Drizzle ORM
- Cloudflare R2/S3-compatible game publishing

## Technology

- Next.js 16, React 19, TypeScript, Tailwind CSS
- Mastra Agent, native tools, skills, memory, and Workspace
- xAI Grok models through Mastra
- Ephemeral Daytona sandboxes with an R2 S3-FUSE workspace
- Clerk authentication
- PostgreSQL and Drizzle ORM
- Cloudflare R2 through the S3 API
- Vite-based bundling for Learn Loop and ChemQuest projects
- Vitest

## Local setup

Prerequisites:

- Node.js 22.13+
- pnpm 10
- PostgreSQL
- Clerk application credentials
- xAI API access
- Cloudflare R2 or another compatible S3 publishing target
- Daytona sandbox credentials
- Upstash Redis credentials for the daily generation quota

```bash
git clone https://github.com/D33ADLOCK/lessonplay.git
cd lessonplay/my-app
cp .env.example .env
pnpm install
pnpm db:migrate
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000).

The required environment variables and safe placeholders are documented in [`.env.example`](./.env.example). Never commit `.env`.

## Verification

```bash
pnpm test
pnpm build
```

Database migrations are intentionally separate from the production build. Run
`pnpm db:migrate` explicitly when deploying a schema change.

## Repository structure

```text
my-app/
├── app/                    # Next.js routes and APIs
├── components/             # Chat, preview, and shared UI
├── lib/agent/              # Agent prompt, tools, bundling, and persistence
├── lib/db/                 # Drizzle schema, queries, and migrations
├── skills/                 # Game-design and learning-game instructions
└── test/                   # Unit and integration tests

packages/
└── learn-loop-core/        # Shared learning-game engine and UI

games/chemistry-lab-bench/  # Minimal current ChemQuest starter
```

## Current limitations

- The product requires external authentication, database, model, and object-storage services.
- A Daytona snapshot is optional; without one, each ephemeral sandbox prepares the fixed build runtime on first publish.
- Generated educational content should be reviewed by a teacher before classroom use.
- No measured learning-outcome claims are made.
- The current experience is a prototype, not a hardened multi-school platform.

## Portfolio launch plan

The initial showcase will use short demo videos and two representative generated games. The repository should only be made public after:

- a secret and history audit;
- setup verification from a clean clone;
- confirmation that demo URLs contain no private data;
- license and attribution review.

## Roadmap

- Finish multimodal lesson input
- Add a public gallery of generated games
- Improve teacher controls for age, curriculum, and session length
- Add structured playtesting and learning-review checkpoints
- Capture reusable analytics without collecting student personal data

## Attribution

LessonPlay began from Vercel's Apache-2.0-licensed v0 clone example. The current product replaces the original generation backend and product workflow with a custom educational-game agent, Learn Loop templates, ChemQuest investigations, versioned publishing, and xAI Grok model access.

Additional game-design skills were adapted from [`abagames/claude-one-button-game-creation`](https://github.com/abagames/claude-one-button-game-creation).

This project is licensed under the [Apache License 2.0](../LICENSE). Full attribution for both upstream projects is recorded in [`NOTICE`](../NOTICE).

## License

See [LICENSE](./LICENSE).
