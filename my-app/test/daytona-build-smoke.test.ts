import { randomUUID } from 'node:crypto'

import { config as loadEnv } from 'dotenv'
import { describe, expect, it } from 'vitest'

import {
  GENERATED_CODE_SANDBOX_LIMITS,
  sandboxLimitsForBuild,
} from '@/lib/agent/generated-code-sandbox'
import { createChatWorkspace } from '@/lib/mastra/chat-workspace'
import { createDaytonaBuildSandbox } from '@/lib/mastra/daytona-build-sandbox'

loadEnv({ path: process.env.LESSONPLAY_ENV_FILE ?? '.env', quiet: true })

const enabled = process.env.RUN_DAYTONA_SMOKE === '1'

describe.skipIf(!enabled)('Daytona build smoke', () => {
  it('runs a worker against the R2-backed Mastra workspace', async () => {
    const id = randomUUID()
    const session = createChatWorkspace({
      clerkUserId: `build-smoke-user-${id}`,
      chatId: `build-smoke-chat-${id}`,
    })

    try {
      await session.workspace.init()
      const adapter = createDaytonaBuildSandbox(session)
      const build = await adapter.openBuild({
        project: {
          'probe.mjs': `
            import { writeFile } from 'node:fs/promises'
            const forbidden = ['R2_SECRET_ACCESS_KEY', 'DAYTONA_API_KEY', 'XAI_API_KEY']
              .filter((key) => process.env[key])
            if (forbidden.length) throw new Error('secret environment leak')
            await writeFile('/workspace/project/bundle.html', '<!doctype html><title>Daytona works</title>')
            console.log('worker-ok')
          `,
        },
        limits: GENERATED_CODE_SANDBOX_LIMITS,
      })
      const result = await build.run({
        label: 'Daytona smoke worker',
        entry: `${build.projectDir}/probe.mjs`,
        payload: {},
        cwd: build.projectDir,
        limits: sandboxLimitsForBuild(build.projectDir),
      })

      expect(result).toMatchObject({ ok: true, exitCode: 0 })
      if (result.ok) expect(result.stdout).toContain('worker-ok')
      await expect(build.readArtifact('bundle.html')).resolves.toEqual(
        Buffer.from('<!doctype html><title>Daytona works</title>'),
      )
      await build.close()
    } finally {
      await session.workspace.destroy().catch(() => {})
      await session.filesystem.deleteFile('.lessonplay-workspace').catch(() => {})
    }
  }, 180_000)
})
