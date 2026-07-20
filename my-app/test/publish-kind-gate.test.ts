import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  bundleLearnLoopDraft,
  listTempLearnLoopBuildDirs,
} from '@/lib/agent/learn-loop-bundler'
import type { ProjectKind } from '@/lib/agent/project-contract.mjs'
import {
  EXPERIMENT_LAB_ENTRY_SOURCE,
  SANDBOX_LAB_ENTRY_SOURCE,
  draftRevision,
  experimentLabDraftFiles,
  sandboxLabDraftFiles,
  type DraftFileMap,
} from './fixtures/learn-loop-drafts'

const CHAT_ID = 'chat-kind-gate'

let tempParentDir: string

function writeDraft(files: DraftFileMap, kind: ProjectKind) {
  return draftRevision(files, kind, CHAT_ID)
}

/**
 * These assert only external behaviour: given a declared kind and a draft, does
 * publication accept or refuse, and for which named reason. Nothing here knows
 * how the gate finds the data.
 */
describe('publish gate — fail-closed, kind-aware', () => {
  beforeEach(async () => {
    tempParentDir = await mkdtemp(path.join(os.tmpdir(), 'learn-loop-kind-gate-'))
  })

  afterEach(async () => {
    await rm(tempParentDir, { recursive: true, force: true })
  })

  it('refuses a kind it does not know', async () => {
    const revision = await writeDraft(experimentLabDraftFiles(), 'experiment-lab')

    await expect(
      bundleLearnLoopDraft({
        // Simulates a revision that reached the bundler carrying a kind this
        // studio cannot build.
        revision: { ...revision, projectKind: 'arcade' as never },
        title: 'Mystery Engine',
        tempParentDir,
      }),
    ).rejects.toThrow(/Unknown project kind/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses when the declared kind has no canonical entry file at all', async () => {
    // A draft that was never really generated: only a shell main.tsx.
    const revision = await writeDraft({ 'src/main.tsx': 'export {}' }, 'experiment-lab')

    await expect(
      bundleLearnLoopDraft({
        revision,
        title: 'Nothing Generated',
        tempParentDir,
      }),
    ).rejects.toThrow(/src\/content\/game\.ts/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses when the entry exports nothing of the expected shape', async () => {
    const revision = await writeDraft(
      experimentLabDraftFiles({
        'src/content/game.ts': 'export const notes = "todo: author the game"',
        'src/main.tsx': 'export {}',
      }),
      'experiment-lab',
    )

    await expect(
      bundleLearnLoopDraft({
        revision,
        title: 'Empty Entry',
        tempParentDir,
      }),
    ).rejects.toThrow(/did not export/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses fatally when the entry throws while loading', async () => {
    const revision = await writeDraft(
      experimentLabDraftFiles({
        'src/content/game.ts': 'throw new Error("entry blew up during evaluation")',
        'src/main.tsx': 'export {}',
      }),
      'experiment-lab',
    )

    await expect(
      bundleLearnLoopDraft({
        revision,
        title: 'Broken Entry',
        tempParentDir,
      }),
    ).rejects.toThrow(/entry blew up during evaluation/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses an experiment-lab project whose entry holds sandbox-lab data', async () => {
    const revision = await writeDraft(
      {
        'src/content/acidBase.ts': sandboxLabDraftFiles()['src/content/acidBase.ts'],
        'src/content/game.ts': SANDBOX_LAB_ENTRY_SOURCE(),
        'src/main.tsx': 'export {}',
      },
      'experiment-lab',
    )

    await expect(
      bundleLearnLoopDraft({
        revision,
        title: 'Wrong Engine',
        tempParentDir,
      }),
    ).rejects.toThrow(/sandbox-lab/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses a sandbox-lab project whose entry holds experiment-lab data', async () => {
    const revision = await writeDraft(
      {
        'src/content/missions.ts': EXPERIMENT_LAB_ENTRY_SOURCE(),
        'src/main.tsx': 'export {}',
      },
      'sandbox-lab',
    )

    await expect(
      bundleLearnLoopDraft({
        revision,
        title: 'Wrong Engine Again',
        tempParentDir,
      }),
    ).rejects.toThrow(/experiment-lab/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('publishes a valid, winnable sandbox-lab game', async () => {
    const revision = await writeDraft(sandboxLabDraftFiles(), 'sandbox-lab')

    const html = await bundleLearnLoopDraft({
      revision,
      title: 'Indicator Detective',
      tempParentDir,
    })

    expect(html).toContain('<title>Indicator Detective</title>')
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('publishes a valid, winnable experiment-lab game', async () => {
    const revision = await writeDraft(experimentLabDraftFiles(), 'experiment-lab')

    const html = await bundleLearnLoopDraft({
      revision,
      title: 'Invisible Particle Detective',
      tempParentDir,
    })

    expect(html).toContain('<title>Invisible Particle Detective</title>')
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('still refuses an unwinnable sandbox-lab mission (winnability solver guard)', async () => {
    // The only stage requires the "pink-and-warm" evidence, but the reagent that
    // produces it is removed from the stage's tool list, so no player can clear
    // it. Only the deterministic solver catches this; structure alone is fine.
    const revision = await writeDraft(
      sandboxLabDraftFiles({
        'src/content/missions.ts': SANDBOX_LAB_ENTRY_SOURCE().replace(
          'toolIds: ["add-base", "add-water"],',
          'toolIds: ["add-water"],',
        ),
      }),
      'sandbox-lab',
    )

    await expect(
      bundleLearnLoopDraft({
        revision,
        title: 'Unwinnable Lab',
        tempParentDir,
      }),
    ).rejects.toThrow(/Mission "acid-base-neutralisation"/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('tolerates a non-entry module that cannot load server-side', async () => {
    const revision = await writeDraft(
      experimentLabDraftFiles({
        // A DOM-only helper: legitimately unloadable in an SSR pass, and not
        // the authoritative entry, so it must not fail a valid build.
        'src/domHelper.ts': 'export const width = document.body.clientWidth',
      }),
      'experiment-lab',
    )

    const html = await bundleLearnLoopDraft({
      revision,
      title: 'Dom Helper Lab',
      tempParentDir,
    })

    expect(html).toContain('<title>Dom Helper Lab</title>')
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })
})
