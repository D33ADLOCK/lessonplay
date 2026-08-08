import type { ChatMessage } from '@/lib/mastra/chat-message'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { addAttachmentPartsToMessages } from '@/lib/agent/resolve-message-attachments'
import {
  attachAttachmentsToChat,
  getAttachmentsForUser,
} from '@/lib/db/queries'
import { createPresignedGetUrl } from '@/lib/storage'

vi.mock('@/lib/db/queries', () => ({
  attachAttachmentsToChat: vi.fn(),
  getAttachmentsForUser: vi.fn(),
}))

vi.mock('@/lib/storage', () => ({
  createPresignedGetUrl: vi.fn(),
}))

const mockAttachAttachmentsToChat = vi.mocked(attachAttachmentsToChat)
const mockGetAttachmentsForUser = vi.mocked(getAttachmentsForUser)
const mockCreatePresignedGetUrl = vi.mocked(createPresignedGetUrl)

function userMessage(
  id: string,
  text: string,
  attachmentIds: string[] = [],
): ChatMessage {
  return {
    id,
    role: 'user',
    parts: [{ type: 'text', text }],
    metadata:
      attachmentIds.length > 0
        ? { attachmentIds, attachments: [] }
        : undefined,
  }
}

describe('addAttachmentPartsToMessages', () => {
  beforeEach(() => {
    vi.resetAllMocks()

    mockGetAttachmentsForUser.mockResolvedValue([
      {
        id: 'att_1',
        clerk_user_id: 'user_1',
        chat_id: 'chat_1',
        original_name: 'chapter.pdf',
        content_type: 'application/pdf',
        size_bytes: 123,
        object_key: 'attachments/user_1/att_1/chapter.pdf',
        status: 'uploaded',
        created_at: new Date(),
        updated_at: new Date(),
      },
    ])

    mockCreatePresignedGetUrl.mockResolvedValue({
      downloadUrl: 'https://example.com/chapter.pdf?signature=abc',
      objectKey: 'attachments/user_1/att_1/chapter.pdf',
      expiresInSeconds: 300,
    })
  })

  it('hydrates file parts only for the latest submitted message', async () => {
    const messages = [
      userMessage('msg_old', 'Use this chapter.', ['att_1']),
      {
        id: 'msg_assistant',
        role: 'assistant',
        parts: [{ type: 'text', text: '# Chemistry Game Plan' }],
      },
      userMessage('msg_latest', 'Build it now.'),
    ] satisfies ChatMessage[]

    const resolved = await addAttachmentPartsToMessages({
      messages,
      chatId: 'chat_1',
      clerkUserId: 'user_1',
      hydrateMessageId: 'msg_latest',
    })

    expect(resolved).toEqual(messages)
    expect(mockAttachAttachmentsToChat).not.toHaveBeenCalled()
    expect(mockGetAttachmentsForUser).not.toHaveBeenCalled()
    expect(mockCreatePresignedGetUrl).not.toHaveBeenCalled()
  })

  it('hydrates attachment file parts on the current message', async () => {
    const messages = [userMessage('msg_latest', 'Use this chapter.', ['att_1'])]

    const resolved = await addAttachmentPartsToMessages({
      messages,
      chatId: 'chat_1',
      clerkUserId: 'user_1',
      hydrateMessageId: 'msg_latest',
    })

    expect(resolved[0]?.parts).toEqual([
      {
        type: 'file',
        mediaType: 'application/pdf',
        filename: 'chapter.pdf',
        url: 'https://example.com/chapter.pdf?signature=abc',
      },
      { type: 'text', text: 'Use this chapter.' },
    ])
    expect(mockAttachAttachmentsToChat).toHaveBeenCalledWith({
      ids: ['att_1'],
      chatId: 'chat_1',
      clerkUserId: 'user_1',
    })
  })
})
