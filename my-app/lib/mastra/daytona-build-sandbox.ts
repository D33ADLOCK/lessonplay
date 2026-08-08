import 'server-only'

import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { GATE_CHANNEL_REQUEST_PATH_ENV } from '@/lib/agent/gate-channel.mjs'
import type {
  OpenBuildInput,
  SandboxAdapter,
  SandboxGuarantee,
  SandboxRequest,
  SandboxResult,
} from '@/lib/agent/generated-code-sandbox'
import {
  collectSandboxRuntime,
  SANDBOX_BUILD_DIR,
  SANDBOX_GATE_DIR,
  SANDBOX_RUNTIME_ROOT,
  SANDBOX_RUNTIME_VERSION,
} from '@/lib/agent/sandbox/sandbox-runtime'
import type { createChatWorkspace } from './chat-workspace'

type ChatWorkspace = ReturnType<typeof createChatWorkspace>

const RUNTIME_ROOT = SANDBOX_RUNTIME_ROOT
const PROJECT_ROOT = SANDBOX_BUILD_DIR
const GATE_ROOT = SANDBOX_GATE_DIR

const GUARANTEES: Readonly<Record<SandboxGuarantee, boolean>> = {
  'no-secrets-in-environment': false,
  'read-only-filesystem': false,
  'network-disabled': false,
  'cpu-limit': true,
  'memory-limit': true,
  'process-limit': false,
  'time-limit': true,
  'restricted-imports': false,
  'output-size-cap': true,
  'temp-dir-cleanup': false,
  'descendant-teardown': true,
}

function safePath(root: string, relativePath: string) {
  const resolvedRoot = path.posix.resolve(root)
  const resolved = path.posix.resolve(resolvedRoot, relativePath)
  const relative = path.posix.relative(resolvedRoot, resolved)
  if (
    !relativePath ||
    path.posix.isAbsolute(relativePath) ||
    relativePath.split('/').includes('..') ||
    !relative ||
    relative.startsWith('../') ||
    path.posix.isAbsolute(relative)
  ) {
    throw new Error('The build contains an invalid relative path.')
  }
  return resolved
}

async function runWorker(
  session: ChatWorkspace,
  request: SandboxRequest,
): Promise<SandboxResult> {
  const startedAt = Date.now()
  const gatePath = `${GATE_ROOT}/${randomUUID()}.json`

  try {
    if (request.stdin !== undefined) {
      await session.sandbox.writeFiles([{ path: gatePath, content: request.stdin }])
    }
    const result = await session.sandbox.executeCommand(
      'sh',
      [
        '-c',
        // This is a user-level ceiling, not a per-worker cgroup. Daytona's
        // sandbox teardown remains the descendant-process boundary.
        `ulimit -u ${request.limits.maxProcesses}; exec node "$1" "$2"`,
        'lessonplay-worker',
        request.entry,
        JSON.stringify(request.payload ?? {}),
      ],
      {
        cwd: request.cwd,
        timeout: request.limits.timeoutMs,
        maxRetainedBytes: request.limits.maxOutputBytes,
        env: request.stdin === undefined
          ? { NODE_ENV: 'production' }
          : {
              NODE_ENV: 'production',
              [GATE_CHANNEL_REQUEST_PATH_ENV]: gatePath,
            },
      },
    )

    if (result.stdoutTruncated || result.stderrTruncated) {
      return {
        ok: false,
        failure: 'output-limit',
        reason: `The ${request.label} exceeded its output limit.`,
        durationMs: Date.now() - startedAt,
      }
    }
    if (result.timedOut) {
      return {
        ok: false,
        failure: 'timeout',
        reason: `The ${request.label} exceeded its execution time limit.`,
        durationMs: Date.now() - startedAt,
      }
    }
    return {
      ok: true,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      durationMs: Date.now() - startedAt,
    }
  } catch {
    return {
      ok: false,
      failure: 'crashed',
      reason: `The ${request.label} ended unexpectedly inside Daytona.`,
      durationMs: Date.now() - startedAt,
    }
  } finally {
    await session.sandbox.executeCommand('rm', ['-f', gatePath], {
      cwd: '/home/daytona',
    }).catch(() => {})
  }
}

export function createDaytonaBuildSandbox(session: ChatWorkspace): SandboxAdapter {
  return {
    name: 'mastra-daytona',
    isolated: true,
    guarantees: GUARANTEES,
    async openBuild({ project }: OpenBuildInput) {
      const runtime = await collectSandboxRuntime()
      await session.sandbox.writeFiles(runtime)

      const prepared = await session.sandbox.executeCommand(
        'sh',
        [
          '-c',
          `mkdir -p '${RUNTIME_ROOT}' '${PROJECT_ROOT}' '${GATE_ROOT}' && if [ "$(cat '${RUNTIME_ROOT}/.lessonplay-runtime-version' 2>/dev/null)" != '${SANDBOX_RUNTIME_VERSION}' ]; then npm install --ignore-scripts --no-audit --no-fund --omit=dev && printf '%s' '${SANDBOX_RUNTIME_VERSION}' > '${RUNTIME_ROOT}/.lessonplay-runtime-version'; fi`,
        ],
        { cwd: RUNTIME_ROOT, timeout: 120_000, maxRetainedBytes: 1_000_000 },
      )
      if (!prepared.success) {
        throw new Error('The Daytona build runtime could not be prepared.')
      }

      await session.sandbox.executeCommand(
        'sh',
        ['-c', `find '${PROJECT_ROOT}' -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +`],
        { cwd: '/home/daytona' },
      )
      await session.sandbox.writeFiles(Object.entries(project).map(([relativePath, content]) => ({
        path: safePath(PROJECT_ROOT, relativePath),
        content,
      })))

      return {
        appRoot: RUNTIME_ROOT,
        workspaceRoot: RUNTIME_ROOT,
        projectDir: PROJECT_ROOT,
        runtimeVersion: SANDBOX_RUNTIME_VERSION,
        run: (request) => runWorker(session, request),
        readArtifact: async (relativePath) => {
          try {
            return Buffer.from(await session.filesystem.readFile(`project/${relativePath}`))
          } catch {
            return null
          }
        },
        close: async () => {},
      }
    },
  }
}
