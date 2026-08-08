import { beforeEach, describe, expect, it, vi } from 'vitest'

// The tool suite reaches for the database and object storage; neither is part
// of what these tests assert.
vi.mock('@/lib/db/queries', () => ({
  addGameVersion: vi.fn(),
  getChatMetadata: vi.fn(),
  getGameVersionByIdempotencyKey: vi.fn(),
  getLatestGameVersion: vi.fn(),
  markPublicationUploading: vi.fn(),
  markPublicationFailed: vi.fn(),
  commitPublicationReady: vi.fn(),
  updateChatTitle: vi.fn(),
  updateChatLatestHtml: vi.fn(),
}))

vi.mock('@/lib/storage', () => ({
  uploadGameHtml: vi.fn(),
  uploadTextObject: vi.fn(),
}))

import {
  DRAFT_REVISION_LIMITS,
  DraftRevisionConflictError,
  DraftRevisionValidationError,
  createDraftRevisionStore,
  createInMemoryDraftRevisionBackend,
  normalizeDraftFilePath,
  type DraftRevisionStore,
} from '@/lib/agent/draft-revision-store'
import { createGameTools } from '@/lib/agent/tools'

const CHAT_ID = 'chat-learn-loop'

function newStore(): DraftRevisionStore {
  return createDraftRevisionStore(createInMemoryDraftRevisionBackend())
}

/** Seed a first revision so a test can act against an existing draft. */
async function seed(
  store: DraftRevisionStore,
  files: Array<{ path: string; content: string }> = [
    { path: 'src/main.tsx', content: 'seed' },
  ],
) {
  return store.writeRevision({
    chatId: CHAT_ID,
    projectKind: 'experiment-lab',
    files,
    expectedPreviousRevisionId: null,
  })
}

