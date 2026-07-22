import 'server-only'

import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { Writable } from 'node:stream'

import { GATE_CHANNEL_REQUEST_PATH_ENV } from '../gate-channel.mjs'
import type {
  OpenBuildInput,
  SandboxAdapter,
  SandboxBuild,
  SandboxGuarantee,
  SandboxLimits,
  SandboxRequest,
  SandboxResult,
} from '../generated-code-sandbox'
import {
  collectSandboxRuntime,
  SANDBOX_BUILD_DIR,
  SANDBOX_GATE_DIR,
  SANDBOX_ROOT,
  SANDBOX_RUNTIME_ROOT,
  SANDBOX_RUNTIME_VERSION,
  type RuntimeUpload,
} from './sandbox-runtime'

const SANDBOX_BUILD_TIMEOUT_MS = 5 * 60_000
const SANDBOX_USER = 'lessonplay-build'

const VERCEL_GUARANTEES: Readonly<Record<SandboxGuarantee, boolean>> = {
  'no-secrets-in-environment': true,
  'read-only-filesystem': true,
  'network-disabled': true,
  'cpu-limit': true,
  'memory-limit': true,
  'process-limit': true,
  'time-limit': true,
  'restricted-imports': true,
  'output-size-cap': true,
  'temp-dir-cleanup': true,
  'descendant-teardown': true,
}

type NetworkPolicy = 'allow-all' | 'deny-all' | { allow: string[] }
type RunCall = {
  cmd: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  sudo?: boolean
  stdout?: Writable
  stderr?: Writable
  signal?: AbortSignal
  timeoutMs?: number
}

interface VercelSandbox {
  writeFiles(files: RuntimeUpload[]): Promise<void>
  runCommand(params: RunCall): Promise<{ exitCode: number }>
  readFileToBuffer(file: { path: string }): Promise<Buffer | null>
  updateNetworkPolicy(policy: NetworkPolicy): Promise<unknown>
  stop(): Promise<unknown>
}

export interface VercelSandboxCreateOptions {
  runtime: 'node24'
  timeout: number
  resources: { vcpus: number }
  networkPolicy: NetworkPolicy
  token?: string
  teamId?: string
  projectId?: string
}

export interface VercelSandboxModule {
  Sandbox: {
    create(options: VercelSandboxCreateOptions): Promise<VercelSandbox>
  }
}

export type SandboxSdkLoader = () => Promise<VercelSandboxModule>
export type RuntimeLoader = () => Promise<RuntimeUpload[]>

const loadVercelSdk: SandboxSdkLoader = async () => {
  try {
    return (await import('@vercel/sandbox')) as unknown as VercelSandboxModule
  } catch {
    throw new Error('The isolated build environment is unavailable.')
  }
}

function optionalCredentials(): { token?: string; teamId?: string; projectId?: string } {
  const token = process.env.VERCEL_TOKEN
  const teamId = process.env.VERCEL_TEAM_ID
  const projectId = process.env.VERCEL_PROJECT_ID
  return token && teamId && projectId ? { token, teamId, projectId } : {}
}

function vcpusFor(limits: SandboxLimits): number {
  const memoryCpus = Math.ceil(limits.maxMemoryMb / 2048)
  return Math.max(1, Math.min(limits.maxCpuCores, memoryCpus))
}

function safePath(root: string, relativePath: string): string {
  if (!relativePath || path.posix.isAbsolute(relativePath)) {
    throw new Error('The build contains an invalid relative path.')
  }
  const normalized = path.posix.normalize(relativePath)
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new Error('The build contains an invalid relative path.')
  }
  return path.posix.join(root, normalized)
}

function projectUploads(project: OpenBuildInput['project']): RuntimeUpload[] {
  return Object.entries(project).map(([relativePath, content]) => ({
    path: safePath(SANDBOX_BUILD_DIR, relativePath),
    content: Buffer.from(content),
  }))
}

function cappedSink(maxBytes: number, onExceeded: () => void) {
  const chunks: Buffer[] = []
  let total = 0
  let exceeded = false
  const writable = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      total += chunk.length
      if (total > maxBytes) {
        if (!exceeded) onExceeded()
        exceeded = true
      } else {
        chunks.push(Buffer.from(chunk))
      }
      callback()
    },
  })
  return {
    writable,
    get exceeded() {
      return exceeded
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
  }
}

async function checkedSetupCommand(sandbox: VercelSandbox, call: RunCall) {
  const result = await sandbox.runCommand(call)
  if (result.exitCode !== 0) throw new Error('The isolated build environment could not be prepared.')
}

async function prepareSandbox(
  sandbox: VercelSandbox,
  runtimeFiles: RuntimeUpload[],
  projectFiles: RuntimeUpload[],
) {
  await checkedSetupCommand(sandbox, {
    cmd: 'mkdir',
    args: ['-p', SANDBOX_RUNTIME_ROOT, SANDBOX_BUILD_DIR, SANDBOX_GATE_DIR],
    sudo: true,
  })
  await sandbox.writeFiles([...runtimeFiles, ...projectFiles])

  // Trusted setup alone may reach npm. Generated code does not run until this
  // finishes and the firewall has switched to deny-all.
  await checkedSetupCommand(sandbox, {
    cmd: 'npm',
    args: ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--omit=dev'],
    cwd: SANDBOX_RUNTIME_ROOT,
    timeoutMs: 120_000,
  })
  await sandbox.updateNetworkPolicy('deny-all')

  // Generated workers run as a dedicated non-root user. The runtime and the
  // surrounding sandbox root are immutable; only build and gate are writable.
  const permissions = [
    `id -u ${SANDBOX_USER} >/dev/null 2>&1 || useradd --system --no-create-home ${SANDBOX_USER}`,
    `chown -R root:root ${SANDBOX_ROOT}`,
    `chmod -R a-w ${SANDBOX_RUNTIME_ROOT}`,
    `chown -R ${SANDBOX_USER}:${SANDBOX_USER} ${SANDBOX_BUILD_DIR} ${SANDBOX_GATE_DIR}`,
    `chmod 700 ${SANDBOX_BUILD_DIR} ${SANDBOX_GATE_DIR}`,
  ].join(' && ')
  await checkedSetupCommand(sandbox, { cmd: 'sh', args: ['-c', permissions], sudo: true })
}

