import { beforeEach, describe, expect, it, vi } from 'vitest'

const getChatMetadata = vi.fn()
const addGameVersion = vi.fn()
const updateChatTitle = vi.fn()
const updateChatLatestHtml = vi.fn()
const setGameVersionDemoUrl = vi.fn()
const uploadGameHtml = vi.fn()
const uploadTextObject = vi.fn(
  async ({ path }: { path: string; body: string; contentType: string }) => ({
    path,
    url: `https://pub-test.r2.dev/${path}`,
  }),
)
const bundleLearnLoopDraft = vi.fn()
const formatLearnLoopBuildError = vi.fn((error: unknown) =>
  error instanceof Error ? error.message : String(error),
)

vi.mock('@/lib/db/queries', () => ({
  getChatMetadata: (...a: unknown[]) => getChatMetadata(...a),
  addGameVersion: (...a: unknown[]) => addGameVersion(...a),
  updateChatTitle: (...a: unknown[]) => updateChatTitle(...a),
  updateChatLatestHtml: (...a: unknown[]) => updateChatLatestHtml(...a),
  setGameVersionDemoUrl: (...a: unknown[]) => setGameVersionDemoUrl(...a),
}))

vi.mock('@/lib/storage', () => ({
  uploadGameHtml: (...a: unknown[]) => uploadGameHtml(...a),
  uploadTextObject: (input: { path: string; body: string; contentType: string }) =>
    uploadTextObject(input),
}))

vi.mock('@/lib/agent/learn-loop-bundler', () => ({
  bundleLearnLoopDraft: (...a: unknown[]) => bundleLearnLoopDraft(...a),
  formatLearnLoopBuildError: (error: unknown) => formatLearnLoopBuildError(error),
}))

// Avoid the filesystem-reading side effects of the real skills module.
vi.mock('@/lib/agent/skills', () => ({
  SKILLS_DIR: '/tmp/skills',
}))

import {
  createDraftRevisionStore,
  createInMemoryDraftRevisionBackend,
  type DraftRevisionStore,
} from '@/lib/agent/draft-revision-store'
import { createGameTools } from '@/lib/agent/tools'
import type { ProjectKind } from '@/lib/agent/project-contract.mjs'

const CHAT_ID = 'chat-123'
const USER_ID = 'user-abc'
const DEMO_URL =
  'https://example.supabase.co/storage/v1/object/public/GameBot/chat-123/abc.html'

let draftStore: DraftRevisionStore

function getPublishGame() {
  const tools = createGameTools({ chatId: CHAT_ID, clerkUserId: USER_ID })
  return tools.publishGame
}

/** Seed the chat's draft with one revision, the way the agent's write tool does. */
function seedDraft(
  files: Array<{ path: string; content: string }>,
  kind: ProjectKind = 'sandbox-lab',
) {
  return draftStore.writeRevision({
    chatId: CHAT_ID,
    projectKind: kind,
    files,
    expectedPreviousRevisionId: null,
  })
}

