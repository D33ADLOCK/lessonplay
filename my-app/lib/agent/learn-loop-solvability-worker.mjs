import { readdir, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

import { resolveProjectContract } from './project-contract.mjs'

/**
 * Build-time publish gate worker — fail-closed.
 *
 * Runs in a child process (mirrors learn-loop-bundler-worker.mjs) so it can use
 * the app's Vite plus the workspace `@learn-loop/core` source.
 *
 * The caller declares the project `kind`. This worker resolves that kind's
 * `ProjectContract` and then *proves* the draft is publishable:
 *
 *   1. the contract's one canonical entry file exists,
 *   2. it SSR-loads with no error swallowing (a load failure is fatal),
 *   3. it does not hold the opposite engine's data,
 *   4. it exports at least one value of the expected shape,
 *   5. every game it exports passes that kind's validator (which for
 *      SandboxLab includes the deterministic winnability solver).
 *
 * Anything short of that is a named rejection. Non-entry modules are still
 * scanned best-effort for extra content of the same kind, so a DOM-only helper
 * that cannot load server-side never fails an otherwise valid build.
 */

const ENTRY_EXTENSION_CANDIDATES = ['', '.ts', '.tsx']

async function fileExists(filePath) {
  try {
    const stats = await stat(filePath)
    return stats.isFile()
  } catch {
    return false
  }
}

/** Best-effort sweep for additional data modules outside the canonical entry. */
async function collectSecondaryDataModules(srcDir, entryAbsolutePath) {
  const modules = []

  async function walk(currentDir) {
    let entries
    try {
      entries = await readdir(currentDir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue
      }
      const entryPath = path.join(currentDir, entry.name)
      if (entry.isDirectory()) {
        await walk(entryPath)
      } else if (
        entry.isFile() &&
        entry.name.endsWith('.ts') &&
        entryPath !== entryAbsolutePath
      ) {
        modules.push(entryPath)
      }
    }
  }

  await walk(srcDir)
  return modules.sort()
}

function collectShaped(moduleNamespace, predicate) {
  const found = []
  for (const exported of Object.values(moduleNamespace)) {
    if (predicate(exported)) {
      found.push(exported)
    } else if (Array.isArray(exported)) {
      for (const item of exported) {
        if (predicate(item)) {
          found.push(item)
        }
      }
    }
  }
  return found
}

/**
 * @param {string} reason
 * @param {string[]} errors
 * @param {string} kind
 */
function rejection(reason, errors, kind) {
  return { ok: false, reason, kind, gameCount: 0, errors }
}

async function main() {
  const input = JSON.parse(process.argv[2] ?? '{}')
  const { appRoot, workspaceRoot, tempDir, kind } = input

  if (!appRoot || !workspaceRoot || !tempDir) {
    throw new Error('Missing required Learn Loop publish gate worker input')
  }

  // Refused here as well as at the tool boundary: no caller reaches a default.
  const contract = resolveProjectContract(kind)

  const learnLoopCoreRoot = path.join(workspaceRoot, 'packages', 'learn-loop-core')
  const learnLoopTemplateRoot = path.join(workspaceRoot, 'packages', 'learn-loop-template')
  const appRequire = createRequire(path.join(appRoot, 'package.json'))
  const reactEntry = appRequire.resolve('react')
  const reactJsxRuntimeEntry = appRequire.resolve('react/jsx-runtime')
  const reactJsxDevRuntimeEntry = appRequire.resolve('react/jsx-dev-runtime')
  const reactDomEntry = appRequire.resolve('react-dom')
  const reactDomClientEntry = appRequire.resolve('react-dom/client')

  const { createServer } = await import('vite')

  const server = await createServer({
    root: tempDir,
    configFile: false,
    logLevel: 'silent',
    appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    resolve: {
      alias: [
        {
          find: '@learn-loop/core/ui/styles.css',
          replacement: path.join(learnLoopCoreRoot, 'src', 'ui', 'sandboxLab.css'),
        },
        {
          find: '@learn-loop/core/ui/experiment.css',
          replacement: path.join(learnLoopCoreRoot, 'src', 'ui', 'experimentLab.css'),
        },
        {
          find: '@learn-loop/template/styles.css',
          replacement: path.join(learnLoopTemplateRoot, 'src', 'styles.css'),
        },
        {
          find: '@learn-loop/template',
          replacement: path.join(learnLoopTemplateRoot, 'src', 'index.ts'),
        },
        {
          find: '@learn-loop/core/ui',
          replacement: path.join(learnLoopCoreRoot, 'src', 'ui', 'index.ts'),
        },
        {
          find: '@learn-loop/core',
          replacement: path.join(learnLoopCoreRoot, 'src', 'index.ts'),
        },
        { find: 'react/jsx-runtime.js', replacement: reactJsxRuntimeEntry },
        { find: 'react/jsx-runtime', replacement: reactJsxRuntimeEntry },
        { find: 'react/jsx-dev-runtime.js', replacement: reactJsxDevRuntimeEntry },
        { find: 'react/jsx-dev-runtime', replacement: reactJsxDevRuntimeEntry },
        { find: 'react', replacement: reactEntry },
        { find: 'react-dom/client.js', replacement: reactDomClientEntry },
        { find: 'react-dom/client', replacement: reactDomClientEntry },
        { find: 'react-dom', replacement: reactDomEntry },
      ],
    },
  })

  try {
    const core = await server.ssrLoadModule(
      path.join(learnLoopCoreRoot, 'src', 'index.ts'),
    )

    let validate
    try {
      validate = contract.selectValidator(core)
    } catch (error) {
      return rejection(
        'validator-unavailable',
        [error instanceof Error ? error.message : String(error)],
        contract.kind,
      )
    }

    // 1. The one canonical entry must exist.
    const entryAbsolutePath = path.join(tempDir, contract.entryPath)
    let resolvedEntry
    for (const extension of ENTRY_EXTENSION_CANDIDATES) {
      const candidate = `${entryAbsolutePath}${extension}`
      if (await fileExists(candidate)) {
        resolvedEntry = candidate
        break
      }
    }

    if (!resolvedEntry) {
      return rejection(
        'entry-missing',
        [
          `A ${contract.kindLabel} game must define its content in "${contract.entryPath}", but that file was not written.`,
        ],
        contract.kind,
      )
    }

    // 2. It must load. A failure here is fatal, never skipped.
    let entryNamespace
    try {
      entryNamespace = await server.ssrLoadModule(resolvedEntry)
    } catch (error) {
      return rejection(
        'entry-load-failed',
        [
          `The entry file "${contract.entryPath}" could not be loaded: ${
            error instanceof Error ? error.message : String(error)
          }`,
        ],
        contract.kind,
      )
    }

    // 3. It must not hold the other engine's data.
    const crossKind = collectShaped(entryNamespace, contract.matchesOppositeShape)
    if (crossKind.length > 0) {
      return rejection(
        'cross-kind',
        [
          `"${contract.entryPath}" was published as kind "${contract.kind}" (${contract.kindLabel}), but it exports "${contract.oppositeKind}" data. Publish it as "${contract.oppositeKind}", or rewrite the entry for this engine.`,
        ],
        contract.kind,
      )
    }

    // 4. It must export the expected shape at least once.
    const games = collectShaped(entryNamespace, contract.matchesShape)
    if (games.length === 0) {
      return rejection(
        'missing-export',
        [
          `"${contract.entryPath}" did not export ${contract.expectedExport}. Nothing was validated, so nothing can be published.`,
        ],
        contract.kind,
      )
    }

    // Extra content elsewhere is a bonus, not a requirement: modules that cannot
    // evaluate server-side (DOM-only helpers) are skipped, as before.
    const secondaryModules = await collectSecondaryDataModules(
      path.join(tempDir, 'src'),
      resolvedEntry,
    )
    const seen = new Set(games)
    for (const modulePath of secondaryModules) {
      let namespace
      try {
        namespace = await server.ssrLoadModule(modulePath)
      } catch {
        continue
      }
      for (const game of collectShaped(namespace, contract.matchesShape)) {
        if (!seen.has(game)) {
          seen.add(game)
          games.push(game)
        }
      }
    }

    // 5. Every game must pass this kind's validator.
    const errors = []
    games.forEach((game, index) => {
      const result = validate(game)
      if (!result.ok) {
        const label = contract.labelFor(game, index)
        for (const error of result.errors) {
          errors.push(`${contract.noun} "${label}": ${error}`)
        }
      }
    })

    if (errors.length > 0) {
      return {
        ok: false,
        reason: 'validator-failed',
        kind: contract.kind,
        gameCount: games.length,
        errors,
      }
    }

    return { ok: true, kind: contract.kind, gameCount: games.length, errors: [] }
  } finally {
    await server.close()
  }
}

main()
  .then((result) => {
    process.stdout.write(JSON.stringify(result))
  })
  .catch((error) => {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        reason: error?.reason ?? 'entry-load-failed',
        errors: [error instanceof Error ? error.message : String(error)],
        fatal: true,
      }),
    )
    process.exitCode = 1
  })