describe('draft file paths', () => {
  it('normalizes safe project-relative paths', () => {
    expect(normalizeDraftFilePath('src\\content\\missions.ts')).toBe(
      'src/content/missions.ts',
    )
  })

  it('rejects paths outside the virtual project', () => {
    expect(() => normalizeDraftFilePath('/tmp/file.ts')).toThrow(/must be relative/)
    expect(() => normalizeDraftFilePath('../file.ts')).toThrow(/parent segments/)
    expect(() => normalizeDraftFilePath('src//file.ts')).toThrow(/empty/)
    expect(() => normalizeDraftFilePath('src/.secret.ts')).toThrow(/hidden/)
    expect(() => normalizeDraftFilePath('src/file.exe')).toThrow(/Unsupported/)
    expect(() => normalizeDraftFilePath('vite.config.ts')).toThrow(/src\/, tests\//)
  })

  it('allows approved root files', () => {
    expect(normalizeDraftFilePath('index.html')).toBe('index.html')
    expect(normalizeDraftFilePath('README.md')).toBe('README.md')
  })
})

describe('DraftRevisionStore', () => {
  let store: DraftRevisionStore

  beforeEach(() => {
    store = newStore()
  })

  it('writes a complete file set and returns a sorted manifest', async () => {
    const revision = await store.writeRevision({
      chatId: CHAT_ID,
      projectKind: 'sandbox-lab',
      files: [
        { path: 'src/ui/App.tsx', content: 'export function App() {}' },
        { path: 'src\\content\\missions.ts', content: 'export const missions = []' },
      ],
      expectedPreviousRevisionId: null,
    })

    expect(revision.revisionId).toEqual(expect.any(String))
    expect(revision.chatId).toBe(CHAT_ID)
    expect(revision.projectKind).toBe('sandbox-lab')
    expect(revision.previousRevisionId).toBeNull()
    expect(revision.manifest.map((entry) => entry.path)).toEqual([
      'src/content/missions.ts',
      'src/ui/App.tsx',
    ])
    expect(revision.files).toEqual({
      'src/content/missions.ts': 'export const missions = []',
      'src/ui/App.tsx': 'export function App() {}',
    })
    expect(revision.createdAt).toEqual(expect.any(String))
  })

  it('fetching a revision by id returns exactly the files that were written', async () => {
    const written = await seed(store, [
      { path: 'src/main.tsx', content: 'main' },
      { path: 'README.md', content: '# notes' },
    ])

    const fetched = await store.getRevision(written.revisionId)

    expect(fetched).not.toBeNull()
    expect(fetched?.files).toEqual({
      'README.md': '# notes',
      'src/main.tsx': 'main',
    })
    expect(fetched?.contentHash).toBe(written.contentHash)
    expect(fetched?.projectKind).toBe(written.projectKind)
  })

  it('returns null for an unknown revision id', async () => {
    await expect(store.getRevision('no-such-revision')).resolves.toBeNull()
  })

  it('a valid write mints a new revision id and preserves the previous revision', async () => {
    const first = await seed(store, [{ path: 'src/main.tsx', content: 'old' }])

    const second = await store.writeRevision({
      chatId: CHAT_ID,
      projectKind: 'experiment-lab',
      files: [{ path: 'src/main.tsx', content: 'new' }],
      expectedPreviousRevisionId: first.revisionId,
    })

    expect((second as { revisionId: string }).revisionId).not.toBe(
      (first as { revisionId: string }).revisionId,
    )
    expect(second.previousRevisionId).toBe(first.revisionId)
    await expect(store.getLatestRevision(CHAT_ID)).resolves.toMatchObject({
      revisionId: second.revisionId,
      files: { 'src/main.tsx': 'new' },
    })
    // The prior revision is still readable for recovery.
    await expect(store.getRevision(first.revisionId)).resolves.toMatchObject({
      files: { 'src/main.tsx': 'old' },
    })
  })

  it('replaces the complete manifest, so a removed file is absent from the new revision', async () => {
    const first = await seed(store, [
      { path: 'src/main.tsx', content: 'main' },
      { path: 'src/legacy.ts', content: 'export const dead = true' },
    ])

    const second = await store.writeRevision({
      chatId: CHAT_ID,
      projectKind: 'experiment-lab',
      files: [{ path: 'src/main.tsx', content: 'main' }],
      expectedPreviousRevisionId: first.revisionId,
    })

    expect(Object.keys(second.files)).toEqual(['src/main.tsx'])
    expect(second.files['src/legacy.ts']).toBeUndefined()
    expect(second.manifest.map((entry) => entry.path)).toEqual(['src/main.tsx'])
    // ...and the old revision still has it, because revisions are immutable.
    await expect(store.getRevision(first.revisionId)).resolves.toMatchObject({
      files: { 'src/legacy.ts': 'export const dead = true' },
    })
  })

  it('keeps drafts isolated by chat id', async () => {
    await seed(store, [{ path: 'src/main.tsx', content: 'chat one' }])
    await store.writeRevision({
      chatId: 'other-chat',
      projectKind: 'experiment-lab',
      files: [{ path: 'src/main.tsx', content: 'chat two' }],
      expectedPreviousRevisionId: null,
    })

    await expect(store.getLatestRevision(CHAT_ID)).resolves.toMatchObject({
      files: { 'src/main.tsx': 'chat one' },
    })
    await expect(store.getLatestRevision('other-chat')).resolves.toMatchObject({
      files: { 'src/main.tsx': 'chat two' },
    })
  })

  it('has no latest revision for a chat that was never written', async () => {
    await expect(store.getLatestRevision('unknown-chat')).resolves.toBeNull()
  })

  it('gives identical file sets the same content hash and different ones a different hash', async () => {
    const first = await seed(store, [{ path: 'src/main.tsx', content: 'same' }])
    const second = await store.writeRevision({
      chatId: CHAT_ID,
      projectKind: 'experiment-lab',
      files: [{ path: 'src/main.tsx', content: 'same' }],
      expectedPreviousRevisionId: first.revisionId,
    })
    const third = await store.writeRevision({
      chatId: CHAT_ID,
      projectKind: 'experiment-lab',
      files: [{ path: 'src/main.tsx', content: 'different' }],
      expectedPreviousRevisionId: second.revisionId,
    })

    expect(second.contentHash).toBe(first.contentHash)
    expect(third.contentHash).not.toBe(first.contentHash)
  })

  describe('compare-and-set', () => {
    it('rejects a stale expected previous revision id as a conflict', async () => {
      const first = await seed(store)
      await store.writeRevision({
        chatId: CHAT_ID,
        projectKind: 'experiment-lab',
        files: [{ path: 'src/main.tsx', content: 'second writer' }],
        expectedPreviousRevisionId: first.revisionId,
      })

      await expect(
        store.writeRevision({
          chatId: CHAT_ID,
          projectKind: 'experiment-lab',
          files: [{ path: 'src/main.tsx', content: 'stale writer' }],
          expectedPreviousRevisionId: first.revisionId,
        }),
      ).rejects.toBeInstanceOf(DraftRevisionConflictError)

      await expect(store.getLatestRevision(CHAT_ID)).resolves.toMatchObject({
        files: { 'src/main.tsx': 'second writer' },
      })
    })

    it('rejects a write that expects a revision when the chat has none', async () => {
      await expect(
        store.writeRevision({
          chatId: 'fresh-chat',
          projectKind: 'experiment-lab',
          files: [{ path: 'src/main.tsx', content: 'x' }],
          expectedPreviousRevisionId: 'revision-that-never-existed',
        }),
      ).rejects.toBeInstanceOf(DraftRevisionConflictError)

      await expect(store.getLatestRevision('fresh-chat')).resolves.toBeNull()
    })

    it('rejects a second first-write that expects no previous revision', async () => {
      const first = await seed(store)

      await expect(
        store.writeRevision({
          chatId: CHAT_ID,
          projectKind: 'experiment-lab',
          files: [{ path: 'src/main.tsx', content: 'clobber' }],
          expectedPreviousRevisionId: null,
        }),
      ).rejects.toBeInstanceOf(DraftRevisionConflictError)

      await expect(store.getLatestRevision(CHAT_ID)).resolves.toMatchObject({
        revisionId: first.revisionId,
      })
    })
  })

  describe('whole-write validation', () => {
    it('rejects the entire write when one path is invalid, leaving the prior revision unchanged', async () => {
      const first = await seed(store, [{ path: 'src/main.tsx', content: 'good' }])

      await expect(
        store.writeRevision({
          chatId: CHAT_ID,
          projectKind: 'experiment-lab',
          files: [
            { path: 'src/main.tsx', content: 'would-be-new' },
            { path: '../escape.ts', content: 'nope' },
          ],
          expectedPreviousRevisionId: first.revisionId,
        }),
      ).rejects.toBeInstanceOf(DraftRevisionValidationError)

      await expect(store.getLatestRevision(CHAT_ID)).resolves.toMatchObject({
        revisionId: first.revisionId,
        files: { 'src/main.tsx': 'good' },
      })
    })

    it('rejects duplicate paths in one write', async () => {
      await expect(
        store.writeRevision({
          chatId: CHAT_ID,
          projectKind: 'experiment-lab',
          files: [
            { path: 'src/main.tsx', content: 'first' },
            { path: 'src\\main.tsx', content: 'second' },
          ],
          expectedPreviousRevisionId: null,
        }),
      ).rejects.toThrow(/[Dd]uplicate/)

      await expect(store.getLatestRevision(CHAT_ID)).resolves.toBeNull()
    })

    it('rejects an empty file set', async () => {
      await expect(
        store.writeRevision({
          chatId: CHAT_ID,
          projectKind: 'experiment-lab',
          files: [],
          expectedPreviousRevisionId: null,
        }),
      ).rejects.toBeInstanceOf(DraftRevisionValidationError)
    })

    it('rejects an unknown project kind', async () => {
      await expect(
        store.writeRevision({
          chatId: CHAT_ID,
          projectKind: 'arcade' as never,
          files: [{ path: 'src/main.tsx', content: 'x' }],
          expectedPreviousRevisionId: null,
        }),
      ).rejects.toBeInstanceOf(DraftRevisionValidationError)
    })

    it('rejects a file larger than the per-file limit, leaving the prior revision unchanged', async () => {
      const first = await seed(store, [{ path: 'src/main.tsx', content: 'good' }])
      const tooBig = 'x'.repeat(DRAFT_REVISION_LIMITS.maxFileBytes + 1)

      await expect(
        store.writeRevision({
          chatId: CHAT_ID,
          projectKind: 'experiment-lab',
          files: [{ path: 'src/main.tsx', content: tooBig }],
          expectedPreviousRevisionId: first.revisionId,
        }),
      ).rejects.toThrow(/exceeds the .* file size limit|per-file/i)

      await expect(store.getLatestRevision(CHAT_ID)).resolves.toMatchObject({
        revisionId: first.revisionId,
        files: { 'src/main.tsx': 'good' },
      })
    })

    it('accepts a file exactly at the per-file limit', async () => {
      const exact = 'x'.repeat(DRAFT_REVISION_LIMITS.maxFileBytes)

      const revision = await store.writeRevision({
        chatId: CHAT_ID,
        projectKind: 'experiment-lab',
        files: [{ path: 'src/main.tsx', content: exact }],
        expectedPreviousRevisionId: null,
      })

      expect(revision.manifest[0].size).toBe(DRAFT_REVISION_LIMITS.maxFileBytes)
    })

    it('rejects a write whose files individually fit but together exceed the total limit', async () => {
      const chunk = 'x'.repeat(DRAFT_REVISION_LIMITS.maxFileBytes)
      const fileCount =
        Math.ceil(DRAFT_REVISION_LIMITS.maxTotalBytes / DRAFT_REVISION_LIMITS.maxFileBytes) +
        1

      await expect(
        store.writeRevision({
          chatId: CHAT_ID,
          projectKind: 'experiment-lab',
          files: Array.from({ length: fileCount }, (_, index) => ({
            path: `src/part-${index}.ts`,
            content: chunk,
          })),
          expectedPreviousRevisionId: null,
        }),
      ).rejects.toThrow(/total/i)

      await expect(store.getLatestRevision(CHAT_ID)).resolves.toBeNull()
    })

    it('rejects a write with more files than the file-count limit', async () => {
      await expect(
        store.writeRevision({
          chatId: CHAT_ID,
          projectKind: 'experiment-lab',
          files: Array.from(
            { length: DRAFT_REVISION_LIMITS.maxFileCount + 1 },
            (_, index) => ({ path: `src/file-${index}.ts`, content: 'x' }),
          ),
          expectedPreviousRevisionId: null,
        }),
      ).rejects.toThrow(/files/i)

      await expect(store.getLatestRevision(CHAT_ID)).resolves.toBeNull()
    })
  })
})

describe('writeLearnLoopFiles tool', () => {
  let store: DraftRevisionStore

  beforeEach(() => {
    store = newStore()
  })

  it('writes files into a new revision for the current chat', async () => {
    const tools = createGameTools({
      chatId: CHAT_ID,
      clerkUserId: 'user-1',
      draftStore: store,
    })

    const result = await tools.writeLearnLoopFiles.execute({
      kind: 'experiment-lab',
      files: [{ path: 'tests/missions.test.ts', content: 'test("missions", () => {})' }],
    })

    expect(result).toMatchObject({
      ok: true,
      revisionId: expect.any(String),
      files: [{ path: 'tests/missions.test.ts' }],
    })
    await expect(store.getLatestRevision(CHAT_ID)).resolves.toMatchObject({
      projectKind: 'experiment-lab',
      files: { 'tests/missions.test.ts': 'test("missions", () => {})' },
    })
  })

  it('chains the next write onto the revision it just created', async () => {
    const tools = createGameTools({
      chatId: CHAT_ID,
      clerkUserId: 'user-1',
      draftStore: store,
    })

    const first = await tools.writeLearnLoopFiles.execute({
      kind: 'experiment-lab',
      files: [{ path: 'src/main.tsx', content: 'one' }],
    })
    const second = await tools.writeLearnLoopFiles.execute({
      kind: 'experiment-lab',
      files: [{ path: 'src/main.tsx', content: 'two' }],
    })

    expect((second as { revisionId: string }).revisionId).not.toBe(
      (first as { revisionId: string }).revisionId,
    )
    await expect(store.getLatestRevision(CHAT_ID)).resolves.toMatchObject({
      files: { 'src/main.tsx': 'two' },
    })
  })

  it('reports an invalid write without changing the draft', async () => {
    const tools = createGameTools({
      chatId: CHAT_ID,
      clerkUserId: 'user-1',
      draftStore: store,
    })

    await tools.writeLearnLoopFiles.execute({
      kind: 'experiment-lab',
      files: [{ path: 'src/main.tsx', content: 'keep me' }],
    })

    await expect(
      tools.writeLearnLoopFiles.execute({
        kind: 'experiment-lab',
        files: [{ path: 'src/main.exe', content: 'nope' }],
      }),
    ).rejects.toThrow(/Unsupported/)

    await expect(store.getLatestRevision(CHAT_ID)).resolves.toMatchObject({
      files: { 'src/main.tsx': 'keep me' },
    })
  })
})
