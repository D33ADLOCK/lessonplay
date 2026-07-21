/**
 * The durable {@link PublicationStore}: publication attempts are `game_versions`
 * rows, so an interrupted publish is recoverable by any instance rather than
 * only by the process that started it.
 *
 * This module is pure translation — rows in, attempts out. Every rule about
 * *which* transitions are legal lives in `publication-workflow.ts`; the guards
 * this store relies on (`status = 'uploading'` before commit, the unique
 * `(chat_id, idempotency_key)` index) are the database's independent
 * enforcement of the same rules, not a second copy of them.
 */

import 'server-only'

import {
  addGameVersion,
  commitPublicationReady,
  getGameVersionByIdempotencyKey,
  getLatestGameVersion,
  markPublicationFailed,
  markPublicationUploading,
} from '@/lib/db/queries'
import { createDatabaseStorageCleanupJournal } from '@/lib/db/storage-cleanup'
import { uploadGameHtml } from '@/lib/storage'
import { classifyObjectKey } from '@/lib/storage-reconciler'
import {
  createPublicationWorkflow,
  isPublicationStatus,
  PLAYABLE_PUBLICATION_STATUS,
  type PublicationAttempt,
  type PublicationStore,
  type PublicationWorkflow,
} from './publication-workflow'

function toStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : []
}

function toAttempt(row: {
  id: string
  chat_id: string
  title: string
  html?: string
  status?: string
  demoUrl?: string | null
  idempotencyKey?: string | null
  failureReason?: string | null
  abandonedObjectKeys?: unknown
  draftRevisionId?: string | null
  sourceSnapshotId?: string | null
  sourceManifestKey?: string | null
  sourceManifestUrl?: string | null
}): PublicationAttempt {
  return {
    versionId: row.id,
    chatId: row.chat_id,
    idempotencyKey: row.idempotencyKey ?? '',
    // A legacy row predating the state machine was published under the old
    // straight-line flow, so it is exactly what `ready` means.
    status: isPublicationStatus(row.status) ? row.status : PLAYABLE_PUBLICATION_STATUS,
    title: row.title,
    html: row.html ?? '',
    demoUrl: row.demoUrl ?? null,
    failureReason: row.failureReason ?? null,
    abandonedObjectKeys: toStringArray(row.abandonedObjectKeys),
    draftRevisionId: row.draftRevisionId ?? null,
    sourceSnapshotId: row.sourceSnapshotId ?? null,
    sourceManifestKey: row.sourceManifestKey ?? null,
    sourceManifestUrl: row.sourceManifestUrl ?? null,
  }
}

export function createDatabasePublicationStore(): PublicationStore {
  return {
    async findAttemptByIdempotencyKey({ chatId, clerkUserId, idempotencyKey }) {
      const row = await getGameVersionByIdempotencyKey({
        chatId,
        clerkUserId,
        idempotencyKey,
      })

      return row ? toAttempt(row) : undefined
    },

    async createAttempt(input) {
      const version = await addGameVersion({
        chatId: input.chatId,
        clerkUserId: input.clerkUserId,
        title: input.title,
        html: input.html,
        status: input.status,
        idempotencyKey: input.idempotencyKey,
        draftRevisionId: input.draftRevisionId,
        ...(input.sourceSnapshotId !== undefined
          ? { sourceSnapshotId: input.sourceSnapshotId }
          : {}),
        ...(input.sourceManifestKey !== undefined
          ? { sourceManifestKey: input.sourceManifestKey }
          : {}),
        ...(input.sourceManifestUrl !== undefined
          ? { sourceManifestUrl: input.sourceManifestUrl }
          : {}),
      })

      return version ? { versionId: version.id } : undefined
    },

    markUploading(input) {
      return markPublicationUploading(input)
    },

    async commitReady(input) {
      const committed = await commitPublicationReady(input)
      return committed ? { demoUrl: committed.demoUrl } : undefined
    },

    markFailed(input) {
      return markPublicationFailed(input)
    },

    async recordAbandonedObjects({ chatId, objectKeys }) {
      // There is no version row to hang these on, so they go straight into the
      // cleanup journal — the same queue the reconciler already drains. That
      // makes the orphans deletable without inventing a placeholder version
      // whose `html` would be a lie and whose `failed` status would invite a
      // resume into an upload of nothing.
      const entries = objectKeys.flatMap((objectKey) => {
        const classified = classifyObjectKey(objectKey)

        // An unclassifiable key has no retention policy behind it, so
        // enqueueing it would ask the sweep to delete something it cannot
        // reason about.
        return classified
          ? [{ chatId, objectKey, objectClass: classified.objectClass }]
          : []
      })

      await createDatabaseStorageCleanupJournal().enqueue(entries)
    },

    async getPlayableVersion({ chatId, clerkUserId }) {
      // Already `ready`-only at the query, which is the single definition of
      // "the playable game" every read path shares.
      const version = await getLatestGameVersion({ chatId, clerkUserId })

      return version
        ? toAttempt({
            id: version.id,
            chat_id: chatId,
            title: version.title,
            status: version.status,
            demoUrl: version.demoUrl,
            sourceSnapshotId: version.sourceSnapshotId,
            sourceManifestKey: version.sourceManifestKey,
            sourceManifestUrl: version.sourceManifestUrl,
          })
        : undefined
    },
  }
}

let defaultWorkflow: PublicationWorkflow | null = null

/** The workflow the running app publishes through. */
export function getDefaultPublicationWorkflow(): PublicationWorkflow {
  if (!defaultWorkflow) {
    defaultWorkflow = createPublicationWorkflow({
      store: createDatabasePublicationStore(),
      uploadHtml: uploadGameHtml,
    })
  }

  return defaultWorkflow
}
