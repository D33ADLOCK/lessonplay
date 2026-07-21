import { auth } from '@clerk/nextjs/server'
import { NextRequest, NextResponse } from 'next/server'
import type { UIMessage } from 'ai'

import { readPersistedUIMessage } from '@/lib/agent/persisted-ui-message'
import {
  getChatMetadata,
  getLatestGameVersion,
  getMessages,
  updateChatTitle,
} from '@/lib/db/queries'
import { deleteChatAndEnqueueStorageCleanup } from '@/lib/db/storage-cleanup'
import {
  enumerateChatStorage,
  scheduleChatStorageCleanup,
} from '@/lib/storage-reconciler-runtime'

function getMessageText(content: unknown) {
  if (typeof content === 'string') {
    return content
  }

  if (!content || typeof content !== 'object') {
    return ''
  }

  const maybeMessage = content as Partial<UIMessage>

  if (Array.isArray(maybeMessage.parts)) {
    return maybeMessage.parts
      .filter((part): part is { type: 'text'; text: string } => {
        return (
          !!part &&
          typeof part === 'object' &&
          'type' in part &&
          part.type === 'text' &&
          'text' in part &&
          typeof part.text === 'string'
        )
      })
      .map((part) => part.text)
      .join('')
  }

  return ''
}

function toResponseMessage(message: Awaited<ReturnType<typeof getMessages>>[number]) {
  const content = message.content as UIMessage | string
  const maybeMessage = readPersistedUIMessage(content, message.id) ?? undefined

  return {
    id: maybeMessage?.id || message.id,
    role: message.role,
    content: getMessageText(content),
    experimental_content: maybeMessage,
    parts: maybeMessage?.parts,
    createdAt: message.created_at.toISOString(),
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ chatId: string }> },
) {
  const { userId } = await auth()
  const { chatId } = await params

  if (!userId) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
  }

  if (!chatId) {
    return NextResponse.json(
      { error: 'Chat ID is required' },
      { status: 400 },
    )
  }

  const chat = await getChatMetadata({ id: chatId, clerkUserId: userId })

  if (!chat) {
    return NextResponse.json({ error: 'Chat not found' }, { status: 404 })
  }

  // "The playable game" means `ready` versions only: `getLatestGameVersion`
  // filters on that status, and `chat.demo_url` is written solely by the
  // publication workflow's ready commit — so neither can surface a version
  // that is still uploading or that failed. `latestGameVersion.status` rides
  // along so the UI can tell "publishing", "ready", and "failed" apart.
  const [messages, latestGameVersion] = await Promise.all([
    getMessages({ chatId, clerkUserId: userId }),
    getLatestGameVersion({ chatId, clerkUserId: userId }),
  ])

  return NextResponse.json({
    id: chat.id,
    object: 'chat',
    name: chat.title,
    title: chat.title,
    demoUrl: latestGameVersion?.demoUrl ?? chat.demoUrl ?? null,
    createdAt: chat.createdAt.toISOString(),
    updatedAt: chat.updatedAt.toISOString(),
    messages: messages.map(toResponseMessage),
    latestGameVersion,
  })
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ chatId: string }> },
) {
  const { userId } = await auth()
  const { chatId } = await params

  if (!userId) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
  }

  const body = await request.json().catch(() => null)
  const title =
    typeof body?.title === 'string'
      ? body.title.trim()
      : typeof body?.name === 'string'
        ? body.name.trim()
        : ''

  if (!title) {
    return NextResponse.json({ error: 'Title is required' }, { status: 400 })
  }

  const chat = await updateChatTitle({ id: chatId, clerkUserId: userId, title })

  if (!chat) {
    return NextResponse.json({ error: 'Chat not found' }, { status: 404 })
  }

  return NextResponse.json({
    id: chat.id,
    object: 'chat',
    name: chat.title,
    title: chat.title,
    demoUrl: chat.demoUrl ?? null,
    createdAt: chat.createdAt.toISOString(),
    updatedAt: chat.updatedAt.toISOString(),
  })
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ chatId: string }> },
) {
  const { userId } = await auth()
  const { chatId } = await params

  if (!userId) {
    return NextResponse.json({ error: 'Authentication required' }, { status: 401 })
  }

  // Ownership first. Enumeration is a bucket LIST plus a database read, and
  // doing it before the caller is known to own the chat lets any authenticated
  // user drive that work against an arbitrary chat id.
  const chat = await getChatMetadata({ id: chatId, clerkUserId: userId })

  if (!chat) {
    return NextResponse.json({ error: 'Chat not found' }, { status: 404 })
  }

  // Then enumerate, and only then cascade. The order is load-bearing: an
  // attachment's object key is keyed by uploader, not by chat, so once the row
  // is gone nothing can say the object ever belonged to this chat. A failure to
  // enumerate must succeed before deletion: attachment keys are not
  // chat-prefixed, so the reconciliation sweep cannot recover them after their
  // database rows cascade away.
  let inventory: Awaited<ReturnType<typeof enumerateChatStorage>>
  try {
    inventory = await enumerateChatStorage(chatId)
  } catch (error) {
    console.error(`Failed to enumerate storage for chat ${chatId} before deletion`, error)
    return NextResponse.json(
      { error: 'Unable to prepare chat deletion' },
      { status: 503 },
    )
  }

  const deleted = await deleteChatAndEnqueueStorageCleanup({
    id: chatId,
    clerkUserId: userId,
    inventory,
  })

  if (!deleted) {
    // Lost a race with a concurrent delete; nothing was cascaded, so the
    // enumerated inventory is discarded rather than acted on.
    return NextResponse.json({ error: 'Chat not found' }, { status: 404 })
  }

  // Only now that the chat is really gone is it safe to queue its objects for
  // removal. Scheduling is one bounded write; the deletions themselves run
  // after the response, so a chat with hundreds of objects never holds the
  // request open.
  try {
    await scheduleChatStorageCleanup(inventory)
  } catch (error) {
    console.error(`Failed to schedule storage cleanup for chat ${chatId}`, error)
  }

  return NextResponse.json({ ok: true })
}
