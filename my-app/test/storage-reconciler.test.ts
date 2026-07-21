import { describe, expect, it } from 'vitest'

import {
  STORAGE_RETENTION_POLICY,
  createStorageReconciler,
  type ReconcilerStorage,
  type StorageCleanupJournal,
  type StorageCleanupTask,
  type StorageObjectClass,
  type StorageReconcilerCatalog,
} from '@/lib/storage-reconciler'

/** A fixed "now" so object-age assertions never depend on wall-clock timing. */
const NOW = 1_770_000_000_000

/** Old enough that the sweep's grace period never protects it. */
const ANCIENT = NOW - STORAGE_RETENTION_POLICY.minimumObjectAgeMs - 60_000

/**
 * A fake object store: a key -> last-modified map, exactly like the real bucket
 * looks from the reconciler's point of view. Deletion is idempotent by
 * construction, and a per-key fault can be injected to simulate a transient
 * storage error.
 */
function createFakeStorage(initialKeys: string[] = []) {
  const keys = new Map<string, number | null>(initialKeys.map((key) => [key, ANCIENT]))
  const faults = new Map<string, number>()
  const deleteCalls: string[] = []
  const listCalls: string[] = []
  let onList: (() => void) | null = null

  const storage: ReconcilerStorage = {
    async listObjects(prefix: string) {
      listCalls.push(prefix)
      onList?.()

      return [...keys.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([objectKey, lastModifiedMs]) => ({ objectKey, lastModifiedMs }))
    },
    async deleteKey(key: string) {
      deleteCalls.push(key)

      const remainingFaults = faults.get(key) ?? 0
      if (remainingFaults > 0) {
        faults.set(key, remainingFaults - 1)
        throw new Error(`transient storage error for ${key}`)
      }

      // Idempotent: deleting a key that is not there is not an error.
      keys.delete(key)
    },
  }

  return {
    storage,
    keys,
    deleteCalls,
    listCalls,
    failNextDeletes(key: string, times: number) {
      faults.set(key, times)
    },
    /** Pretend an object was written `ms` ago. */
    setAge(key: string, lastModifiedMs: number | null) {
      keys.set(key, lastModifiedMs)
    },
    duringList(hook: () => void) {
      onList = hook
    },
  }
}

function createFakeCatalog({
  liveChatIds = [] as string[],
  attachmentKeysByChat = {} as Record<string, string[]>,
  abandoned = [] as Array<{ versionId: string; chatId: string; objectKeys: string[] }>,
  onReadLiveChats,
}: {
  liveChatIds?: string[]
  attachmentKeysByChat?: Record<string, string[]>
  abandoned?: Array<{ versionId: string; chatId: string; objectKeys: string[] }>
  onReadLiveChats?: () => void
} = {}) {
  const clearedDraftChatIds: string[] = []
  const clearedAbandonedVersionIds: string[] = []
  const abandonedRecords = [...abandoned]
  const live = [...liveChatIds]

  const catalog: StorageReconcilerCatalog = {
    async listChatAttachmentKeys(chatId) {
      return attachmentKeysByChat[chatId] ?? []
    },
    async hasLiveChats() {
      return live.length > 0
    },
    async filterLiveChatIds(chatIds) {
      onReadLiveChats?.()
      return chatIds.filter((chatId) => live.includes(chatId))
    },
    async listAbandonedPublicationObjects() {
      return abandonedRecords.map((record) => ({ ...record }))
    },
    async clearAbandonedPublicationObjects(versionId) {
      clearedAbandonedVersionIds.push(versionId)
      const index = abandonedRecords.findIndex((record) => record.versionId === versionId)
      if (index >= 0) {
        abandonedRecords.splice(index, 1)
      }
    },
    async clearChatDraftState(chatId) {
      clearedDraftChatIds.push(chatId)
    },
  }

  return {
    catalog,
    live,
    clearedDraftChatIds,
    clearedAbandonedVersionIds,
    abandonedRecords,
  }
}

