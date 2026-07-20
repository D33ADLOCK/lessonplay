import { readFileSync } from 'node:fs'
import path from 'node:path'

import {
  createDraftRevisionStore,
  createInMemoryDraftRevisionBackend,
  type DraftRevision,
} from '@/lib/agent/draft-revision-store'
import type { ProjectKind } from '@/lib/agent/project-contract.mjs'

/**
 * Draft file sets for publish-gate tests.
 *
 * The mission/game data is read straight from `@learn-loop/core`'s own
 * known-good fixtures (the same objects its `validateSandboxLabMission` and
 * `validateExperimentMission` suites assert are valid), so "a valid, winnable
 * game publishes" cannot drift away from what the validators actually accept.
 * Only the type-only import path is rewritten, since a draft resolves the core
 * package by name rather than by relative path.
 */
const CORE_FIXTURE_DIR = path.resolve(
  process.cwd(),
  '..',
  'packages',
  'learn-loop-core',
  'tests',
  'fixtures',
)

function coreFixtureSource(fileName: string) {
  return readFileSync(path.join(CORE_FIXTURE_DIR, fileName), 'utf8').replace(
    /from "\.\.\/\.\.\/src(\/[^"]*)?"/g,
    'from "@learn-loop/core"',
  )
}

export type DraftFileMap = Record<string, string>

const SANDBOX_MAIN_TSX = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import '@learn-loop/core/ui/styles.css'
import { sandboxIndicatorMission } from './content/missions'

function App() {
  return <main className="sandbox-app">{sandboxIndicatorMission.presentation.badge}</main>
}

createRoot(document.getElementById('root')!).render(<App />)
`

const EXPERIMENT_MAIN_TSX = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import '@learn-loop/core/ui/experiment.css'
import { particleGame } from './content/game'

function App() {
  return <main className="experiment-app">{particleGame.title}</main>
}

createRoot(document.getElementById('root')!).render(<App />)
`

/**
 * A complete, winnable ChemQuest / SandboxLab draft whose canonical entry is
 * `src/content/missions.ts`.
 */
export function sandboxLabDraftFiles(overrides: DraftFileMap = {}): DraftFileMap {
  return {
    'src/content/acidBase.ts': coreFixtureSource('acidBase.ts'),
    'src/content/missions.ts': coreFixtureSource('sandboxIndicator.ts'),
    'src/main.tsx': SANDBOX_MAIN_TSX,
    ...overrides,
  }
}

/**
 * A complete, winnable ExperimentLab draft whose canonical entry is
 * `src/content/game.ts` (the gold-standard particle bench).
 */
export function experimentLabDraftFiles(overrides: DraftFileMap = {}): DraftFileMap {
  return {
    'src/content/game.ts': coreFixtureSource('experimentParticles.ts'),
    'src/main.tsx': EXPERIMENT_MAIN_TSX,
    ...overrides,
  }
}

/** The raw source of each kind's canonical entry, for cross-kind tests. */
export const SANDBOX_LAB_ENTRY_SOURCE = () => coreFixtureSource('sandboxIndicator.ts')
export const EXPERIMENT_LAB_ENTRY_SOURCE = () => coreFixtureSource('experimentParticles.ts')

export function toDraftFileList(files: DraftFileMap) {
  return Object.entries(files).map(([filePath, content]) => ({ path: filePath, content }))
}

/**
 * Build a real, validated draft revision from a file set. Tests that exercise
 * bundling or persistence need a revision, not live draft state, so they mint
 * one here through the same store the app uses.
 */
export async function draftRevision(
  files: DraftFileMap | Array<{ path: string; content: string }>,
  kind: ProjectKind,
  chatId = 'chat-fixture',
): Promise<DraftRevision> {
  const store = createDraftRevisionStore(createInMemoryDraftRevisionBackend())

  return store.writeRevision({
    chatId,
    projectKind: kind,
    files: Array.isArray(files) ? files : toDraftFileList(files),
    expectedPreviousRevisionId: null,
  })
}
