/**
 * The durable backend for {@link DraftRevisionStore}: draft revisions live in
 * the `draft_revisions` table, so a draft survives a restart and is visible to
 * every instance rather than only to the process that wrote it.
 *
 * The compare-and-set guarantee is enforced by the database, not by this
 * module: `(chat_id, previous_revision_id)` is unique with NULLs treated as
 * equal, so two writers that both believed the same revision was current
 * cannot both insert. The loser's unique violation is translated into a
 * `DraftRevisionConflictError` — the same error the in-memory backend raises,
 * so callers behave identically either way.
 */

import 'server-only'

import db from '@/lib/db/connection'
import {
  getDraftRevisionRow,
  getLatestDraftRevisionRow,
  insertDraftRevision,
} from '@/lib/db/draft-revisions'
import type { DraftRevisionRow } from '@/lib/db/schema'
import {
  DraftRevisionConflictError,
  createDraftRevisionStore,
  createInMemoryDraftRevisionBackend,
  type DraftRevision,
  type DraftRevisionBackend,
  type DraftRevisionManifestEntry,
  type DraftRevisionStore,
} from './draft-revision-store'
import type { ProjectKind } from './project-contract.mjs'

const UNIQUE_VIOLATION = '23505'

function isUniqueViolation(error: unknown) {
  return (
    !!error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === UNIQUE_VIOLATION
  )
}

function toRevision(row: DraftRevisionRow): DraftRevision {
  return {
    revisionId: row.id,
    chatId: row.chat_id,
    projectKind: row.project_kind as ProjectKind,
    previousRevisionId: row.previous_revision_id,
    manifest: row.manifest as DraftRevisionManifestEntry[],
    contentHash: row.content_hash,
    files: row.files as Record<string, string>,
    createdAt: row.created_at.toISOString(),
  }
}

export function createDatabaseDraftRevisionBackend(): DraftRevisionBackend {
  return {
    async appendRevision(revision, expectedPreviousRevisionId) {
      const latest = await getLatestDraftRevisionRow({ chatId: revision.chatId })
      const actualRevisionId = latest?.id ?? null

      if (actualRevisionId !== expectedPreviousRevisionId) {
        throw new DraftRevisionConflictError({
          chatId: revision.chatId,
          expectedPreviousRevisionId,
          actualRevisionId,
        })
      }

      try {
        await insertDraftRevision({
          id: revision.revisionId,
          chat_id: revision.chatId,
          previous_revision_id: revision.previousRevisionId,
          project_kind: revision.projectKind,
          manifest: revision.manifest,
          content_hash: revision.contentHash,
          files: revision.files,
          created_at: new Date(revision.createdAt),
        })
      } catch (error) {
        // Another writer won the race between our read and this insert.
        if (isUniqueViolation(error)) {
          throw new DraftRevisionConflictError({
            chatId: revision.chatId,
            expectedPreviousRevisionId,
            actualRevisionId:
              (await getLatestDraftRevisionRow({ chatId: revision.chatId }))?.id ?? null,
          })
        }

        throw error
      }
    },

    async getRevisionById(revisionId) {
      const row = await getDraftRevisionRow({ revisionId })
      return row ? toRevision(row) : null
    },

    async getLatestRevisionForChat(chatId) {
      const row = await getLatestDraftRevisionRow({ chatId })
      return row ? toRevision(row) : null
    },
  }
}

let defaultStore: DraftRevisionStore | null = null

/**
 * The store the running app uses. Durable when a database is configured; local
 * development with no `POSTGRES_URL` falls back to a process-local store, which
 * behaves identically but loses drafts on restart.
 */
export function getDefaultDraftRevisionStore(): DraftRevisionStore {
  if (!defaultStore) {
    defaultStore = createDraftRevisionStore(
      db ? createDatabaseDraftRevisionBackend() : createInMemoryDraftRevisionBackend(),
    )
  }

  return defaultStore
}
