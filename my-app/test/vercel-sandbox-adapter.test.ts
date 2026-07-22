import { Writable } from 'node:stream'
import { describe, expect, it } from 'vitest'

import { GENERATED_CODE_SANDBOX_LIMITS, type SandboxRequest } from '@/lib/agent/generated-code-sandbox'
import {
  createVercelSandbox,
  type SandboxSdkLoader,
  type VercelSandboxCreateOptions,
} from '@/lib/agent/sandbox/vercel-sandbox'
import {
  SANDBOX_BUILD_DIR,
  SANDBOX_RUNTIME_ROOT,
  SANDBOX_RUNTIME_VERSION,
} from '@/lib/agent/sandbox/sandbox-runtime'

type RunCall = {
  cmd: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  stdout?: Writable
  stderr?: Writable
  signal?: AbortSignal
  timeoutMs?: number
}

function fakeSandboxKit(onWorker?: (call: RunCall) => Promise<{ exitCode: number }>) {
  const calls = {
    created: null as VercelSandboxCreateOptions | null,
    writes: [] as string[],
    runs: [] as RunCall[],
    policies: [] as unknown[],
    reads: [] as string[],
    stopped: 0,
  }
  const sandbox = {
    async writeFiles(files: { path: string }[]) {
      calls.writes.push(...files.map((file) => file.path))
    },
    async runCommand(call: RunCall) {
      calls.runs.push(call)
      if (call.args?.some((arg) => arg.includes('exec sudo -u')) && onWorker) return onWorker(call)
      return { exitCode: 0 }
    },
    async updateNetworkPolicy(policy: unknown) {
      calls.policies.push(policy)
      return {}
    },
    async readFileToBuffer(file: { path: string }) {
      calls.reads.push(file.path)
      return Buffer.from('<html>artifact</html>')
    },
    async stop() {
      calls.stopped += 1
      return {}
    },
  }
  const loadSdk: SandboxSdkLoader = async () => ({
    Sandbox: {
      async create(options: VercelSandboxCreateOptions) {
        calls.created = options
        return sandbox as never
      },
    },
  })
  return { loadSdk, calls }
}

const loadRuntime = async () => [
  { path: `${SANDBOX_RUNTIME_ROOT}/package.json`, content: Buffer.from('{}') },
]

function request(overrides: Partial<SandboxRequest> = {}): SandboxRequest {
  return {
    label: 'publish gate',
    entry: `${SANDBOX_RUNTIME_ROOT}/lib/agent/learn-loop-extract-worker.mjs`,
    payload: { kind: 'experiment-lab' },
    stdin: JSON.stringify({ key: 'per-run-key' }),
    cwd: SANDBOX_RUNTIME_ROOT,
    limits: GENERATED_CODE_SANDBOX_LIMITS,
    ...overrides,
  }
}

describe('Vercel Sandbox adapter', () => {
  it('prepares a fresh Node runtime, then disables networking before generated code', async () => {
    const { loadSdk, calls } = fakeSandboxKit()
    const build = await createVercelSandbox(loadSdk, loadRuntime).openBuild({
      project: { 'src/content/game.ts': 'export const game = {}' },
      limits: GENERATED_CODE_SANDBOX_LIMITS,
    })

    expect(calls.created).toMatchObject({
      runtime: 'node24',
      timeout: 300_000,
      resources: { vcpus: 1 },
      networkPolicy: { allow: ['registry.npmjs.org'] },
    })
    expect(calls.runs.some((call) => call.cmd === 'npm' && call.args?.includes('install'))).toBe(true)
    expect(calls.policies).toEqual(['deny-all'])
    expect(calls.writes).toContain(`${SANDBOX_BUILD_DIR}/src/content/game.ts`)
    expect(build.runtimeVersion).toBe(SANDBOX_RUNTIME_VERSION)
  })

  it('rejects project and artifact paths that escape the build directory', async () => {
    const { loadSdk } = fakeSandboxKit()
    const adapter = createVercelSandbox(loadSdk, loadRuntime)
    await expect(
      adapter.openBuild({ project: { '../escape.ts': 'bad' }, limits: GENERATED_CODE_SANDBOX_LIMITS }),
    ).rejects.toThrow(/invalid relative path/i)

    const build = await adapter.openBuild({ project: {}, limits: GENERATED_CODE_SANDBOX_LIMITS })
    await expect(build.readArtifact('../runtime/package.json')).rejects.toThrow(/invalid relative path/i)
  })

  it('runs as the dedicated user and exposes no application environment', async () => {
    const { loadSdk, calls } = fakeSandboxKit(async (call) => {
      call.stdout?.write('SEALED')
      return { exitCode: 0 }
    })
    const build = await createVercelSandbox(loadSdk, loadRuntime).openBuild({
      project: {}, limits: GENERATED_CODE_SANDBOX_LIMITS,
    })
    const result = await build.run(request())
    expect(result).toMatchObject({ ok: true, stdout: 'SEALED' })
    const run = calls.runs.find((call) => call.args?.some((arg) => arg.includes('exec sudo -u')))!
    expect(run.args?.join(' ')).toContain('ulimit -u 64')
    expect(Object.keys(run.env ?? {}).sort()).toEqual([
      'GATE_CHANNEL_REQUEST_PATH', 'HOME', 'NODE_ENV', 'TMPDIR',
    ])
  })

  it('aborts an output flood immediately and classifies it safely', async () => {
    let aborted = false
    const { loadSdk } = fakeSandboxKit(
      (call) => new Promise((_resolve, reject) => {
        call.signal?.addEventListener('abort', () => {
          aborted = true
          reject(new Error('provider detail'))
        })
        call.stdout?.write('x'.repeat(64))
      }),
    )
    const limits = { ...GENERATED_CODE_SANDBOX_LIMITS, maxOutputBytes: 16 }
    const build = await createVercelSandbox(loadSdk, loadRuntime).openBuild({ project: {}, limits })
    const result = await build.run(request({ limits }))
    expect(aborted).toBe(true)
    expect(result).toMatchObject({ ok: false, failure: 'output-limit' })
    if (!result.ok) expect(result.reason).not.toMatch(/provider|vercel|sandbox\//i)
  })

  it('tears down after setup failure and makes close idempotent', async () => {
    const broken = fakeSandboxKit()
    const original = broken.loadSdk
    broken.loadSdk = async () => {
      const module = await original()
      const create = module.Sandbox.create
      module.Sandbox.create = async (options) => {
        const sandbox = await create(options)
        sandbox.updateNetworkPolicy = async () => { throw new Error('provider') }
        return sandbox
      }
      return module
    }
    await expect(createVercelSandbox(broken.loadSdk, loadRuntime).openBuild({
      project: {}, limits: GENERATED_CODE_SANDBOX_LIMITS,
    })).rejects.toThrow(/could not be prepared/i)
    expect(broken.calls.stopped).toBe(1)

    const normal = fakeSandboxKit()
    const build = await createVercelSandbox(normal.loadSdk, loadRuntime).openBuild({
      project: {}, limits: GENERATED_CODE_SANDBOX_LIMITS,
    })
    await build.close()
    await build.close()
    expect(normal.calls.stopped).toBe(1)
  })
})
