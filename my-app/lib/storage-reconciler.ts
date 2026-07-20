/**
 * StorageReconciler — "delete the chat" has to mean delete the *objects* too,
 * and object storage is the part that can fail halfway.
 *
 * Deleting a chat cascades its database rows away in one statement. The bytes
 * it wrote do not go anywhere: the published game HTML, every archived source
 * snapshot and its manifest, and the user's uploaded attachments all outlive
 * the row that pointed at them. Left alone they accumulate as orphans, and any
 * promise that a deleted chat is gone is simply not true of storage.
 *
 * This module owns that problem end to end. It is the **single definition of
 * the retention policy** ({@link STORAGE_RETENTION_POLICY}): which classes of
 * object exist, how each one is found for a given chat, which ones can be
 * attributed to a chat from the key alone (and therefore swept), and what — if
 * anything — is deliberately kept. Nothing else in the codebase decides what
 * gets deleted.
 *
 * Four rules make cleanup safe to run, re-run, and run late:
 *
 * 1. **Enumerate first, delete second.** {@link StorageReconciler.enumerateChatObjects}
 *    produces the complete, classified list of a chat's objects *before*
 *    anything is removed. Deletion and reconciliation both act on that list, so
 *    "what will be deleted" is answerable without deleting anything. It also has
 *    to be answered before the database cascade runs: an attachment key is not
 *    derivable from the chat id, it is only knowable from the row.
 * 2. **Idempotent removal.** Removing an object that is already gone is a
 *    no-op, never an error, so a retried or repeated deletion converges instead
 *    of failing.
 * 3. **Per-object failures are recorded, not fatal.** One key that will not
 *    delete does not abort the rest of the cleanup. It lands in a
 *    {@link StorageCleanupJournal} with an attempt count, and a later
 *    {@link StorageReconciler.reconcile} pass retries it until the policy's
 *    attempt budget is spent.
 * 4. **The sweep is the backstop.** Reconciliation retries journalled
 *    failures, consumes the publication workflow's abandoned-attempt records
 *    (the keys a failed publish wrote and walked away from), and deletes
 *    prefix-attributable objects whose chat no longer exists — while leaving
 *    every object of a live chat untouched.
 *
 * The module is storage- and database-agnostic: it owns the rules, a
 * {@link ReconcilerStorage} owns the bytes, a {@link StorageReconcilerCatalog}
 * owns the rows, and a {@link StorageCleanupJournal} owns the retry state. That
 * keeps it pure and directly testable against fakes, and identical against R2
 * and Postgres.
 */

/** Every class of object the policy knows about. */
export type StorageObjectClass =
  | 'game-html'
  | 'source-snapshot'
  | 'attachment'
  | 'abandoned-publication'

type ChatEnumerationRule =
  | {
      /** The class lives under a key prefix derived from the chat id. */
      kind: 'prefix'
      chatPrefix: (chatId: string) => string
    }
  | {
      /** The key cannot be derived from the chat id; the database knows it. */
      kind: 'catalog'
    }

type StorageClassPolicy = {
  description: string
  /** How this class is found for one specific chat. */
  enumerate: ChatEnumerationRule
  /**
   * Whether an orphan sweep may attribute a bare key to a chat. Only classes
   * whose key *encodes* the chat id can be swept; anything else would be a
   * guess, and a wrong guess deletes a live user's data.
   */
  sweep:
    | { enabled: false }
    | {
        enabled: true
        /** Prefix to list when sweeping this class. */
        listPrefix: string
        /** The chat a key belongs to, or null when the key is not of this class. */
        chatIdFromKey: (objectKey: string) => string | null
      }
}

/**
 * Top-level key segments that are owned by a named class. A game HTML key is
 * `<chatId>/<id>.html`, so without this list any first segment would look like
 * a chat id.
 */
const RESERVED_TOP_LEVEL_SEGMENTS = new Set(['attachments', 'learn-loop-sources'])

const GAME_HTML_KEY = /^([^/]+)\/[^/]+\.html$/
const SOURCE_SNAPSHOT_KEY = /^learn-loop-sources\/([^/]+)\//
const ATTACHMENT_KEY = /^attachments\/[^/]+\/[^/]+\//

