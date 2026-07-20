import { beforeEach, describe, expect, it, vi } from 'vitest'

const insertDraftRevision = vi.fn()
const getDraftRevisionRow = vi.fn()
const getLatestDraftRevisionRow = vi.fn()

vi.mock('@/lib/db/draft-revisions', () => ({
  insertDraftRevision: (...args: unknown[]) => insertDraftRevision(...args),
  getDraftRevisionRow: (...args: unknown[]) => getDraftRevisionRow(...args),
  getLatestDraftRevisionRow: (...args: unknown[]) => getLatestDraftRevisionRow(...args),
}))

import { createDatabaseDraftRevisionBackend } from '@/lib/agent/draft-revision-db-backend'
import {
  DraftRevisionConflictError,
  type DraftRevision,
} from '@/lib/agent/draft-revision-store'

const CHAT_ID = '11111111-1111-1111-1111-111111111111'

const revision: DraftRevision = {
  revisionId: '22222222-2222-2222-2222-222222222222',
  chatId: CHAT_ID,
  projectKind: 'experiment-lab',
  previousRevisionId: null,
  manifest: [{ path: 'src/main.tsx', size: 4, contentHash: 'abc' }],
  contentHash: 'hash',
  files: { 'src/main.tsx': 'main' },
  createdAt: '2026-01-01T00:00:00.000Z',
}

/**
 * The durable backend cannot be exercised against a real database here, so
 * these pin the translation it owns: rows in, revisions out, and every way a
 * losing writer must surface as a conflict rather than an overwrite.
 */
describe('database draft revision backend', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getLatestDraftRevisionRow.mockResolvedValue(undefined)
    insertDraftRevision.mockResolvedValue({})
  })

  it('appends a revision as one row when the head matches', async () => {
    await createDatabaseDraftRevisionBackend().appendRevision(revision, null)

    expect(insertDraftRevision).toHaveBeenCalledWith(
      expect.objectContaining({
        id: revision.revisionId,
        chat_id: CHAT_ID,
        previous_revision_id: null,
        project_kind: 'experiment-lab',
        content_hash: 'hash',
        files: { 'src/main.tsx': 'main' },
      }),
    )
  })

  it('refuses to write when the stored head is not the expected previous revision', async () => {
    getLatestDraftRevisionRow.mockResolvedValue({ id: 'someone-elses-revision' })

    await expect(
      createDatabaseDraftRevisionBackend().appendRevision(revision, null),
    ).rejects.toBeInstanceOf(DraftRevisionConflictError)
    expect(insertDraftRevision).not.toHaveBeenCalled()
  })

  it('turns a losing race (unique violation) into a conflict, not a failed write', async () => {
    const uniqueViolation = Object.assign(new Error('duplicate key'), { code: '23505' })
    insertDraftRevision.mockRejectedValue(uniqueViolation)

    await expect(
      createDatabaseDraftRevisionBackend().appendRevision(revision, null),
    ).rejects.toBeInstanceOf(DraftRevisionConflictError)
  })

  it('surfaces other database failures unchanged', async () => {
    insertDraftRevision.mockRejectedValue(new Error('connection reset'))

    await expect(
      createDatabaseDraftRevisionBackend().appendRevision(revision, null),
    ).rejects.toThrow(/connection reset/)
  })

  it('reads a stored row back as the revision that was written', async () => {
    getDraftRevisionRow.mockResolvedValue({
      id: revision.revisionId,
      chat_id: CHAT_ID,
      previous_revision_id: null,
      project_kind: 'experiment-lab',
      manifest: revision.manifest,
      content_hash: 'hash',
      files: revision.files,
      created_at: new Date(revision.createdAt),
    })

    await expect(
      createDatabaseDraftRevisionBackend().getRevisionById(revision.revisionId),
    ).resolves.toEqual(revision)
  })

  it('reports no revision for a chat that has none', async () => {
    await expect(
      createDatabaseDraftRevisionBackend().getLatestRevisionForChat(CHAT_ID),
    ).resolves.toBeNull()
  })
})
