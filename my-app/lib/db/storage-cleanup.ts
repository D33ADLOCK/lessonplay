/**
 * The durable half of `StorageReconciler` (`lib/storage-reconciler.ts`): the
 * retry journal for outstanding object deletions, plus the database reads the
 * reconciler needs to know what a chat owns and which chats still exist.
 *
 * The policy — what gets deleted, in what class, and how many times a failure
 * is retried — lives in the reconciler. This file only moves rows.
 */

import "server-only";

import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";

import {
  isRetainedObjectKey,
  type ChatStorageInventory,
  type StorageCleanupJournal,
  type StorageObjectClass,
  type StorageReconcilerCatalog,
} from "@/lib/storage-reconciler";
import db, { type Database } from "./connection";
import {
  attachments,
  chats,
  draft_revisions,
  game_versions,
  mastra_memory_cleanup_tasks,
  storage_cleanup_tasks,
} from "./schema";

function requireDb(): Database {
  if (!db) {
    throw new Error("POSTGRES_URL is not configured");
  }

  return db;
}

/**
 * Atomically remove a chat and preserve every object key needed for cleanup.
 * The cleanup rows deliberately have no chat foreign key, so they survive the
 * chat cascade and become visible at the same commit as the deletion.
 */
export async function deleteChatAndEnqueueStorageCleanup({
  id,
  clerkUserId,
  inventory,
}: {
  id: string;
  clerkUserId: string;
  inventory: ChatStorageInventory;
}) {
  try {
    return await requireDb().transaction(async (tx) => {
      const [deleted] = await tx
        .delete(chats)
        .where(and(eq(chats.id, id), eq(chats.clerk_user_id, clerkUserId)))
        .returning({ id: chats.id });

      if (!deleted) {
        return undefined;
      }

      const cleanupObjects = inventory.objects.filter(
        (object) => !isRetainedObjectKey(object.objectKey),
      );

      if (cleanupObjects.length > 0) {
        await tx
          .insert(storage_cleanup_tasks)
          .values(
            cleanupObjects.map((object) => ({
              chat_id: inventory.chatId,
              object_key: object.objectKey,
              object_class: object.objectClass,
            })),
          )
          .onConflictDoNothing({ target: storage_cleanup_tasks.object_key });
      }

      await tx
        .insert(mastra_memory_cleanup_tasks)
        .values({ chat_id: id })
        .onConflictDoNothing({ target: mastra_memory_cleanup_tasks.chat_id });

      return deleted;
    });
  } catch (error) {
    console.error("Failed to delete chat and enqueue storage cleanup");
    throw error;
  }
}

export async function listMastraMemoryCleanupTasks(limit = 100) {
  return requireDb()
    .select({ chatId: mastra_memory_cleanup_tasks.chat_id })
    .from(mastra_memory_cleanup_tasks)
    .orderBy(mastra_memory_cleanup_tasks.created_at)
    .limit(limit);
}

export async function settleMastraMemoryCleanup(chatId: string) {
  await requireDb()
    .delete(mastra_memory_cleanup_tasks)
    .where(eq(mastra_memory_cleanup_tasks.chat_id, chatId));
}

export async function recordMastraMemoryCleanupFailure(chatId: string, reason: string) {
  await requireDb()
    .update(mastra_memory_cleanup_tasks)
    .set({
      attempts: sql`${mastra_memory_cleanup_tasks.attempts} + 1`,
      last_error: reason,
    })
    .where(eq(mastra_memory_cleanup_tasks.chat_id, chatId));
}

