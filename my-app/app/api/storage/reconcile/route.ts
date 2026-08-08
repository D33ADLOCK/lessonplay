import { timingSafeEqual } from 'node:crypto'

import { NextRequest, NextResponse } from 'next/server'

import { runStorageReconciliation } from '@/lib/storage-reconciler-runtime'

/**
 * The reconciliation sweep's entry point: retry storage deletions a previous
 * cleanup could not finish, consume the publication workflow's abandoned
 * attempts, and remove objects whose chat no longer exists.
 *
 * Deliberately not a user-facing endpoint. It is guarded by a shared secret so
 * a scheduler (or an operator with curl) can drive it without adding a queue or
 * any other infrastructure. With no secret configured it is disabled rather
 * than open.
 */
export const maxDuration = 300

/**
 * Compare without leaking the secret through response timing. `timingSafeEqual`
 * throws on differing lengths, so the length check happens first — a length
 * oracle is not a meaningful leak, but a byte-by-byte one is.
 */
function secretsMatch(presented: string, expected: string) {
  const presentedBytes = Buffer.from(presented, 'utf8')
  const expectedBytes = Buffer.from(expected, 'utf8')

  if (presentedBytes.length !== expectedBytes.length) {
    return false
  }

  return timingSafeEqual(presentedBytes, expectedBytes)
}

function isAuthorized(request: NextRequest) {
  const secret = process.env.STORAGE_RECONCILE_SECRET ?? process.env.CRON_SECRET

  // Fail closed: with no secret configured the endpoint is disabled, not open.
  if (!secret) {
    return false
  }

  const header = request.headers.get('authorization')

  if (!header) {
    return false
  }

  return secretsMatch(header, `Bearer ${secret}`)
}

export async function POST(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const limitParam = request.nextUrl.searchParams.get('limit')
  const parsedLimit = limitParam ? Number.parseInt(limitParam, 10) : Number.NaN
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 1000) : undefined

  try {
    const outcome = await runStorageReconciliation(limit ? { limit } : undefined)

    return NextResponse.json({
      ok: true,
      deletedCount: outcome.deleted.length,
      failedCount: outcome.failed.length,
      retriedCount: outcome.retried.deleted.length,
      sweptAbandonedVersionIds: outcome.sweptAbandonedVersionIds,
      scannedKeys: outcome.scannedKeys,
      liveChatsPresent: outcome.liveChatsPresent,
      mastraMemoryCleanup: outcome.mastraMemory,
      // The safety valves report themselves: a sweep that declined to run, an
      // ownership check that rejected a recorded key, or a pass that stopped at
      // the deletion ceiling are all anomalies an operator needs to see.
      sweepAborted: outcome.sweepAborted,
      sweepAbortReason: outcome.sweepAbortReason,
      skippedYoungObjects: outcome.skippedYoungObjects,
      deletionCapReached: outcome.deletionCapReached,
      skippedAbandonedObjectKeys: outcome.skippedAbandonedObjectKeys,
    })
  } catch (error) {
    console.error('Storage reconciliation pass failed', error)
    return NextResponse.json({ error: 'Storage reconciliation failed' }, { status: 500 })
  }
}
