import { auth } from '@clerk/nextjs/server'
import {
  convertToModelMessages,
  createIdGenerator,
  stepCountIs,
  streamText,
  type UIMessage,
} from 'ai'
import { NextRequest, NextResponse } from 'next/server'

import { SYSTEM_PROMPT } from '@/lib/agent/skills'
import { createGameTools } from '@/lib/agent/tools'
import { consumeDailyGenerationStart } from '@/lib/agent/generation-limiter'
import { validateChatRequest } from '@/lib/agent/validate-chat-request'
import {
  addAttachmentPartsToMessages,
  AttachmentResolutionError,
} from '@/lib/agent/resolve-message-attachments'
import { getModel } from '@/lib/agent/model'
import {
  getReleaseConfiguration,
  ReleaseConfigurationError,
  type ReleaseConfiguration,
} from '@/lib/config/release-configuration'
import { addMessage, createChat, getChatMetadata } from '@/lib/db/queries'

export const maxDuration = 300

const generateMessageId = createIdGenerator({
  prefix: 'msg',
  size: 16,
})

function getLastUserMessage(messages: UIMessage[]) {
  return [...messages].reverse().find((message) => message.role === 'user')
}

export async function POST(request: NextRequest) {
  const { userId } = await auth()

  if (!userId) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
  }

  // Kill-switch call site 1 — admission. Resolving the release configuration
  // also fails closed on missing production secrets. Both refuse new work here,
  // before any chat/job record is created and before a credit could be charged.
  let releaseConfig: ReleaseConfiguration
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

  let body: unknown

  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const { chatId: requestedChatId, messages: requestMessages } = body as {
    chatId?: string
    messages?: unknown
  }

  const validation = await validateChatRequest({ messages: requestMessages })

  if (!validation.ok) {
    return NextResponse.json({ error: validation.error }, { status: 400 })
  }

  const messages = validation.messages

  // Request Order step 4 — consume one daily generation start. This runs only
  // after Clerk auth, the kill switch, and request validation have passed, so a
  // disabled or invalid request never spends a start. Every started attempt
  // counts here, immediately before any Grok work; refunds are deferred (#109).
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
      {
        error: 'Daily generation limit reached. Please try again later.',
        resetAt: quota.resetAt,
      },
      { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
    )
  }

  const chatId = requestedChatId || crypto.randomUUID()

  const existingChat = await getChatMetadata({
    id: chatId,
    clerkUserId: userId,
  })

  if (!existingChat) {
    const createdChat = await createChat({
      id: chatId,
      clerkUserId: userId,
      title: 'Untitled game',
    })

    if (!createdChat) {
      return NextResponse.json({ error: 'Chat not found' }, { status: 404 })
    }
  }

  const tools = createGameTools({ chatId, clerkUserId: userId })
  const lastUserMessage = getLastUserMessage(messages)
  let messagesWithAttachmentParts: UIMessage[]

  try {
    messagesWithAttachmentParts = await addAttachmentPartsToMessages({
      messages,
      chatId,
      clerkUserId: userId,
      hydrateMessageId: lastUserMessage?.id,
    })
  } catch (error) {
    if (error instanceof AttachmentResolutionError) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    throw error
  }

  const modelMessages = convertToModelMessages(messagesWithAttachmentParts)

  // Kill-switch call site 2 — the model step. Re-checked immediately before the
  // model runs so that, once generation is stopped, the expensive/charged step
  // is refused even if admission was passed earlier. (In the durable-workflow
  // future this call site lives in a separate queued process; the guard is the
  // same.)
  if (!releaseConfig.generationEnabled) {
    return NextResponse.json(
      { error: 'Generation is currently disabled.' },
      { status: 503 },
    )
  }

  const result = streamText({
    model: getModel(),
    system: SYSTEM_PROMPT,
    messages: modelMessages,
    tools,
    stopWhen: stepCountIs(64),
    maxOutputTokens: 24000,
  })

  return result.toUIMessageStreamResponse({
    originalMessages: messages,
    generateMessageId,
    onFinish: async ({ responseMessage }) => {
      if (lastUserMessage) {
        await addMessage({
          chatId,
          clerkUserId: userId,
          role: lastUserMessage.role,
          content: lastUserMessage,
        })
      }

      await addMessage({
        chatId,
        clerkUserId: userId,
        role: responseMessage.role,
        content: responseMessage,
      })
    },
  })
}
