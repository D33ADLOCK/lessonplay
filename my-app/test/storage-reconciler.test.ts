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

/**
 * A fake object store: a flat key -> body map, exactly like the real bucket
 * looks from the reconciler's point of view. Deletion is idempotent by
 * construction, and a per-key fault can be injected to simulate a transient
 * storage error.
 */
function createFakeStorage(initialKeys: string[] = []) {
  const keys = new Set(initialKeys)
  const faults = new Map<string, number>()
  const deleteCalls: string[] = []

  const storage: ReconcilerStorage = {
    async listKeys(prefix: string) {
      return [...keys].filter((key) => key.startsWith(prefix)).sort()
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
    failNextDeletes(key: string, times: number) {
      faults.set(key, times)
    },
  }
}

function createFakeCatalog({
  liveChatIds = [] as string[],
  attachmentKeysByChat = {} as Record<string, string[]>,
  abandoned = [] as Array<{ versionId: string; chatId: string; objectKeys: string[] }>,
} = {}) {
  const clearedDraftChatIds: string[] = []
  const clearedAbandonedVersionIds: string[] = []
  const abandonedRecords = [...abandoned]

  const catalog: StorageReconcilerCatalog = {
    async listChatAttachmentKeys(chatId) {
      return attachmentKeysByChat[chatId] ?? []
    },
    async listLiveChatIds() {
      return [...liveChatIds]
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

  return { catalog, clearedDraftChatIds, clearedAbandonedVersionIds, abandonedRecords }
}

function createFakeJournal() {
  const tasks = new Map<string, StorageCleanupTask>()

  const journal: StorageCleanupJournal = {
    async enqueue(entries) {
      for (const entry of entries) {
        const existing = tasks.get(entry.objectKey)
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
        .filter((task) => task.attempts < maxAttempts)
        .filter((task) => (chatId ? task.chatId === chatId : true))
        .slice(0, limit)
        .map((task) => ({ ...task }))
    },
    async settle(objectKey) {
      tasks.delete(objectKey)
    },
    async recordFailure(objectKey, reason) {
      const task = tasks.get(objectKey)
      if (task) {
        tasks.set(objectKey, { ...task, attempts: task.attempts + 1, lastError: reason })
      }
    },
  }

  return { journal, tasks }
}

const CHAT_ID = 'chat-1'
const LIVE_CHAT_ID = 'chat-live'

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

    const reconciler = createStorageReconciler({ storage, catalog, journal })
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

    const reconciler = createStorageReconciler({ storage: fake.storage, catalog, journal })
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
    const { journal } = createFakeJournal()

    const reconciler = createStorageReconciler({ storage: fake.storage, catalog, journal })

    const first = await reconciler.deleteChatObjects(CHAT_ID)
    expect(first.deleted.length).toBeGreaterThan(0)
    expect(first.failed).toEqual([])

    const second = await reconciler.deleteChatObjects(CHAT_ID)
    expect(second.failed).toEqual([])
    // The attachment key is still reported by the catalog, and deleting an
    // object that is already gone must be a no-op, never an error.
    expect(second.deleted).toEqual(['attachments/user-1/att-1/brief.pdf'])
    expect(fake.keys.size).toBe(0)
  })

  it('records a per-object removal failure and keeps deleting the rest', async () => {
    const fake = createFakeStorage(seedKeysForChat(CHAT_ID))
    const doomedKey = `learn-loop-sources/${CHAT_ID}/snap-1/manifest.json`
    fake.failNextDeletes(doomedKey, 1)

    const { catalog } = createFakeCatalog()
    const { journal, tasks } = createFakeJournal()

    const reconciler = createStorageReconciler({ storage: fake.storage, catalog, journal })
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
})

describe('StorageReconciler.scheduleChatCleanup', () => {
  it('durably enqueues the enumerated objects and defers the removals to the returned runner', async () => {
    const fake = createFakeStorage(seedKeysForChat(CHAT_ID))
    const { catalog } = createFakeCatalog({
      attachmentKeysByChat: { [CHAT_ID]: [] },
    })
    const { journal, tasks } = createFakeJournal()

    const reconciler = createStorageReconciler({ storage: fake.storage, catalog, journal })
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
})

describe('StorageReconciler.reconcile', () => {
  it('removes objects with no live chat and leaves objects of a live chat untouched', async () => {
    const orphanKeys = seedKeysForChat('chat-orphan')
    const liveKeys = seedKeysForChat(LIVE_CHAT_ID)
    const fake = createFakeStorage([
      ...orphanKeys,
      ...liveKeys,
      'attachments/user-1/att-1/brief.pdf',
      'some-unrecognized-object.txt',
    ])
    const { catalog } = createFakeCatalog({ liveChatIds: [LIVE_CHAT_ID] })
    const { journal } = createFakeJournal()

    const reconciler = createStorageReconciler({ storage: fake.storage, catalog, journal })
    const outcome = await reconciler.reconcile()

    expect(outcome.deleted.sort()).toEqual(orphanKeys.sort())
    expect(outcome.failed).toEqual([])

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

    const reconciler = createStorageReconciler({ storage: fake.storage, catalog, journal })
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

  it('hands a failed abandoned-attempt key to the retry journal instead of losing it', async () => {
    const doomedKey = `${LIVE_CHAT_ID}/half-written.html`
    const fake = createFakeStorage([doomedKey])
    fake.failNextDeletes(doomedKey, 1)

    const { catalog, clearedAbandonedVersionIds } = createFakeCatalog({
      liveChatIds: [LIVE_CHAT_ID],
      abandoned: [{ versionId: 'version-1', chatId: LIVE_CHAT_ID, objectKeys: [doomedKey] }],
    })
    const { journal, tasks } = createFakeJournal()

    const reconciler = createStorageReconciler({ storage: fake.storage, catalog, journal })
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

    const { catalog } = createFakeCatalog()
    const { journal, tasks } = createFakeJournal()
    const reconciler = createStorageReconciler({ storage: fake.storage, catalog, journal })

    await reconciler.deleteChatObjects(CHAT_ID)

    for (let index = 0; index < STORAGE_RETENTION_POLICY.maxDeleteAttempts + 2; index += 1) {
      await reconciler.reconcile()
    }

    const task = tasks.get(doomedKey)
    expect(task?.attempts).toBe(STORAGE_RETENTION_POLICY.maxDeleteAttempts)
    expect(task?.lastError).toMatch(/transient storage error/)
  })
})

describe('storage object classification', () => {
  it('classifies known keys and refuses to guess at unknown ones', async () => {
    const fake = createFakeStorage([])
    const { catalog } = createFakeCatalog()
    const { journal } = createFakeJournal()
    const reconciler = createStorageReconciler({ storage: fake.storage, catalog, journal })

    const cases: Array<[string, StorageObjectClass | null, string | null]> = [
      ['chat-7/xyz.html', 'game-html', 'chat-7'],
      ['learn-loop-sources/chat-7/snap/manifest.json', 'source-snapshot', 'chat-7'],
      ['attachments/user-1/att-1/brief.pdf', 'attachment', null],
      ['random.txt', null, null],
    ]

    for (const [key, objectClass, chatId] of cases) {
      const classified = reconciler.classifyObjectKey(key)
      expect(classified?.objectClass ?? null).toBe(objectClass)
      expect(classified?.chatId ?? null).toBe(chatId)
    }
  })
})
