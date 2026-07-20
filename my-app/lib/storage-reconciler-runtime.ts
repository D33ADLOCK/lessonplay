/**
 * Wires the pure {@link createStorageReconciler} to the real object store and
 * the real database, and provides the one background-execution seam the app
 * uses to run a chat's cleanup off the request path.
 *
 * Background mechanism: Next.js `after()`. The delete endpoint enqueues the
 * cleanup durably (one bounded insert) and returns; the object deletions run
 * after the response has been flushed. No queue, no cron service, no new
 * infrastructure.
 *
 * Its failure mode is deliberate and bounded: if the instance is torn down
 * before the `after()` callback finishes, the outstanding objects are still
 * recorded in `storage_cleanup_tasks`, so the next
 * {@link runStorageReconciliation} pass deletes them. The background run is an
 * optimization for latency, never the only chance the objects get.
 */

import 'server-only'

import { after } from 'next/server'

import {
  createDatabaseStorageCleanupJournal,
  createDatabaseStorageReconcilerCatalog,
} from '@/lib/db/storage-cleanup'
import { deleteObject, listObjectKeys } from '@/lib/storage'
import {
  createStorageReconciler,
  type ChatStorageInventory,
  type ReconcilerStorage,
  type StorageReconciler,
} from '@/lib/storage-reconciler'

const objectStorage: ReconcilerStorage = {
  listKeys: (prefix) => listObjectKeys(prefix),
  deleteKey: (objectKey) => deleteObject(objectKey),
}

let reconciler: StorageReconciler | null = null

export function getStorageReconciler(): StorageReconciler {
  if (!reconciler) {
    reconciler = createStorageReconciler({
      storage: objectStorage,
      catalog: createDatabaseStorageReconcilerCatalog(),
      journal: createDatabaseStorageCleanupJournal(),
    })
  }

  return reconciler
}

/**
 * Enumerate a chat's storage objects *before* its rows cascade away. An
 * attachment key is only knowable from its row, so this must run while the chat
 * still exists.
 */
export async function enumerateChatStorage(
  chatId: string,
): Promise<ChatStorageInventory> {
  return getStorageReconciler().enumerateChatObjects(chatId)
}

/**
 * Durably enqueue the cleanup, then hand the removals to `after()`. Returns as
 * soon as the enqueue commits, so the delete endpoint's latency is one insert
 * rather than one storage round trip per object.
 */
export async function scheduleChatStorageCleanup(
  inventory: ChatStorageInventory,
): Promise<{ scheduledObjectKeys: string[] }> {
  const scheduled = await getStorageReconciler().scheduleChatCleanup(inventory)

  after(async () => {
    try {
      const outcome = await scheduled.run()

      if (outcome.failed.length > 0) {
        console.error(
          `Storage cleanup for chat ${inventory.chatId} left ${outcome.failed.length} ` +
            'object(s) behind; they remain queued for reconciliation',
        )
      }
    } catch (error) {
      // The tasks are already durable, so a crashed background run costs a
      // delay, not the objects.
      console.error(
        `Background storage cleanup for chat ${inventory.chatId} failed; ` +
          'the queued tasks will be retried by reconciliation',
        error,
      )
    }
  })

  return { scheduledObjectKeys: scheduled.objects.map((object) => object.objectKey) }
}

/**
 * The sweep: retry journalled failures, consume the publication workflow's
 * abandoned-attempt records, and delete objects whose chat no longer exists.
 */
export async function runStorageReconciliation(options?: { limit?: number }) {
  return getStorageReconciler().reconcile(options)
}
