import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  SANDBOX_RUNTIME_DEPENDENCIES,
  SANDBOX_RUNTIME_VERSION,
  SANDBOX_RUNTIME_WORKER_FILES,
  sandboxRuntimePackageJson,
} from '@/lib/agent/sandbox/sandbox-runtime'

const appRoot = process.cwd()
describe('sandbox runtime manifest', () => {
  it('has a deterministic, prefixed version', () => {
    expect(SANDBOX_RUNTIME_VERSION).toMatch(/^r\d+$/)
  })

  it('lists worker files that actually exist in the app', () => {
    for (const workerFile of SANDBOX_RUNTIME_WORKER_FILES) {
      expect(existsSync(path.join(appRoot, workerFile))).toBe(true)
    }
  })

  it('points at an engine directory that exists', () => {
    expect(
      existsSync(path.join(appRoot, 'node_modules', '@learn-loop', 'core', 'package.json')),
    ).toBe(true)
  })

  it('pins runtime dependencies the app itself depends on', () => {
    const pkg = JSON.parse(readFileSync(path.join(appRoot, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    for (const [name, version] of Object.entries(SANDBOX_RUNTIME_DEPENDENCIES)) {
      expect(
        pkg.dependencies[name]?.replace(/^[~^]/, ''),
        `runtime dependency ${name} missing from the app`,
      ).toBe(version)
    }
  })

  it('builds a package manifest containing only the fixed dependencies', () => {
    const pkg = sandboxRuntimePackageJson()
    expect(pkg.type).toBe('module')
    expect(pkg.dependencies).toEqual(SANDBOX_RUNTIME_DEPENDENCIES)
  })
})