function createFakeJournal() {
  const tasks = new Map<string, StorageCleanupTask>()
  let insertionOrder = 0
  const order = new Map<string, number>()

  const journal: StorageCleanupJournal = {
    async enqueue(entries) {
      for (const entry of entries) {
        const existing = tasks.get(entry.objectKey)
        if (!order.has(entry.objectKey)) {
          order.set(entry.objectKey, (insertionOrder += 1))
        }
        tasks.set(entry.objectKey, {
          chatId: entry.chatId,
          objectKey: entry.objectKey,
          objectClass: entry.objectClass,
          attempts: existing?.attempts ?? 0,
          lastError: existing?.lastError ?? null,
        })
      }
    },
    async listPending({ limit, maxAttempts, chatId }) {
      return [...tasks.values()]
        .sort((a, b) => (order.get(a.objectKey) ?? 0) - (order.get(b.objectKey) ?? 0))
        .filter((task) => task.attempts < maxAttempts)
        .filter((task) => (chatId ? task.chatId === chatId : true))
        .slice(0, limit)
        .map((task) => ({ ...task }))
    },
    async listAllPendingKeys() {
      return [...tasks.keys()]
    },
    async settle(objectKey) {
      tasks.delete(objectKey)
    },
    async recordFailure(objectKey, reason) {
      const task = tasks.get(objectKey)
      if (!task) {
        return 0
      }
      const attempts = task.attempts + 1
      tasks.set(objectKey, { ...task, attempts, lastError: reason })
      return attempts
    },
  }

  return { journal, tasks }
}

// Chat ids are `uuid` in the schema; the sweep only attributes a key to a chat
// when the key's first segment has that shape.
const CHAT_ID = '11111111-1111-4111-8111-111111111111'
const LIVE_CHAT_ID = '22222222-2222-4222-8222-222222222222'
const ORPHAN_CHAT_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_CHAT_ID = '44444444-4444-4444-8444-444444444444'

function makeReconciler(deps: {
  storage: ReconcilerStorage
  catalog: StorageReconcilerCatalog
  journal: StorageCleanupJournal
}) {
  return createStorageReconciler({ ...deps, now: () => NOW })
}

function seedKeysForChat(chatId: string) {
  return [
    `${chatId}/abc123.html`,
    `${chatId}/def456.html`,
    `learn-loop-sources/${chatId}/snap-1/index.html`,
    `learn-loop-sources/${chatId}/snap-1/src/main.tsx`,
    `learn-loop-sources/${chatId}/snap-1/manifest.json`,
  ]
}

describe('STORAGE_RETENTION_POLICY', () => {
  it('is the single place that names every storage class and what is retained', () => {
    expect(Object.keys(STORAGE_RETENTION_POLICY.classes).sort()).toEqual([
      'abandoned-publication',
      'attachment',
      'game-html',
      'source-snapshot',
    ])

    // Nothing is retained today; a compliance window would be added here and
    // nowhere else.
    expect(STORAGE_RETENTION_POLICY.retainedKeyPatterns).toEqual([])
    expect(STORAGE_RETENTION_POLICY.maxDeleteAttempts).toBeGreaterThan(1)
  })

  it('carries the sweep safety limits, so they are auditable with the rest of the policy', () => {
    // A newly written object is never swept, which is what closes the window
    // between listing the bucket and reading the live chat set.
    expect(STORAGE_RETENTION_POLICY.minimumObjectAgeMs).toBeGreaterThan(0)
    // One pass can only ever remove a bounded number of inferred orphans.
    expect(STORAGE_RETENTION_POLICY.maxSweepDeletionsPerPass).toBeGreaterThan(0)
    // Chat ids are uuids; the sweep matches that shape rather than "anything
    // that is not a reserved segment".
    expect(STORAGE_RETENTION_POLICY.chatIdPattern.test(CHAT_ID)).toBe(true)
    expect(STORAGE_RETENTION_POLICY.chatIdPattern.test('marketing')).toBe(false)
  })
})

