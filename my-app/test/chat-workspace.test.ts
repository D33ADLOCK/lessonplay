import { describe, expect, it } from 'vitest'

import {
  ChatWorkspaceConfigurationError,
  createChatWorkspace,
  resolveChatWorkspaceConfiguration,
} from '@/lib/mastra/chat-workspace'
import {
  MastraMemoryConfigurationError,
  createLessonPlayMemory,
  lessonPlayMemoryScope,
} from '@/lib/mastra/memory'

const ENV = {
  DAYTONA_API_KEY: 'daytona-test-key',
  DAYTONA_SNAPSHOT: 'lessonplay-runtime-v1',
  R2_S3_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
  R2_S3_REGION: 'auto',
  R2_ACCESS_KEY_ID: 'r2-test-key',
  R2_SECRET_ACCESS_KEY: 'r2-test-secret',
  R2_BUCKET_NAME: 'lessonplay-test',
}

describe('Mastra chat workspace', () => {
  it('creates an ephemeral, network-blocked workspace scoped to the Clerk user and chat', () => {
    const identity = { clerkUserId: 'user/a', chatId: 'chat/b' }
    const first = resolveChatWorkspaceConfiguration(identity, ENV)
    const second = resolveChatWorkspaceConfiguration(identity, ENV)

    expect(first.id).toBe(second.id)
    expect(first.objectPrefix).toBe('workspaces/user%2Fa/chat%2Fb')
    expect(first.filesystem.prefix).toBe(first.objectPrefix)
    expect(first.sandbox).toMatchObject({
      snapshot: 'lessonplay-runtime-v1',
      ephemeral: true,
      autoDeleteInterval: 0,
      networkBlockAll: true,
      env: {},
    })

    const created = createChatWorkspace(identity, ENV)
    expect(created.workspace.id).toBe(first.id)
    expect(created.filesystem.getInfo().metadata).toMatchObject({
      bucket: 'lessonplay-test',
      prefix: `${first.objectPrefix}/`,
    })
    expect(created.sandbox.provider).toBe('daytona')
  })

  it('keeps different users and chats in different workspaces', () => {
    const one = resolveChatWorkspaceConfiguration(
      { clerkUserId: 'user-1', chatId: 'chat-1' },
      ENV,
    )
    const anotherUser = resolveChatWorkspaceConfiguration(
      { clerkUserId: 'user-2', chatId: 'chat-1' },
      ENV,
    )
    const anotherChat = resolveChatWorkspaceConfiguration(
      { clerkUserId: 'user-1', chatId: 'chat-2' },
      ENV,
    )

    expect(new Set([one.id, anotherUser.id, anotherChat.id])).toHaveLength(3)
    expect(
      new Set([one.objectPrefix, anotherUser.objectPrefix, anotherChat.objectPrefix]),
    ).toHaveLength(3)
  })

  it('fails closed and names every missing provider setting', () => {
    expect(() =>
      resolveChatWorkspaceConfiguration(
        { clerkUserId: 'user-1', chatId: 'chat-1' },
        { DAYTONA_API_KEY: 'present' },
      ),
    ).toThrowError(ChatWorkspaceConfigurationError)

    try {
      resolveChatWorkspaceConfiguration(
        { clerkUserId: 'user-1', chatId: 'chat-1' },
        { DAYTONA_API_KEY: 'present' },
      )
    } catch (error) {
      expect(error).toMatchObject({
        missing: [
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
    expect(memory.getConfig().options?.lastMessages).toBe(Number.MAX_SAFE_INTEGER)
  })
})