describe('publishGame', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getChatMetadata.mockResolvedValue({ id: CHAT_ID })
    addGameVersion.mockResolvedValue({ id: 'version-1' })
    updateChatTitle.mockResolvedValue({ id: CHAT_ID })
    updateChatLatestHtml.mockResolvedValue({ id: CHAT_ID })
    setGameVersionDemoUrl.mockResolvedValue({ id: 'version-1', demoUrl: DEMO_URL })
    uploadGameHtml.mockResolvedValue({ url: DEMO_URL, path: 'chat-123/abc.html' })
    uploadTextObject.mockImplementation(
      async ({ path }: { path: string; body: string; contentType: string }) => ({
        path,
        url: `https://pub-test.r2.dev/${path}`,
      }),
    )
    bundleLearnLoopDraft.mockResolvedValue('<html>learn loop</html>')
    draftStore = createDraftRevisionStore(createInMemoryDraftRevisionBackend())
  })

  it('writes the version + chat html, uploads, and persists the returned demo url', async () => {
    const publishGame = getPublishGame()

    const result = await publishGame.execute({
      title: 'My Game',
      html: '<html>game</html>',
    })

    expect(addGameVersion).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      title: 'My Game',
      html: '<html>game</html>',
    })
    expect(updateChatLatestHtml).toHaveBeenCalledWith({
      id: CHAT_ID,
      clerkUserId: USER_ID,
      latestHtml: '<html>game</html>',
    })
    expect(uploadGameHtml).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      html: '<html>game</html>',
    })
    expect(setGameVersionDemoUrl).toHaveBeenCalledWith({
      versionId: 'version-1',
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      demoUrl: DEMO_URL,
    })

    expect(result).toMatchObject({ ok: true, versionId: 'version-1', demoUrl: DEMO_URL })
  })

  it('surfaces a storage failure as an error instead of a silent published-but-blank state', async () => {
    uploadGameHtml.mockRejectedValue(new Error('upload exploded'))
    const publishGame = getPublishGame()

    await expect(
      publishGame.execute({ title: 'My Game', html: '<html>game</html>' }),
    ).rejects.toThrow(/upload exploded/)

    // The demo url is never persisted when upload fails.
    expect(setGameVersionDemoUrl).not.toHaveBeenCalled()
  })
})

