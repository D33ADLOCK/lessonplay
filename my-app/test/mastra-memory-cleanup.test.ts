import { beforeEach, describe, expect, it, vi } from 'vitest'

const afterCallbacks: Array<() => Promise<unknown> | unknown> = []
const deleteThread = vi.fn()
const settleMastraMemoryCleanup = vi.fn()
const recordMastraMemoryCleanupFailure = vi.fn()

vi.mock('next/server', () => ({
  after: (callback: () => Promise<unknown> | unknown) => afterCallbacks.push(callback),
}))

vi.mock('@/lib/mastra/memory', () => ({
  getLessonPlayMemory: () => ({ memory: { deleteThread } }),
}))

vi.mock('@/lib/db/storage-cleanup', () => ({
  createDatabaseStorageCleanupJournal: vi.fn(),
  createDatabaseStorageReconcilerCatalog: vi.fn(),
  listMastraMemoryCleanupTasks: vi.fn().mockResolvedValue([]),
  settleMastraMemoryCleanup: (...args: unknown[]) => settleMastraMemoryCleanup(...args),
  recordMastraMemoryCleanupFailure: (...args: unknown[]) =>
    recordMastraMemoryCleanupFailure(...args),
}))

vi.mock('@/lib/storage', () => ({ deleteObject: vi.fn(), listObjects: vi.fn() }))

import { scheduleMastraMemoryCleanup } from '@/lib/storage-reconciler-runtime'

describe('Mastra memory cleanup tombstones', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    afterCallbacks.length = 0
    deleteThread.mockResolvedValue(undefined)
    settleMastraMemoryCleanup.mockResolvedValue(undefined)
    recordMastraMemoryCleanupFailure.mockResolvedValue(undefined)
  })

  it('deletes the thread and settles its durable tombstone', async () => {
    scheduleMastraMemoryCleanup('chat-1')
    await afterCallbacks[0]()

    expect(deleteThread).toHaveBeenCalledWith('chat-1')
    expect(settleMastraMemoryCleanup).toHaveBeenCalledWith('chat-1')
    expect(recordMastraMemoryCleanupFailure).not.toHaveBeenCalled()
  })

  it('keeps and records the tombstone when deletion fails', async () => {
    deleteThread.mockRejectedValue(new Error('database unavailable'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      scheduleMastraMemoryCleanup('chat-2')
      await afterCallbacks[0]()

      expect(settleMastraMemoryCleanup).not.toHaveBeenCalled()
      expect(recordMastraMemoryCleanupFailure).toHaveBeenCalledWith(
        'chat-2',
        'database unavailable',
      )
    } finally {
      consoleError.mockRestore()
    }
  })
})
