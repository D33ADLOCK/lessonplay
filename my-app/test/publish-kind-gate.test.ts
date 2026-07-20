import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  bundleLearnLoopDraft,
  listTempLearnLoopBuildDirs,
} from '@/lib/agent/learn-loop-bundler'
import {
  clearLearnLoopDraftFiles,
  writeLearnLoopDraftFiles,
} from '@/lib/agent/learn-loop-draft-store'
import {
  EXPERIMENT_LAB_ENTRY_SOURCE,
  SANDBOX_LAB_ENTRY_SOURCE,
  experimentLabDraftFiles,
  sandboxLabDraftFiles,
  toDraftFileList,
  type DraftFileMap,
} from './fixtures/learn-loop-drafts'

const CHAT_ID = 'chat-kind-gate'

let tempParentDir: string

function writeDraft(files: DraftFileMap) {
  writeLearnLoopDraftFiles({ chatId: CHAT_ID, files: toDraftFileList(files) })
}

/**
 * These assert only external behaviour: given a declared kind and a draft, does
 * publication accept or refuse, and for which named reason. Nothing here knows
 * how the gate finds the data.
 */
describe('publish gate — fail-closed, kind-aware', () => {
  beforeEach(async () => {
    clearLearnLoopDraftFiles(CHAT_ID)
    tempParentDir = await mkdtemp(path.join(os.tmpdir(), 'learn-loop-kind-gate-'))
  })

  afterEach(async () => {
    clearLearnLoopDraftFiles(CHAT_ID)
    await rm(tempParentDir, { recursive: true, force: true })
  })

  it('refuses a kind it does not know', async () => {
    writeDraft(experimentLabDraftFiles())

    await expect(
      bundleLearnLoopDraft({
        chatId: CHAT_ID,
        title: 'Mystery Engine',
        // Simulates a caller that got past the tool schema with a bad kind.
        kind: 'arcade' as never,
        tempParentDir,
      }),
    ).rejects.toThrow(/Unknown project kind/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses when the declared kind has no canonical entry file at all', async () => {
    // A draft that was never really generated: only a shell main.tsx.
    writeDraft({ 'src/main.tsx': 'export {}' })

    await expect(
      bundleLearnLoopDraft({
        chatId: CHAT_ID,
        title: 'Nothing Generated',
        kind: 'experiment-lab',
        tempParentDir,
      }),
    ).rejects.toThrow(/src\/content\/game\.ts/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses when the entry exports nothing of the expected shape', async () => {
    writeDraft(
      experimentLabDraftFiles({
        'src/content/game.ts': 'export const notes = "todo: author the game"',
        'src/main.tsx': 'export {}',
      }),
    )

    await expect(
      bundleLearnLoopDraft({
        chatId: CHAT_ID,
        title: 'Empty Entry',
        kind: 'experiment-lab',
        tempParentDir,
      }),
    ).rejects.toThrow(/did not export/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses fatally when the entry throws while loading', async () => {
    writeDraft(
      experimentLabDraftFiles({
        'src/content/game.ts': 'throw new Error("entry blew up during evaluation")',
        'src/main.tsx': 'export {}',
      }),
    )

    await expect(
      bundleLearnLoopDraft({
        chatId: CHAT_ID,
        title: 'Broken Entry',
        kind: 'experiment-lab',
        tempParentDir,
      }),
    ).rejects.toThrow(/entry blew up during evaluation/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses an experiment-lab project whose entry holds sandbox-lab data', async () => {
    writeDraft({
      'src/content/acidBase.ts': sandboxLabDraftFiles()['src/content/acidBase.ts'],
      'src/content/game.ts': SANDBOX_LAB_ENTRY_SOURCE(),
      'src/main.tsx': 'export {}',
    })

    await expect(
      bundleLearnLoopDraft({
        chatId: CHAT_ID,
        title: 'Wrong Engine',
        kind: 'experiment-lab',
        tempParentDir,
      }),
    ).rejects.toThrow(/sandbox-lab/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('refuses a sandbox-lab project whose entry holds experiment-lab data', async () => {
    writeDraft({
      'src/content/missions.ts': EXPERIMENT_LAB_ENTRY_SOURCE(),
      'src/main.tsx': 'export {}',
    })

    await expect(
      bundleLearnLoopDraft({
        chatId: CHAT_ID,
        title: 'Wrong Engine Again',
        kind: 'sandbox-lab',
        tempParentDir,
      }),
    ).rejects.toThrow(/experiment-lab/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('publishes a valid, winnable sandbox-lab game', async () => {
    writeDraft(sandboxLabDraftFiles())

    const html = await bundleLearnLoopDraft({
      chatId: CHAT_ID,
      title: 'Indicator Detective',
      kind: 'sandbox-lab',
      tempParentDir,
    })

    expect(html).toContain('<title>Indicator Detective</title>')
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('publishes a valid, winnable experiment-lab game', async () => {
    writeDraft(experimentLabDraftFiles())

    const html = await bundleLearnLoopDraft({
      chatId: CHAT_ID,
      title: 'Invisible Particle Detective',
      kind: 'experiment-lab',
      tempParentDir,
    })

    expect(html).toContain('<title>Invisible Particle Detective</title>')
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('still refuses an unwinnable sandbox-lab mission (winnability solver guard)', async () => {
    // The only stage requires the "pink-and-warm" evidence, but the reagent that
    // produces it is removed from the stage's tool list, so no player can clear
    // it. Only the deterministic solver catches this; structure alone is fine.
    writeDraft(
      sandboxLabDraftFiles({
        'src/content/missions.ts': SANDBOX_LAB_ENTRY_SOURCE().replace(
          'toolIds: ["add-base", "add-water"],',
          'toolIds: ["add-water"],',
        ),
      }),
    )

    await expect(
      bundleLearnLoopDraft({
        chatId: CHAT_ID,
        title: 'Unwinnable Lab',
        kind: 'sandbox-lab',
        tempParentDir,
      }),
    ).rejects.toThrow(/Mission "acid-base-neutralisation"/)
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })

  it('tolerates a non-entry module that cannot load server-side', async () => {
    writeDraft(
      experimentLabDraftFiles({
        // A DOM-only helper: legitimately unloadable in an SSR pass, and not
        // the authoritative entry, so it must not fail a valid build.
        'src/domHelper.ts': 'export const width = document.body.clientWidth',
      }),
    )

    const html = await bundleLearnLoopDraft({
      chatId: CHAT_ID,
      title: 'Dom Helper Lab',
      kind: 'experiment-lab',
      tempParentDir,
    })

    expect(html).toContain('<title>Dom Helper Lab</title>')
    await expect(listTempLearnLoopBuildDirs(tempParentDir)).resolves.toEqual([])
  })
})
