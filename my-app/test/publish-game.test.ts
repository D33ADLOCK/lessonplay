import { beforeEach, describe, expect, it, vi } from 'vitest'

const getChatMetadata = vi.fn()
const addGameVersion = vi.fn()
const updateChatTitle = vi.fn()
const updateChatLatestHtml = vi.fn()
const getGameVersionByIdempotencyKey = vi.fn()
const markPublicationUploading = vi.fn()
const commitPublicationReady = vi.fn()
const markPublicationFailed = vi.fn()
const getLatestGameVersion = vi.fn()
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
  getGameVersionByIdempotencyKey: (...a: unknown[]) =>
    getGameVersionByIdempotencyKey(...a),
  markPublicationUploading: (...a: unknown[]) => markPublicationUploading(...a),
  commitPublicationReady: (...a: unknown[]) => commitPublicationReady(...a),
  markPublicationFailed: (...a: unknown[]) => markPublicationFailed(...a),
  getLatestGameVersion: (...a: unknown[]) => getLatestGameVersion(...a),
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
import {
  assertPublicationTransition,
  canPublicationTransition,
  createInMemoryPublicationStore,
  createPublicationWorkflow,
  derivePublicationIdempotencyKey,
  PublicationArtifactError,
  type UploadPublishedHtml,
} from '@/lib/agent/publication-workflow'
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
    getGameVersionByIdempotencyKey.mockResolvedValue(undefined)
    markPublicationUploading.mockResolvedValue({ id: 'version-1' })
    markPublicationFailed.mockResolvedValue({ id: 'version-1' })
    commitPublicationReady.mockResolvedValue({ id: 'version-1', demoUrl: DEMO_URL })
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

    // The row is created already carrying its publication state: it enters the
    // table as `uploading`, never as something that looks finished.
    expect(addGameVersion).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      title: 'My Game',
      html: '<html>game</html>',
      status: 'uploading',
      idempotencyKey: expect.any(String),
      draftRevisionId: null,
    })
    // Chat pointers are never written ahead of `ready`; they move only in the
    // final commit, so the chat cannot advertise a game that isn't playable.
    expect(updateChatLatestHtml).not.toHaveBeenCalled()
    expect(uploadGameHtml).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      html: '<html>game</html>',
    })
    expect(commitPublicationReady).toHaveBeenCalledWith({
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
    expect(commitPublicationReady).not.toHaveBeenCalled()
    // ...and the attempt is durably marked failed with the reason.
    expect(markPublicationFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        versionId: 'version-1',
        failureReason: expect.stringContaining('upload exploded'),
      }),
    )
  })
})

