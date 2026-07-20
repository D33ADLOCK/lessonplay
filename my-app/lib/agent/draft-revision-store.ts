/**
 * DraftRevisionStore — the agent's draft is a chain of immutable revisions,
 * not a mutable bucket of files.
 *
 * Every write hands over the *complete* file set for a chat. The store proves
 * the whole set is legal before anything is stored, then appends one new
 * immutable revision. Nothing mutates a revision after it exists, so every
 * later stage (validation, source persistence, bundling) can be handed one
 * revision and be certain it is looking at exactly the state that was
 * approved — never "whatever the draft happens to be right now".
 *
 * Three guarantees make that true:
 *
 * 1. **Replace, never merge.** A file missing from a write is genuinely gone
 *    in the next revision, so a file the agent deleted cannot survive into a
 *    published bundle.
 * 2. **Atomic validation.** Paths, extensions, roots, duplicates and size
 *    limits are all checked up front; one bad file rejects the whole write and
 *    the previous revision stays exactly as it was.
 * 3. **Compare-and-set.** The caller declares which revision it believed was
 *    current. If the chat has moved on, the write is refused as a named
 *    conflict instead of silently clobbering another writer.
 *
 * The store is storage-agnostic: it owns the rules, a `DraftRevisionBackend`
 * owns the bytes. That keeps the durable (Postgres) and in-memory backends
 * interchangeable and keeps this module pure and directly testable.
 */

import { createHash, randomUUID } from 'node:crypto'

import { isProjectKind, type ProjectKind } from './project-contract.mjs'

const ALLOWED_ROOT_FILES = new Set(['index.html', 'README.md'])
const ALLOWED_EXTENSIONS = new Set(['.css', '.html', '.json', '.md', '.ts', '.tsx'])

/**
 * Bounds on a single draft. A runaway generation hits these rather than an
 * unbounded row in the database.
 */
export const DRAFT_REVISION_LIMITS = {
  /** Largest single file, in UTF-8 bytes. */
  maxFileBytes: 256 * 1024,
  /** Largest complete project, in UTF-8 bytes. */
  maxTotalBytes: 2 * 1024 * 1024,
  /** Most files one revision may contain. */
  maxFileCount: 200,
} as const

/** One file's entry in a revision's manifest: identity without the payload. */
export type DraftRevisionManifestEntry = {
  path: string
  /** UTF-8 byte length of the file's content. */
  size: number
  /** sha256 of the file's content, hex encoded. */
  contentHash: string
}

/** An immutable, complete snapshot of a chat's generated project. */
export type DraftRevision = {
  revisionId: string
  chatId: string
  /** Which engine this project is built for. Declared at write time. */
  projectKind: ProjectKind
  /** The revision this one replaced; `null` for a chat's first revision. */
  previousRevisionId: string | null
  /** Every file in the project, sorted by path. */
  manifest: DraftRevisionManifestEntry[]
  /**
   * sha256 over the project kind and the complete sorted file set. Two writes
   * of identical content produce the same hash — the hook publication
   * idempotency will hang off.
   */
  contentHash: string
  /** Path -> complete file content, sorted by path. */
  files: Record<string, string>
  createdAt: string
}

export type DraftRevisionInput = {
  chatId: string
  projectKind: ProjectKind
  /** The complete file set. Anything absent here is absent from the revision. */
  files: Array<{ path: string; content: string }>
  /**
   * The revision the caller believes is current, or `null` when it believes
   * the chat has no revisions yet. A mismatch is a conflict, not an overwrite.
   */
  expectedPreviousRevisionId: string | null
}

/** The whole write was refused. `issues` lists every reason, not just the first. */
export class DraftRevisionValidationError extends Error {
  issues: string[]

  constructor(issues: string[]) {
    super(`Draft revision rejected:\n- ${issues.join('\n- ')}`)
    this.name = 'DraftRevisionValidationError'
    this.issues = issues
  }
}

/** The chat moved on between the caller's read and its write. */
export class DraftRevisionConflictError extends Error {
  chatId: string
  expectedPreviousRevisionId: string | null
  actualRevisionId: string | null

