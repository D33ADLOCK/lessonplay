/**
 * PublicationWorkflow — publishing a game is a recoverable, idempotent state
 * machine, not a straight line of side effects.
 *
 * Publishing touches object storage and the database in sequence: archive the
 * sources, build the bundle, create a version row, upload the HTML, then point
 * the chat at it. Any of those can fail. Without a state machine a failure
 * halfway leaves a version row that *looks* published but has no playable
 * artifact, and a retry silently creates a second one.
 *
 * This module owns that problem and is the **only writer of publication
 * status**. Everything else asks it to publish and reads the state it reports.
 *
 *   pending -> validating -> uploading -> ready
 *                  |            |
 *                  +------------+--> failed (with a recorded reason)
 *
 * Three rules make the machine trustworthy:
 *
 * 1. **Monotonic, validated transitions.** Every move is checked against
 *    {@link PUBLICATION_TRANSITIONS}. Nothing can reach `ready` without having
 *    passed through validation *and* upload, and `ready` is terminal.
 * 2. **Idempotency by derivation, not by luck.** The same draft revision
 *    published with the same intent derives the same key, so a retry finds the
 *    existing attempt and converges on its single final state instead of
 *    forking the version history.
 * 3. **Ready is a commit, not an update.** The version's ready status, its demo
 *    URL and the chat's latest pointers move together in one store call the
 *    durable implementation runs as a single transaction, so the two can never
 *    disagree about what the latest playable game is.
 *
 * A failed attempt leaves behind the storage keys it wrote
 * ({@link AbandonedPublicationAttempt}) so a later reconciliation pass can
 * delete the orphans. This module only *emits* those records; sweeping them is
 * out of scope here.
 *
 * The module is storage-agnostic: it owns the rules, a {@link PublicationStore}
 * owns the rows, and an injected `uploadHtml` owns the bytes. That keeps it
 * pure, directly testable, and identical against a database or in memory.
 */

import { createHash } from 'node:crypto'

/** Every state a publication attempt can be in. */
export const PUBLICATION_STATUSES = [
  'pending',
  'validating',
  'uploading',
  'ready',
  'failed',
] as const

export type PublicationStatus = (typeof PUBLICATION_STATUSES)[number]

/** The single status a version must have to be treated as playable. */
export const PLAYABLE_PUBLICATION_STATUS = 'ready' satisfies PublicationStatus

/**
 * The legal moves. Forward-only through the active states, `failed` reachable
 * from any of them, and a resume from `failed` back into the step that failed —
 * but never a shortcut into `ready`, and never anything out of `ready`.
 */
export const PUBLICATION_TRANSITIONS: Record<
  PublicationStatus,
  readonly PublicationStatus[]
> = {
  pending: ['validating', 'failed'],
  validating: ['uploading', 'failed'],
  // Re-entering `uploading` is the idempotent recovery path after a process
  // stopped between recording the built artifact and committing it ready.
  uploading: ['uploading', 'ready', 'failed'],
  // A retry re-enters the machine at the step that failed, so completed work
  // (an already-built bundle) is not repeated.
  failed: ['validating', 'uploading'],
  ready: [],
}

export function isPublicationStatus(value: unknown): value is PublicationStatus {
  return (
    typeof value === 'string' &&
    (PUBLICATION_STATUSES as readonly string[]).includes(value)
  )
}

/** Is this version safe to serve as the chat's game? */
export function isPlayablePublication(status: unknown) {
  return status === PLAYABLE_PUBLICATION_STATUS
}

export function canPublicationTransition(
  from: PublicationStatus,
  to: PublicationStatus,
) {
  return PUBLICATION_TRANSITIONS[from].includes(to)
}

/** An attempt tried to move somewhere the state machine does not allow. */
export class PublicationTransitionError extends Error {
  from: PublicationStatus
  to: PublicationStatus

  constructor(from: PublicationStatus, to: PublicationStatus) {
    super(
      `Illegal publication transition: ${from} -> ${to}. Allowed from ${from}: ` +
        `${PUBLICATION_TRANSITIONS[from].join(', ') || '(none — terminal)'}.`,
    )
    this.name = 'PublicationTransitionError'
    this.from = from
    this.to = to
  }
}

export function assertPublicationTransition(
  from: PublicationStatus,
  to: PublicationStatus,
) {
  if (!canPublicationTransition(from, to)) {
    throw new PublicationTransitionError(from, to)
  }
}

