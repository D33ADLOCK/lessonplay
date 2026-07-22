import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The daily quota is exercised through the route boundary with the limiter
// mocked, so these assert externally visible admission behaviour — which of the
// four outcomes (disabled, invalid, allowed, exhausted/unavailable) the route
// produces — not any Upstash internals.

const auth = vi.fn()
const createChat = vi.fn()
const getChatMetadata = vi.fn()
const addMessage = vi.fn()
const streamText = vi.fn()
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

vi.mock('ai', () => ({
  convertToModelMessages: (messages: unknown) => messages,
  createIdGenerator: () => () => 'msg-test',
  stepCountIs: () => 0,
  streamText: (...args: unknown[]) => streamText(...args),
}))

vi.mock('@/lib/agent/skills', () => ({ SYSTEM_PROMPT: 'system' }))
vi.mock('@/lib/agent/tools', () => ({ createGameTools: () => ({}) }))
vi.mock('@/lib/agent/model', () => ({ getModel: () => ({}) }))
vi.mock('@/lib/agent/validate-chat-request', () => ({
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
  addMessage: (...args: unknown[]) => addMessage(...args),
  createChat: (...args: unknown[]) => createChat(...args),
  getChatMetadata: (...args: unknown[]) => getChatMetadata(...args),
}))

import { resetReleaseConfigurationForTest } from '@/lib/config/release-configuration'
import { POST } from '@/app/api/chat/route'

function fakeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0]
}

function allowed(remaining: number) {
  return { allowed: true, remaining, resetAt: Date.now() + 60_000 }
}

describe('POST /api/chat daily generation quota', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetReleaseConfigurationForTest()
    delete process.env.GENERATION_ENABLED
    delete process.env.RELEASE_MODE
    auth.mockResolvedValue({ userId: 'user-1' })
    getChatMetadata.mockResolvedValue({ id: 'chat-1' })
    validateChatRequest.mockResolvedValue({
      ok: true,
      messages: [{ id: 'm1', role: 'user', parts: [] }],
    })
    addAttachmentPartsToMessages.mockImplementation(async ({ messages }) => messages)
    streamText.mockReturnValue({
      toUIMessageStreamResponse: () => new Response('stream'),
    })
    consumeDailyGenerationStart.mockResolvedValue(allowed(2))
  })

  afterEach(() => {
    delete process.env.GENERATION_ENABLED
    resetReleaseConfigurationForTest()
  })

  it('allows the first three starts and streams each to Grok', async () => {
    consumeDailyGenerationStart
      .mockResolvedValueOnce(allowed(2))
      .mockResolvedValueOnce(allowed(1))
      .mockResolvedValueOnce(allowed(0))

    for (let i = 0; i < 3; i++) {
      const response = await POST(fakeRequest({ messages: [{ id: 'm1', role: 'user' }] }))
      expect(response.status).toBe(200)
    }

    expect(streamText).toHaveBeenCalledTimes(3)
  })

  it('rejects the fourth start with 429 before Grok', async () => {
    const resetAt = Date.now() + 60_000
    consumeDailyGenerationStart.mockResolvedValueOnce({
      allowed: false,
      reason: 'exhausted',
      remaining: 0,
      resetAt,
    })

    const response = await POST(fakeRequest({ messages: [{ id: 'm1', role: 'user' }] }))

    expect(response.status).toBe(429)
    expect(streamText).not.toHaveBeenCalled()
    expect(response.headers.get('Retry-After')).toBeTruthy()
    await expect(response.json()).resolves.toMatchObject({ resetAt })
  })

  it('gives each Clerk user an independent allowance keyed by user id', async () => {
    consumeDailyGenerationStart.mockImplementation(async (clerkUserId: string) =>
      clerkUserId === 'user-1'
        ? { allowed: false, reason: 'exhausted', remaining: 0, resetAt: Date.now() + 60_000 }
        : allowed(2),
    )

    auth.mockResolvedValue({ userId: 'user-1' })
    const exhausted = await POST(fakeRequest({ messages: [{ id: 'm1', role: 'user' }] }))
    expect(exhausted.status).toBe(429)

    auth.mockResolvedValue({ userId: 'user-2' })
    const fresh = await POST(fakeRequest({ messages: [{ id: 'm1', role: 'user' }] }))
    expect(fresh.status).toBe(200)

    expect(consumeDailyGenerationStart).toHaveBeenNthCalledWith(1, 'user-1')
    expect(consumeDailyGenerationStart).toHaveBeenNthCalledWith(2, 'user-2')
    expect(streamText).toHaveBeenCalledTimes(1)
  })

  it('does not consume a start when the kill switch is off', async () => {
    process.env.GENERATION_ENABLED = 'false'
    resetReleaseConfigurationForTest()

    const response = await POST(fakeRequest({ messages: [{ id: 'm1', role: 'user' }] }))

    expect(response.status).toBe(503)
    expect(consumeDailyGenerationStart).not.toHaveBeenCalled()
    expect(streamText).not.toHaveBeenCalled()
  })

  it('does not consume a start when the request shape is invalid', async () => {
    validateChatRequest.mockResolvedValue({ ok: false, error: 'At least one message is required' })

    const response = await POST(fakeRequest({ messages: [] }))

    expect(response.status).toBe(400)
    expect(consumeDailyGenerationStart).not.toHaveBeenCalled()
    expect(streamText).not.toHaveBeenCalled()
  })

  it('fails closed with 503 and no Grok call when the limiter is unavailable', async () => {
    consumeDailyGenerationStart.mockResolvedValue({ allowed: false, reason: 'unavailable' })

    const response = await POST(fakeRequest({ messages: [{ id: 'm1', role: 'user' }] }))

    expect(response.status).toBe(503)
    expect(streamText).not.toHaveBeenCalled()
  })
})