  constructor({
    chatId,
    expectedPreviousRevisionId,
    actualRevisionId,
  }: {
    chatId: string
    expectedPreviousRevisionId: string | null
    actualRevisionId: string | null
  }) {
    super(
      `Draft revision conflict for chat ${chatId}: expected previous revision ` +
        `${expectedPreviousRevisionId ?? '(none)'} but the latest revision is ` +
        `${actualRevisionId ?? '(none)'}. Re-read the latest revision and retry.`,
    )
    this.name = 'DraftRevisionConflictError'
    this.chatId = chatId
    this.expectedPreviousRevisionId = expectedPreviousRevisionId
    this.actualRevisionId = actualRevisionId
  }
}

/**
 * Where revisions actually live. Implementations must make `appendRevision`
 * atomic with respect to the compare-and-set check: two concurrent appends for
 * one chat cannot both succeed.
 */
export type DraftRevisionBackend = {
  appendRevision(
    revision: DraftRevision,
    expectedPreviousRevisionId: string | null,
  ): Promise<void>
  getRevisionById(revisionId: string): Promise<DraftRevision | null>
  getLatestRevisionForChat(chatId: string): Promise<DraftRevision | null>
}

/** The small, stable interface every pipeline stage depends on. */
export type DraftRevisionStore = {
  /** Validate a complete file set and append it as a new immutable revision. */
  writeRevision(input: DraftRevisionInput): Promise<DraftRevision>
  /** Fetch one exact revision, so a stage can pin the state it operates on. */
  getRevision(revisionId: string): Promise<DraftRevision | null>
  /** Fetch the current head revision for a chat. */
  getLatestRevision(chatId: string): Promise<DraftRevision | null>
}

/**
 * Normalize one project-relative draft path, or throw explaining why it cannot
 * be one. Kept exported because the same rule describes what the agent is
 * allowed to name, not just what the store will keep.
 */
export function normalizeDraftFilePath(filePath: string) {
  const normalizedPath = filePath.replace(/\\/g, '/').trim()

  if (!normalizedPath) {
    throw new Error('Learn Loop draft path is required')
  }

  if (normalizedPath.startsWith('/') || /^[a-zA-Z]:\//.test(normalizedPath)) {
    throw new Error('Learn Loop draft path must be relative')
  }

  const segments = normalizedPath.split('/')

  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('Learn Loop draft path must not contain empty, current, or parent segments')
  }

  if (segments.some((segment) => segment.startsWith('.'))) {
    throw new Error('Learn Loop draft path must not contain hidden file or directory segments')
  }

  const extension = normalizedPath.includes('.')
    ? normalizedPath.slice(normalizedPath.lastIndexOf('.'))
    : ''

  if (!ALLOWED_EXTENSIONS.has(extension)) {
    throw new Error(`Unsupported Learn Loop draft file extension: ${extension || '(none)'}`)
  }

  const rootSegment = segments[0]

  if (rootSegment !== 'src' && rootSegment !== 'tests' && !ALLOWED_ROOT_FILES.has(normalizedPath)) {
    throw new Error('Learn Loop draft files must live under src/, tests/, or be allowed root files')
  }

  return normalizedPath
}

function sha256(value: string) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Prove a complete write is legal and turn it into the value parts of a
 * revision. Every problem is collected so the caller learns all of them at
 * once, and nothing is stored unless this returns.
 */