describe('StorageReconciler.enumerateChatObjects', () => {
  it('produces the complete, classified list of a chat objects across every class', async () => {
    const { storage } = createFakeStorage([
      ...seedKeysForChat(CHAT_ID),
      ...seedKeysForChat(LIVE_CHAT_ID),
      'attachments/user-1/att-1/brief.pdf',
    ])
    const { catalog } = createFakeCatalog({
      liveChatIds: [CHAT_ID, LIVE_CHAT_ID],
      attachmentKeysByChat: { [CHAT_ID]: ['attachments/user-1/att-1/brief.pdf'] },
    })
    const { journal } = createFakeJournal()

    const reconciler = makeReconciler({ storage, catalog, journal })
    const inventory = await reconciler.enumerateChatObjects(CHAT_ID)

    expect(inventory.chatId).toBe(CHAT_ID)

    const byClass = inventory.objects.reduce<Record<string, string[]>>((acc, object) => {
      acc[object.objectClass] = [...(acc[object.objectClass] ?? []), object.objectKey].sort()
      return acc
    }, {})

    expect(byClass['game-html']).toEqual([`${CHAT_ID}/abc123.html`, `${CHAT_ID}/def456.html`])
    expect(byClass['source-snapshot']).toEqual([
      `learn-loop-sources/${CHAT_ID}/snap-1/index.html`,
      `learn-loop-sources/${CHAT_ID}/snap-1/manifest.json`,
      `learn-loop-sources/${CHAT_ID}/snap-1/src/main.tsx`,
    ])
    expect(byClass['attachment']).toEqual(['attachments/user-1/att-1/brief.pdf'])

    // Another chat's objects are never part of this chat's inventory.
    expect(inventory.objects.some((object) => object.objectKey.includes(LIVE_CHAT_ID))).toBe(false)
  })
})