describe('publishLearnLoopGame', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    draftStore = createDraftRevisionStore(createInMemoryDraftRevisionBackend())
    getChatMetadata.mockResolvedValue({ id: CHAT_ID })
    addGameVersion.mockResolvedValue({ id: 'version-learn-loop' })
    getGameVersionByIdempotencyKey.mockResolvedValue(undefined)
    markPublicationUploading.mockResolvedValue({ id: 'version-learn-loop' })
    markPublicationFailed.mockResolvedValue({ id: 'version-learn-loop' })
    commitPublicationReady.mockResolvedValue({
      id: 'version-learn-loop',
      demoUrl: DEMO_URL,
    })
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
      status: 'uploading',
      idempotencyKey: expect.any(String),
      draftRevisionId: revision.revisionId,
    })
    expect(uploadGameHtml).toHaveBeenCalledWith({
      chatId: CHAT_ID,
      html: '<html>learn loop</html>',
    })
    expect(commitPublicationReady).toHaveBeenCalledWith({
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
    expect(commitPublicationReady).not.toHaveBeenCalled()
  })

  it('reuses the same source checkpoint when a bundle retry fails again', async () => {
    const revision = await seedDraft([{ path: 'src/main.tsx', content: 'broken' }])
    bundleLearnLoopDraft.mockRejectedValue(new Error('vite exploded'))
    const tools = createGameTools({
      chatId: CHAT_ID,
      clerkUserId: USER_ID,
      draftStore,
    })

    await tools.publishLearnLoopGame.execute({
      title: 'Broken Lab',
      kind: 'sandbox-lab',
    })
    await tools.publishLearnLoopGame.execute({
      title: 'Broken Lab',
      kind: 'sandbox-lab',
    })

    const paths = uploadTextObject.mock.calls.map(
      ([input]) => (input as { path: string }).path,
    )
    expect(new Set(paths)).toEqual(
      new Set([
        `learn-loop-sources/${CHAT_ID}/${revision.revisionId}/src/main.tsx`,
        `learn-loop-sources/${CHAT_ID}/${revision.revisionId}/manifest.json`,
      ]),
    )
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

/**
 * The publication workflow itself, driven against the in-memory store the app
 * falls back to when no database is configured. These assert *observable
 * outcomes* — the resulting status, whether the version is playable, whether a
 * retry duplicated it — rather than the internal ordering of steps.
 */
describe('PublicationWorkflow', () => {
  const WORKFLOW_CHAT = 'chat-workflow'

  function setup({
    upload = vi.fn<UploadPublishedHtml>(async () => ({
      url: DEMO_URL,
      path: 'chat-workflow/a.html',
    })),
  }: {
    upload?: ReturnType<typeof vi.fn<UploadPublishedHtml>>
  } = {}) {
    const store = createInMemoryPublicationStore()
    const workflow = createPublicationWorkflow({ store, uploadHtml: upload })
    return { store, workflow, upload }
  }

  function publishInput(overrides: Record<string, unknown> = {}) {
    return {
      chatId: WORKFLOW_CHAT,
      clerkUserId: USER_ID,
      title: 'Workflow Game',
      intent: 'publish-learn-loop' as const,
      draftRevisionId: 'revision-1',
      contentHash: 'content-hash-1',
      produceArtifact: vi.fn(async () => ({ html: '<html>built</html>' })),
      ...overrides,
    }
  }

  it('ends a successful run in ready with a demo url', async () => {
    const { workflow, store } = setup()

    const result = await workflow.publish(publishInput())

    expect(result).toMatchObject({ status: 'ready', demoUrl: DEMO_URL })
    const playable = await store.getPlayableVersion({
      chatId: WORKFLOW_CHAT,
      clerkUserId: USER_ID,
    })
    expect(playable).toMatchObject({ status: 'ready', demoUrl: DEMO_URL })
  })

  it('records storage keys written before a build failure, which has no version row to hold them', async () => {
    const { workflow, store } = setup()
    const produceArtifact = vi.fn(async () => {
      throw new PublicationArtifactError('vite exploded', {
        abandonedObjectKeys: [
          `learn-loop-sources/${WORKFLOW_CHAT}/revision-1/src/main.tsx`,
          `learn-loop-sources/${WORKFLOW_CHAT}/revision-1/manifest.json`,
        ],
      })
    })

    const result = await workflow.publish(publishInput({ produceArtifact }))

    expect(result).toMatchObject({ status: 'failed', failedStage: 'validating' })
    // No row exists to carry the keys, so without the rowless record the two
    // objects already in the bucket would be unreachable by any cleanup path.
    expect(result.status === 'failed' && result.versionId).toBeNull()
    expect(await store.listVersions(WORKFLOW_CHAT)).toHaveLength(0)
    expect(await store.listRowlessAbandonedObjects()).toEqual([
      {
        chatId: WORKFLOW_CHAT,
        objectKey: `learn-loop-sources/${WORKFLOW_CHAT}/revision-1/src/main.tsx`,
      },
      {
        chatId: WORKFLOW_CHAT,
        objectKey: `learn-loop-sources/${WORKFLOW_CHAT}/revision-1/manifest.json`,
      },
    ])
  })

  it('does not record anything when the build fails before writing storage', async () => {
    const { workflow, store } = setup()
    const produceArtifact = vi.fn(async () => {
      throw new Error('no draft to build')
    })

    await workflow.publish(publishInput({ produceArtifact }))

    expect(await store.listRowlessAbandonedObjects()).toEqual([])
  })

  it('leaves an upload failure as failed, and never playable', async () => {
    const upload = vi.fn(async () => {
      throw new Error('r2 is down')
    })
    const { workflow, store } = setup({ upload })

    const result = await workflow.publish(publishInput())

    expect(result).toMatchObject({
      status: 'failed',
      failedStage: 'uploading',
      failureReason: expect.stringContaining('r2 is down'),
    })
    // The version row exists (upload failed *after* it was created) but is not
    // playable: no half-published state is ever served.
    expect(await store.listVersions(WORKFLOW_CHAT)).toHaveLength(1)
    expect(
      await store.getPlayableVersion({
        chatId: WORKFLOW_CHAT,
        clerkUserId: USER_ID,
      }),
    ).toBeUndefined()
  })

  it('preserves the original publication error when recording the failure also loses the database', async () => {
    const store = createInMemoryPublicationStore()
    const commitError = new Error(
      'write CONNECTION_CLOSED aws-1-ap-northeast-1.pooler.supabase.com:6543',
    )
    const recordError = new Error('database is still unavailable')
    const markFailed = vi.fn(async () => {
      throw recordError
    })
    const workflow = createPublicationWorkflow({
      store: {
        ...store,
        commitReady: vi.fn(async () => {
          throw commitError
        }),
        markFailed,
      },
      uploadHtml: vi.fn(async () => ({ url: DEMO_URL })),
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const result = await workflow.publish(publishInput())

      expect(result).toMatchObject({
        status: 'failed',
        failedStage: 'uploading',
        failureReason: commitError.message,
        cause: commitError,
      })
      expect(markFailed).toHaveBeenCalledOnce()
      expect(consoleError).toHaveBeenCalledWith(
        'Failed to record publication failure',
        recordError,
      )
    } finally {
      consoleError.mockRestore()
    }
  })

  it('records a reason and an abandoned-object record on a failed attempt', async () => {
    const upload = vi.fn(async () => {
      throw new Error('r2 is down')
    })
    const { workflow, store } = setup({ upload })

    await workflow.publish(
      publishInput({
        produceArtifact: vi.fn(async () => ({
          html: '<html>built</html>',
          abandonedObjectKeys: ['learn-loop-sources/chat-workflow/s1/manifest.json'],
        })),
      }),
    )

    const [version] = await store.listVersions(WORKFLOW_CHAT)
    expect(version).toMatchObject({
      status: 'failed',
      failureReason: expect.stringContaining('r2 is down'),
      abandonedObjectKeys: ['learn-loop-sources/chat-workflow/s1/manifest.json'],
    })
    // The record a reconciliation pass (issue #105) reads.
    expect(await store.listAbandonedAttempts()).toEqual([
      expect.objectContaining({
        versionId: version.versionId,
        chatId: WORKFLOW_CHAT,
        objectKeys: ['learn-loop-sources/chat-workflow/s1/manifest.json'],
        failureReason: expect.stringContaining('r2 is down'),
      }),
    ])
  })

  it('retries under the same idempotency key without creating a second version', async () => {
    let failNext = true
    const upload = vi.fn(async () => {
      if (failNext) {
        failNext = false
        throw new Error('transient blip')
      }
      return { url: DEMO_URL, path: 'chat-workflow/a.html' }
    })
    const { workflow, store } = setup({ upload })
    const produceArtifact = vi.fn(async () => ({ html: '<html>built</html>' }))

    const first = await workflow.publish(publishInput({ produceArtifact }))
    const second = await workflow.publish(publishInput({ produceArtifact }))

    expect(first.status).toBe('failed')
    expect(second).toMatchObject({ status: 'ready', demoUrl: DEMO_URL, resumed: true })
    expect(first.idempotencyKey).toBe(second.idempotencyKey)
    // One attempt, one final state — no duplicate version history.
    const versions = await store.listVersions(WORKFLOW_CHAT)
    expect(versions).toHaveLength(1)
    expect(versions[0]).toMatchObject({ status: 'ready', failureReason: null })
    // The retry resumed from the upload step: the bundle was not rebuilt.
    expect(produceArtifact).toHaveBeenCalledTimes(1)
    // ...and the abandoned-object record is retired once the attempt lands.
    expect(await store.listAbandonedAttempts()).toEqual([])
  })

  it('resumes an attempt interrupted while it was uploading', async () => {
    const { workflow, store, upload } = setup()
    const input = publishInput()
    const idempotencyKey = derivePublicationIdempotencyKey({
      chatId: input.chatId,
      intent: input.intent,
      draftRevisionId: input.draftRevisionId,
      contentHash: input.contentHash,
      title: input.title,
    })
    await store.createAttempt({
      chatId: input.chatId,
      clerkUserId: input.clerkUserId,
      title: input.title,
      html: '<html>already built</html>',
      status: 'uploading',
      idempotencyKey,
      draftRevisionId: input.draftRevisionId,
    })

    const result = await workflow.publish(input)

    expect(result).toMatchObject({ status: 'ready', resumed: true })
    expect(input.produceArtifact).not.toHaveBeenCalled()
    expect(upload).toHaveBeenCalledWith({
      chatId: WORKFLOW_CHAT,
      html: '<html>already built</html>',
    })
  })

  it('does not upload when an existing attempt cannot be re-armed', async () => {
    const baseStore = createInMemoryPublicationStore()
    const upload = vi.fn<UploadPublishedHtml>(async () => ({ url: DEMO_URL }))
    const input = publishInput()
    const idempotencyKey = derivePublicationIdempotencyKey({
      chatId: input.chatId,
      intent: input.intent,
      draftRevisionId: input.draftRevisionId,
      contentHash: input.contentHash,
      title: input.title,
    })
    await baseStore.createAttempt({
      chatId: input.chatId,
      clerkUserId: input.clerkUserId,
      title: input.title,
      html: '<html>already built</html>',
      status: 'uploading',
      idempotencyKey,
      draftRevisionId: input.draftRevisionId,
    })
    const workflow = createPublicationWorkflow({
      store: { ...baseStore, markUploading: vi.fn(async () => undefined) },
      uploadHtml: upload,
    })

    const result = await workflow.publish(input)

    expect(result).toMatchObject({
      status: 'failed',
      failureReason: expect.stringContaining('could not be re-armed'),
    })
    expect(upload).not.toHaveBeenCalled()
  })

  it('returns the already-ready attempt instead of republishing it', async () => {
    const { workflow, store, upload } = setup()
    const produceArtifact = vi.fn(async () => ({ html: '<html>built</html>' }))

    const first = await workflow.publish(publishInput({ produceArtifact }))
    const second = await workflow.publish(publishInput({ produceArtifact }))

    expect(second).toMatchObject({
      status: 'ready',
      versionId: first.versionId,
      demoUrl: DEMO_URL,
    })
    expect(upload).toHaveBeenCalledTimes(1)
    expect(produceArtifact).toHaveBeenCalledTimes(1)
    expect(await store.listVersions(WORKFLOW_CHAT)).toHaveLength(1)
  })

  it('never reaches ready when validation fails, and writes no version row', async () => {
    const { workflow, store } = setup()

    const result = await workflow.publish(
      publishInput({
        produceArtifact: vi.fn(async () => {
          throw new Error('vite exploded')
        }),
      }),
    )

    expect(result).toMatchObject({
      status: 'failed',
      failedStage: 'validating',
      versionId: null,
    })
    expect(await store.listVersions(WORKFLOW_CHAT)).toHaveLength(0)
  })

  it('derives the same idempotency key for the same revision and intent', () => {
    const key = derivePublicationIdempotencyKey({
      chatId: WORKFLOW_CHAT,
      intent: 'publish-learn-loop',
      draftRevisionId: 'revision-1',
      contentHash: 'hash',
      title: 'Same',
    })

    expect(
      derivePublicationIdempotencyKey({
        chatId: WORKFLOW_CHAT,
        intent: 'publish-learn-loop',
        draftRevisionId: 'revision-1',
        contentHash: 'hash',
        title: 'Same',
      }),
    ).toBe(key)
    // A different revision is a different attempt.
    expect(
      derivePublicationIdempotencyKey({
        chatId: WORKFLOW_CHAT,
        intent: 'publish-learn-loop',
        draftRevisionId: 'revision-2',
        contentHash: 'hash',
        title: 'Same',
      }),
    ).not.toBe(key)
    // ...and so is a different intent for the same bytes.
    expect(
      derivePublicationIdempotencyKey({
        chatId: WORKFLOW_CHAT,
        intent: 'publish-html',
        draftRevisionId: 'revision-1',
        contentHash: 'hash',
        title: 'Same',
      }),
    ).not.toBe(key)
  })

  describe('state machine', () => {
    it('only allows monotonic progress through the active states', () => {
      expect(canPublicationTransition('pending', 'validating')).toBe(true)
      expect(canPublicationTransition('validating', 'uploading')).toBe(true)
      expect(canPublicationTransition('uploading', 'uploading')).toBe(true)
      expect(canPublicationTransition('uploading', 'ready')).toBe(true)
      // No skipping validation or upload on the way to ready.
      expect(canPublicationTransition('pending', 'ready')).toBe(false)
      expect(canPublicationTransition('validating', 'ready')).toBe(false)
      // No going backwards.
      expect(canPublicationTransition('uploading', 'validating')).toBe(false)
      // ready is terminal.
      expect(canPublicationTransition('ready', 'failed')).toBe(false)
      expect(canPublicationTransition('ready', 'uploading')).toBe(false)
    })

    it('allows failure from any active state, and resume from failure', () => {
      for (const from of ['pending', 'validating', 'uploading'] as const) {
        expect(canPublicationTransition(from, 'failed')).toBe(true)
      }
      expect(canPublicationTransition('failed', 'validating')).toBe(true)
      expect(canPublicationTransition('failed', 'uploading')).toBe(true)
      // Even a resumed attempt cannot shortcut into ready.
      expect(canPublicationTransition('failed', 'ready')).toBe(false)
    })

    it('throws a named error on an illegal transition', () => {
      expect(() => assertPublicationTransition('pending', 'ready')).toThrow(
        /pending.*ready/,
      )
    })
  })
})
