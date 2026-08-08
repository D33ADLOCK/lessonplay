import { randomUUID } from 'node:crypto'

import { config as loadEnv } from 'dotenv'

import { createChatWorkspace } from '../lib/mastra/chat-workspace'

loadEnv({ path: process.env.LESSONPLAY_ENV_FILE ?? '.env', quiet: true })

async function main() {
  const id = randomUUID()
  const session = createChatWorkspace({
    clerkUserId: `smoke-user-${id}`,
    chatId: `smoke-chat-${id}`,
  })

  try {
    await session.filesystem.writeFile('from-host.txt', 'host-to-daytona')
    await session.workspace.init()

    const hostFile = await session.sandbox.executeCommand(
      'cat',
      [`${session.mountPath}/from-host.txt`],
      { cwd: '/home/daytona' },
    )
    if (!hostFile.success || hostFile.stdout.trim() !== 'host-to-daytona') {
      throw new Error(`Daytona could not read the R2 mount: ${hostFile.stderr}`)
    }

    const write = await session.sandbox.executeCommand(
      'sh',
      ['-c', `printf daytona-to-host > '${session.mountPath}/from-daytona.txt'`],
      { cwd: '/home/daytona' },
    )
    if (!write.success) throw new Error(`Daytona could not write to R2: ${write.stderr}`)

    const sandboxFile = await session.filesystem.readFile('from-daytona.txt')
    if (String(sandboxFile).trim() !== 'daytona-to-host') {
      throw new Error('R2 did not receive the file written through S3 FUSE.')
    }

    const isolation = await session.sandbox.executeCommand(
      'sh',
      [
        '-c',
        `printf 'uid='; id -u; printf 'credential='; test -e '${session.credentialPath}' && echo present || echo absent; printf 'bucketMount='; mountpoint -q '${session.hiddenMountPath}' && echo present || echo absent; printf 'workspaceMount='; mountpoint -q '${session.mountPath}' && echo present || echo absent`,
      ],
      { cwd: '/home/daytona' },
    )
    if (
      !isolation.success ||
      isolation.stdout.includes('uid=0') ||
      !isolation.stdout.includes('credential=absent') ||
      !isolation.stdout.includes('bucketMount=absent') ||
      !isolation.stdout.includes('workspaceMount=present')
    ) {
      throw new Error(`R2 isolation check failed: ${isolation.stdout.trim()}`)
    }

    console.log(JSON.stringify({
      ok: true,
      provider: session.sandbox.provider,
      s3Fuse: true,
      prefixIsolated: true,
      credentialsRemovedBeforeExecution: true,
      ephemeral: true,
    }))
  } finally {
    await session.workspace.destroy().catch(() => {})
    await session.filesystem.deleteFile('from-host.txt').catch(() => {})
    await session.filesystem.deleteFile('from-daytona.txt').catch(() => {})
    await session.filesystem.deleteFile('.lessonplay-workspace').catch(() => {})
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Daytona smoke test failed.')
  process.exitCode = 1
})