/**
 * The one place the retention policy lives.
 *
 * Adding a storage class, changing where a class is written, or introducing a
 * compliance retention window is an edit to this object and nothing else.
 */
export type StorageRetentionPolicy = {
  classes: Record<StorageObjectClass, StorageClassPolicy>
  retainedKeyPatterns: RegExp[]
  maxDeleteAttempts: number
}

export const STORAGE_RETENTION_POLICY: StorageRetentionPolicy = {
  classes: {
    'game-html': {
      description:
        'The published, playable game HTML written by the publication workflow at `<chatId>/<id>.html`.',
      enumerate: { kind: 'prefix', chatPrefix: (chatId: string) => `${chatId}/` },
      sweep: {
        enabled: true,
        listPrefix: '',
        chatIdFromKey: (objectKey: string) => {
          const match = GAME_HTML_KEY.exec(objectKey)
          const chatId = match?.[1]
          if (!chatId || RESERVED_TOP_LEVEL_SEGMENTS.has(chatId)) {
            return null
          }
          return chatId
        },
      },
    },
    'source-snapshot': {
      description:
        'Archived Learn Loop source files and their manifest at `learn-loop-sources/<chatId>/<snapshotId>/...`.',
      enumerate: {
        kind: 'prefix',
        chatPrefix: (chatId: string) => `learn-loop-sources/${chatId}/`,
      },
      sweep: {
        enabled: true,
        listPrefix: 'learn-loop-sources/',
        chatIdFromKey: (objectKey: string) => SOURCE_SNAPSHOT_KEY.exec(objectKey)?.[1] ?? null,
      },
    },
    attachment: {
      description:
        'User-uploaded files at `attachments/<clerkUserId>/<attachmentId>/<name>`. The key is keyed by uploader, not by chat, so only the `attachments` row links one to a chat — it must be enumerated before the row cascades away, and it is never swept by prefix.',
      enumerate: { kind: 'catalog' },
      sweep: { enabled: false },
    },
    'abandoned-publication': {
      description:
        'Keys a failed publication attempt wrote and abandoned, recorded on `game_versions.abandoned_object_keys` by the publication workflow. Swept from those records, not from the key shape.',
      enumerate: { kind: 'catalog' },
      sweep: { enabled: false },
    },
  },

  /**
   * Keys that must survive deletion. Empty today: nothing is retained. A
   * legal-hold or compliance retention window is expressed here, and this is
   * the only seam that decides it.
   */
  retainedKeyPatterns: [],

  /**
   * How many times one object may fail to delete before the reconciler stops
   * retrying it. The record stays in the journal for inspection.
   */
  maxDeleteAttempts: 5,
}

/** Is this object deliberately kept despite its chat being deleted? */
export function isRetainedObjectKey(objectKey: string) {
  return STORAGE_RETENTION_POLICY.retainedKeyPatterns.some((pattern) =>
    pattern.test(objectKey),
  )
}

/** One object, and the class the policy filed it under. */
export type StorageObjectRef = {
  objectKey: string
  objectClass: StorageObjectClass
}

/** The complete, known set of one chat's storage objects. */
export type ChatStorageInventory = {
  chatId: string
  objects: StorageObjectRef[]
}

export type StorageCleanupFailure = {
  objectKey: string
  objectClass: StorageObjectClass
  reason: string
  /** Attempts made so far, including the one that just failed. */
  attempts: number
}

export type StorageCleanupOutcome = {
  chatId: string | null
  deleted: string[]
  failed: StorageCleanupFailure[]
}

export type ScheduledStorageCleanup = {
  chatId: string
  /** Exactly what was enqueued, so the caller can log or assert on it. */
  objects: StorageObjectRef[]
  /** Drain the enqueued work. Safe to call late, twice, or not at all. */
  run(): Promise<StorageCleanupOutcome>
}

export type ReconciliationOutcome = {
  /** Journalled failures that this pass retried. */
  retried: StorageCleanupOutcome
  /** Everything this pass removed, retries included. */
  deleted: string[]
  failed: StorageCleanupFailure[]
  /** Abandoned publication attempts whose records were consumed and cleared. */
  sweptAbandonedVersionIds: string[]
  scannedKeys: number
  liveChatCount: number
}

