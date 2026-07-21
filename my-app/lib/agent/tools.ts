import 'server-only'

import { createHash } from 'node:crypto'

import { z } from 'zod'

import { getChatMetadata } from '@/lib/db/queries'
import { getDefaultDraftRevisionStore } from './draft-revision-db-backend'
import type { DraftRevisionStore } from './draft-revision-store'
import { bundleLearnLoopDraft, formatLearnLoopBuildError } from './learn-loop-bundler'
import {
  persistLearnLoopSourceDraft,
  type LearnLoopSourceSnapshot,
} from './learn-loop-source-persistence'
import { getDefaultPublicationWorkflow } from './publication-store-db'
import {
  PublicationArtifactError,
  type PublicationWorkflow,
} from './publication-workflow'
import { PROJECT_KINDS, type ProjectKind } from './project-contract.mjs'
import { createSkillTools } from './tools/skills/loadSkillTool'

export function createGameTools({
  chatId,
  clerkUserId,
  draftStore,
  publicationWorkflow,
}: {
  chatId: string
  clerkUserId: string
  /** Injectable so a caller (or a test) can pin which revision store is used. */
  draftStore?: DraftRevisionStore
  /** Injectable for the same reason: the tools never own publication state. */
  publicationWorkflow?: PublicationWorkflow
}) {
  const resolveDraftStore = () => draftStore ?? getDefaultDraftRevisionStore()
  const resolvePublicationWorkflow = () =>
    publicationWorkflow ?? getDefaultPublicationWorkflow()
  return {
    ...createSkillTools(),
    writeLearnLoopFiles: {
      description:
        'Write the complete Learn Loop virtual project for this chat as one new revision. Send every file the project needs — src/, tests/, index.html, README.md — because this replaces the whole project: any file you omit is deleted. Declare which engine kind the project is. Call this before publishLearnLoopGame.',
      inputSchema: z.object({
        kind: z
          .enum(PROJECT_KINDS)
          .describe(
            'sandbox-lab for a ChemQuest/SandboxLab game (src/content/missions.ts); experiment-lab for an ExperimentLab game (src/content/game.ts).',
          ),
        files: z
          .array(
            z.object({
              path: z
                .string()
                .min(1)
                .describe('Project-relative path such as src/content/missions.ts'),
              content: z.string().describe('Complete file contents.'),
            }),
          )
          .min(1)
          .max(100),
      }),
      execute: async ({
        kind,
        files,
      }: {
        kind: ProjectKind
        files: Array<{ path: string; content: string }>
      }) => {
        const store = resolveDraftStore()
        // Read the head, then compare-and-set against it: a concurrent writer
        // makes this fail loudly instead of silently discarding their work.
        const latest = await store.getLatestRevision(chatId)
        const revision = await store.writeRevision({
          chatId,
          projectKind: kind,
          files,
          expectedPreviousRevisionId: latest?.revisionId ?? null,
        })

        return {
          ok: true,
          revisionId: revision.revisionId,
          contentHash: revision.contentHash,
          files: revision.manifest.map(({ path, size }) => ({ path, size })),
        }
      },
    },
    publishLearnLoopGame: {
      description:
        'Bundle and publish the current Learn Loop virtual project. Call exactly once after writeLearnLoopFiles has saved the complete source files. You must declare which engine the project is: kind "sandbox-lab" for a ChemQuest / SandboxLab game (content in src/content/missions.ts) or "experiment-lab" for an ExperimentLab discovery game (content in src/content/game.ts). Publication is refused unless that file loads and its game data passes the matching validator.',
      inputSchema: z.object({
        title: z.string().min(1).max(255),
        kind: z
          .enum(PROJECT_KINDS)
          .describe(
            'sandbox-lab for a ChemQuest/SandboxLab game (src/content/missions.ts); experiment-lab for an ExperimentLab game (src/content/game.ts).',
          ),
      }),
      execute: async ({ title, kind }: { title: string; kind: ProjectKind }) => {
        const chat = await getChatMetadata({ id: chatId, clerkUserId })

        if (!chat) {
          throw new Error('Chat not found')
        }

        // Resolve the draft *once*. Persistence and bundling below are handed
        // this same immutable revision, so what is archived, what is gated, and
        // what is published cannot drift apart.
        const revision = await resolveDraftStore().getLatestRevision(chatId)

        if (!revision) {
          throw new Error(
            'Cannot publish: no Learn Loop draft revision exists for this chat. Call writeLearnLoopFiles first.',
          )
        }

        if (revision.projectKind !== kind) {
          throw new Error(
            `Cannot publish: this draft was written as a ${revision.projectKind} project but publication declared ${kind}. Rewrite the project with writeLearnLoopFiles under the kind you mean to publish.`,
          )
        }

        // Publication state is not this tool's to own: hand the revision to
        // the workflow and report whatever state it lands in. A retry with the
        // same revision reconciles to the same attempt rather than duplicating
        // it, and resumes at the step that failed.
        let snapshot: LearnLoopSourceSnapshot | undefined

        const result = await resolvePublicationWorkflow().publish({
          chatId,
          clerkUserId,
          title,
          intent: 'publish-learn-loop',
          draftRevisionId: revision.revisionId,
          contentHash: revision.contentHash,
          produceArtifact: async () => {
            // Persist the immutable revision before bundling so a build failure
            // still leaves a source checkpoint. Its stable id makes retries
            // overwrite the same keys instead of leaking a fresh snapshot.
            snapshot = await persistLearnLoopSourceDraft({
              revision,
              snapshotId: revision.revisionId,
            })

            // Everything this attempt has written to storage, so an attempt
            // that never lands can be reconciled instead of leaking objects.
            const writtenObjectKeys = [
              ...snapshot.files.map((file) => file.key),
              snapshot.manifestKey,
            ]

            let html: string
            try {
              html = await bundleLearnLoopDraft({ revision, title })
            } catch (error) {
              // The snapshot above is already in the bucket. Carrying its keys
              // on the error is the only way the workflow learns they exist —
              // no version row was created, so nothing else can name them.
              throw new PublicationArtifactError(
                formatLearnLoopBuildError(error),
                { abandonedObjectKeys: writtenObjectKeys, cause: error },
              )
            }

            return {
              html,
              sourceSnapshotId: snapshot.snapshotId,
              sourceManifestKey: snapshot.manifestKey,
              sourceManifestUrl: snapshot.manifestUrl,
              abandonedObjectKeys: writtenObjectKeys,
            }
          },
        })

        if (result.status === 'failed') {
          // A build failure is the agent's problem to fix, so it comes back as
          // a result it can read. Anything later is infrastructure: surface it.
          if (result.failedStage === 'validating') {
            return {
              ok: false,
              error: result.failureReason,
              snapshot,
            }
          }

          throw result.cause instanceof Error
            ? result.cause
            : new Error(result.failureReason)
        }

        return {
          ok: true,
          versionId: result.versionId,
          demoUrl: result.demoUrl,
          snapshot,
        }
      },
    },
    publishGame: {
      description:
        'Publish the final self-contained HTML game for preview and persistence. Call exactly once after the game is complete.',
      inputSchema: z.object({
        title: z.string().min(1).max(255),
        html: z.string().min(1),
      }),
      execute: async ({ title, html }: { title: string; html: string }) => {
        const chat = await getChatMetadata({ id: chatId, clerkUserId })

        if (!chat) {
          throw new Error('Chat not found')
        }

        const result = await resolvePublicationWorkflow().publish({
          chatId,
          clerkUserId,
          title,
          intent: 'publish-html',
          // A raw-HTML publish has no draft revision; the bytes are its
          // identity, so the same HTML republished is the same attempt.
          draftRevisionId: null,
          contentHash: createHash('sha256').update(html, 'utf8').digest('hex'),
          produceArtifact: async () => ({ html }),
        })

        if (result.status === 'failed') {
          throw result.cause instanceof Error
            ? result.cause
            : new Error(result.failureReason)
        }

        return { ok: true, versionId: result.versionId, demoUrl: result.demoUrl }
      },
    },
  }
}
