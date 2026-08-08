import { beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.fn()
const getChatMetadata = vi.fn()
const deleteChatAndEnqueueStorageCleanup = vi.fn()
const enumerateChatStorage = vi.fn()
const scheduleChatStorageCleanup = vi.fn()
const scheduleMastraMemoryCleanup = vi.fn()

vi.mock('@clerk/nextjs/server', () => ({
  auth: (...args: unknown[]) => auth(...args),
}))

vi.mock('next/server', () => ({
  NextRequest: class NextRequest {},
  NextResponse: {
    json(body: unknown, init?: ResponseInit) {
      return Response.json(body, init)
    },
  },
}))

vi.mock('@/lib/db/queries', () => ({
  getChatMetadata: (...args: unknown[]) => getChatMetadata(...args),
  getLatestGameVersion: vi.fn(),
  getMessages: vi.fn(),
  updateChatTitle: vi.fn(),
}))

vi.mock('@/lib/db/storage-cleanup', () => ({
  deleteChatAndEnqueueStorageCleanup: (...args: unknown[]) =>
    deleteChatAndEnqueueStorageCleanup(...args),
}))

vi.mock('@/lib/storage-reconciler-runtime', () => ({
  enumerateChatStorage: (...args: unknown[]) => enumerateChatStorage(...args),
  scheduleChatStorageCleanup: (...args: unknown[]) =>
    scheduleChatStorageCleanup(...args),
  scheduleMastraMemoryCleanup: (...args: unknown[]) =>
    scheduleMastraMemoryCleanup(...args),
}))

vi.mock('@/lib/mastra/memory', () => ({ listLessonPlayMessages: vi.fn() }))

import { DELETE } from '@/app/api/chats/[chatId]/route'

describe('DELETE /api/chats/[chatId]', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    auth.mockResolvedValue({ userId: 'user-1' })
    getChatMetadata.mockResolvedValue({ id: 'chat-1' })
    deleteChatAndEnqueueStorageCleanup.mockResolvedValue({ id: 'chat-1' })
  })

  it('does not delete the chat when its attachment inventory cannot be captured', async () => {
    enumerateChatStorage.mockRejectedValue(new Error('bucket unavailable'))

    const response = await DELETE({} as never, {
      params: Promise.resolve({ chatId: 'chat-1' }),
    })

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'Unable to prepare chat deletion' })
    expect(deleteChatAndEnqueueStorageCleanup).not.toHaveBeenCalled()
    expect(scheduleChatStorageCleanup).not.toHaveBeenCalled()
    expect(scheduleMastraMemoryCleanup).not.toHaveBeenCalled()
  })

  it('commits deletion and cleanup keys together before starting cleanup', async () => {
    const inventory = {
      chatId: 'chat-1',
      objects: [
        {
          objectKey: 'attachments/user-1/file-1/notes.pdf',
          objectClass: 'attachment',
        },
      ],
    }
    enumerateChatStorage.mockResolvedValue(inventory)
    scheduleChatStorageCleanup.mockResolvedValue({ scheduledObjectKeys: [] })

    const response = await DELETE({} as never, {
      params: Promise.resolve({ chatId: 'chat-1' }),
    })

    expect(response.status).toBe(200)
    expect(deleteChatAndEnqueueStorageCleanup).toHaveBeenCalledWith({
      id: 'chat-1',
      clerkUserId: 'user-1',
      inventory,
    })
    expect(scheduleChatStorageCleanup).toHaveBeenCalledWith(inventory)
    expect(scheduleMastraMemoryCleanup).toHaveBeenCalledWith('chat-1')
  })
})