describe('StorageReconciler.deleteChatObjects', () => {
  it('removes every storage class for the chat and clears its draft state', async () => {
    const fake = createFakeStorage([
      ...seedKeysForChat(CHAT_ID),
      ...seedKeysForChat(LIVE_CHAT_ID),
      'attachments/user-1/att-1/brief.pdf',
      'attachments/user-1/att-9/other-chat.pdf',
    ])
    const { catalog, clearedDraftChatIds } = createFakeCatalog({
      liveChatIds: [LIVE_CHAT_ID],
      attachmentKeysByChat: { [CHAT_ID]: ['attachments/user-1/att-1/brief.pdf'] },
    })
    const { journal } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.deleteChatObjects(CHAT_ID)

    expect(outcome.failed).toEqual([])
    expect(outcome.deleted.sort()).toEqual(
      [...seedKeysForChat(CHAT_ID), 'attachments/user-1/att-1/brief.pdf'].sort(),
    )
    expect(clearedDraftChatIds).toEqual([CHAT_ID])

    // Every one of this chat's objects is gone...
    for (const key of seedKeysForChat(CHAT_ID)) {
      expect(fake.keys.has(key)).toBe(false)
    }
    expect(fake.keys.has('attachments/user-1/att-1/brief.pdf')).toBe(false)

    // ...and nothing belonging to another chat was touched.
    for (const key of seedKeysForChat(LIVE_CHAT_ID)) {
      expect(fake.keys.has(key)).toBe(true)
    }
    expect(fake.keys.has('attachments/user-1/att-9/other-chat.pdf')).toBe(true)
  })

  it('is idempotent: a second deletion of the same chat is a safe no-op', async () => {
    const fake = createFakeStorage(seedKeysForChat(CHAT_ID))
    const { catalog } = createFakeCatalog({
      attachmentKeysByChat: { [CHAT_ID]: ['attachments/user-1/att-1/brief.pdf'] },
    })
    const { journal, tasks } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })

    const first = await reconciler.deleteChatObjects(CHAT_ID)
    expect(first.deleted.length).toBeGreaterThan(0)
    expect(first.failed).toEqual([])
    expect(fake.deleteCalls.sort()).toEqual(
      [...seedKeysForChat(CHAT_ID), 'attachments/user-1/att-1/brief.pdf'].sort(),
    )

    fake.deleteCalls.length = 0
    const second = await reconciler.deleteChatObjects(CHAT_ID)
    expect(second.failed).toEqual([])

    // The idempotency has to live in the reconciler, not in the store's
    // tolerance of absent keys: the second pass re-enumerates, finds the
    // prefixed objects gone, and issues *no* delete for them at all. Only the
    // catalog-sourced attachment key — which the database still reports — is
    // re-attempted, and that attempt is a no-op rather than an error.
    expect(fake.deleteCalls).toEqual(['attachments/user-1/att-1/brief.pdf'])
    expect(second.deleted).toEqual(['attachments/user-1/att-1/brief.pdf'])
    expect(fake.keys.size).toBe(0)
    // A converged cleanup leaves no retry residue behind.
    expect(tasks.size).toBe(0)
  })

  it('records a per-object removal failure and keeps deleting the rest', async () => {
    const fake = createFakeStorage(seedKeysForChat(CHAT_ID))
    const doomedKey = `learn-loop-sources/${CHAT_ID}/snap-1/manifest.json`
    fake.failNextDeletes(doomedKey, 1)

    const { catalog } = createFakeCatalog({ liveChatIds: [LIVE_CHAT_ID] })
    const { journal, tasks } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.deleteChatObjects(CHAT_ID)

    // The whole cleanup was not aborted.
    expect(outcome.deleted).toHaveLength(seedKeysForChat(CHAT_ID).length - 1)
    expect(outcome.failed).toHaveLength(1)
    expect(outcome.failed[0].objectKey).toBe(doomedKey)
    expect(outcome.failed[0].reason).toMatch(/transient storage error/)

    // The failure is recorded for retry, not swallowed.
    const recorded = tasks.get(doomedKey)
    expect(recorded).toBeDefined()
    expect(recorded?.attempts).toBe(1)
    expect(recorded?.chatId).toBe(CHAT_ID)
    expect(fake.keys.has(doomedKey)).toBe(true)

    // A later reconciliation pass retries it and succeeds.
    const swept = await reconciler.reconcile()
    expect(swept.retried.deleted).toEqual([doomedKey])
    expect(fake.keys.has(doomedKey)).toBe(false)
    expect(tasks.has(doomedKey)).toBe(false)
  })

  it('reports the objects real attempt count, not a hardcoded first attempt', async () => {
    const doomedKey = `${CHAT_ID}/abc123.html`
    const fake = createFakeStorage([doomedKey])
    fake.failNextDeletes(doomedKey, 5)

    const { catalog } = createFakeCatalog({ liveChatIds: [LIVE_CHAT_ID] })
    const { journal, tasks } = createFakeJournal()
    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })

    const first = await reconciler.deleteChatObjects(CHAT_ID)
    expect(first.failed[0].attempts).toBe(1)

    const second = await reconciler.deleteChatObjects(CHAT_ID)
    expect(second.failed[0].attempts).toBe(2)

    const third = await reconciler.deleteChatObjects(CHAT_ID)
    expect(third.failed[0].attempts).toBe(3)
    expect(tasks.get(doomedKey)?.attempts).toBe(3)
  })
})