describe('publishLearnLoopGame', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    draftStore = createDraftRevisionStore(createInMemoryDraftRevisionBackend())
    getChatMetadata.mockResolvedValue({ id: CHAT_ID })
    addGameVersion.mockResolvedValue({ id: 'version-learn-loop' })
    setGameVersionDemoUrl.mockResolvedValue({ id: 'version-learn-loop', demoUrl: DEMO_URL })
    uploadGameHtml.mockResolvedValue({ url: DEMO_URL, path: 'chat-123/learn-loop.html' })
    uploadTextObject.mockImplementation(
      async ({ path }: { path: string; body: string; contentType: string }) => ({
        path,
        url: `https://pub-test.r2.dev/${path}`,
      }),
    )
    bundleLearnLoopDraft.mockResolvedValue('<html>learn loop</html>')
  })

  it('persists source, bundles, uploads final HTML, and stores source metadata', async () => {
    const revision = await seedDraft([{ path: 'src/main.tsx', content: 'main' }])
    const tools = createGameTools({
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      draftStore,
    })

    const result = await tools.publishLearnLoopGame.execute({
      title: 'Learn Loop Lab',
      kind: 'sandbox-lab',
    })

    expect(uploadTextObject).toHaveBeenCalledWith(
      expect.objectContaining({
        path: expect.stringMatching(
          /^learn-loop-sources\/chat-123\/.+\/src\/main\.tsx$/,
        ),
        body: 'main',
      }),
    )
    // Persistence and bundling both received the *same* resolved revision, and
    // the kind rides on it rather than being re-declared to the gate.
    expect(bundleLearnLoopDraft).toHaveBeenCalledWith({
      revision: expect.objectContaining({
        revisionId: revision.revisionId,
        projectKind: 'sandbox-lab',
        files: { 'src/main.tsx': 'main' },
      }),
      title: 'Learn Loop Lab',
    })
    expect(addGameVersion).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      title: 'Learn Loop Lab',
      html: '<html>learn loop</html>',
      sourceSnapshotId: expect.any(String),
      sourceManifestKey: expect.stringMatching(
        /^learn-loop-sources\/chat-123\/.+\/manifest\.json$/,
      ),
      sourceManifestUrl: expect.stringMatching(
        /^https:\/\/pub-test\.r2\.dev\/learn-loop-sources\/chat-123\/.+\/manifest\.json$/,
      ),
    })
    expect(uploadGameHtml).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      html: '<html>learn loop</html>',
    })
    expect(setGameVersionDemoUrl).toHaveBeenCalledWith({
      versionId: 'version-learn-loop',
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      demoUrl: DEMO_URL,
    })
    expect(result).toMatchObject({
      ok: true,
      versionId: 'version-learn-loop',
      demoUrl: DEMO_URL,
      snapshot: { manifestKey: expect.stringContaining('/manifest.json') },
    })
  })

  it('publishes the latest revision, not an earlier one, and never a file it dropped', async () => {
    const first = await seedDraft([
      { path: 'src/main.tsx', content: 'v1' },
      { path: 'src/legacy.ts', content: 'export const dead = true' },
    ])
    await draftStore.writeRevision({
      chatId: CHAT_ID,
      projectKind: 'sandbox-lab',
      files: [{ path: 'src/main.tsx', content: 'v2' }],
      expectedPreviousRevisionId: first.revisionId,
    })
    const tools = createGameTools({
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      draftStore,
    })

    await tools.publishLearnLoopGame.execute({ title: 'Latest', kind: 'sandbox-lab' })

    const bundled = bundleLearnLoopDraft.mock.calls.at(-1)?.[0] as {
      revision: { files: Record<string, string> }
    }
    expect(bundled.revision.files).toEqual({ 'src/main.tsx': 'v2' })
    // The archived sources match the bundled revision exactly.
    expect(uploadTextObject).not.toHaveBeenCalledWith(
      expect.objectContaining({ path: expect.stringContaining('src/legacy.ts') }),
    )
  })

  it('refuses to publish when the chat has no draft revision', async () => {
    const tools = createGameTools({
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      draftStore,
    })

    await expect(
      tools.publishLearnLoopGame.execute({ title: 'Nothing', kind: 'sandbox-lab' }),
    ).rejects.toThrow(/no Learn Loop draft revision/)
    expect(bundleLearnLoopDraft).not.toHaveBeenCalled()
    expect(addGameVersion).not.toHaveBeenCalled()
  })

  it('refuses to publish a revision written for a different engine kind', async () => {
    await seedDraft([{ path: 'src/main.tsx', content: 'main' }], 'experiment-lab')
    const tools = createGameTools({
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      draftStore,
    })

    await expect(
      tools.publishLearnLoopGame.execute({ title: 'Mismatch', kind: 'sandbox-lab' }),
    ).rejects.toThrow(/written as a experiment-lab project/)
    expect(bundleLearnLoopDraft).not.toHaveBeenCalled()
    expect(addGameVersion).not.toHaveBeenCalled()
  })

  it('returns a build error with snapshot metadata and does not publish final HTML', async () => {
    await seedDraft([{ path: 'src/main.tsx', content: 'broken' }], 'experiment-lab')
    bundleLearnLoopDraft.mockRejectedValue(new Error('vite exploded'))
    const tools = createGameTools({
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      draftStore,
    })

    const result = await tools.publishLearnLoopGame.execute({
      title: 'Broken Lab',
      kind: 'experiment-lab',
    })

    expect(result).toMatchObject({
      ok: false,
      error: 'vite exploded',
      snapshot: { manifestKey: expect.stringContaining('/manifest.json') },
    })
    expect(addGameVersion).not.toHaveBeenCalled()
    expect(uploadGameHtml).not.toHaveBeenCalled()
    expect(setGameVersionDemoUrl).not.toHaveBeenCalled()
  })

  describe('tool boundary', () => {
    function parseInput(input: unknown) {
      const tools = createGameTools({
        chatId: CHAT_ID,
        clerkUserId: USER_ID,
        draftStore,
      })
      return tools.publishLearnLoopGame.inputSchema.safeParse(input)
    }

    it('refuses to start without a declared kind', () => {
      const result = parseInput({ title: 'No Kind Lab' })

      expect(result.success).toBe(false)
    })

    it('refuses a kind the studio cannot build', () => {
      const result = parseInput({ title: 'Arcade Lab', kind: 'arcade' })

      expect(result.success).toBe(false)
    })

    it('accepts each supported kind', () => {
      expect(parseInput({ title: 'A', kind: 'sandbox-lab' }).success).toBe(true)
      expect(parseInput({ title: 'A', kind: 'experiment-lab' }).success).toBe(true)
    })
  })
})