/**
 * What is being published. Two different intents over identical bytes are two
 * different attempts, so a raw-HTML publish never collides with a Learn Loop
 * build of the same content.
 */
export type PublicationIntent = 'publish-html' | 'publish-learn-loop'

/**
 * Derive the attempt's identity from what is being published rather than from
 * when it was requested. The same revision + intent + title always maps to the
 * same key, which is what makes a retry reconcile to the existing attempt.
 */
export function derivePublicationIdempotencyKey({
  chatId,
  intent,
  draftRevisionId,
  contentHash,
  title,
}: {
  chatId: string
  intent: PublicationIntent
  /** The exact revision being published, or `null` for a raw-HTML publish. */
  draftRevisionId: string | null
  /** Hash of the exact bytes being published. */
  contentHash: string
  title: string
}) {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([chatId, intent, draftRevisionId ?? '', contentHash, title]),
      'utf8',
    )
    .digest('hex')

  return `${intent}:${digest.slice(0, 40)}`
}

/** Source-archive metadata a publication carries onto the version row. */
export type PublicationSourceMetadata = {
  sourceSnapshotId?: string | null
  sourceManifestKey?: string | null
  sourceManifestUrl?: string | null
}

/** One publication attempt as the store holds it. */
export type PublicationAttempt = PublicationSourceMetadata & {
  versionId: string
  chatId: string
  idempotencyKey: string
  status: PublicationStatus
  title: string
  /** The built artifact, kept so a retry can resume at the upload step. */
  html: string
  demoUrl: string | null
  failureReason: string | null
  /** Storage keys this attempt wrote; the reconciliation hand-off for #105. */
  abandonedObjectKeys: string[]
  draftRevisionId: string | null
}

/**
 * The record a reconciliation pass (issue #105) consumes to delete storage
 * objects an abandoned attempt left behind.
 */
export type AbandonedPublicationAttempt = {
  versionId: string
  chatId: string
  objectKeys: string[]
  failureReason: string | null
  failedAt: string
}

/** Where publication attempts live. Rows in, attempts out. */
export type PublicationStore = {
  findAttemptByIdempotencyKey(input: {
    chatId: string
    clerkUserId: string
    idempotencyKey: string
  }): Promise<PublicationAttempt | undefined>

  /**
   * Create the attempt's row. Called only once the artifact exists, so a row
   * never precedes the bytes it describes.
   */
  createAttempt(
    input: PublicationSourceMetadata & {
      chatId: string
      clerkUserId: string
      title: string
      html: string
      status: PublicationStatus
      idempotencyKey: string
      draftRevisionId: string | null
    },
  ): Promise<{ versionId: string } | undefined>

  /** Re-arm a failed attempt for another upload. */
  markUploading(input: {
    versionId: string
    chatId: string
    clerkUserId: string
  }): Promise<unknown>

  /**
   * The single commit: version -> ready with its demo URL, and the chat's
   * latest pointers, in one transaction.
   */
  commitReady(input: {
    versionId: string
    chatId: string
    clerkUserId: string
    demoUrl: string
  }): Promise<{ demoUrl?: string | null } | undefined>

  markFailed(input: {
    versionId: string
    chatId: string
    clerkUserId: string
    failureReason: string
    abandonedObjectKeys: string[]
  }): Promise<unknown>

  /** The playable game: `ready` versions only, never anything in flight. */
  getPlayableVersion(input: {
    chatId: string
    clerkUserId: string
  }): Promise<PublicationAttempt | undefined>

  /**
   * Record storage keys written by an attempt that failed before it ever had a
   * row to hang them on. Without this, objects written inside `produceArtifact`
   * are invisible to every reconciliation path — `listAbandonedPublicationObjects`
   * reads `game_versions`, and there is no version to read.
   */
  recordAbandonedObjects(input: {
    chatId: string
    objectKeys: string[]
  }): Promise<void>
}

/**
 * Thrown by `produceArtifact` when it fails *after* writing to storage. The
 * keys travel with the error because that is the only moment anything knows
 * they exist: no version row has been created yet, and the workflow cannot
 * discover them by any other means.
 */
export class PublicationArtifactError extends Error {
  readonly abandonedObjectKeys: string[]

  constructor(
    message: string,
    options: { abandonedObjectKeys: string[]; cause?: unknown },
  ) {
    super(message, { cause: options.cause })
    this.name = 'PublicationArtifactError'
    this.abandonedObjectKeys = options.abandonedObjectKeys
  }
}

