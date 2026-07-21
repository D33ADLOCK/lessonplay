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
 * 4. **The sweep is the backstop, and it is deliberately timid.**
 *    Reconciliation retries journalled failures, consumes the publication
 *    workflow's abandoned-attempt records (the keys a failed publish wrote and
 *    walked away from), and deletes attributable objects whose chat no longer
 *    exists — while leaving every object of a live chat untouched. Orphanhood
 *    is *inferred*, so every inference is fenced: a key is only attributed to a
 *    chat when it carries a chat-id-shaped segment (an allowlist, not a
 *    denylist), the bucket is listed before liveness is read so the answer is
 *    never older than the key it judges, no object younger than
 *    `minimumObjectAgeMs` is ever deleted, an empty live-chat set aborts the
 *    sweep instead of condemning the bucket, and one pass can never exceed
 *    `maxSweepDeletionsPerPass` deletions.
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
 * A chat id is a `uuid` (`chats.id`). Attribution is an **allowlist on that
 * shape**, never "any first segment that is not a reserved word": the bucket may
 * be shared with unrelated objects, or with another environment, and a denylist
 * would hand all of them to the sweep. `marketing/landing.html` is simply not a
 * chat's object, and nothing about it can make it one.
 */
const CHAT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Top-level key segments that are owned by a named class. Redundant now that
 * attribution requires a uuid — no reserved segment can look like one — but kept
 * as a cheap second barrier if the id shape ever widens.
 */
const RESERVED_TOP_LEVEL_SEGMENTS = new Set(['attachments', 'learn-loop-sources'])

const GAME_HTML_KEY = /^([^/]+)\/[^/]+\.html$/
const SOURCE_SNAPSHOT_KEY = /^learn-loop-sources\/([^/]+)\//
const ATTACHMENT_KEY = /^attachments\/[^/]+\/[^/]+\//

function asChatId(candidate: string | undefined | null) {
  if (!candidate || RESERVED_TOP_LEVEL_SEGMENTS.has(candidate)) {
    return null
  }

  return CHAT_ID_PATTERN.test(candidate) ? candidate : null
}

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
  /** The key shape that may be attributed to a chat at all. */
  chatIdPattern: RegExp
  /** How long a newly written object is immune from the orphan sweep. */
  minimumObjectAgeMs: number
  /** The most inferred orphans one sweep may delete. */
  maxSweepDeletionsPerPass: number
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
        chatIdFromKey: (objectKey: string) => asChatId(GAME_HTML_KEY.exec(objectKey)?.[1]),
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
        chatIdFromKey: (objectKey: string) =>
          asChatId(SOURCE_SNAPSHOT_KEY.exec(objectKey)?.[1]),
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

  chatIdPattern: CHAT_ID_PATTERN,

  /**
   * The orphan sweep's grace period. Listing the bucket takes minutes, so
   * "this key has no live chat" is always a slightly stale claim: an object
   * written after the walk passed its prefix, by a chat created after the walk
   * began, would look exactly like an orphan. Refusing to delete anything
   * recently written closes that window — a live publish is protected by its
   * own freshness, and a genuine orphan is still swept by the next pass.
   */
  minimumObjectAgeMs: 6 * 60 * 60 * 1000,

  /**
   * Blast radius. Orphanhood is *inferred*, so a bad inference — a bug, a
   * half-migrated database, a bucket shared with another environment — is a
   * mass deletion. One pass can never exceed this, and hitting it is reported
   * so an operator sees the anomaly instead of a silently emptied bucket.
   */
  maxSweepDeletionsPerPass: 500,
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

/** A key the abandoned-attempt sweep refused to touch, and why. */
export type SkippedAbandonedObject = {
  versionId: string
  objectKey: string
  reason: string
}

export type ReconciliationOutcome = {
  /** Journalled failures that this pass retried. */
  retried: StorageCleanupOutcome
  /** Everything this pass removed, retries included. */
  deleted: string[]
  failed: StorageCleanupFailure[]
  /** Abandoned publication attempts whose records were consumed and cleared. */
  sweptAbandonedVersionIds: string[]
  /** Recorded abandoned keys that failed the ownership check. */
  skippedAbandonedObjectKeys: SkippedAbandonedObject[]
  scannedKeys: number
  /** Whether the database reported any chat at all. False aborts the sweep. */
  liveChatsPresent: boolean
  /** True when the orphan sweep declined to run at all. */
  sweepAborted: boolean
  sweepAbortReason: string | null
  /** Objects left alone only because they were younger than the grace period. */
  skippedYoungObjects: number
  /** True when the pass stopped at the policy ceiling with orphans remaining. */
  deletionCapReached: boolean
}

