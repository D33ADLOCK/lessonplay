import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  GENERATED_CODE_SANDBOX_LIMITS,
  createFakeSandbox,
  createLocalChildProcessSandbox,
  type SandboxAdapter,
  type SandboxRequest,
  type SandboxResult,
} from '@/lib/agent/generated-code-sandbox'
import {
  bundleLearnLoopDraft,
  listTempLearnLoopBuildDirs,
} from '@/lib/agent/learn-loop-bundler'
import { experimentLabDraftFiles, draftRevision } from './fixtures/learn-loop-drafts'

const CHAT_ID = 'chat-sandbox'
const SCRIPT_DIR = path.join(__dirname, 'fixtures', 'sandbox')

let tempParentDir: string

/** Wraps another adapter so a test can watch the boundary and still do real work. */
function recordingSandbox(inner: SandboxAdapter) {
  const calls: SandboxRequest[] = []
  const adapter: SandboxAdapter = {
    name: `recording(${inner.name})`,
    isolated: inner.isolated,
    guarantees: inner.guarantees,
    run: async (request) => {
      calls.push(request)
      return inner.run(request)
    },
  }
  return { adapter, calls }
}

function localRequest(script: string, overrides: Partial<SandboxRequest> = {}) {
  return {
    label: 'test execution',
    entry: path.join(SCRIPT_DIR, script),
    payload: { hello: 'world' },
    cwd: SCRIPT_DIR,
    limits: GENERATED_CODE_SANDBOX_LIMITS,
    ...overrides,
  } satisfies SandboxRequest
}

