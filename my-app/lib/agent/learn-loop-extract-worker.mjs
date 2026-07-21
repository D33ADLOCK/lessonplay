import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import { readGateChannelRequest, writeSealedReport } from './gate-channel.mjs'
import { createLearnLoopSsrServer } from './learn-loop-ssr-server.mjs'
import { resolveProjectContract } from './project-contract.mjs'

/**
 * Publish gate, stage 1 of 2: **extraction**. This process is compromised by
 * design.
 *
 * It SSR-loads the draft's canonical entry, so from the moment that module
 * evaluates, the draft owns this realm — its streams, its exit code, its
 * globals. Therefore this worker deliberately has *no* verdict to give. It
 * cannot pass a game, cannot fail one, and never loads a validator. All it does
 * is describe what it saw:
 *
 *   - did the contract's entry file exist,
 *   - did it load, and if not, why,
 *   - which of its exports are this kind's data, and which are the other
 *     kind's,
 *   - the same for the non-authoritative modules beside it.
 *
 * That description leaves here sealed with the parent's per-run key (see
 * `gate-channel.mjs`), and is treated downstream as untrusted *data*. Stage 2
 * (`learn-loop-judge-worker.mjs`) decides — in a process where no generated
 * code has ever run.
 *
 * The data itself is still the draft's own; a draft that exports a bad game
 * gets a bad game validated. What it cannot do is skip the validation.
 */

const ENTRY_EXTENSION_CANDIDATES = ['', '.ts', '.tsx']

// Snapshotted at import time, before the draft can replace them. It only closes
// the cheapest tampering — a draft still controls what it exports — but it
// stops "patch Object.values so the harness sees a different object".
const capturedValues = Object.values
const capturedIsArray = Array.isArray
const capturedStringify = JSON.stringify
const capturedParse = JSON.parse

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
  for (const exported of capturedValues(moduleNamespace)) {
    if (predicate(exported)) {
      found.push(exported)
    } else if (capturedIsArray(exported)) {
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
 * Turns a live object into inert JSON. Anything that will not survive the
 * crossing (cycles, getters that throw) is dropped and counted, never silently
 * shipped half-serialised — the parent refuses on a non-zero count.
 */
function toInertData(values) {
  const data = []
  let unserialisable = 0

  for (const value of values) {
    try {
      data.push(capturedParse(capturedStringify(value)))
    } catch {
      unserialisable += 1
    }
  }

  return { data, unserialisable }
}

async function observe(input) {
  const { appRoot, workspaceRoot, tempDir, kind } = input

  if (!appRoot || !workspaceRoot || !tempDir) {
    return { fatal: 'Missing required Learn Loop publish gate worker input' }
  }

  let contract
  try {
    contract = resolveProjectContract(kind)
  } catch (error) {
    return { fatal: error instanceof Error ? error.message : String(error) }
  }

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
    return { kind: contract.kind, entryFound: false }
  }

  const server = await createLearnLoopSsrServer({ appRoot, workspaceRoot, root: tempDir })

  try {
    // Everything below this line runs with the draft in the realm.
    let entryNamespace
    try {
      entryNamespace = await server.ssrLoadModule(resolvedEntry)
    } catch (error) {
      return {
        kind: contract.kind,
        entryFound: true,
        loadError: error instanceof Error ? error.message : String(error),
      }
    }

    const entryGameValues = collectShaped(entryNamespace, contract.matchesShape)
    const entryGames = toInertData(entryGameValues)
    const entryCrossKind = toInertData(
      collectShaped(entryNamespace, contract.matchesOppositeShape),
    )

    // Extra content elsewhere is a bonus, not a requirement: modules that cannot
    // evaluate server-side (DOM-only helpers) are skipped, as before.
    const secondaryModules = await collectSecondaryDataModules(
      path.join(tempDir, 'src'),
      resolvedEntry,
    )
    const secondaryValues = []
    const seen = new Set(entryGameValues)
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
          secondaryValues.push(game)
        }
      }
    }
    const secondaryGames = toInertData(secondaryValues)

    return {
      kind: contract.kind,
      entryFound: true,
      loadError: null,
      entryGames: entryGames.data,
      entryCrossKindCount: entryCrossKind.data.length,
      secondaryGames: secondaryGames.data,
      unserialisableCount:
        entryGames.unserialisable +
        entryCrossKind.unserialisable +
        secondaryGames.unserialisable,
    }
  } finally {
    await server.close()
  }
}

async function main() {
  // Taken before a single generated module is resolved, and the stream is
  // closed behind it: the draft cannot read the key back off fd 0.
  const request = await readGateChannelRequest()

  if (!request) {
    // Without a key there is nothing this process could say that the parent
    // would believe. Say nothing; the parent refuses on "no sealed report".
    process.exitCode = 1
    return
  }

  let observation
  try {
    observation = await observe(capturedParse(process.argv[2] ?? '{}'))
  } catch (error) {
    observation = { fatal: error instanceof Error ? error.message : String(error) }
  }

  writeSealedReport(request.key, observation)
}

main().catch(() => {
  process.exitCode = 1
})
