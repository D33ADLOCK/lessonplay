# Deployment & release configuration

This document is the human-readable companion to the Release Configuration
boundary (`lib/config/release-configuration.ts`). It covers branch roles, the
environment values each mode needs (names only — never paste secret values
here), domains, the generation kill switch, and the migration procedure.

## Branch roles

| Branch | Role | Deploys to | Execution model |
| :-- | :-- | :-- | :-- |
| `main` | **Production** | `lessonplay.space` | Mastra + Grok + Daytona |
| `local` | Permanent local/dev product | not deployed | Mastra; local build adapter allowed in tests/dev |
| `codex/vercel-production` | Preserved production baseline history | not deployed | — |

- Production is deployed **only** from `main`.
- `local` preserves the PKCE and local-subprocess developer experience. It must
  never receive production database or storage credentials through repository
  configuration.
- Preview deployments and local development point only at the **development**
  Supabase and R2 resources.

## Runtime modes

The mode is resolved once, at the first request boundary that needs it:

1. If `RELEASE_MODE` is set (`local` | `preview` | `production`), it wins.
2. Otherwise it is derived from Vercel's `VERCEL_ENV`: `production` →
   production, `preview` → preview, anything else (including no `VERCEL_ENV`) →
   local.

| Mode | Requires secrets | Requires isolated executor | Generation |
| :-- | :-- | :-- | :-- |
| `local` | none | no (child process allowed) | on unless killed |
| `preview` | hosted set | **yes** | on unless killed |
| `production` | full set | **yes — child process refused** | on unless killed |

Preview and production generation use the Mastra Daytona adapter. The local
child-process adapter exists only for local gate and bundler tests.

## Required Vercel environment values

Set these in the Vercel project settings for the **Production** environment.
Names only; the values are secrets and live in the dashboard.

**Auth (Clerk)**
- `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`
- `CLERK_SECRET_KEY`
- `NEXT_PUBLIC_APP_URL` (`https://lessonplay.space`)

**Database (production Supabase — separate from development)**
- `POSTGRES_URL`

**Model (Grok via xAI)**
- `XAI_API_KEY`
- `XAI_MODEL` (optional; defaults to `grok-4-1-fast-reasoning`)

**Mastra Daytona workspace**
- `DAYTONA_API_KEY`
- `DAYTONA_API_URL` (optional)
- `DAYTONA_TARGET` (optional)
- `DAYTONA_SNAPSHOT` (optional, recommended to avoid per-sandbox runtime install)
- `DAYTONA_NETWORK_ALLOW_LIST` (required for every generated-code workspace;
  comma-separated CIDRs for R2 and DNS, plus the npm registry until a prepared
  `DAYTONA_SNAPSHOT` contains the build runtime)
- `MASTRA_DB_SCHEMA` (optional; defaults to `mastra`)

Workspace creation and hosted generation fail closed when the allow list is
missing or blank. Hosted release validation also rejects malformed CIDRs.

**Daily generation quota (Upstash Redis)**
- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`

**Public game storage (production R2 bucket — separate from private uploads)**
- `R2_S3_ENDPOINT`
- `R2_S3_REGION` (optional; defaults to `auto`)
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET_NAME`
- `R2_PUBLIC_BASE_URL`

**Release controls**
- `RELEASE_MODE` (optional override; normally left unset so `VERCEL_ENV` decides)
- `GENERATION_ENABLED` (kill switch; see below)

If any **required** value for the resolved mode is missing, configuration
resolution fails closed with a named error and generation is refused. Production
never starts half-configured.

## Domains

- `lessonplay.space` — the trusted application (this Next.js project).
- `games.lessonplay.space` — published game artifacts (configured with R2 in a
  later issue; not part of this change).

## Generation kill switch

`GENERATION_ENABLED` controls whether new generation is accepted.

- Generation is **on** unless the value is `false`, `0`, or `off`.
- To stop new generation immediately, set `GENERATION_ENABLED=false` and
  redeploy (or update the env value) — no code change required.
- The switch is checked twice: at **API admission** (before any chat/job record
  is created or a credit could be charged) and again **before the model step**.
- Disabling generation does **not** take existing published games offline. It
only refuses new generation; read/play paths are unaffected.

## Daily generation quota

Each signed-in Clerk user may start three generations per fixed day. The quota
is stored in Upstash Redis and keyed by the stable Clerk user ID. If Upstash is
unavailable or either required Upstash value is missing, new generation fails
closed with a service-unavailable response; existing published games remain
available.

## Production migration procedure (manual, deliberate)

Production database migrations are **not** run automatically during Vercel
builds. Apply them as an explicit, reviewed release step:

1. Review the pending migration in the pull request.
2. With the production `POSTGRES_URL` exported locally, run `pnpm db:migrate`
   against production **before** promoting the deployment that depends on it.
3. Verify, then promote the Vercel deployment.

## Launch note

Generation runs through a Mastra Agent. Mastra owns conversation memory in
Postgres and mounts the chat-scoped R2 prefix at `/workspace` in an ephemeral
Daytona sandbox. R2 credentials are removed from the sandbox filesystem after
S3-FUSE starts and are never exposed in the generated-code process environment.
Upstash is used only for the per-user daily generation quota.