/** What the validating step produced. */
export type PublicationArtifact = PublicationSourceMetadata & {
  html: string
  /**
   * Storage keys this attempt has already written. Recorded on failure so they
   * can be reconciled, cleared once the attempt lands.
   */
  abandonedObjectKeys?: string[]
}

export type PublicationRequest = {
  chatId: string
  clerkUserId: string
  title: string
  intent: PublicationIntent
  /** The revision being published; `null` for a raw-HTML publish. */
  draftRevisionId: string | null
  /** Hash of the exact content, used to derive the idempotency key. */
  contentHash: string
  /**
   * The validating step: archive sources and build. Skipped entirely when a
   * previous attempt under the same key already produced the artifact.
   */
  produceArtifact: () => Promise<PublicationArtifact>
  /** Override the derived key. Present for callers that own their own identity. */
  idempotencyKey?: string
}

export type PublicationSuccess = {
  status: 'ready'
  versionId: string
  demoUrl: string
  idempotencyKey: string
  /** True when this call continued an attempt that already existed. */
  resumed: boolean
}

export type PublicationFailure = {
  status: 'failed'
  /** `null` when the attempt failed before any row existed. */
  versionId: string | null
  idempotencyKey: string
  failureReason: string
  failedStage: 'validating' | 'uploading'
  abandonedObjectKeys: string[]
  resumed: boolean
  /** The original error, so a caller can rethrow it unwrapped. */
  cause: unknown
}

export type PublicationResult = PublicationSuccess | PublicationFailure

export type UploadPublishedHtml = (input: {
  chatId: string
  html: string
}) => Promise<{ url: string; path?: string }>

export type PublicationWorkflow = {
  /**
   * Start — or resume — the publication of one revision, and report the state
   * it ended in. Never throws for an expected failure: the state *is* the
   * answer, and the caller decides how loudly to surface it.
   */
  publish(request: PublicationRequest): Promise<PublicationResult>
}