describe('StorageReconciler.scheduleChatCleanup', () => {
  it('durably enqueues the enumerated objects and defers the removals to the returned runner', async () => {
    const fake = createFakeStorage(seedKeysForChat(CHAT_ID))
    const { catalog } = createFakeCatalog({
      attachmentKeysByChat: { [CHAT_ID]: [] },
    })
    const { journal, tasks } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const inventory = await reconciler.enumerateChatObjects(CHAT_ID)
    const scheduled = await reconciler.scheduleChatCleanup(inventory)

    // Scheduling is durable but does no storage work yet, so the request that
    // triggered it is not blocked by the cleanup.
    expect(tasks.size).toBe(seedKeysForChat(CHAT_ID).length)
    expect(fake.deleteCalls).toEqual([])
    expect(fake.keys.size).toBe(seedKeysForChat(CHAT_ID).length)

    const outcome = await scheduled.run()

    expect(outcome.failed).toEqual([])
    expect(outcome.deleted.sort()).toEqual(seedKeysForChat(CHAT_ID).sort())
    expect(fake.keys.size).toBe(0)
    expect(tasks.size).toBe(0)
  })

  it('drains exactly the objects it enqueued, even when older tasks for the same chat are already queued', async () => {
    const olderKeys = [
      `${CHAT_ID}/older-1.html`,
      `${CHAT_ID}/older-2.html`,
      `${CHAT_ID}/older-3.html`,
    ]
    const fake = createFakeStorage([...olderKeys, ...seedKeysForChat(CHAT_ID)])
    const { catalog } = createFakeCatalog({ attachmentKeysByChat: { [CHAT_ID]: [] } })
    const { journal } = createFakeJournal()

    // Pre-existing, older tasks for the same chat. A run() budgeted by the
    // number of newly enqueued objects would spend it entirely on these.
    await journal.enqueue(
      olderKeys.map((objectKey) => ({
        chatId: CHAT_ID,
        objectKey,
        objectClass: 'game-html' as const,
      })),
    )

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const inventory = await reconciler.enumerateChatObjects(CHAT_ID)
    // Enumeration also sees the older keys; scope the scheduled work to the
    // freshly identified ones to reproduce the budgeting bug exactly.
    const fresh = {
      chatId: CHAT_ID,
      objects: inventory.objects.filter((object) => !olderKeys.includes(object.objectKey)),
    }

    const scheduled = await reconciler.scheduleChatCleanup(fresh)
    const outcome = await scheduled.run()

    expect(outcome.failed).toEqual([])
    expect(outcome.deleted.sort()).toEqual(seedKeysForChat(CHAT_ID).sort())
    for (const key of seedKeysForChat(CHAT_ID)) {
      expect(fake.keys.has(key)).toBe(false)
    }
  })
})

