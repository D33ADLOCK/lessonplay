import "server-only";

import { and, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import {
  PLAYABLE_PUBLICATION_STATUS,
  type PublicationStatus,
} from "@/lib/agent/publication-workflow";
import db, { type Database } from "./connection";
import { attachments, chats, game_versions, messages } from "./schema";

function requireDb(): Database {
  if (!db) {
    throw new Error("POSTGRES_URL is not configured");
  }

  return db;
}

export async function createChat({
  id,
  clerkUserId,
  title,
}: {
  id?: string;
  clerkUserId: string;
  title?: string | null;
}) {
  try {
    const values = {
      ...(id ? { id } : {}),
      clerk_user_id: clerkUserId,
      title,
    };

    const [chat] = id
      ? await requireDb()
          .insert(chats)
          .values(values)
          .onConflictDoNothing({ target: chats.id })
          .returning()
      : await requireDb().insert(chats).values(values).returning();

    return chat ?? (id ? getChatMetadata({ id, clerkUserId }) : undefined);
  } catch (error) {
    console.error("Failed to create chat in database");
    throw error;
  }
}

export async function getChatMetadata({
  id,
  clerkUserId,
}: {
  id: string;
  clerkUserId: string;
}) {
  try {
    const [chat] = await requireDb()
      .select({
        id: chats.id,
        title: chats.title,
        demoUrl: chats.demo_url,
        createdAt: chats.created_at,
        updatedAt: chats.updated_at,
      })
      .from(chats)
      .where(and(eq(chats.id, id), eq(chats.clerk_user_id, clerkUserId)));

    return chat;
  } catch (error) {
    console.error("Failed to get chat metadata from database");
    throw error;
  }
}

export async function getChatsByUserId({
  clerkUserId,
}: {
  clerkUserId: string;
}) {
  try {
    return await requireDb()
      .select({
        title: chats.title,
        id: chats.id,
        createdAt: chats.created_at,
        updatedAt: chats.updated_at,
      })
      .from(chats)
      .where(eq(chats.clerk_user_id, clerkUserId))
      .orderBy(desc(chats.updated_at));
  } catch (error) {
    console.error("Failed to get chats from database");
    throw error;
  }
}

export async function updateChatTitle({
  id,
  clerkUserId,
  title,
}: {
  id: string;
  clerkUserId: string;
  title: string;
}) {
  try {
    const [chat] = await requireDb()
      .update(chats)
      .set({ title })
      .where(and(eq(chats.id, id), eq(chats.clerk_user_id, clerkUserId)))
      .returning({
        id: chats.id,
        title: chats.title,
        demoUrl: chats.demo_url,
        createdAt: chats.created_at,
        updatedAt: chats.updated_at,
      });

    return chat;
  } catch (error) {
    console.error("Failed to update chat title in database");
    throw error;
  }
}

export async function updateChatLatestHtml({
  id,
  clerkUserId,
  latestHtml,
}: {
  id: string;
  clerkUserId: string;
  latestHtml: string;
}) {
  try {
    const [chat] = await requireDb()
      .update(chats)
      .set({ latest_html: latestHtml })
      .where(and(eq(chats.id, id), eq(chats.clerk_user_id, clerkUserId)))
      .returning({ id: chats.id });

    return chat;
  } catch (error) {
    console.error("Failed to update chat HTML in database");
    throw error;
  }
}

export async function deleteChat({
  id,
  clerkUserId,
}: {
  id: string;
  clerkUserId: string;
}) {
  try {
    const [deleted] = await requireDb()
      .delete(chats)
      .where(and(eq(chats.id, id), eq(chats.clerk_user_id, clerkUserId)))
      .returning({ id: chats.id });

    return deleted;
  } catch (error) {
    console.error("Failed to delete chat from database");
    throw error;
  }
}

export async function addMessage({
  chatId,
  clerkUserId,
  role,
  content,
}: {
  chatId: string;
  clerkUserId: string;
  role: string;
  content: unknown;
}) {
  try {
    const chat = await getChatMetadata({ id: chatId, clerkUserId });

    if (!chat) {
      return undefined;
    }

    const [message] = await requireDb()
      .insert(messages)
      .values({
        chat_id: chatId,
        role,
        content,
      })
      .returning({
        id: messages.id,
        chat_id: messages.chat_id,
        role: messages.role,
        content: messages.content,
        created_at: messages.created_at,
      });

    await requireDb()
      .update(chats)
      .set({ updated_at: new Date() })
      .where(eq(chats.id, chatId));

    return message;
  } catch (error) {
    console.error("Failed to add message to database");
    throw error;
  }
}

export async function getMessages({
  chatId,
  clerkUserId,
}: {
  chatId: string;
  clerkUserId: string;
}) {
  try {
    return await requireDb()
      .select({
        id: messages.id,
        chat_id: messages.chat_id,
        role: messages.role,
        content: messages.content,
        created_at: messages.created_at,
      })
      .from(messages)
      .innerJoin(
        chats,
        and(
          eq(messages.chat_id, chats.id),
          eq(chats.clerk_user_id, clerkUserId),
        ),
      )
      .where(eq(messages.chat_id, chatId))
      .orderBy(messages.created_at);
  } catch (error) {
    console.error("Failed to get messages from database");
    throw error;
  }
}

export async function createPendingAttachment({
  id,
  clerkUserId,
  chatId,
  objectKey,
  originalName,
  contentType,
  sizeBytes,
}: {
  id?: string;
  clerkUserId: string;
  chatId?: string | null;
  objectKey: string;
  originalName: string;
  contentType: string;
  sizeBytes: number;
}) {
  try {
    const [attachment] = await requireDb()
      .insert(attachments)
      .values({
        ...(id ? { id } : {}),
        clerk_user_id: clerkUserId,
        chat_id: chatId ?? null,
        object_key: objectKey,
        original_name: originalName,
        content_type: contentType,
        size_bytes: sizeBytes,
        status: "pending",
      })
      .returning();

    return attachment;
  } catch (error) {
    console.error("Failed to create pending attachment in database");
    throw error;
  }
}

export async function markAttachmentUploaded({
  id,
  clerkUserId,
}: {
  id: string;
  clerkUserId: string;
}) {
  try {
    const [attachment] = await requireDb()
      .update(attachments)
      .set({
        status: "uploaded",
        updated_at: new Date(),
      })
      .where(
        and(
          eq(attachments.id, id),
          eq(attachments.clerk_user_id, clerkUserId),
          eq(attachments.status, "pending"),
        ),
      )
      .returning();

    return attachment;
  } catch (error) {
    console.error("Failed to mark attachment uploaded in database");
    throw error;
  }
}

export async function getAttachmentForUser({
  id,
  clerkUserId,
}: {
  id: string;
  clerkUserId: string;
}) {
  try {
    const [attachment] = await requireDb()
      .select()
      .from(attachments)
      .where(
        and(eq(attachments.id, id), eq(attachments.clerk_user_id, clerkUserId)),
      )
      .limit(1);

    return attachment;
  } catch (error) {
    console.error("Failed to get attachment from database");
    throw error;
  }
}

export async function getAttachmentsForUser({
  clerkUserId,
  ids,
  chatId,
  status,
}: {
  clerkUserId: string;
  ids?: string[];
  chatId?: string;
  status?: string;
}) {
  try {
    if (ids && ids.length === 0) {
      return [];
    }

    const filters = [
      eq(attachments.clerk_user_id, clerkUserId),
      ...(ids ? [inArray(attachments.id, ids)] : []),
      ...(chatId ? [eq(attachments.chat_id, chatId)] : []),
      ...(status ? [eq(attachments.status, status)] : []),
    ];

    return await requireDb()
      .select()
      .from(attachments)
      .where(and(...filters))
      .orderBy(desc(attachments.created_at));
  } catch (error) {
    console.error("Failed to get attachments from database");
    throw error;
  }
}

export async function attachAttachmentsToChat({
  ids,
  clerkUserId,
  chatId,
}: {
  ids: string[];
  clerkUserId: string;
  chatId: string;
}) {
  if (ids.length === 0) {
    return [];
  }

  const updated = await requireDb()
    .update(attachments)
    .set({
      chat_id: chatId,
      updated_at: new Date(),
    })
    .where(
      and(
        eq(attachments.clerk_user_id, clerkUserId),
        eq(attachments.status, "uploaded"),
        inArray(attachments.id, ids),
        or(isNull(attachments.chat_id), eq(attachments.chat_id, chatId)),
      ),
    )
    .returning();

  return updated;
}

/**
 * Create one publication attempt's row.
 *
 * The row is inserted already carrying the state the workflow put it in —
 * never a default that could read as finished — and it does **not** move the
 * chat's pointers. Those move only in {@link commitPublicationReady}, so a
 * chat can never advertise a game that has not reached `ready`.
 */
export async function addGameVersion({
  chatId,
  clerkUserId,
  title,
  html,
  status,
  idempotencyKey,
  draftRevisionId,
  demoUrl,
  sourceSnapshotId,
  sourceManifestKey,
  sourceManifestUrl,
}: {
  chatId: string;
  clerkUserId: string;
  title: string;
  html: string;
  status: PublicationStatus;
  idempotencyKey?: string | null;
  draftRevisionId?: string | null;
  demoUrl?: string | null;
  sourceSnapshotId?: string | null;
  sourceManifestKey?: string | null;
  sourceManifestUrl?: string | null;
}) {
  try {
    const chat = await getChatMetadata({ id: chatId, clerkUserId });

    if (!chat) {
      return undefined;
    }

    const [version] = await requireDb()
      .insert(game_versions)
      .values({
        chat_id: chatId,
        title,
        html,
        status,
        ...(idempotencyKey !== undefined
          ? { idempotency_key: idempotencyKey }
          : {}),
        ...(draftRevisionId !== undefined
          ? { draft_revision_id: draftRevisionId }
          : {}),
        ...(demoUrl !== undefined ? { demo_url: demoUrl } : {}),
        ...(sourceSnapshotId !== undefined
          ? { source_snapshot_id: sourceSnapshotId }
          : {}),
        ...(sourceManifestKey !== undefined
          ? { source_manifest_key: sourceManifestKey }
          : {}),
        ...(sourceManifestUrl !== undefined
          ? { source_manifest_url: sourceManifestUrl }
          : {}),
      })
      .returning({
        id: game_versions.id,
        chat_id: game_versions.chat_id,
        title: game_versions.title,
        status: game_versions.status,
        demo_url: game_versions.demo_url,
        idempotency_key: game_versions.idempotency_key,
        source_snapshot_id: game_versions.source_snapshot_id,
        source_manifest_key: game_versions.source_manifest_key,
        source_manifest_url: game_versions.source_manifest_url,
        created_at: game_versions.created_at,
      });

    return version
      ? {
          ...version,
          demoUrl: version.demo_url,
          idempotencyKey: version.idempotency_key,
          sourceSnapshotId: version.source_snapshot_id,
          sourceManifestKey: version.source_manifest_key,
          sourceManifestUrl: version.source_manifest_url,
        }
      : version;
  } catch (error) {
    console.error("Failed to add game version to database");
    throw error;
  }
}

/** The row a retry reconciles to. Includes `html` so a retry can resume. */
export async function getGameVersionByIdempotencyKey({
  chatId,
  clerkUserId,
  idempotencyKey,
}: {
  chatId: string;
  clerkUserId: string;
  idempotencyKey: string;
}) {
  try {
    const [version] = await requireDb()
      .select({
        id: game_versions.id,
        chat_id: game_versions.chat_id,
        title: game_versions.title,
        html: game_versions.html,
        status: game_versions.status,
        demoUrl: game_versions.demo_url,
        idempotencyKey: game_versions.idempotency_key,
        failureReason: game_versions.failure_reason,
        abandonedObjectKeys: game_versions.abandoned_object_keys,
        draftRevisionId: game_versions.draft_revision_id,
        sourceSnapshotId: game_versions.source_snapshot_id,
        sourceManifestKey: game_versions.source_manifest_key,
        sourceManifestUrl: game_versions.source_manifest_url,
        createdAt: game_versions.created_at,
      })
      .from(game_versions)
      .innerJoin(
        chats,
        and(
          eq(game_versions.chat_id, chats.id),
          eq(chats.clerk_user_id, clerkUserId),
        ),
      )
      .where(
        and(
          eq(game_versions.chat_id, chatId),
          eq(game_versions.idempotency_key, idempotencyKey),
        ),
      )
      .limit(1);

    return version;
  } catch (error) {
    console.error("Failed to look up game version by idempotency key");
    throw error;
  }
}

/**
 * Re-arm an unfinished attempt for another upload. Guarded to `failed` and
 * `uploading` rows: the first is a retry, the second is a process that stopped
 * mid-upload and is resuming. `ready` is absent on purpose — a landed
 * publication is never reopened.
 *
 * Ownership is not re-checked here. The workflow is the only caller and it
 * resolves the attempt through `getGameVersionByIdempotencyKey`, which already
 * joins on the owning chat; the `chat_id` predicate below pins the update to
 * that same chat.
 */
export async function markPublicationUploading({
  versionId,
  chatId,
}: {
  versionId: string;
  chatId: string;
}) {
  try {
    const [version] = await requireDb()
      .update(game_versions)
      .set({ status: "uploading" })
      .where(
        and(
          eq(game_versions.id, versionId),
          eq(game_versions.chat_id, chatId),
          inArray(game_versions.status, ["failed", "uploading"]),
        ),
      )
      .returning({ id: game_versions.id, status: game_versions.status });

    return version;
  } catch (error) {
    console.error("Failed to mark publication uploading in database");
    throw error;
  }
}

/**
 * The one commit that makes a publication real.
 *
 * The version's `ready` status + demo URL and the chat's latest pointers move
 * inside a single transaction, so the two can never disagree about what the
 * latest playable game is. The chat's pointers are read from the version row
 * itself rather than passed in, which is what keeps them in step.
 *
 * The `status = 'uploading'` guard is the database half of the state machine:
 * a row cannot be committed into `ready` without having passed through upload.
 */
export async function commitPublicationReady({
  versionId,
  chatId,
  clerkUserId,
  demoUrl,
}: {
  versionId: string;
  chatId: string;
  clerkUserId: string;
  demoUrl: string;
}) {
  try {
    const chat = await getChatMetadata({ id: chatId, clerkUserId });

    if (!chat) {
      return undefined;
    }

    return await requireDb().transaction(async (tx) => {
      const [version] = await tx
        .update(game_versions)
        .set({
          status: PLAYABLE_PUBLICATION_STATUS,
          demo_url: demoUrl,
          failure_reason: null,
          // The attempt landed: its objects are live, not orphans.
          abandoned_object_keys: null,
        })
        .where(
          and(
            eq(game_versions.id, versionId),
            eq(game_versions.chat_id, chatId),
            eq(game_versions.status, "uploading"),
          ),
        )
        .returning({
          id: game_versions.id,
          chat_id: game_versions.chat_id,
          title: game_versions.title,
          status: game_versions.status,
          demo_url: game_versions.demo_url,
          source_snapshot_id: game_versions.source_snapshot_id,
          source_manifest_key: game_versions.source_manifest_key,
          source_manifest_url: game_versions.source_manifest_url,
          created_at: game_versions.created_at,
        });

      if (!version) {
        return undefined;
      }

      await tx
        .update(chats)
        .set({
          title: version.title,
          // Keep the megabyte-sized HTML inside PostgreSQL. Returning it from
          // the first UPDATE made the transaction pooler buffer it before this
          // second query could run, leaving the publication idle in transaction.
          latest_html: sql<string>`(
            select ${game_versions.html}
            from ${game_versions}
            where ${game_versions.id} = ${versionId}
          )`,
          demo_url: demoUrl,
          source_snapshot_id: version.source_snapshot_id,
          source_manifest_key: version.source_manifest_key,
          source_manifest_url: version.source_manifest_url,
          updated_at: new Date(),
        })
        .where(eq(chats.id, chatId));

      return {
        id: version.id,
        chat_id: version.chat_id,
        title: version.title,
        status: version.status,
        demo_url: version.demo_url,
        demoUrl: version.demo_url,
        sourceSnapshotId: version.source_snapshot_id,
        sourceManifestKey: version.source_manifest_key,
        sourceManifestUrl: version.source_manifest_url,
        created_at: version.created_at,
      };
    });
  } catch (error) {
    console.error("Failed to commit publication in database");
    throw error;
  }
}

/**
 * Record why an attempt failed, together with the storage keys it abandoned.
 * The chat's pointers are untouched, so a failed attempt can never be served.
 */
export async function markPublicationFailed({
  versionId,
  chatId,
  failureReason,
  abandonedObjectKeys,
}: {
  versionId: string;
  chatId: string;
  failureReason: string;
  abandonedObjectKeys?: string[];
}) {
  try {
    const [version] = await requireDb()
      .update(game_versions)
      .set({
        status: "failed",
        failure_reason: failureReason,
        abandoned_object_keys:
          abandonedObjectKeys && abandonedObjectKeys.length > 0
            ? abandonedObjectKeys
            : null,
      })
      .where(
        and(
          eq(game_versions.id, versionId),
          eq(game_versions.chat_id, chatId),
          // `ready` is terminal: a landed publication is never marked failed.
          inArray(game_versions.status, [
            "pending",
            "validating",
            "uploading",
            "failed",
          ]),
        ),
      )
      .returning({
        id: game_versions.id,
        status: game_versions.status,
        failure_reason: game_versions.failure_reason,
      });

    return version;
  } catch (error) {
    console.error("Failed to record publication failure in database");
    throw error;
  }
}

/**
 * Every failed attempt that left storage objects behind.
 *
 * This is the hand-off to the storage reconciliation pass: it reads these
 * records and deletes the orphaned objects. Producing them is this module's
 * job; sweeping them is not.
 */
export async function listAbandonedPublicationObjects({
  limit = 100,
}: { limit?: number } = {}) {
  try {
    const rows = await requireDb()
      .select({
        versionId: game_versions.id,
        chatId: game_versions.chat_id,
        objectKeys: game_versions.abandoned_object_keys,
        failureReason: game_versions.failure_reason,
        failedAt: game_versions.created_at,
      })
      .from(game_versions)
      .where(
        and(
          eq(game_versions.status, "failed"),
          isNotNull(game_versions.abandoned_object_keys),
        ),
      )
      .orderBy(desc(game_versions.created_at))
      .limit(limit);

    return rows.map((row) => ({
      ...row,
      objectKeys: (row.objectKeys as string[] | null) ?? [],
    }));
  } catch (error) {
    console.error("Failed to list abandoned publication objects");
    throw error;
  }
}

/**
 * The playable game for a chat.
 *
 * Filtered to `ready` only: an attempt that is still uploading, or one that
 * failed, must never be served as the chat's game.
 */
export async function getLatestGameVersion({
  chatId,
  clerkUserId,
}: {
  chatId: string;
  clerkUserId: string;
}) {
  try {
    const [version] = await requireDb()
      .select({
        id: game_versions.id,
        title: game_versions.title,
        status: game_versions.status,
        demoUrl: game_versions.demo_url,
        sourceSnapshotId: game_versions.source_snapshot_id,
        sourceManifestKey: game_versions.source_manifest_key,
        sourceManifestUrl: game_versions.source_manifest_url,
        createdAt: game_versions.created_at,
      })
      .from(game_versions)
      .innerJoin(
        chats,
        and(
          eq(game_versions.chat_id, chats.id),
          eq(chats.clerk_user_id, clerkUserId),
        ),
      )
      .where(
        and(
          eq(game_versions.chat_id, chatId),
          eq(game_versions.status, PLAYABLE_PUBLICATION_STATUS),
        ),
      )
      .orderBy(desc(game_versions.created_at))
      .limit(1);

    return version;
  } catch (error) {
    console.error("Failed to get latest game version from database");
    throw error;
  }
}
