import 'server-only'

import { createHash } from 'node:crypto'

import { Workspace } from '@mastra/core/workspace'
import { DaytonaSandbox } from '@mastra/daytona'
import { S3Filesystem } from '@mastra/s3'

type Env = Record<string, string | undefined>

const REQUIRED_WORKSPACE_KEYS = [
  'DAYTONA_API_KEY',
  'R2_S3_ENDPOINT',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET_NAME',
] as const

export type ChatWorkspaceConfiguration = {
  id: string
  objectPrefix: string
  filesystem: {
    bucket: string
    region: string
    endpoint: string
    accessKeyId: string
    secretAccessKey: string
    forcePathStyle: true
    prefix: string
  }
  sandbox: {
    apiKey: string
    apiUrl?: string
    target?: string
    snapshot?: string
    language: 'typescript'
    timeout: number
    ephemeral: true
    autoStopInterval: number
    autoDeleteInterval: 0
    networkBlockAll: true
    env: Record<string, never>
    labels: Record<string, string>
  }
}

export class ChatWorkspaceConfigurationError extends Error {
  readonly missing: readonly string[]

  constructor(missing: readonly string[]) {
    super(`Mastra workspace configuration is incomplete. Missing: ${missing.join(', ')}.`)
    this.name = 'ChatWorkspaceConfigurationError'
    this.missing = missing
  }
}

function required(env: Env, key: (typeof REQUIRED_WORKSPACE_KEYS)[number]) {
  const value = env[key]?.trim()
  if (!value) throw new ChatWorkspaceConfigurationError([key])
  return value
}

function optional(env: Env, key: string) {
  const value = env[key]?.trim()
  return value || undefined
}

function pathSegment(value: string) {
  return encodeURIComponent(value.trim())
}

export function resolveChatWorkspaceConfiguration(
  {
    clerkUserId,
    chatId,
  }: {
    clerkUserId: string
    chatId: string
  },
  env: Env = process.env,
): ChatWorkspaceConfiguration {
  const missing = REQUIRED_WORKSPACE_KEYS.filter((key) => !env[key]?.trim())
  if (missing.length > 0) throw new ChatWorkspaceConfigurationError(missing)

  const identityHash = createHash('sha256')
    .update(`${clerkUserId}\0${chatId}`, 'utf8')
    .digest('hex')
    .slice(0, 24)
  const objectPrefix = `workspaces/${pathSegment(clerkUserId)}/${pathSegment(chatId)}`

  return {
    id: `lessonplay-${identityHash}`,
    objectPrefix,
    filesystem: {
      bucket: required(env, 'R2_BUCKET_NAME'),
      region: optional(env, 'R2_S3_REGION') ?? 'auto',
      endpoint: required(env, 'R2_S3_ENDPOINT'),
      accessKeyId: required(env, 'R2_ACCESS_KEY_ID'),
      secretAccessKey: required(env, 'R2_SECRET_ACCESS_KEY'),
      forcePathStyle: true,
      prefix: objectPrefix,
    },
    sandbox: {
      apiKey: required(env, 'DAYTONA_API_KEY'),
      apiUrl: optional(env, 'DAYTONA_API_URL'),
      target: optional(env, 'DAYTONA_TARGET'),
      snapshot: optional(env, 'DAYTONA_SNAPSHOT'),
      language: 'typescript',
      timeout: 120_000,
      ephemeral: true,
      autoStopInterval: 5,
      autoDeleteInterval: 0,
      networkBlockAll: true,
      env: {},
      labels: {
        app: 'lessonplay',
        workspace: identityHash,
      },
    },
  }
}

/**
 * Creates one Mastra-native workspace for an authenticated chat.
 *
 * S3 is deliberately the workspace filesystem rather than a sandbox mount.
 * Mounting would put storage credentials and outbound S3 access in the
 * untrusted execution environment. The build boundary will explicitly copy a
 * revision into Daytona and read only the validated artifact back out.
 */
export function createChatWorkspace(
  identity: { clerkUserId: string; chatId: string },
  env: Env = process.env,
) {
  const config = resolveChatWorkspaceConfiguration(identity, env)
  const filesystem = new S3Filesystem(config.filesystem)
  const sandbox = new DaytonaSandbox(config.sandbox)
  const workspace = new Workspace({
    id: config.id,
    name: 'LessonPlay generation workspace',
    filesystem,
    sandbox,
  })

  return { workspace, filesystem, sandbox, config }
}