/** The object store, reduced to what cleanup needs. */
export type ReconcilerStorage = {
  listKeys(prefix: string): Promise<string[]>
  /** Must be idempotent: deleting an absent key is a success. */
  deleteKey(objectKey: string): Promise<void>
}

/** The database, reduced to what cleanup needs. */
export type StorageReconcilerCatalog = {
  /** Attachment object keys for a chat. Must be read before the row cascades. */
  listChatAttachmentKeys(chatId: string): Promise<string[]>
  /** Every chat that still exists. Anything else is an orphan. */
  listLiveChatIds(): Promise<string[]>
  listAbandonedPublicationObjects(options: { limit: number }): Promise<
    Array<{ versionId: string; chatId: string; objectKeys: string[] }>
  >
  clearAbandonedPublicationObjects(versionId: string): Promise<void>
  /** Drop any lingering draft/revision state for a chat. Idempotent. */
  clearChatDraftState(chatId: string): Promise<void>
}

export type StorageCleanupTask = {
  chatId: string | null
  objectKey: string
  objectClass: StorageObjectClass
  attempts: number
  lastError: string | null
}

/**
 * Durable retry state. Work is enqueued before it is attempted, so a process
 * that dies mid-cleanup leaves a record the next sweep picks up.
 */
export type StorageCleanupJournal = {
  enqueue(
    entries: Array<{
      chatId: string | null
      objectKey: string
      objectClass: StorageObjectClass
    }>,
  ): Promise<void>
  listPending(options: {
    limit: number
    maxAttempts: number
    chatId?: string
  }): Promise<StorageCleanupTask[]>
  /** The object is gone; forget the task. */
  settle(objectKey: string): Promise<void>
  /** The object would not delete; increment its attempt count. */
  recordFailure(objectKey: string, reason: string): Promise<void>
}

export type StorageReconcilerDeps = {
  storage: ReconcilerStorage
  catalog: StorageReconcilerCatalog
  journal: StorageCleanupJournal
}