describe('StorageReconciler.reconcile', () => {
  it('removes objects with no live chat and leaves objects of a live chat untouched', async () => {
    const orphanKeys = seedKeysForChat(ORPHAN_CHAT_ID)
    const liveKeys = seedKeysForChat(LIVE_CHAT_ID)
    const fake = createFakeStorage([
      ...orphanKeys,
      ...liveKeys,
      'attachments/user-1/att-1/brief.pdf',
      'some-unrecognized-object.txt',
    ])
    const { catalog } = createFakeCatalog({ liveChatIds: [LIVE_CHAT_ID] })
    const { journal } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile()

    expect(outcome.deleted.sort()).toEqual(orphanKeys.sort())
    expect(outcome.failed).toEqual([])
    expect(outcome.sweepAborted).toBe(false)

    for (const key of orphanKeys) {
      expect(fake.keys.has(key)).toBe(false)
    }
    for (const key of liveKeys) {
      expect(fake.keys.has(key)).toBe(true)
    }

    // Objects the policy cannot attribute to a chat are never swept blindly.
    expect(fake.keys.has('attachments/user-1/att-1/brief.pdf')).toBe(true)
    expect(fake.keys.has('some-unrecognized-object.txt')).toBe(true)
  })

  it('lists bucket keys before reading the live chat set, so a chat that goes live mid-sweep is not swept', async () => {
    const raceKeys = seedKeysForChat(OTHER_CHAT_ID)
    const fake = createFakeStorage([...raceKeys, ...seedKeysForChat(LIVE_CHAT_ID)])
    const callLog: string[] = []

    // The chat is created while the bucket walk is in flight — the exact race
    // the old snapshot-then-list ordering lost.
    const { catalog, live } = createFakeCatalog({
      liveChatIds: [LIVE_CHAT_ID],
      onReadLiveChats: () => callLog.push('liveChats'),
    })
    fake.duringList(() => {
      callLog.push('list')
      if (!live.includes(OTHER_CHAT_ID)) {
        live.push(OTHER_CHAT_ID)
      }
    })

    const { journal } = createFakeJournal()
    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile()

    // Ordering is the load-bearing property: every bucket listing happens
    // before the live-chat read.
    expect(callLog.filter((entry) => entry === 'liveChats')).toHaveLength(1)
    expect(callLog[callLog.length - 1]).toBe('liveChats')

    expect(outcome.deleted).toEqual([])
    for (const key of raceKeys) {
      expect(fake.keys.has(key)).toBe(true)
    }
  })

  it('never deletes an object younger than the policy grace period', async () => {
    const freshKey = `${ORPHAN_CHAT_ID}/just-published.html`
    const staleKey = `${ORPHAN_CHAT_ID}/long-dead.html`
    const unknownAgeKey = `${ORPHAN_CHAT_ID}/unknown-age.html`
    const fake = createFakeStorage([freshKey, staleKey, unknownAgeKey])
    fake.setAge(freshKey, NOW - 1_000)
    // An age the store would not report is treated as young, never as old.
    fake.setAge(unknownAgeKey, null)

    const { catalog } = createFakeCatalog({ liveChatIds: [LIVE_CHAT_ID] })
    const { journal, tasks } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile()

    expect(outcome.deleted).toEqual([staleKey])
    expect(outcome.skippedYoungObjects).toBe(2)
    expect(fake.keys.has(freshKey)).toBe(true)
    expect(fake.keys.has(unknownAgeKey)).toBe(true)
    // A skipped young object is not queued for deletion either.
    expect(tasks.size).toBe(0)
  })

  it('aborts the orphan sweep when no chat is live, instead of treating the whole bucket as orphaned', async () => {
    const orphanKeys = seedKeysForChat(ORPHAN_CHAT_ID)
    const journalledKey = `${OTHER_CHAT_ID}/already-queued.html`
    const fake = createFakeStorage([...orphanKeys, journalledKey])

    // An empty live set means a broken database connection far more often than
    // it means "every object is garbage".
    const { catalog } = createFakeCatalog({ liveChatIds: [] })
    const { journal, tasks } = createFakeJournal()
    await journal.enqueue([
      { chatId: OTHER_CHAT_ID, objectKey: journalledKey, objectClass: 'game-html' },
    ])

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile()

    expect(outcome.sweepAborted).toBe(true)
    expect(outcome.sweepAbortReason).toMatch(/no live chats/i)
    expect(outcome.liveChatsPresent).toBe(false)

    // Nothing was inferred to be an orphan...
    for (const key of orphanKeys) {
      expect(fake.keys.has(key)).toBe(true)
    }
    expect(outcome.deleted).toEqual([journalledKey])

    // ...but explicitly recorded work still drains, so an install whose last
    // chat was just deleted can still finish that deletion.
    expect(fake.keys.has(journalledKey)).toBe(false)
    expect(tasks.size).toBe(0)
  })

  it('caps how many orphans one pass may delete and reports hitting the cap', async () => {
    const cap = STORAGE_RETENTION_POLICY.maxSweepDeletionsPerPass
    const orphanKeys = Array.from(
      { length: cap + 3 },
      (_, index) => `${ORPHAN_CHAT_ID}/orphan-${String(index).padStart(5, '0')}.html`,
    )
    const fake = createFakeStorage(orphanKeys)
    const { catalog } = createFakeCatalog({ liveChatIds: [LIVE_CHAT_ID] })
    const { journal } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile({ limit: cap + 100 })

    expect(outcome.deleted).toHaveLength(cap)
    expect(outcome.deletionCapReached).toBe(true)
    expect(fake.keys.size).toBe(3)

    // The remainder is not lost, just deferred to the next pass.
    const second = await reconciler.reconcile({ limit: cap + 100 })
    expect(second.deleted).toHaveLength(3)
    expect(second.deletionCapReached).toBe(false)
    expect(fake.keys.size).toBe(0)
  })

  it('consumes the publication workflow abandoned-attempt records and clears them once swept', async () => {
    const abandonedKeys = [
      `${LIVE_CHAT_ID}/half-written.html`,
      `learn-loop-sources/${LIVE_CHAT_ID}/snap-dead/index.html`,
    ]
    const fake = createFakeStorage([...abandonedKeys, ...seedKeysForChat(LIVE_CHAT_ID)])
    const { catalog, clearedAbandonedVersionIds } = createFakeCatalog({
      liveChatIds: [LIVE_CHAT_ID],
      abandoned: [
        { versionId: 'version-1', chatId: LIVE_CHAT_ID, objectKeys: abandonedKeys },
      ],
    })
    const { journal } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile()

    expect(outcome.sweptAbandonedVersionIds).toEqual(['version-1'])
    expect(clearedAbandonedVersionIds).toEqual(['version-1'])

    for (const key of abandonedKeys) {
      expect(fake.keys.has(key)).toBe(false)
    }
    // The live chat's real objects survive the same pass.
    for (const key of seedKeysForChat(LIVE_CHAT_ID)) {
      expect(fake.keys.has(key)).toBe(true)
    }

    // A second sweep has nothing left to consume.
    const second = await reconciler.reconcile()
    expect(second.sweptAbandonedVersionIds).toEqual([])
  })

  it('refuses to delete an abandoned-attempt key that does not belong to the recorded chat', async () => {
    const ownKey = `${LIVE_CHAT_ID}/half-written.html`
    const foreignKey = `${OTHER_CHAT_ID}/someone-elses-game.html`
    const unattributableKey = 'attachments/user-9/att-9/private.pdf'
    const fake = createFakeStorage([ownKey, foreignKey, unattributableKey])

    const { catalog, clearedAbandonedVersionIds } = createFakeCatalog({
      liveChatIds: [LIVE_CHAT_ID, OTHER_CHAT_ID],
      abandoned: [
        {
          versionId: 'version-1',
          chatId: LIVE_CHAT_ID,
          objectKeys: [ownKey, foreignKey, unattributableKey],
        },
      ],
    })
    const { journal } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile()

    // Only the key whose own shape says it belongs to the recorded chat is
    // deleted; the column is not an arbitrary-delete primitive.
    expect(outcome.deleted).toEqual([ownKey])
    expect(fake.keys.has(foreignKey)).toBe(true)
    expect(fake.keys.has(unattributableKey)).toBe(true)

    expect(outcome.skippedAbandonedObjectKeys.map((entry) => entry.objectKey).sort()).toEqual(
      [foreignKey, unattributableKey].sort(),
    )
    for (const entry of outcome.skippedAbandonedObjectKeys) {
      expect(entry.versionId).toBe('version-1')
      expect(entry.reason).toMatch(/does not belong/i)
    }

    expect(clearedAbandonedVersionIds).toEqual(['version-1'])
  })

  it('hands a failed abandoned-attempt key to the retry journal instead of losing it', async () => {
    const doomedKey = `${LIVE_CHAT_ID}/half-written.html`
    const fake = createFakeStorage([doomedKey])
    fake.failNextDeletes(doomedKey, 1)

    const { catalog, clearedAbandonedVersionIds } = createFakeCatalog({
      liveChatIds: [LIVE_CHAT_ID],
      abandoned: [{ versionId: 'version-1', chatId: LIVE_CHAT_ID, objectKeys: [doomedKey] }],
    })
    const { journal, tasks } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const first = await reconciler.reconcile()

    expect(first.failed).toHaveLength(1)
    expect(first.failed[0].objectKey).toBe(doomedKey)
    expect(clearedAbandonedVersionIds).toEqual(['version-1'])
    expect(tasks.get(doomedKey)?.attempts).toBe(1)
    expect(fake.keys.has(doomedKey)).toBe(true)

    const second = await reconciler.reconcile()
    expect(second.retried.deleted).toEqual([doomedKey])
    expect(fake.keys.has(doomedKey)).toBe(false)
  })

  it('stops retrying an object once it has exhausted the policy attempt budget', async () => {
    const doomedKey = `${CHAT_ID}/abc123.html`
    const fake = createFakeStorage([doomedKey])
    fake.failNextDeletes(doomedKey, STORAGE_RETENTION_POLICY.maxDeleteAttempts + 5)

    const { catalog } = createFakeCatalog({ liveChatIds: [LIVE_CHAT_ID] })
    const { journal, tasks } = createFakeJournal()
    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })

    await reconciler.deleteChatObjects(CHAT_ID)

    for (let index = 0; index < STORAGE_RETENTION_POLICY.maxDeleteAttempts + 2; index += 1) {
      await reconciler.reconcile()
    }

    const task = tasks.get(doomedKey)
    expect(task?.attempts).toBe(STORAGE_RETENTION_POLICY.maxDeleteAttempts)
    expect(task?.lastError).toMatch(/transient storage error/)
  })

  it('excludes every journalled key from the sweep, not just the first page of them', async () => {
    const exhaustedKey = `${ORPHAN_CHAT_ID}/exhausted.html`
    const filler = Array.from(
      { length: 6 },
      (_, index) => `${OTHER_CHAT_ID}/filler-${index}.html`,
    )
    const fake = createFakeStorage([exhaustedKey, ...filler])

    const { catalog } = createFakeCatalog({ liveChatIds: [LIVE_CHAT_ID, OTHER_CHAT_ID] })
    const { journal, tasks } = createFakeJournal()

    // The filler tasks are enqueued first, so a `limit`-bounded read of the
    // journal never reaches the exhausted task that follows them.
    await journal.enqueue(
      filler.map((objectKey) => ({
        chatId: OTHER_CHAT_ID,
        objectKey,
        objectClass: 'game-html' as const,
      })),
    )
    await journal.enqueue([
      { chatId: ORPHAN_CHAT_ID, objectKey: exhaustedKey, objectClass: 'game-html' },
    ])
    tasks.set(exhaustedKey, {
      ...tasks.get(exhaustedKey)!,
      attempts: STORAGE_RETENTION_POLICY.maxDeleteAttempts,
      lastError: 'permanently stuck',
    })

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile({ limit: 2 })

    // The object has spent its budget: the sweep must not resurrect it just
    // because the exclusion set was truncated.
    expect(outcome.deleted).not.toContain(exhaustedKey)
    expect(fake.keys.has(exhaustedKey)).toBe(true)
    expect(tasks.get(exhaustedKey)?.attempts).toBe(STORAGE_RETENTION_POLICY.maxDeleteAttempts)
    expect(tasks.get(exhaustedKey)?.lastError).toBe('permanently stuck')
  })
})

