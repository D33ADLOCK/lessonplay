/**
 * Destructive data reset: empties every application table and purges the R2
 * bucket, returning the deployment to a clean slate.
 *
 * Storage first, database second, and deliberately so. Published games live in
 * R2, and the only record of which objects exist is in Postgres. Truncating the
 * tables first would strip the keys before the objects are gone, orphaning
 * every file in the bucket with nothing left to say what to delete. Purging
 * storage first means an interrupted run leaves the database intact and the
 * script simply re-runnable.
 *
 * Dry run is the default. Nothing is deleted without --yes.
 *
 *   pnpm exec tsx scripts/reset-data.ts            # report only
 *   pnpm exec tsx scripts/reset-data.ts --yes      # actually delete
 *   pnpm exec tsx scripts/reset-data.ts --yes --keep-storage
 */

import { createInterface } from 'node:readline/promises'

import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3'
import { config } from 'dotenv'
import postgres from 'postgres'

config({ path: '.env.local' })
config({ path: '.env' })

const apply = process.argv.includes('--yes')
const keepStorage = process.argv.includes('--keep-storage')

/**
 * Truncated together in one statement: every table cascades from `chats`, and
 * `storage_cleanup_tasks` is the standalone sweep queue, which a full purge
 * makes moot. RESTART IDENTITY resets sequences so a fresh start really is one.
 */
const TABLES = [
  'messages',
  'game_versions',
  'draft_revisions',
  'attachments',
  'storage_cleanup_tasks',
  'chats',
] as const

function required(name: string) {
  const value = process.env[name]

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`)
  }

  return value
}

async function confirm(question: string) {
  const rl = createInterface({ input: process.stdin, output: process.stdout })

  try {
    return (await rl.question(question)).trim()
  } finally {
    rl.close()
  }
}

async function purgeBucket() {
  const bucket = required('R2_BUCKET_NAME')
  const s3 = new S3Client({
    region: process.env.R2_S3_REGION ?? 'auto',
    endpoint: required('R2_S3_ENDPOINT'),
    credentials: {
      accessKeyId: required('R2_ACCESS_KEY_ID'),
      secretAccessKey: required('R2_SECRET_ACCESS_KEY'),
    },
  })

  let continuationToken: string | undefined
  let seen = 0
  let deleted = 0

  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        ContinuationToken: continuationToken,
      }),
    )

    const keys = (page.Contents ?? [])
      .map((object) => object.Key)
      .filter((key): key is string => Boolean(key))

    seen += keys.length

    if (keys.length > 0 && apply) {
      // DeleteObjects caps at 1000 keys per call, which is also ListObjectsV2's
      // page size, so one page is always one delete call.
      const result = await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
        }),
      )

      for (const error of result.Errors ?? []) {
        console.error(`  ! failed to delete ${error.Key}: ${error.Message}`)
      }

      deleted += keys.length - (result.Errors?.length ?? 0)
    }

    continuationToken = page.NextContinuationToken
  } while (continuationToken)

  return { bucket, seen, deleted }
}

async function main() {
  const postgresUrl = required('POSTGRES_URL')
  const host = new URL(postgresUrl).host
  const sql = postgres(postgresUrl, { max: 1 })

  try {
    console.log(`\nDatabase : ${host}`)
    console.log(`Storage  : ${process.env.R2_BUCKET_NAME ?? '(not configured)'}`)
    console.log(`Mode     : ${apply ? 'APPLY — data will be deleted' : 'dry run'}\n`)

    const counts = await Promise.all(
      TABLES.map(async (table) => {
        const [row] = await sql`
          SELECT count(*)::int AS count FROM ${sql(table)}
        `
        return { table, count: row.count as number }
      }),
    )

    for (const { table, count } of counts) {
      console.log(`  ${table.padEnd(22)} ${count}`)
    }

    const totalRows = counts.reduce((sum, row) => sum + row.count, 0)

    if (apply) {
      // Naming the host is the point: it is the one detail that distinguishes
      // the database you meant from the one you did not.
      const answer = await confirm(
        `\nThis permanently deletes ${totalRows} rows` +
          `${keepStorage ? '' : ' and every object in the bucket'}.\n` +
          `Type the database host (${host}) to proceed: `,
      )

      if (answer !== host) {
        console.log('\nAborted: host did not match. Nothing was deleted.')
        process.exitCode = 1
        return
      }
    }

    if (keepStorage) {
      console.log('\nStorage : skipped (--keep-storage)')
    } else {
      const { bucket, seen, deleted } = await purgeBucket()
      console.log(
        `\nStorage : ${seen} objects in ${bucket}` +
          (apply ? ` — ${deleted} deleted` : ' — would be deleted'),
      )
    }

    if (apply) {
      // sql.unsafe because the identifier list is interpolated as one clause;
      // TABLES is a hardcoded constant above, so nothing user-supplied reaches
      // this string.
      await sql.unsafe(
        `TRUNCATE TABLE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`,
      )
      console.log(`Database: ${totalRows} rows deleted, sequences reset\n`)
      console.log('Reset complete.\n')
    } else {
      console.log(`Database: ${totalRows} rows would be deleted\n`)
      console.log('Dry run only. Re-run with --yes to apply.\n')
    }
  } finally {
    await sql.end()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