/** One listed object, with the age the sweep's grace period is judged on. */
export type ListedStorageObject = {
  objectKey: string
  /** Epoch milliseconds, or null when the store did not report it. */
  lastModifiedMs: number | null
}

/** The object store, reduced to what cleanup needs. */
export type ReconcilerStorage = {
  /**
   * Every object under `prefix`, with its last-modified time. The age is not
   * cosmetic: it is what lets the sweep refuse to delete an object written
   * during its own bucket walk.
   */
  listObjects(prefix: string): Promise<ListedStorageObject[]>
  /** Must be idempotent: deleting an absent key is a success. */
  deleteKey(objectKey: string): Promise<void>
}

/** The database, reduced to what cleanup needs. */
export type StorageReconcilerCatalog = {
  /** Attachment object keys for a chat. Must be read before the row cascades. */
  listChatAttachmentKeys(chatId: string): Promise<string[]>
  /**
   * Whether any chat exists at all. `false` reads as "the database is empty or
   * unreachable", never as "the whole bucket is garbage".
   */
  hasLiveChats(): Promise<boolean>
  /**
   * Which of `chatIds` still exist. Anything else is an orphan. The membership
   * test is pushed into the database and scoped to the chats a sweep actually
   * found objects for, so a growing `chats` table is never materialised in
   * application memory.
   */
  filterLiveChatIds(chatIds: string[]): Promise<string[]>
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
  /**
   * Every key the journal tracks, regardless of attempt count and with no
   * page limit. The sweep needs the *complete* set to exclude: a truncated one
   * silently re-enqueues objects that already gave up retrying.
   */
  listAllPendingKeys(): Promise<string[]>
  /** The object is gone; forget the task. */
  settle(objectKey: string): Promise<void>
  /**
   * The object would not delete; increment its attempt count and return the
   * new total, so what is reported is the object's real history rather than a
   * guess made by the caller.
   */
  recordFailure(objectKey: string, reason: string): Promise<number>
}