describe('storage object classification', () => {
  it('classifies known keys and refuses to guess at unknown ones', async () => {
    const fake = createFakeStorage([])
    const { catalog } = createFakeCatalog()
    const { journal } = createFakeJournal()
    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })

    const cases: Array<[string, StorageObjectClass | null, string | null]> = [
      [`${CHAT_ID}/xyz.html`, 'game-html', CHAT_ID],
      [`learn-loop-sources/${CHAT_ID}/snap/manifest.json`, 'source-snapshot', CHAT_ID],
      ['attachments/user-1/att-1/brief.pdf', 'attachment', null],
      ['random.txt', null, null],
    ]

    for (const [key, objectClass, chatId] of cases) {
      const classified = reconciler.classifyObjectKey(key)
      expect(classified?.objectClass ?? null).toBe(objectClass)
      expect(classified?.chatId ?? null).toBe(chatId)
    }
  })

  it('only attributes a key to a chat when the key carries a chat-id-shaped segment', async () => {
    const fake = createFakeStorage([])
    const { catalog } = createFakeCatalog()
    const { journal } = createFakeJournal()
    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })

    // The bucket may be shared with unrelated content. An allowlist on the
    // chat-id shape is what keeps that content out of the sweep.
    for (const key of [
      'marketing/landing.html',
      'foo/bar.html',
      'docs/index.html',
      'chat-7/xyz.html',
      'learn-loop-sources/not-a-uuid/snap/manifest.json',
      `${CHAT_ID}x/xyz.html`,
    ]) {
      expect(reconciler.classifyObjectKey(key)).toBeNull()
    }
  })

  it('leaves an unrelated two-segment .html object in a shared bucket alone', async () => {
    const bystander = 'marketing/landing.html'
    const orphanKey = `${ORPHAN_CHAT_ID}/dead.html`
    const fake = createFakeStorage([bystander, orphanKey])
    const { catalog } = createFakeCatalog({ liveChatIds: [LIVE_CHAT_ID] })
    const { journal } = createFakeJournal()

    const reconciler = makeReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile()

    expect(outcome.deleted).toEqual([orphanKey])
    expect(fake.keys.has(bystander)).toBe(true)
  })
})