/** The journal, backed by the `storage_cleanup_tasks` table. */
export function createDatabaseStorageCleanupJournal(): StorageCleanupJournal {
  return {
    async enqueue(entries) {
      if (entries.length === 0) {
        return;
      }

      await requireDb()
        .insert(storage_cleanup_tasks)
        .values(
          entries.map((entry) => ({
            chat_id: entry.chatId,
            object_key: entry.objectKey,
            object_class: entry.objectClass,
          })),
        )
        // A key already awaiting deletion keeps its attempt count; re-enqueueing
        // must never reset the budget that stops an unremovable object from
        // being retried forever.
        .onConflictDoNothing({ target: storage_cleanup_tasks.object_key });
    },

    async listPending({ limit, maxAttempts, chatId }) {
      const conditions = [
        // `Infinity` means "everything the journal tracks", which the
        // reconciler uses to avoid attempting one object twice in a pass.
        Number.isFinite(maxAttempts)
          ? lt(storage_cleanup_tasks.attempts, maxAttempts)
          : undefined,
        chatId ? eq(storage_cleanup_tasks.chat_id, chatId) : undefined,
      ].filter((condition) => condition !== undefined);

      const rows = await requireDb()
        .select({
          chatId: storage_cleanup_tasks.chat_id,
          objectKey: storage_cleanup_tasks.object_key,
          objectClass: storage_cleanup_tasks.object_class,
          attempts: storage_cleanup_tasks.attempts,
          lastError: storage_cleanup_tasks.last_error,
        })
        .from(storage_cleanup_tasks)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(storage_cleanup_tasks.created_at)
        .limit(limit);

      return rows.map((row) => ({
        ...row,
        objectClass: row.objectClass as StorageObjectClass,
      }));
    },

    async listAllPendingKeys() {
      // Deliberately unpaged and column-only: the sweep's exclusion set has to
      // be complete, and a truncated one silently re-attempts objects that
      // already exhausted their attempt budget.
      const rows = await requireDb()
        .select({ objectKey: storage_cleanup_tasks.object_key })
        .from(storage_cleanup_tasks);

      return rows.map((row) => row.objectKey);
    },

    async settle(objectKey) {
      await requireDb()
        .delete(storage_cleanup_tasks)
        .where(eq(storage_cleanup_tasks.object_key, objectKey));
    },

    async recordFailure(objectKey, reason) {
      // Return the stored total rather than letting the caller assume one, so
      // a reported attempt count is the object's real history.
      const [updated] = await requireDb()
        .update(storage_cleanup_tasks)
        .set({
          attempts: sql`${storage_cleanup_tasks.attempts} + 1`,
          last_error: reason,
        })
        .where(eq(storage_cleanup_tasks.object_key, objectKey))
        .returning({ attempts: storage_cleanup_tasks.attempts });

      return updated?.attempts ?? 0;
    },
  };
}

/** The reads the reconciler makes against the application's own tables. */
export function createDatabaseStorageReconcilerCatalog(): StorageReconcilerCatalog {
  return {
    async listChatAttachmentKeys(chatId) {
      const rows = await requireDb()
        .select({ objectKey: attachments.object_key })
        .from(attachments)
        .where(eq(attachments.chat_id, chatId));

      return rows.map((row) => row.objectKey);
    },

    async hasLiveChats() {
      // `EXISTS`-shaped on purpose: the answer is only ever "is the database
      // telling us anything at all", so stop at the first row rather than
      // count — or worse, list — a growing table.
      const rows = await requireDb()
        .select({ id: chats.id })
        .from(chats)
        .limit(1);

      return rows.length > 0;
    },

    async filterLiveChatIds(chatIds) {
      if (chatIds.length === 0) {
        return [];
      }

      const rows = await requireDb()
        .select({ id: chats.id })
        .from(chats)
        .where(inArray(chats.id, chatIds));

      return rows.map((row) => row.id);
    },

    async listAbandonedPublicationObjects({ limit }) {
      const rows = await requireDb()
        .select({
          versionId: game_versions.id,
          chatId: game_versions.chat_id,
          objectKeys: game_versions.abandoned_object_keys,
        })
        .from(game_versions)
        .where(
          and(
            eq(game_versions.status, "failed"),
            isNotNull(game_versions.abandoned_object_keys),
          ),
        )
        .orderBy(game_versions.created_at)
        .limit(limit);

      return rows.map((row) => ({
        versionId: row.versionId,
        chatId: row.chatId,
        objectKeys: (row.objectKeys as string[] | null) ?? [],
      }));
    },

    async clearAbandonedPublicationObjects(versionId) {
      await requireDb()
        .update(game_versions)
        .set({ abandoned_object_keys: null })
        .where(eq(game_versions.id, versionId));
    },

    async clearChatDraftState(chatId) {
      // The chat's cascade normally takes these with it; this makes the policy
      // explicit and covers a cleanup that runs for an already-deleted chat.
      await requireDb()
        .delete(draft_revisions)
        .where(eq(draft_revisions.chat_id, chatId));
    },
  };
}