export type StorageReconcilerDeps = {
  storage: ReconcilerStorage
  catalog: StorageReconcilerCatalog
  journal: StorageCleanupJournal
  /** Clock seam, so object-age decisions are testable. */
  now?: () => number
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
  now = () => Date.now(),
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

      const attempts = await journal.recordFailure(object.objectKey, reason)
      failed.push({
        objectKey: object.objectKey,
        objectClass: object.objectClass,
        reason,
        attempts,
      })
    }

    return { chatId, deleted, failed }
  }

  async function enumerateChatObjects(chatId: string): Promise<ChatStorageInventory> {
    const objects: StorageObjectRef[] = []

    for (const prefixed of CHAT_PREFIX_CLASSES) {
      const listed = await storage.listObjects(prefixed.chatPrefix(chatId))
      for (const object of listed) {
        objects.push({ objectKey: object.objectKey, objectClass: prefixed.objectClass })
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
      const attempts = await journal.recordFailure(task.objectKey, reason)
      failed.push({
        objectKey: task.objectKey,
        objectClass: task.objectClass,
        reason,
        attempts,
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
        // Drain *exactly what was enqueued*, by key. Asking the journal for
        // "the first N tasks of this chat" spends the budget on whatever
        // happens to be oldest, so a chat with pre-existing queued failures
        // would never see its just-deleted objects removed by this run. The
        // keys are already in hand; there is nothing to look up.
        run: () => removeBatch(inventory.chatId, enqueued, { alreadyEnqueued: true }),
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
      // up retrying is not resurrected by the sweep. This set must be
      // *complete*: a page-limited read would leave exhausted tasks outside it
      // and the sweep would re-enqueue exactly the objects that gave up.
      const journalledKeys = new Set(await journal.listAllPendingKeys())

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
      const skippedAbandonedObjectKeys: SkippedAbandonedObject[] = []

      for (const record of abandonedRecords) {
        const owned: StorageObjectRef[] = []

        for (const objectKey of record.objectKeys) {
          // The column is written by the publication workflow, but nothing
          // structural stops a future writer from putting someone else's key
          // there. Without this check the column is an arbitrary-delete
          // primitive; with it, a record can only ever delete its own chat's
          // objects.
          const classified = classifyObjectKey(objectKey)

          if (!classified || classified.chatId !== record.chatId) {
            skippedAbandonedObjectKeys.push({
              versionId: record.versionId,
              objectKey,
              reason: `key does not belong to chat ${record.chatId}`,
            })
            continue
          }

          if (journalledKeys.has(objectKey)) {
            continue
          }

          owned.push({ objectKey, objectClass: 'abandoned-publication' as const })
        }

        const outcome = await removeBatch(record.chatId, owned, { alreadyEnqueued: false })

        deleted.push(...outcome.deleted)
        failed.push(...outcome.failed)

        await catalog.clearAbandonedPublicationObjects(record.versionId)
        sweptAbandonedVersionIds.push(record.versionId)
      }

      // 3. Sweep objects whose chat no longer exists. Only classes whose key
      //    encodes the chat id take part; an unattributable key is left alone.
      //
      //    Order matters for safety. The bucket is listed FIRST and the live
      //    chat set is read AFTER, so the liveness answer is never older than
      //    the key it judges. Reading liveness first loses the race the other
      //    way: a chat created after that snapshot, whose objects the walk
      //    reaches afterwards, looks orphaned and gets deleted out from under a
      //    live user. With this order the same race merely misses a genuine
      //    orphan, which the next pass picks up.
      const scanned = new Set<string>()
      const candidates: Array<StorageObjectRef & { chatId: string; ageKnownMs: number | null }> =
        []

      for (const sweepable of SWEEPABLE_CLASSES) {
        const listed = await storage.listObjects(sweepable.listPrefix)

        for (const object of listed) {
          if (scanned.has(object.objectKey)) {
            continue
          }

          const chatId = sweepable.chatIdFromKey(object.objectKey)
          if (!chatId) {
            continue
          }

          scanned.add(object.objectKey)

          // Already owned by the journal; the retry path handles it.
          if (journalledKeys.has(object.objectKey)) {
            continue
          }

          candidates.push({
            objectKey: object.objectKey,
            objectClass: sweepable.objectClass,
            chatId,
            ageKnownMs: object.lastModifiedMs,
          })
        }
      }

      // Liveness is asked only about the chats this walk actually found objects
      // for, so the question stays proportional to the bucket rather than to
      // the `chats` table.
      const candidateChatIds = [...new Set(candidates.map((candidate) => candidate.chatId))]
      const liveChatsPresent = await catalog.hasLiveChats()

      // Zero live chats is overwhelmingly more likely to be a misconfigured
      // `POSTGRES_URL`, a replica mid-migration, or a pooler fault than it is
      // to mean "every object in the bucket is garbage". Refuse to infer
      // anything from it. Stages 1 and 2 above are unaffected: their work is
      // explicitly recorded, not inferred, so an install whose last chat was
      // just deleted still finishes that deletion.
      const sweepAbortReason = liveChatsPresent
        ? null
        : 'no live chats reported; refusing to treat the whole bucket as orphaned'

      const liveChatIds = sweepAbortReason
        ? new Set<string>()
        : new Set(await catalog.filterLiveChatIds(candidateChatIds))

      let skippedYoungObjects = 0
      let deletionCapReached = false

      if (!sweepAbortReason) {
        const cutoff = now() - STORAGE_RETENTION_POLICY.minimumObjectAgeMs
        const orphans: StorageObjectRef[] = []

        for (const candidate of candidates) {
          if (liveChatIds.has(candidate.chatId)) {
            continue
          }

          // Unknown age counts as young: the sweep only ever deletes what it
          // can positively show is old.
          if (candidate.ageKnownMs === null || candidate.ageKnownMs > cutoff) {
            skippedYoungObjects += 1
            continue
          }

          orphans.push({
            objectKey: candidate.objectKey,
            objectClass: candidate.objectClass,
          })
        }

        const cap = STORAGE_RETENTION_POLICY.maxSweepDeletionsPerPass
        deletionCapReached = orphans.length > cap

        for (const orphan of orphans.slice(0, cap)) {
          const outcome = await removeBatch(
            classifyObjectKey(orphan.objectKey)?.chatId ?? null,
            [orphan],
            { alreadyEnqueued: false },
          )
          deleted.push(...outcome.deleted)
          failed.push(...outcome.failed)
        }
      }

      return {
        retried,
        deleted,
        failed,
        sweptAbandonedVersionIds,
        skippedAbandonedObjectKeys,
        scannedKeys: scanned.size,
        liveChatsPresent,
        sweepAborted: sweepAbortReason !== null,
        sweepAbortReason,
        skippedYoungObjects,
        deletionCapReached,
      }
    },
  }
}
