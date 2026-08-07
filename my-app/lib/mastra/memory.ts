import 'server-only'

import { Memory } from '@mastra/memory'
import { PostgresStore } from '@mastra/pg'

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
      // Preserve the current full-chat behavior for the migration. Context
      // compaction is a separate product decision, not a framework side effect.
      lastMessages: Number.MAX_SAFE_INTEGER,
    },
  })

  return { memory, storage }
}

let singleton: ReturnType<typeof createLessonPlayMemory> | undefined

export function getLessonPlayMemory() {
  singleton ??= createLessonPlayMemory()
  return singleton
}
