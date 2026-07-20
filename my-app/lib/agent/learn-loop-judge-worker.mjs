import { readGateChannelRequest, writeSealedReport } from './gate-channel.mjs'
import { createLearnLoopSsrServer, learnLoopCoreEntry } from './learn-loop-ssr-server.mjs'
import { resolveProjectContract } from './project-contract.mjs'

/**
 * Publish gate, stage 2 of 2: **judging**.
 *
 * This process is the one that gets to say "publishable". It earns that by
 * never touching generated code: its Vite root is the app, the only module it
 * resolves is `@learn-loop/core`'s barrel, and the games it validates arrive as
 * inert JSON on stdin — parsed data, never evaluated, never imported.
 *
 * So `validateSandboxLabMission` / `validateExperimentMission` (and with them
 * the deterministic winnability solver) run in a realm the draft was never in.
 * Nothing the draft can do — patching globals, seizing stdout, exiting early —
 * happens here, because none of it is here to seize.
 *
 * The verdict is sealed with the same per-run key, so the parent can also tell
 * a real verdict from a truncated or absent one.
 */

async function judge({ appRoot, workspaceRoot, kind, games }) {
  if (!appRoot || !workspaceRoot) {
    return { ok: false, reason: 'validator-unavailable', errors: ['Missing judge input'] }
  }

  const contract = resolveProjectContract(kind)
  const server = await createLearnLoopSsrServer({
    appRoot,
    workspaceRoot,
    // The app, not the draft: nothing under the temp build directory is
    // resolvable from this server.
    root: appRoot,
  })

  try {
    const core = await server.ssrLoadModule(learnLoopCoreEntry(workspaceRoot))

    let validate
    try {
      validate = contract.selectValidator(core)
    } catch (error) {
      return {
        ok: false,
        reason: 'validator-unavailable',
        kind: contract.kind,
        gameCount: 0,
        errors: [error instanceof Error ? error.message : String(error)],
      }
    }

    const errors = []
    games.forEach((game, index) => {
      let result
      try {
        result = validate(game)
      } catch (error) {
        result = {
          ok: false,
          errors: [error instanceof Error ? error.message : String(error)],
        }
      }
      if (!result?.ok) {
        const label = contract.labelFor(game, index)
        for (const error of result?.errors ?? ['could not be validated']) {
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

async function main() {
  const request = await readGateChannelRequest()

  if (!request) {
    process.exitCode = 1
    return
  }

  let verdict
  try {
    verdict = await judge({
      appRoot: request.appRoot,
      workspaceRoot: request.workspaceRoot,
      kind: request.kind,
      games: Array.isArray(request.games) ? request.games : [],
    })
  } catch (error) {
    verdict = {
      ok: false,
      reason: 'validator-unavailable',
      errors: [error instanceof Error ? error.message : String(error)],
    }
  }

  writeSealedReport(request.key, verdict)
}

main().catch(() => {
  process.exitCode = 1
})