function validateFileSet({
  projectKind,
  files,
}: Pick<DraftRevisionInput, 'projectKind' | 'files'>) {
  const issues: string[] = []

  if (!isProjectKind(projectKind)) {
    issues.push(
      `Unknown project kind ${JSON.stringify(projectKind)}; a draft revision must declare a buildable kind`,
    )
  }

  if (files.length === 0) {
    issues.push('A draft revision must contain at least one file')
  }

  if (files.length > DRAFT_REVISION_LIMITS.maxFileCount) {
    issues.push(
      `A draft revision may contain at most ${DRAFT_REVISION_LIMITS.maxFileCount} files (received ${files.length})`,
    )
  }

  const contentByPath = new Map<string, string>()
  let totalBytes = 0

  for (const file of files) {
    let normalizedPath: string

    try {
      normalizedPath = normalizeDraftFilePath(file.path)
    } catch (error) {
      issues.push(error instanceof Error ? error.message : String(error))
      continue
    }

    if (contentByPath.has(normalizedPath)) {
      issues.push(`Duplicate draft file path: ${normalizedPath}`)
      continue
    }

    if (typeof file.content !== 'string') {
      issues.push(`Draft file ${normalizedPath} must have string content`)
      continue
    }

    const size = Buffer.byteLength(file.content, 'utf8')

    if (size > DRAFT_REVISION_LIMITS.maxFileBytes) {
      issues.push(
        `Draft file ${normalizedPath} is ${size} bytes, which exceeds the ${DRAFT_REVISION_LIMITS.maxFileBytes} byte per-file size limit`,
      )
      continue
    }

    totalBytes += size
    contentByPath.set(normalizedPath, file.content)
  }

  if (totalBytes > DRAFT_REVISION_LIMITS.maxTotalBytes) {
    issues.push(
      `Draft revision is ${totalBytes} bytes, which exceeds the ${DRAFT_REVISION_LIMITS.maxTotalBytes} byte total project size limit`,
    )
  }

  if (issues.length > 0) {
    throw new DraftRevisionValidationError(issues)
  }

  const sortedPaths = Array.from(contentByPath.keys()).sort((a, b) => a.localeCompare(b))

  const manifest: DraftRevisionManifestEntry[] = sortedPaths.map((filePath) => {
    const content = contentByPath.get(filePath)!
    return {
      path: filePath,
      size: Buffer.byteLength(content, 'utf8'),
      contentHash: sha256(content),
    }
  })

  const files_: Record<string, string> = {}
  for (const filePath of sortedPaths) {
    files_[filePath] = contentByPath.get(filePath)!
  }

  const contentHash = sha256(
    JSON.stringify([
      projectKind,
      manifest.map((entry) => [entry.path, entry.contentHash]),
    ]),
  )

  return { manifest, files: files_, contentHash }
}

/** Build a store over any backend. */
export function createDraftRevisionStore(
  backend: DraftRevisionBackend,
): DraftRevisionStore {
  return {
    async writeRevision({
      chatId,
      projectKind,
      files,
      expectedPreviousRevisionId,
    }: DraftRevisionInput) {
      // Validate first: an invalid write must never reach storage, so the
      // previous revision is still intact when this throws.
      const { manifest, files: fileMap, contentHash } = validateFileSet({ projectKind, files })

      const revision: DraftRevision = {
        revisionId: randomUUID(),
        chatId,
        projectKind,
        previousRevisionId: expectedPreviousRevisionId,
        manifest,
        contentHash,
        files: fileMap,
        createdAt: new Date().toISOString(),
      }

      await backend.appendRevision(revision, expectedPreviousRevisionId)

      return revision
    },

    getRevision(revisionId: string) {
      return backend.getRevisionById(revisionId)
    },

    getLatestRevision(chatId: string) {
      return backend.getLatestRevisionForChat(chatId)
    },
  }
}

/**
 * A process-local backend. Real deployments use the database-backed one; this
 * exists so the rules above can be exercised without a database, and so a
 * developer running with no `POSTGRES_URL` still gets correct semantics (with
 * the drafts living only as long as the process).
 */
export function createInMemoryDraftRevisionBackend(): DraftRevisionBackend {
  const revisionsById = new Map<string, DraftRevision>()
  const headByChatId = new Map<string, string>()

  return {
    async appendRevision(revision, expectedPreviousRevisionId) {
      const actualRevisionId = headByChatId.get(revision.chatId) ?? null

      if (actualRevisionId !== expectedPreviousRevisionId) {
        throw new DraftRevisionConflictError({
          chatId: revision.chatId,
          expectedPreviousRevisionId,
          actualRevisionId,
        })
      }

      revisionsById.set(revision.revisionId, revision)
      headByChatId.set(revision.chatId, revision.revisionId)
    },

    async getRevisionById(revisionId) {
      return revisionsById.get(revisionId) ?? null
    },

    async getLatestRevisionForChat(chatId) {
      const head = headByChatId.get(chatId)
      return head ? (revisionsById.get(head) ?? null) : null
    },
  }
}
