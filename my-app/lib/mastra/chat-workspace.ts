import { createHash } from 'node:crypto'

import { Workspace } from '@mastra/core/workspace'
import { DaytonaSandbox } from '@mastra/daytona'
import { S3Filesystem } from '@mastra/s3'

type Env = Record<string, string | undefined>

const REQUIRED_KEYS = [
  'DAYTONA_API_KEY',
  'R2_S3_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
] as const

export class ChatWorkspaceConfigurationError extends Error {
  constructor(readonly missing: readonly string[]) {
    super(`Mastra workspace configuration is incomplete. Missing: ${missing.join(', ')}.`)
    this.name = 'ChatWorkspaceConfigurationError'
  }
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

export function createChatWorkspace(
  { clerkUserId, chatId }: { clerkUserId: string; chatId: string },
  env: Env = process.env,
) {
  const missing = REQUIRED_KEYS.filter((key) => !env[key]?.trim())
  if (missing.length) throw new ChatWorkspaceConfigurationError(missing)

  const hash = createHash('sha256')
    .update(`${clerkUserId}\0${chatId}`, 'utf8')
    .digest('hex')
    .slice(0, 24)
  const prefix = `workspaces/${encodeURIComponent(clerkUserId)}/${encodeURIComponent(chatId)}`
  const storage = {
    bucket: env.R2_BUCKET_NAME!,
    region: env.R2_S3_REGION?.trim() || 'auto',
    endpoint: env.R2_S3_ENDPOINT!,
    accessKeyId: env.R2_ACCESS_KEY_ID!,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
    forcePathStyle: true,
  }
  const filesystem = new S3Filesystem({ ...storage, prefix })
  const bucketFilesystem = new S3Filesystem(storage)
  const hiddenMountRoot = '/mnt/lessonplay-private'
  const hiddenMountPath = `${hiddenMountRoot}/r2`
  const credentialPath = `/tmp/.passwd-s3fs-${createHash('md5')
    .update(hiddenMountPath)
    .digest('hex')
    .slice(0, 8)}`
  const networkAllowList = env.DAYTONA_NETWORK_ALLOW_LIST?.trim()
  const sandbox = new DaytonaSandbox({
    apiKey: env.DAYTONA_API_KEY!,
    apiUrl: env.DAYTONA_API_URL?.trim() || undefined,
    target: env.DAYTONA_TARGET?.trim() || undefined,
    snapshot: env.DAYTONA_SNAPSHOT?.trim() || undefined,
    language: 'typescript',
    resources: { cpu: 2, memory: 2, disk: 5 },
    timeout: 120_000,
    ephemeral: true,
    autoStopInterval: 5,
    autoDeleteInterval: 0,
    // S3 FUSE must reach R2. With no allow-list, egress has to remain open.
    networkBlockAll: Boolean(networkAllowList),
    networkAllowList: networkAllowList || undefined,
    env: {},
    labels: { app: 'lessonplay', workspace: hash },
  })
  const mountPath = '/workspace'
  const workspace = new Workspace({
    id: `lessonplay-${hash}`,
    name: 'LessonPlay generation workspace',
    mounts: { [mountPath]: filesystem },
    sandbox,
    onMount: async () => {
      // R2 does not support Daytona's prefixed s3fs form (`bucket:/prefix`).
      // Bind only this chat's prefix into the workspace instead.
      await filesystem.writeFile('.lessonplay-workspace', '')
      const mounted = await sandbox.mount(bucketFilesystem, hiddenMountPath)
      if (!mounted.success) return mounted

      const prepared = await sandbox.executeCommand(
        'sudo',
        [
          'sh',
          '-c',
          `mkdir -p ${shellQuote(mountPath)} && mount --bind ${shellQuote(`${hiddenMountPath}/${prefix}`)} ${shellQuote(mountPath)} && rm -f ${shellQuote(credentialPath)} && chown root:root ${shellQuote(hiddenMountRoot)} && chmod 700 ${shellQuote(hiddenMountRoot)}`,
        ],
        { cwd: '/home/daytona' },
      )
      return prepared.success
        ? { success: true }
        : { success: false, error: prepared.stderr || prepared.stdout }
    },
  })

  return {
    workspace,
    filesystem,
    bucketFilesystem,
    sandbox,
    mountPath,
    prefix,
    hiddenMountRoot,
    hiddenMountPath,
    credentialPath,
  }
}
