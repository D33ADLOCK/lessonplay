import { config as loadEnv } from 'dotenv'

import { DaytonaSandbox } from '@mastra/daytona'

loadEnv({ path: process.env.LESSONPLAY_ENV_FILE ?? '.env', quiet: true })

if (!process.env.DAYTONA_API_KEY?.trim()) {
  throw new Error('DAYTONA_API_KEY is required for the Daytona smoke test.')
}

async function main() {
  const sandbox = new DaytonaSandbox({
    apiKey: process.env.DAYTONA_API_KEY,
    apiUrl: process.env.DAYTONA_API_URL,
    target: process.env.DAYTONA_TARGET,
    language: 'typescript',
    timeout: 60_000,
    ephemeral: true,
    autoStopInterval: 5,
    autoDeleteInterval: 0,
    networkBlockAll: true,
    env: {},
    labels: { app: 'lessonplay', purpose: 'smoke-test' },
  })

  try {
    await sandbox.start()
    const result = await sandbox.executeCommand('node', [
      '-e',
      "process.stdout.write('lessonplay-daytona-ok')",
    ])

    if (!result.success || result.stdout.trim() !== 'lessonplay-daytona-ok') {
      throw new Error(
        `Daytona command failed with exit code ${result.exitCode}; stderr was ${result.stderr.length} bytes.`,
      )
    }

    console.log(
      JSON.stringify({
        ok: true,
        provider: sandbox.provider,
        networkBlocked: true,
        ephemeral: true,
      }),
    )
  } finally {
    await sandbox.destroy()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Daytona smoke test failed.')
  process.exitCode = 1
})
