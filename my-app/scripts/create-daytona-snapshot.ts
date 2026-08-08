import { Daytona, Image } from '@daytona/sdk'
import { config as loadEnv } from 'dotenv'

import {
  SANDBOX_RUNTIME_ROOT,
  SANDBOX_RUNTIME_VERSION,
  sandboxRuntimePackageJson,
} from '../lib/agent/sandbox/sandbox-runtime'

loadEnv({ path: process.env.LESSONPLAY_ENV_FILE ?? '.env', quiet: true })

const name = process.env.DAYTONA_SNAPSHOT_NAME?.trim()
  || `lessonplay-runtime-${SANDBOX_RUNTIME_VERSION}`

async function main() {
  const daytona = new Daytona()
  const existing = await daytona.snapshot.get(name).catch(() => null)
  if (existing) {
    console.log(JSON.stringify({ ok: true, name: existing.name, id: existing.id, reused: true }))
    return
  }

  const packageJson = Buffer.from(
    JSON.stringify(sandboxRuntimePackageJson(), null, 2),
  ).toString('base64')
  const image = Image.base('node:22-bookworm-slim').runCommands(
    'apt-get update && apt-get install -y --no-install-recommends s3fs fuse3 sudo && rm -rf /var/lib/apt/lists/*',
    `mkdir -p '${SANDBOX_RUNTIME_ROOT}' && printf '%s' '${packageJson}' | base64 -d > '${SANDBOX_RUNTIME_ROOT}/package.json'`,
    `cd '${SANDBOX_RUNTIME_ROOT}' && npm install --ignore-scripts --no-audit --no-fund --omit=dev`,
    `printf '%s' '${SANDBOX_RUNTIME_VERSION}' > '${SANDBOX_RUNTIME_ROOT}/.lessonplay-runtime-version'`,
  )
  const snapshot = await daytona.snapshot.create(
    {
      name,
      image,
      resources: { cpu: 2, memory: 2, disk: 5 },
    },
    { timeout: 900, onLogs: (chunk) => process.stdout.write(chunk) },
  )

  console.log(JSON.stringify({ ok: true, name: snapshot.name, id: snapshot.id, reused: false }))
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Snapshot creation failed.')
  process.exitCode = 1
})
