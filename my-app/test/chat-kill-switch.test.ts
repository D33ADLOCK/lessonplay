import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The kill switch is exercised through the *real* release configuration, driven
// only by process.env — no mocking of the config module — so this asserts the
// externally visible admission behaviour, not an internal helper.

const auth = vi.fn()
const createChat = vi.fn()
const getChatMetadata = vi.fn()
const agentStream = vi.fn()
const destroyWorkspace = vi.fn()
const validateChatRequest = vi.fn()
const addAttachmentPartsToMessages = vi.fn()
const consumeDailyGenerationStart = vi.fn()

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

vi.mock('@/lib/mastra/lessonplay-agent', () => ({
  createLessonPlayAgent: async () => ({
    agent: { stream: (...args: unknown[]) => agentStream(...args) },
    workspace: { destroy: (...args: unknown[]) => destroyWorkspace(...args) },
  }),
}))
vi.mock('@/lib/mastra/chat-stream', () => ({
  toChatStreamResponse: () => new Response('stream'),
}))
vi.mock('@/lib/mastra/memory', () => ({
  lessonPlayMemoryScope: ({ clerkUserId, chatId }: { clerkUserId: string; chatId: string }) => ({
    resource: clerkUserId,
    thread: chatId,
  }),
  listLessonPlayMessages: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/agent/validate-chat-request', () => ({
  MAX_PAYLOAD_BYTES: 2_000_000,
  validateChatRequest: (...args: unknown[]) => validateChatRequest(...args),
}))
vi.mock('@/lib/agent/generation-limiter', () => ({
  consumeDailyGenerationStart: (...args: unknown[]) => consumeDailyGenerationStart(...args),
}))
vi.mock('@/lib/agent/resolve-message-attachments', () => ({
  addAttachmentPartsToMessages: (...args: unknown[]) => addAttachmentPartsToMessages(...args),
  AttachmentResolutionError: class AttachmentResolutionError extends Error {},
}))
vi.mock('@/lib/db/queries', () => ({
  createChat: (...args: unknown[]) => createChat(...args),
  getChatMetadata: (...args: unknown[]) => getChatMetadata(...args),
}))

import { resetReleaseConfigurationForTest } from '@/lib/config/release-configuration'
import { POST } from '@/app/api/chat/route'

function fakeRequest(body: unknown) {
  return {
    headers: new Headers(),
    json: async () => body,
    signal: new AbortController().signal,
  } as unknown as Parameters<typeof POST>[0]
}

describe('POST /api/chat kill switch', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetReleaseConfigurationForTest()
    delete process.env.GENERATION_ENABLED
    delete process.env.RELEASE_MODE
    auth.mockResolvedValue({ userId: 'user-1' })
    getChatMetadata.mockResolvedValue({ id: 'chat-1' })
    validateChatRequest.mockReturnValue({
      ok: true,
      message: { id: 'm1', role: 'user', parts: [{ type: 'text', text: 'x' }] },
    })
    addAttachmentPartsToMessages.mockImplementation(async ({ messages }) => messages)
    agentStream.mockResolvedValue({})
    consumeDailyGenerationStart.mockResolvedValue({
      allowed: true,
      remaining: 2,
      resetAt: Date.now() + 60_000,
    })
  })

  afterEach(() => {
    delete process.env.GENERATION_ENABLED
    resetReleaseConfigurationForTest()
  })

  it('rejects admission with 503 and runs no model work when generation is disabled', async () => {
    process.env.GENERATION_ENABLED = 'false'
    resetReleaseConfigurationForTest()

    const response = await POST(fakeRequest({ message: null }))

    expect(response.status).toBe(503)
    expect(createChat).not.toHaveBeenCalled()
    expect(agentStream).not.toHaveBeenCalled()
  })

  it('still refuses an authenticated request before charging when generation is off', async () => {
    process.env.GENERATION_ENABLED = 'off'
    resetReleaseConfigurationForTest()

    const response = await POST(fakeRequest({ message: { id: 'm1', role: 'user' } }))

    expect(response.status).toBe(503)
    expect(agentStream).not.toHaveBeenCalled()
  })

  it('admits the request and reaches the model step when generation is enabled', async () => {
    const response = await POST(fakeRequest({ message: { id: 'm1' } }))

    expect(response.status).toBe(200)
    expect(agentStream).toHaveBeenCalledTimes(1)
  })
})