describe('generated-code sandbox adapter contract', () => {
  beforeEach(async () => {
    tempParentDir = await mkdtemp(path.join(os.tmpdir(), 'learn-loop-sandbox-test-'))
  })

  afterEach(async () => {
    await rm(tempParentDir, { recursive: true, force: true })
  })

  // Story 11: one enforced boundary for all generated-code execution.
  it('routes both the publish gate and the bundler through the adapter', async () => {
    const { adapter, calls } = recordingSandbox(createLocalChildProcessSandbox())
    const revision = await draftRevision(experimentLabDraftFiles(), 'experiment-lab', CHAT_ID)

    const html = await bundleLearnLoopDraft({
      revision,
      title: 'Boundary Check',
      tempParentDir,
      sandbox: adapter,
    })

    expect(html).toContain('<title>Boundary Check</title>')
    expect(calls.map((call) => path.basename(call.entry))).toEqual([
      'learn-loop-solvability-worker.mjs',
      'learn-loop-bundler-worker.mjs',
    ])
    // Every execution carries the declared limits, not ad-hoc options.
    for (const call of calls) {
      expect(call.limits.network).toBe('disabled')
      expect(call.limits.timeoutMs).toBeGreaterThan(0)
      expect(call.limits.maxOutputBytes).toBeGreaterThan(0)
    }
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  // Story 11: nothing executes outside the adapter — a fake that answers every
  // request means no generated code ever reaches a child process.
  it('never executes generated code when the adapter answers every request', async () => {
    const seen: string[] = []
    const fake = createFakeSandbox(async (request) => {
      seen.push(path.basename(request.entry))
      const payload = request.payload as { outputPath?: string }

      if (payload.outputPath) {
        // Stands in for the sandbox writing its artifact into the one writable dir.
        await writeFile(payload.outputPath, '<html>built by the fake sandbox</html>')
        return { ok: true, exitCode: 0, stdout: '{"ok":true}', stderr: '', durationMs: 1 }
      }

      return {
        ok: true,
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, kind: 'experiment-lab', gameCount: 1, errors: [] }),
        stderr: '',
        durationMs: 1,
      }
    })

    const revision = await draftRevision(experimentLabDraftFiles(), 'experiment-lab', CHAT_ID)

    const html = await bundleLearnLoopDraft({
      revision,
      title: 'Fully Faked',
      tempParentDir,
      sandbox: fake,
    })

    // Only the fake ran: the bundler itself executed no generated code.
    expect(html).toBe('<html>built by the fake sandbox</html>')
    expect(seen).toEqual([
      'learn-loop-solvability-worker.mjs',
      'learn-loop-bundler-worker.mjs',
    ])
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  // Story 12 + 5 + 7: a limit breach is a structured, safe failure.
  it.each([
    { failure: 'timeout' as const, expected: /execution time limit/i },
    { failure: 'memory-limit' as const, expected: /memory limit/i },
    { failure: 'output-limit' as const, expected: /output/i },
  ])('surfaces a $failure breach as a safe publish failure', async ({ failure, expected }) => {
    const fake = createFakeSandbox(() => ({
      ok: false,
      failure,
      reason: `The publish gate was stopped: ${failure}.`,
      durationMs: 5,
    }))

    const revision = await draftRevision(experimentLabDraftFiles(), 'experiment-lab', CHAT_ID)

    const error: Error = await bundleLearnLoopDraft({
      revision,
      title: 'Limit Breach',
      tempParentDir,
      sandbox: fake,
    }).then(
      () => new Error('bundling should not have succeeded'),
      (thrown: unknown) => thrown as Error,
    )

    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(expected)
    // Nothing about how or where the studio runs code leaks to the agent.
    expect(error.message).not.toContain(tempParentDir)
    expect(error.message).not.toContain(process.execPath)
    expect(error.message).not.toMatch(/learn-loop-solvability-worker/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  // Story 12: the sandbox's own failure reason never carries host internals.
  it('reports a killed execution with a useful reason and no internals', async () => {
    const sandbox = createLocalChildProcessSandbox()

    const result = await sandbox.run(
      localRequest('never-finish.mjs', {
        label: 'publish gate',
        limits: { ...GENERATED_CODE_SANDBOX_LIMITS, timeoutMs: 300 },
      }),
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure).toBe('timeout')
    expect(result.reason).toMatch(/publish gate/)
    expect(result.reason).toMatch(/300/)
    expect(result.reason).not.toContain(SCRIPT_DIR)
    expect(result.reason).not.toContain(process.execPath)
    expect(result.reason).not.toMatch(/SIGTERM|ENOENT|stack/i)
  })

  // Story 7: output-size cap is enforced, not just declared.
  it('stops an execution that floods the parent with output', async () => {
    const sandbox = createLocalChildProcessSandbox()

    const result = await sandbox.run(
      localRequest('flood-output.mjs', {
        label: 'game bundler',
        limits: { ...GENERATED_CODE_SANDBOX_LIMITS, maxOutputBytes: 64 * 1024 },
      }),
    )

    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.failure).toBe('output-limit')
    expect(result.reason).toMatch(/output/i)
    expect(result.reason).not.toContain(SCRIPT_DIR)
  })

  // A fake reporting success returns the expected structured result.
  it('returns a structured success result', async () => {
    const sandbox = createLocalChildProcessSandbox()

    const result: SandboxResult = await sandbox.run(localRequest('report-execution.mjs'))

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.exitCode).toBe(0)
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(JSON.parse(result.stdout).argv).toEqual([JSON.stringify({ hello: 'world' })])
  })

  // Story 2: only the declared payload crosses the boundary — no host secrets.
  it('passes only the declared payload and no host secrets into the execution', async () => {
    const sandbox = createLocalChildProcessSandbox()
    process.env.LESSONPLAY_TEST_BLOB_TOKEN = 'super-secret-token'

    try {
      const result = await sandbox.run(
        localRequest('report-execution.mjs', { payload: { tempDir: '/tmp/x', kind: 'experiment-lab' } }),
      )

      expect(result.ok).toBe(true)
      if (!result.ok) return

      const reported = JSON.parse(result.stdout) as { argv: string[]; envKeys: string[] }

      expect(reported.argv).toEqual([
        JSON.stringify({ tempDir: '/tmp/x', kind: 'experiment-lab' }),
      ])
      expect(reported.envKeys).not.toContain('LESSONPLAY_TEST_BLOB_TOKEN')
      expect(result.stdout).not.toContain('super-secret-token')
      // The environment is an explicit allowlist, not an inherited copy.
      // (`__CF_*` is re-injected by macOS's own spawn, not passed by us.)
      const unexpected = reported.envKeys.filter(
        (key) =>
          !GENERATED_CODE_SANDBOX_LIMITS.environmentAllowlist.includes(key) &&
          !key.startsWith('__CF_'),
      )
      expect(unexpected).toEqual([])
    } finally {
      delete process.env.LESSONPLAY_TEST_BLOB_TOKEN
    }
  })

  // Story 1 + 10: the local backend must never claim to be isolation.
  it('declares honestly that the local backend is not isolation', () => {
    const sandbox = createLocalChildProcessSandbox()

    expect(sandbox.isolated).toBe(false)
    expect(sandbox.guarantees['time-limit']).toBe(true)
    expect(sandbox.guarantees['output-size-cap']).toBe(true)
    expect(sandbox.guarantees['no-secrets-in-environment']).toBe(true)
    expect(sandbox.guarantees['network-disabled']).toBe(false)
    expect(sandbox.guarantees['read-only-filesystem']).toBe(false)
    expect(sandbox.guarantees['memory-limit']).toBe(false)
    expect(sandbox.guarantees['restricted-imports']).toBe(false)
  })
})