function describeError(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function createPublicationWorkflow({
  store,
  uploadHtml,
}: {
  store: PublicationStore
  uploadHtml: UploadPublishedHtml
}): PublicationWorkflow {
  return {
    async publish(request) {
      const idempotencyKey =
        request.idempotencyKey ??
        derivePublicationIdempotencyKey({
          chatId: request.chatId,
          intent: request.intent,
          draftRevisionId: request.draftRevisionId,
          contentHash: request.contentHash,
          title: request.title,
        })

      const existing = await store.findAttemptByIdempotencyKey({
        chatId: request.chatId,
        clerkUserId: request.clerkUserId,
        idempotencyKey,
      })

      // Already landed. A retry converges here rather than publishing twice.
      if (existing && existing.status === 'ready' && existing.demoUrl) {
        return {
          status: 'ready',
          versionId: existing.versionId,
          demoUrl: existing.demoUrl,
          idempotencyKey,
          resumed: true,
        }
      }

      const resumed = Boolean(existing)
      let state: PublicationStatus = existing?.status ?? 'pending'
      let versionId = existing?.versionId ?? null
      let abandonedObjectKeys = existing?.abandonedObjectKeys ?? []

      const fail = async (
        stage: 'validating' | 'uploading',
        error: unknown,
      ): Promise<PublicationFailure> => {
        const failureReason = describeError(error)

        if (versionId) {
          assertPublicationTransition(state, 'failed')
          state = 'failed'
          try {
            await store.markFailed({
              versionId,
              chatId: request.chatId,
              clerkUserId: request.clerkUserId,
              failureReason,
              abandonedObjectKeys,
            })
          } catch (recordError) {
            // The failure itself may be a database outage. Do not replace the
            // useful original error with a second failure from bookkeeping.
            console.error('Failed to record publication failure', recordError)
            if (abandonedObjectKeys.length > 0) {
              try {
                await store.recordAbandonedObjects({
                  chatId: request.chatId,
                  objectKeys: abandonedObjectKeys,
                })
              } catch (fallbackError) {
                console.error(
                  'Failed to record abandoned publication objects',
                  fallbackError,
                )
              }
            }
          }
        } else if (abandonedObjectKeys.length > 0) {
          // The attempt died before a row existed, so `markFailed` has nothing
          // to write to. The keys still have to be recorded somewhere durable
          // or the objects they name are orphaned with no trace at all.
          try {
            await store.recordAbandonedObjects({
              chatId: request.chatId,
              objectKeys: abandonedObjectKeys,
            })
          } catch (recordError) {
            // Best effort by construction: the caller is already being told
            // the publish failed, and losing the record must not replace that
            // failure with a different one.
            console.error(
              'Failed to record abandoned publication objects',
              recordError,
            )
          }
        }

        return {
          status: 'failed',
          versionId,
          idempotencyKey,
          failureReason,
          failedStage: stage,
          abandonedObjectKeys,
          resumed,
          cause: error,
        }
      }

      // --- validating -------------------------------------------------------
      // Skipped when a previous attempt already built the artifact: a retry
      // resumes from where it failed instead of rebuilding.
      if (!existing) {
        assertPublicationTransition(state, 'validating')
        state = 'validating'

        let artifact: PublicationArtifact

        try {
          artifact = await request.produceArtifact()
        } catch (error) {
          // A producer that already wrote objects reports them on the error;
          // `fail` is what turns them into a durable cleanup record.
          if (error instanceof PublicationArtifactError) {
            abandonedObjectKeys = error.abandonedObjectKeys
          }

          return fail('validating', error)
        }

        abandonedObjectKeys = artifact.abandonedObjectKeys ?? []

        // The row is created entering `uploading` — the first moment durable
        // state exists at all — so there is never a row without an artifact.
        assertPublicationTransition(state, 'uploading')

        let created: { versionId: string } | undefined

        try {
          created = await store.createAttempt({
            chatId: request.chatId,
            clerkUserId: request.clerkUserId,
            title: request.title,
            html: artifact.html,
            status: 'uploading',
            idempotencyKey,
            draftRevisionId: request.draftRevisionId,
            sourceSnapshotId: artifact.sourceSnapshotId,
            sourceManifestKey: artifact.sourceManifestKey,
            sourceManifestUrl: artifact.sourceManifestUrl,
          })
        } catch (error) {
          // A concurrent publish of the same key won the insert: the store's
          // uniqueness constraint is what makes a duplicate version
          // impossible, so adopt the winner's attempt instead of failing.
          const winner = await store.findAttemptByIdempotencyKey({
            chatId: request.chatId,
            clerkUserId: request.clerkUserId,
            idempotencyKey,
          })

          if (!winner) {
            return fail('validating', error)
          }

          if (winner.status === 'ready' && winner.demoUrl) {
            return {
              status: 'ready',
              versionId: winner.versionId,
              demoUrl: winner.demoUrl,
              idempotencyKey,
              resumed: true,
            }
          }

          created = { versionId: winner.versionId }
        }

        if (!created) {
          return fail(
            'validating',
            new Error('Failed to record the publication attempt'),
          )
        }

        state = 'uploading'
        versionId = created.versionId

        return uploadAndCommit({ versionId, html: artifact.html })
      }

      // --- resume -----------------------------------------------------------
      assertPublicationTransition(state, 'uploading')
      state = 'uploading'
      const rearmed = await store.markUploading({
        versionId: existing.versionId,
        chatId: request.chatId,
        clerkUserId: request.clerkUserId,
      })

      if (!rearmed) {
        const current = await store.findAttemptByIdempotencyKey({
          chatId: request.chatId,
          clerkUserId: request.clerkUserId,
          idempotencyKey,
        })

        if (current?.status === 'ready' && current.demoUrl) {
          return {
            status: 'ready',
            versionId: current.versionId,
            demoUrl: current.demoUrl,
            idempotencyKey,
            resumed: true,
          }
        }

        return fail(
          'uploading',
          new Error('Publication attempt could not be re-armed for upload'),
        )
      }

      return uploadAndCommit({
        versionId: existing.versionId,
        html: existing.html,
      })

      // --- uploading -> ready ----------------------------------------------
      async function uploadAndCommit({
        versionId: id,
        html,
      }: {
        versionId: string
        html: string
      }): Promise<PublicationResult> {
        let demoUrl: string

        try {
          const upload = await uploadHtml({ chatId: request.chatId, html })
          demoUrl = upload.url
          if (upload.path && !abandonedObjectKeys.includes(upload.path)) {
            abandonedObjectKeys = [...abandonedObjectKeys, upload.path]
          }
        } catch (error) {
          return fail('uploading', error)
        }

        assertPublicationTransition(state, 'ready')

        try {
          const committed = await store.commitReady({
            versionId: id,
            chatId: request.chatId,
            clerkUserId: request.clerkUserId,
            demoUrl,
          })

          if (!committed) {
            throw new Error('Failed to commit the publication')
          }
        } catch (error) {
          return fail('uploading', error)
        }

        state = 'ready'

        return {
          status: 'ready',
          versionId: id,
          demoUrl,
          idempotencyKey,
          resumed,
        }
      }
    },
  }
}

/** An in-memory store, plus the read helpers tests and tooling need. */
export type InMemoryPublicationStore = PublicationStore & {
  listVersions(chatId: string): Promise<PublicationAttempt[]>
  listAbandonedAttempts(): Promise<AbandonedPublicationAttempt[]>
  /** Keys recorded by attempts that failed before they had a row. */
  listRowlessAbandonedObjects(): Promise<
    Array<{ chatId: string; objectKey: string }>
  >
}

/**
 * A process-local store. Real deployments use the database-backed one; this
 * exists so the rules above can be exercised without a database and so the
 * semantics are identical either way.
 */
export function createInMemoryPublicationStore(): InMemoryPublicationStore {
  const versions = new Map<string, PublicationAttempt>()
  const failedAt = new Map<string, string>()
  const rowlessAbandoned: Array<{ chatId: string; objectKey: string }> = []
  let sequence = 0

  const byChat = (chatId: string) =>
    Array.from(versions.values()).filter((version) => version.chatId === chatId)

  return {
    async findAttemptByIdempotencyKey({ chatId, idempotencyKey }) {
      return byChat(chatId).find(
        (version) => version.idempotencyKey === idempotencyKey,
      )
    },

    async createAttempt(input) {
      const versionId = `in-memory-version-${++sequence}`

      versions.set(versionId, {
        versionId,
        chatId: input.chatId,
        idempotencyKey: input.idempotencyKey,
        status: input.status,
        title: input.title,
        html: input.html,
        demoUrl: null,
        failureReason: null,
        abandonedObjectKeys: [],
        draftRevisionId: input.draftRevisionId,
        sourceSnapshotId: input.sourceSnapshotId ?? null,
        sourceManifestKey: input.sourceManifestKey ?? null,
        sourceManifestUrl: input.sourceManifestUrl ?? null,
      })

      return { versionId }
    },

    async markUploading({ versionId }) {
      const version = versions.get(versionId)
      if (!version) return undefined

      assertPublicationTransition(version.status, 'uploading')
      version.status = 'uploading'
      return version
    },

    async commitReady({ versionId, demoUrl }) {
      const version = versions.get(versionId)
      if (!version) return undefined

      assertPublicationTransition(version.status, 'ready')
      version.status = 'ready'
      version.demoUrl = demoUrl
      version.failureReason = null
      // The attempt landed: its objects are live, not orphans.
      version.abandonedObjectKeys = []
      failedAt.delete(versionId)
      return version
    },

    async markFailed({ versionId, failureReason, abandonedObjectKeys }) {
      const version = versions.get(versionId)
      if (!version) return undefined

      assertPublicationTransition(version.status, 'failed')
      version.status = 'failed'
      version.failureReason = failureReason
      version.abandonedObjectKeys = abandonedObjectKeys
      failedAt.set(versionId, new Date().toISOString())
      return version
    },

    async getPlayableVersion({ chatId }) {
      return byChat(chatId)
        .reverse()
        .find((version) => isPlayablePublication(version.status))
    },

    async recordAbandonedObjects({ chatId, objectKeys }) {
      for (const objectKey of objectKeys) {
        if (!rowlessAbandoned.some((entry) => entry.objectKey === objectKey)) {
          rowlessAbandoned.push({ chatId, objectKey })
        }
      }
    },

    async listRowlessAbandonedObjects() {
      return rowlessAbandoned.map((entry) => ({ ...entry }))
    },

    async listVersions(chatId) {
      return byChat(chatId)
    },

    async listAbandonedAttempts() {
      return Array.from(versions.values())
        .filter(
          (version) =>
            version.status === 'failed' && version.abandonedObjectKeys.length > 0,
        )
        .map((version) => ({
          versionId: version.versionId,
          chatId: version.chatId,
          objectKeys: version.abandonedObjectKeys,
          failureReason: version.failureReason,
          failedAt: failedAt.get(version.versionId) ?? new Date().toISOString(),
        }))
    },
  }
}
