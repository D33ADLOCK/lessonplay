import 'server-only'

import { z } from 'zod'

import {
  addGameVersion,
  getChatMetadata,
  setGameVersionDemoUrl,
  updateChatTitle,
  updateChatLatestHtml,
} from '@/lib/db/queries'
import { uploadGameHtml } from '@/lib/storage'
import { getDefaultDraftRevisionStore } from './draft-revision-db-backend'
import type { DraftRevisionStore } from './draft-revision-store'
import { bundleLearnLoopDraft, formatLearnLoopBuildError } from './learn-loop-bundler'
import { persistLearnLoopSourceDraft } from './learn-loop-source-persistence'
import { PROJECT_KINDS, type ProjectKind } from './project-contract.mjs'
import { createSkillTools } from './tools/skills/loadSkillTool'

export function createGameTools({
  chatId,
  clerkUserId,
  draftStore,
}: {
  chatId: string
  clerkUserId: string
  /** Injectable so a caller (or a test) can pin which revision store is used. */
  draftStore?: DraftRevisionStore
}) {
  const resolveDraftStore = () => draftStore ?? getDefaultDraftRevisionStore()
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

        const snapshot = await persistLearnLoopSourceDraft({ revision })
        let html: string

        try {
          html = await bundleLearnLoopDraft({ revision, title })
        } catch (error) {
          return {
            ok: false,
            error: formatLearnLoopBuildError(error),
            snapshot,
          }
        }

        const version = await addGameVersion({
          chatId,
          clerkUserId,
          title,
          html,
          sourceSnapshotId: snapshot.snapshotId,
          sourceManifestKey: snapshot.manifestKey,
          sourceManifestUrl: snapshot.manifestUrl,
        })

        if (!version) {
          throw new Error('Failed to publish Learn Loop game')
        }

        const { url: demoUrl } = await uploadGameHtml({ chatId, html })

        await setGameVersionDemoUrl({
          versionId: version.id,
          chatId,
          clerkUserId,
          demoUrl,
        })

        return {
          ok: true,
          versionId: version.id,
          demoUrl,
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

        const version = await addGameVersion({
          chatId,
          clerkUserId,
          title,
          html,
        })

        if (!version) {
          throw new Error('Failed to publish game')
        }

        await updateChatTitle({ id: chatId, clerkUserId, title })
        await updateChatLatestHtml({ id: chatId, clerkUserId, latestHtml: html })

        const { url: demoUrl } = await uploadGameHtml({ chatId, html })

        await setGameVersionDemoUrl({
          versionId: version.id,
          chatId,
          clerkUserId,
          demoUrl,
        })

        return { ok: true, versionId: version.id, demoUrl }
      },
    },
  }
}
