import { describe, expect, it } from 'vitest'

import {
  ChatWorkspaceConfigurationError,
  createChatWorkspace,
} from '@/lib/mastra/chat-workspace'
import {
  MastraMemoryConfigurationError,
  createLessonPlayMemory,
  lessonPlayMemoryScope,
} from '@/lib/mastra/memory'

const ENV = {
  DAYTONA_API_KEY: 'daytona-test-key',
  DAYTONA_NETWORK_ALLOW_LIST: '203.0.113.0/24',
  DAYTONA_SNAPSHOT: 'lessonplay-runtime-v1',
  R2_S3_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
  R2_S3_REGION: 'auto',
  R2_ACCESS_KEY_ID: 'r2-test-key',
  R2_SECRET_ACCESS_KEY: 'r2-test-secret',
  R2_BUCKET_NAME: 'lessonplay-test',
}

describe('Mastra chat workspace', () => {
  it('creates an ephemeral workspace scoped to the Clerk user and chat', () => {
    const identity = { clerkUserId: 'user/a', chatId: 'chat/b' }
    const first = createChatWorkspace(identity, ENV)
    const second = createChatWorkspace(identity, ENV)

    expect(first.workspace.id).toBe(second.workspace.id)
    expect(first.prefix).toBe('workspaces/user%2Fa/chat%2Fb')
    expect(first.mountPath).toBe('/workspace')
    expect(first.filesystem.getInfo().metadata).toMatchObject({
      bucket: 'lessonplay-test',
      prefix: `${first.prefix}/`,
    })
    expect(first.sandbox.provider).toBe('daytona')
  })

  it('keeps different users and chats in different workspaces', () => {
    const one = createChatWorkspace(
      { clerkUserId: 'user-1', chatId: 'chat-1' },
      ENV,
    )
    const anotherUser = createChatWorkspace(
      { clerkUserId: 'user-2', chatId: 'chat-1' },
      ENV,
    )
    const anotherChat = createChatWorkspace(
      { clerkUserId: 'user-1', chatId: 'chat-2' },
      ENV,
    )

    expect(
      new Set([one.workspace.id, anotherUser.workspace.id, anotherChat.workspace.id]).size,
    ).toBe(3)
    expect(new Set([one.prefix, anotherUser.prefix, anotherChat.prefix]).size).toBe(3)
  })

  it('fails closed and names every missing provider setting', () => {
    expect(() =>
      createChatWorkspace(
        { clerkUserId: 'user-1', chatId: 'chat-1' },
        { DAYTONA_API_KEY: 'present' },
      ),
    ).toThrowError(ChatWorkspaceConfigurationError)

    try {
      createChatWorkspace(
        { clerkUserId: 'user-1', chatId: 'chat-1' },
        { DAYTONA_API_KEY: 'present' },
      )
    } catch (error) {
      expect(error).toMatchObject({
        missing: [
          'DAYTONA_NETWORK_ALLOW_LIST',
          'R2_S3_ENDPOINT',
          'R2_ACCESS_KEY_ID',
          'R2_SECRET_ACCESS_KEY',
          'R2_BUCKET_NAME',
        ],
      })
    }
  })

  it('uses the existing Clerk user and chat identifiers for Mastra memory', () => {
    expect(
      lessonPlayMemoryScope({ clerkUserId: 'user-1', chatId: 'chat-1' }),
    ).toEqual({ resource: 'user-1', thread: 'chat-1' })

    expect(() => createLessonPlayMemory({})).toThrowError(
      MastraMemoryConfigurationError,
    )

    const { memory } = createLessonPlayMemory({
      POSTGRES_URL: 'postgresql://user:password@localhost:5432/lessonplay',
    })
    expect(memory.getConfig().options?.lastMessages).toBe(100)
  })
})