async function runWorker(sandbox: VercelSandbox, request: SandboxRequest): Promise<SandboxResult> {
  const startedAt = Date.now()
  const durationMs = () => Date.now() - startedAt
  const limits = request.limits
  const abort = new AbortController()
  let timedOut = false
  let outputExceeded = false
  const stdout = cappedSink(limits.maxOutputBytes, () => {
    outputExceeded = true
    abort.abort()
  })
  const stderr = cappedSink(limits.maxOutputBytes, () => {
    outputExceeded = true
    abort.abort()
  })
  const timer = setTimeout(() => {
    timedOut = true
    abort.abort()
  }, limits.timeoutMs)

  let keyfilePath: string | undefined
  try {
    const env: Record<string, string> = {
      NODE_ENV: 'production',
      HOME: SANDBOX_BUILD_DIR,
      TMPDIR: SANDBOX_BUILD_DIR,
    }
    if (typeof request.stdin === 'string') {
      keyfilePath = safePath(SANDBOX_GATE_DIR, `${randomUUID()}.json`)
      await sandbox.writeFiles([{ path: keyfilePath, content: Buffer.from(request.stdin) }])
      await checkedSetupCommand(sandbox, {
        cmd: 'chown',
        args: [`${SANDBOX_USER}:${SANDBOX_USER}`, keyfilePath],
        sudo: true,
      })
      env[GATE_CHANNEL_REQUEST_PATH_ENV] = keyfilePath
    }

    const script = `ulimit -u ${limits.maxProcesses}; exec sudo -u ${SANDBOX_USER} -- node "$1" "$2"`
    const finished = await sandbox.runCommand({
      cmd: 'sh',
      args: ['-c', script, 'sh', request.entry, JSON.stringify(request.payload ?? {})],
      cwd: request.cwd,
      env,
      stdout: stdout.writable,
      stderr: stderr.writable,
      signal: abort.signal,
      timeoutMs: limits.timeoutMs,
    })

    if (outputExceeded || stdout.exceeded || stderr.exceeded) {
      return { ok: false, failure: 'output-limit', reason: 'The worker exceeded its output limit.', durationMs: durationMs() }
    }
    if (timedOut) {
      return { ok: false, failure: 'timeout', reason: 'The worker exceeded its execution time limit.', durationMs: durationMs() }
    }
    return { ok: true, exitCode: finished.exitCode, stdout: stdout.text(), stderr: stderr.text(), durationMs: durationMs() }
  } catch {
    if (outputExceeded) {
      return { ok: false, failure: 'output-limit', reason: 'The worker exceeded its output limit.', durationMs: durationMs() }
    }
    if (timedOut) {
      return { ok: false, failure: 'timeout', reason: 'The worker exceeded its execution time limit.', durationMs: durationMs() }
    }
    return { ok: false, failure: 'crashed', reason: 'The worker ended unexpectedly inside the sandbox.', durationMs: durationMs() }
  } finally {
    clearTimeout(timer)
    if (keyfilePath) {
      await sandbox.runCommand({ cmd: 'rm', args: ['-f', keyfilePath], sudo: true }).catch(() => {})
    }
  }
}

export function createVercelSandbox(
  loadSdk: SandboxSdkLoader = loadVercelSdk,
  loadRuntime: RuntimeLoader = () => collectSandboxRuntime(),
): SandboxAdapter {
  return {
    name: 'vercel-sandbox',
    isolated: true,
    guarantees: VERCEL_GUARANTEES,
    async openBuild({ project, limits }): Promise<SandboxBuild> {
      // Validate caller-controlled paths before creating paid infrastructure.
      const draftFiles = projectUploads(project)
      const [runtimeFiles, { Sandbox }] = await Promise.all([loadRuntime(), loadSdk()])
      const sandbox = await Sandbox.create({
        runtime: 'node24',
        timeout: SANDBOX_BUILD_TIMEOUT_MS,
        resources: { vcpus: vcpusFor(limits) },
        networkPolicy: { allow: ['registry.npmjs.org'] },
        ...optionalCredentials(),
      })

      try {
        await prepareSandbox(sandbox, runtimeFiles, draftFiles)
      } catch {
        await sandbox.stop().catch(() => {})
        throw new Error('The isolated build environment could not be prepared.')
      }

      let closed = false
      return {
        appRoot: SANDBOX_RUNTIME_ROOT,
        workspaceRoot: SANDBOX_RUNTIME_ROOT,
        projectDir: SANDBOX_BUILD_DIR,
        runtimeVersion: SANDBOX_RUNTIME_VERSION,
        run: (request) => runWorker(sandbox, request),
        readArtifact: async (relativePath) =>
          sandbox.readFileToBuffer({ path: safePath(SANDBOX_BUILD_DIR, relativePath) }),
        close: async () => {
          if (closed) return
          closed = true
          await sandbox.stop()
        },
      }
    },
  }
}