export type StorageReconciler = {
  /** The complete, classified list of a chat's objects. Reads nothing else. */
  enumerateChatObjects(chatId: string): Promise<ChatStorageInventory>
  /**
   * Durably enqueue an enumerated inventory and hand back a runner. The enqueue
   * is one bounded write; the removals happen when `run()` is called, which the
   * caller is free to do outside the request.
   */
  scheduleChatCleanup(inventory: ChatStorageInventory): Promise<ScheduledStorageCleanup>
  /** Enumerate and remove a chat's objects now. Idempotent. */
  deleteChatObjects(chatId: string): Promise<StorageCleanupOutcome>
  /** Retry journalled failures, consume abandoned attempts, sweep orphans. */
  reconcile(options?: { limit?: number }): Promise<ReconciliationOutcome>
  /** Which class (and chat) a bare key belongs to, or null if unattributable. */
  classifyObjectKey(objectKey: string): {
    objectClass: StorageObjectClass
    chatId: string | null
  } | null
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * The policy flattened into the two lists the reconciler actually walks: the
 * classes it can find from a chat id, and the classes an orphan sweep may
 * attribute from a bare key.
 */
const CHAT_PREFIX_CLASSES: Array<{
  objectClass: StorageObjectClass
  chatPrefix: (chatId: string) => string
}> = []

const SWEEPABLE_CLASSES: Array<{
  objectClass: StorageObjectClass
  listPrefix: string
  chatIdFromKey: (objectKey: string) => string | null
}> = []

for (const [objectClass, policy] of Object.entries(
  STORAGE_RETENTION_POLICY.classes,
) as Array<[StorageObjectClass, StorageClassPolicy]>) {
  if (policy.enumerate.kind === 'prefix') {
    CHAT_PREFIX_CLASSES.push({ objectClass, chatPrefix: policy.enumerate.chatPrefix })
  }

  if (policy.sweep.enabled) {
    SWEEPABLE_CLASSES.push({
      objectClass,
      listPrefix: policy.sweep.listPrefix,
      chatIdFromKey: policy.sweep.chatIdFromKey,
    })
  }
}

export function classifyObjectKey(objectKey: string): {
  objectClass: StorageObjectClass
  chatId: string | null
} | null {
  for (const sweepable of SWEEPABLE_CLASSES) {
    const chatId = sweepable.chatIdFromKey(objectKey)
    if (chatId) {
      return { objectClass: sweepable.objectClass, chatId }
    }
  }

  if (ATTACHMENT_KEY.test(objectKey)) {
    return { objectClass: 'attachment', chatId: null }
  }

  return null
}

export function createStorageReconciler({
  storage,
  catalog,
  journal,
}: StorageReconcilerDeps): StorageReconciler {
  /**
   * Delete one object. Success and "was already gone" are the same outcome;
   * only a storage error that leaves the object behind is a failure.
   */
  async function removeObject(object: StorageObjectRef) {
    if (isRetainedObjectKey(object.objectKey)) {
      return { removed: false, retained: true as const, reason: null }
    }

    try {
      await storage.deleteKey(object.objectKey)
      return { removed: true, retained: false as const, reason: null }
    } catch (error) {
      return { removed: false, retained: false as const, reason: errorMessage(error) }
    }
  }

  /**
   * Remove a batch, recording each failure instead of aborting. `enqueued`
   * says whether the batch is already in the journal; when it is not, a failure
   * is enqueued so it is still retryable.
   */
  async function removeBatch(
    chatId: string | null,
    objects: StorageObjectRef[],
    { alreadyEnqueued }: { alreadyEnqueued: boolean },
  ): Promise<StorageCleanupOutcome> {
    const deleted: string[] = []
    const failed: StorageCleanupFailure[] = []

    for (const object of objects) {
      const result = await removeObject(object)

      if (result.removed) {
        deleted.push(object.objectKey)
        if (alreadyEnqueued) {
          await journal.settle(object.objectKey)
        }
        continue
      }

      if (result.retained) {
        continue
      }

      const reason = result.reason ?? 'unknown storage error'

      if (!alreadyEnqueued) {
        await journal.enqueue([
          { chatId, objectKey: object.objectKey, objectClass: object.objectClass },
        ])
      }

      await journal.recordFailure(object.objectKey, reason)
      failed.push({
        objectKey: object.objectKey,
        objectClass: object.objectClass,
        reason,
        attempts: 1,
      })
    }

    return { chatId, deleted, failed }
  }

  async function enumerateChatObjects(chatId: string): Promise<ChatStorageInventory> {
    const objects: StorageObjectRef[] = []

    for (const prefixed of CHAT_PREFIX_CLASSES) {
      const keys = await storage.listKeys(prefixed.chatPrefix(chatId))
      for (const objectKey of keys) {
        objects.push({ objectKey, objectClass: prefixed.objectClass })
      }
    }

    // Attachment keys are keyed by uploader, so only the database can say which
    // of them belonged to this chat.
    for (const objectKey of await catalog.listChatAttachmentKeys(chatId)) {
      objects.push({ objectKey, objectClass: 'attachment' })
    }

    const seen = new Set<string>()
    return {
      chatId,
      objects: objects.filter((object) => {
        if (seen.has(object.objectKey)) {
          return false
        }
        seen.add(object.objectKey)
        return true
      }),
    }
  }

  /** Drain journalled work, optionally scoped to one chat. */
  async function drainJournal({
    limit,
    chatId,
  }: {
    limit: number
    chatId?: string
  }): Promise<StorageCleanupOutcome> {
    const tasks = await journal.listPending({
      limit,
      maxAttempts: STORAGE_RETENTION_POLICY.maxDeleteAttempts,
      chatId,
    })

    const deleted: string[] = []
    const failed: StorageCleanupFailure[] = []

    for (const task of tasks) {
      const result = await removeObject({
        objectKey: task.objectKey,
        objectClass: task.objectClass,
      })

      if (result.removed || result.retained) {
        await journal.settle(task.objectKey)
        if (result.removed) {
          deleted.push(task.objectKey)
        }
        continue
      }

      const reason = result.reason ?? 'unknown storage error'
      await journal.recordFailure(task.objectKey, reason)
      failed.push({
        objectKey: task.objectKey,
        objectClass: task.objectClass,
        reason,
        attempts: task.attempts + 1,
      })
    }

    return { chatId: chatId ?? null, deleted, failed }
  }

  return {
    enumerateChatObjects,

    classifyObjectKey,

    async scheduleChatCleanup(inventory) {
      await catalog.clearChatDraftState(inventory.chatId)

      const enqueued = inventory.objects.filter(
        (object) => !isRetainedObjectKey(object.objectKey),
      )

      if (enqueued.length > 0) {
        await journal.enqueue(
          enqueued.map((object) => ({
            chatId: inventory.chatId,
            objectKey: object.objectKey,
            objectClass: object.objectClass,
          })),
        )
      }

      return {
        chatId: inventory.chatId,
        objects: enqueued,
        run: () =>
          drainJournal({
            chatId: inventory.chatId,
            limit: Math.max(enqueued.length, 1),
          }),
      }
    },

    async deleteChatObjects(chatId) {
      const inventory = await enumerateChatObjects(chatId)
      await catalog.clearChatDraftState(chatId)
      return removeBatch(chatId, inventory.objects, { alreadyEnqueued: false })
    },

    async reconcile({ limit = 200 } = {}) {
      const deleted: string[] = []
      const failed: StorageCleanupFailure[] = []

      // Everything the journal already tracks, including tasks that have spent
      // their attempt budget. The later stages skip these keys so one object is
      // never attempted twice in a single pass, and so an object that has given
      // up retrying is not resurrected by the sweep.
      const journalledKeys = new Set(
        (
          await journal.listPending({
            limit,
            maxAttempts: Number.POSITIVE_INFINITY,
          })
        ).map((task) => task.objectKey),
      )

      // 1. Retry what a previous pass could not delete.
      const retried = await drainJournal({ limit })
      deleted.push(...retried.deleted)
      failed.push(...retried.failed)

      // 2. Consume the publication workflow's abandoned-attempt records. The
      //    record is cleared either way: any key that still would not delete
      //    moves into the journal, so ownership of the retry is in exactly one
      //    place rather than tracked twice.
      const abandonedRecords = await catalog.listAbandonedPublicationObjects({ limit })
      const sweptAbandonedVersionIds: string[] = []

      for (const record of abandonedRecords) {
        const outcome = await removeBatch(
          record.chatId,
          record.objectKeys
            .filter((objectKey) => !journalledKeys.has(objectKey))
            .map((objectKey) => ({
              objectKey,
              objectClass: 'abandoned-publication' as const,
            })),
          { alreadyEnqueued: false },
        )

        deleted.push(...outcome.deleted)
        failed.push(...outcome.failed)

        await catalog.clearAbandonedPublicationObjects(record.versionId)
        sweptAbandonedVersionIds.push(record.versionId)
      }

      // 3. Sweep objects whose chat no longer exists. Only classes whose key
      //    encodes the chat id take part; an unattributable key is left alone.
      const liveChatIds = new Set(await catalog.listLiveChatIds())
      const scanned = new Set<string>()
      const orphans: StorageObjectRef[] = []

      for (const sweepable of SWEEPABLE_CLASSES) {
        const keys = await storage.listKeys(sweepable.listPrefix)

        for (const objectKey of keys) {
          if (scanned.has(objectKey)) {
            continue
          }

          const chatId = sweepable.chatIdFromKey(objectKey)
          if (!chatId) {
            continue
          }

          scanned.add(objectKey)

          // Already owned by the journal; the retry path handles it.
          if (journalledKeys.has(objectKey)) {
            continue
          }

          if (liveChatIds.has(chatId)) {
            continue
          }

          orphans.push({ objectKey, objectClass: sweepable.objectClass })
        }
      }

      for (const orphan of orphans) {
        const outcome = await removeBatch(
          classifyObjectKey(orphan.objectKey)?.chatId ?? null,
          [orphan],
          { alreadyEnqueued: false },
        )
        deleted.push(...outcome.deleted)
        failed.push(...outcome.failed)
      }

      return {
        retried,
        deleted,
        failed,
        sweptAbandonedVersionIds,
        scannedKeys: scanned.size,
        liveChatCount: liveChatIds.size,
      }
    },
  }
}
