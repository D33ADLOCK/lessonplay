import 'server-only'

import { Memory } from '@mastra/memory'
import { PostgresStore } from '@mastra/pg'

import { getMessages } from '@/lib/db/queries'
import type {
  ChatMessage,
  ChatMessagePart,
  ToolPart,
} from './chat-message'

type Env = Record<string, string | undefined>

export class MastraMemoryConfigurationError extends Error {
  constructor() {
    super('POSTGRES_URL is required for Mastra memory.')
    this.name = 'MastraMemoryConfigurationError'
  }
}

export function lessonPlayMemoryScope({
  clerkUserId,
  chatId,
}: {
  clerkUserId: string
  chatId: string
}) {
  return {
    resource: clerkUserId,
    thread: chatId,
  }
}

export function createLessonPlayMemory(env: Env = process.env) {
  const connectionString = env.POSTGRES_URL?.trim()
  if (!connectionString) throw new MastraMemoryConfigurationError()

  const storage = new PostgresStore({
    id: 'lessonplay-mastra-storage',
    connectionString,
    schemaName: env.MASTRA_DB_SCHEMA?.trim() || 'mastra',
    max: 5,
  })
  const memory = new Memory({
    storage,
    vector: false,
    options: {
      // Keep enough recent context for multi-step game builds without issuing
      // an unbounded history query on every model turn.
      lastMessages: 100,
    },
  })

  return { memory, storage }
}

let singleton: ReturnType<typeof createLessonPlayMemory> | undefined

export function getLessonPlayMemory() {
  singleton ??= createLessonPlayMemory()
  return singleton
}

function toChatPart(part: any): ChatMessagePart | undefined {
  if (part?.type === 'text' && typeof part.text === 'string') return part
  if (part?.type === 'reasoning' && typeof part.text === 'string') return part
  if (part?.type === 'file' && typeof part.url === 'string') return part
  if (typeof part?.type === 'string' && part.type.startsWith('tool-')) {
    return part as ToolPart
  }
  if (part?.type === 'tool-invocation' && part.toolInvocation) {
    const invocation = part.toolInvocation
    const hasOutput = 'result' in invocation
    return {
      type: `tool-${invocation.toolName}`,
      toolCallId: invocation.toolCallId,
      state: invocation.state === 'output-error'
        ? 'output-error'
        : hasOutput
          ? 'output-available'
          : 'input-available',
      input: invocation.args,
      ...(hasOutput ? { output: invocation.result } : {}),
      ...(invocation.errorText ? { errorText: invocation.errorText } : {}),
    }
  }
}

export async function listLessonPlayMessages({
  clerkUserId,
  chatId,
}: {
  clerkUserId: string
  chatId: string
}): Promise<ChatMessage[]> {
  const memory = getLessonPlayMemory().memory
  let result = await memory.recall({
    threadId: chatId,
    resourceId: clerkUserId,
    perPage: false,
  })

  // One-time compatibility bridge for chats created before Mastra owned
  // memory. Stable message ids make concurrent imports idempotent.
  if (result.total === 0) {
    const legacy = await getMessages({ chatId, clerkUserId })
    const messages = legacy.flatMap((row) => {
      const content = row.content
      if (!content || typeof content !== 'object' || !('parts' in content)) return []
      const parts = (content as { parts?: unknown }).parts
      if (!Array.isArray(parts)) return []
      return [{
        id: row.id,
        role: row.role,
        createdAt: row.created_at,
        threadId: chatId,
        resourceId: clerkUserId,
        content: {
          format: 2 as const,
          parts,
          metadata: 'metadata' in content
            ? (content as { metadata?: Record<string, unknown> }).metadata
            : undefined,
        },
      }]
    })

    if (messages.length) {
      const thread = await memory.getThreadById({ threadId: chatId, resourceId: clerkUserId })
      if (!thread) await memory.createThread({ threadId: chatId, resourceId: clerkUserId })
      await memory.saveMessages({ messages: messages as never })
      result = await memory.recall({
        threadId: chatId,
        resourceId: clerkUserId,
        perPage: false,
      })
    }
  }

  return result.messages.flatMap((message) => {
    if (message.role === 'signal') return []
    const parts = message.content.parts.flatMap((part) => {
      const mapped = toChatPart(part)
      return mapped ? [mapped] : []
    })
    return [{
      id: message.id,
      role: message.role,
      parts,
      metadata: message.content.metadata,
    }]
  })
}
