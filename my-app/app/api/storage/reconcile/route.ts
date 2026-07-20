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

function isAuthorized(request: NextRequest) {
  const secret = process.env.STORAGE_RECONCILE_SECRET ?? process.env.CRON_SECRET

  if (!secret) {
    return false
  }

  return request.headers.get('authorization') === `Bearer ${secret}`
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
      liveChatCount: outcome.liveChatCount,
    })
  } catch (error) {
    console.error('Storage reconciliation pass failed', error)
    return NextResponse.json({ error: 'Storage reconciliation failed' }, { status: 500 })
  }
}
