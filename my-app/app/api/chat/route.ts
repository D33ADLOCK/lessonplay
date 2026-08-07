import { auth } from '@clerk/nextjs/server'
import { NextRequest, NextResponse } from 'next/server'

import { consumeDailyGenerationStart } from '@/lib/agent/generation-limiter'
import {
  addAttachmentPartsToMessages,
  AttachmentResolutionError,
} from '@/lib/agent/resolve-message-attachments'
import { validateChatRequest } from '@/lib/agent/validate-chat-request'
import {
  getReleaseConfiguration,
  ReleaseConfigurationError,
} from '@/lib/config/release-configuration'
import { createChat, getChatMetadata } from '@/lib/db/queries'
import { toChatStreamResponse } from '@/lib/mastra/chat-stream'
import { createLessonPlayAgent } from '@/lib/mastra/lessonplay-agent'
import { lessonPlayMemoryScope, listLessonPlayMessages } from '@/lib/mastra/memory'

export const maxDuration = 300

export async function POST(request: NextRequest) {
  const { userId } = await auth()
  if (!userId) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
  }

  let releaseConfig
  try {
    releaseConfig = getReleaseConfiguration()
  } catch (error) {
    if (error instanceof ReleaseConfigurationError) {
      return NextResponse.json(
        { error: 'Generation is temporarily unavailable.' },
        { status: 503 },
      )
    }
    throw error
  }

  if (!releaseConfig.generationEnabled) {
    return NextResponse.json(
      { error: 'Generation is currently disabled.' },
      { status: 503 },
    )
  }

  const body = await request.json().catch(() => null)
  const validation = validateChatRequest({ message: body?.message })
  if (!validation.ok) {
    return NextResponse.json({ error: validation.error }, { status: 400 })
  }

  const quota = await consumeDailyGenerationStart(userId)
  if (!quota.allowed) {
    if (quota.reason === 'unavailable') {
      return NextResponse.json(
        { error: 'Generation is temporarily unavailable.' },
        { status: 503 },
      )
    }
    const retryAfterSeconds = Math.max(1, Math.ceil((quota.resetAt - Date.now()) / 1000))
    return NextResponse.json(
      { error: 'Daily generation limit reached.', resetAt: quota.resetAt },
      { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
    )
  }

  const chatId = typeof body?.chatId === 'string' && body.chatId
    ? body.chatId
    : crypto.randomUUID()
  const existingChat = await getChatMetadata({ id: chatId, clerkUserId: userId })
  if (!existingChat) {
    const created = await createChat({
      id: chatId,
      clerkUserId: userId,
      title: 'Untitled game',
    })
    if (!created) {
      return NextResponse.json({ error: 'Chat not found' }, { status: 404 })
    }
  }

  let userMessage
  try {
    ;[userMessage] = await addAttachmentPartsToMessages({
      messages: [validation.message],
      chatId,
      clerkUserId: userId,
      hydrateMessageId: validation.message.id,
    })
  } catch (error) {
    if (error instanceof AttachmentResolutionError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }
    throw error
  }

  // Re-check immediately before the paid model step.
  if (!releaseConfig.generationEnabled) {
    return NextResponse.json(
      { error: 'Generation is currently disabled.' },
      { status: 503 },
    )
  }

  await listLessonPlayMessages({ clerkUserId: userId, chatId })
  const session = await createLessonPlayAgent({ clerkUserId: userId, chatId })
  try {
    const result = await session.agent.stream([userMessage] as never, {
      memory: lessonPlayMemoryScope({ clerkUserId: userId, chatId }),
      savePerStep: true,
      abortSignal: request.signal,
    })
    return toChatStreamResponse(result, () => session.workspace.destroy())
  } catch (error) {
    await session.workspace.destroy().catch(() => {})
    throw error
  }
}
