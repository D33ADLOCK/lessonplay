import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'

/**
 * Files and dependencies copied into each fresh Vercel Sandbox before any
 * generated module runs. Keeping this manifest here makes the remote runtime
 * explicit and reviewable; it never depends on the monorepo layout inside the
 * microVM.
 */
export const SANDBOX_ROOT = '/vercel/sandbox/lessonplay'
export const SANDBOX_RUNTIME_ROOT = `${SANDBOX_ROOT}/runtime`
export const SANDBOX_BUILD_DIR = `${SANDBOX_ROOT}/build`
export const SANDBOX_GATE_DIR = `${SANDBOX_ROOT}/gate`

export const SANDBOX_RUNTIME_WORKER_FILES = [
  'lib/agent/gate-channel.mjs',
  'lib/agent/learn-loop-ssr-server.mjs',
  'lib/agent/project-contract.mjs',
  'lib/agent/learn-loop-extract-worker.mjs',
  'lib/agent/learn-loop-judge-worker.mjs',
  'lib/agent/learn-loop-bundler-worker.mjs',
] as const

export const SANDBOX_RUNTIME_ENGINE_DIR = 'packages/learn-loop-core'

/** Exact versions installed during trusted setup. No generated code runs until
 * installation finishes and the sandbox firewall has changed to deny-all. */
export const SANDBOX_RUNTIME_DEPENDENCIES = {
  react: '19.2.5',
  'react-dom': '19.2.5',
  vite: '7.3.5',
  '@vitejs/plugin-react': '5.2.0',
} as const

/** Bump when a worker or engine change alters the remote build runtime. */
export const SANDBOX_RUNTIME_VERSION = 'r1'

export function sandboxRuntimePackageJson() {
  return {
    name: 'lessonplay-sandbox-runtime',
    private: true,
    type: 'module' as const,
    version: `0.0.0-${SANDBOX_RUNTIME_VERSION}`,
    dependencies: SANDBOX_RUNTIME_DEPENDENCIES,
  }
}

export type RuntimeUpload = { path: string; content: Buffer }

async function collectTree(sourceRoot: string, destinationRoot: string): Promise<RuntimeUpload[]> {
  const uploads: RuntimeUpload[] = []

  async function walk(current: string) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      // Explicitly covered by next.config.ts outputFileTracingIncludes. Without
      // this marker Turbopack conservatively traces the entire project.
      const absolute = path.join(/* turbopackIgnore: true */ current, entry.name)
      if (entry.isDirectory()) {
        await walk(absolute)
      } else if (entry.isFile()) {
        const relative = path.relative(sourceRoot, absolute).split(path.sep).join('/')
        uploads.push({
          path: path.posix.join(destinationRoot, relative),
          content: await readFile(absolute),
        })
      }
    }
  }

  await walk(sourceRoot)
  return uploads
}

/**
 * Read the fixed runtime payload from the deployed application bundle. Next's
 * output-file tracing includes these paths (see next.config.ts), so this works
 * both from the monorepo and from a Vercel function.
 */
export async function collectSandboxRuntime(): Promise<RuntimeUpload[]> {
  const appRoot = process.cwd()
  const uploads: RuntimeUpload[] = [
    {
      path: path.posix.join(SANDBOX_RUNTIME_ROOT, 'package.json'),
      content: Buffer.from(JSON.stringify(sandboxRuntimePackageJson(), null, 2)),
    },
  ]

  for (const worker of SANDBOX_RUNTIME_WORKER_FILES) {
    uploads.push({
      path: path.posix.join(SANDBOX_RUNTIME_ROOT, worker),
      content: await readFile(
        path.join(/* turbopackIgnore: true */ appRoot, 'lib', 'agent', path.basename(worker)),
      ),
    })
  }

  const engineRoot = path.join(
    /* turbopackIgnore: true */ appRoot,
    'node_modules',
    '@learn-loop',
    'core',
  )
  uploads.push(
    ...(await collectTree(
      engineRoot,
      path.posix.join(SANDBOX_RUNTIME_ROOT, SANDBOX_RUNTIME_ENGINE_DIR),
    )),
  )

  return uploads
}
