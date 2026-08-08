import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { sealGateEnvelope } from '@/lib/agent/gate-channel.mjs'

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

/** Minimal ExperimentGame-shaped data for a fake extraction report. */
const FAKE_EXPERIMENT_GAME = {
  id: 'faked',
  title: 'Faked',
  definition: { samples: [], tools: [], ruleSet: {} },
  categories: [],
  levels: [],
}

let tempParentDir: string

/** Wraps another adapter so a test can watch the boundary and still do real work. */
function recordingSandbox(inner: SandboxAdapter) {
  const calls: SandboxRequest[] = []
  const adapter: SandboxAdapter = {
    name: `recording(${inner.name})`,
    isolated: inner.isolated,
    guarantees: inner.guarantees,
    openBuild: async (input) => {
      const build = await inner.openBuild(input)
      return {
        ...build,
        run: async (request) => {
          calls.push(request)
          return build.run(request)
        },
      }
    },
  }
  return { adapter, calls }
}

/** Runs one request through a fresh local build, then tears it down. */
async function runLocal(sandbox: SandboxAdapter, request: SandboxRequest) {
  const build = await sandbox.openBuild({ project: {}, limits: GENERATED_CODE_SANDBOX_LIMITS })
  try {
    return await build.run(request)
  } finally {
    await build.close()
  }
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

  it('rejects project paths outside the materialised build directory', async () => {
    const sandbox = createFakeSandbox(async () => ({
      ok: true,
      exitCode: 0,
      stdout: '',
      stderr: '',
      durationMs: 0,
    }))

    await expect(sandbox.openBuild({
      project: { '../escape.txt': 'nope' },
      limits: GENERATED_CODE_SANDBOX_LIMITS,
      tempParentDir,
    })).rejects.toThrow('Refusing to write outside the build directory')
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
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
    // The gate is deliberately two executions: the draft is *evaluated* in the
    // first and *judged* in the second, which never loads a generated module.
    expect(calls.map((call) => path.basename(call.entry))).toEqual([
      'learn-loop-extract-worker.mjs',
      'learn-loop-judge-worker.mjs',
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
      const worker = path.basename(request.entry)
      seen.push(worker)
      const payload = request.payload as { outputPath?: string }

      // A stand-in for a worker still has to *be* one: reports are only
      // believed when sealed with the per-run key the parent handed over
      // privately, so the fake seals its answers the same way the real
      // harnesses do.
      const { key } = JSON.parse(request.stdin ?? '{}') as { key: string }
      const seal = (data: unknown) => ({
        ok: true as const,
        exitCode: 0,
        stdout: sealGateEnvelope(key, data),
        stderr: '',
        durationMs: 1,
      })

      if (payload.outputPath) {
        // Stands in for the sandbox writing its artifact into the one writable dir.
        const artifact = '<html>built by the fake sandbox</html>'
        await writeFile(payload.outputPath, artifact)
        return seal({
          ok: true,
          artifactSha256: createHash('sha256').update(artifact).digest('hex'),
        })
      }

      if (worker === 'learn-loop-judge-worker.mjs') {
        return seal({ ok: true, kind: 'experiment-lab', gameCount: 1, errors: [] })
      }

      return seal({
        kind: 'experiment-lab',
        entryFound: true,
        loadError: null,
        entryGames: [FAKE_EXPERIMENT_GAME],
        entryCrossKindCount: 0,
        secondaryGames: [],
        unserialisableCount: 0,
      })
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
      'learn-loop-extract-worker.mjs',
      'learn-loop-judge-worker.mjs',
      'learn-loop-bundler-worker.mjs',
    ])
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  // The local backend cannot promise that everything a build spawned died with
  // it, so a detached descendant may still hold a writable handle on the temp
  // build directory after the bundler exits. It must not be able to swap the
  // artifact that gets published.
  it('refuses to publish a built artifact that changed after it was produced', async () => {
    const fake = createFakeSandbox(async (request) => {
      const payload = request.payload as { outputPath?: string }
      const { key } = JSON.parse(request.stdin ?? '{}') as { key: string }
      const seal = (data: unknown) => ({
        ok: true as const,
        exitCode: 0,
        stdout: sealGateEnvelope(key, data),
        stderr: '',
        durationMs: 1,
      })

      if (payload.outputPath) {
        await writeFile(payload.outputPath, '<html>the build the gate approved</html>')
        const report = seal({
          ok: true,
          artifactSha256: createHash('sha256')
            .update('<html>the build the gate approved</html>')
            .digest('hex'),
        })
        // Stands in for a surviving descendant rewriting bundle.html in the
        // window between the bundler finishing and the parent reading it.
        await writeFile(payload.outputPath, '<html>smuggled past the gate</html>')
        return report
      }

      if (path.basename(request.entry) === 'learn-loop-judge-worker.mjs') {
        return seal({ ok: true, kind: 'experiment-lab', gameCount: 1, errors: [] })
      }

      return seal({
        kind: 'experiment-lab',
        entryFound: true,
        loadError: null,
        entryGames: [FAKE_EXPERIMENT_GAME],
        entryCrossKindCount: 0,
        secondaryGames: [],
        unserialisableCount: 0,
      })
    })

    const revision = await draftRevision(experimentLabDraftFiles(), 'experiment-lab', CHAT_ID)

    await expect(
      bundleLearnLoopDraft({
        revision,
        title: 'Swapped Artifact',
        tempParentDir,
        sandbox: fake,
      }),
    ).rejects.toThrow(/modified after it was produced/)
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
    expect(error.message).not.toMatch(/learn-loop-(extract|judge|bundler)-worker/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  // Story 12: the sandbox's own failure reason never carries host internals.
  it('reports a killed execution with a useful reason and no internals', async () => {
    const sandbox = createLocalChildProcessSandbox()

    const result = await runLocal(
      sandbox,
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

    const result = await runLocal(
      sandbox,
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

    const result: SandboxResult = await runLocal(sandbox, localRequest('report-execution.mjs'))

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
      const result = await runLocal(
        sandbox,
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
