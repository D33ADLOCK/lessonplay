import { describe, expect, it } from 'vitest'

import {
  PROJECT_KINDS,
  PUBLISH_REJECTION_REASONS,
  UnknownProjectKindError,
  isProjectKind,
  resolveProjectContract,
} from '@/lib/agent/project-contract.mjs'

const sandboxMission = {
  scenario: { id: 'acid-base' },
  presentation: { stages: [], conclusions: [], interactions: [] },
}

const experimentGame = {
  id: 'particles',
  definition: { samples: [], tools: [], ruleSet: { rules: [] } },
  categories: [],
  levels: [],
}

describe('PROJECT_KINDS', () => {
  it('is the closed set of kinds the publisher understands', () => {
    expect(PROJECT_KINDS).toEqual(['sandbox-lab', 'experiment-lab'])
  })

  it('names every rejection reason the gate can return', () => {
    expect(PUBLISH_REJECTION_REASONS).toContain('cross-kind')
    expect(PUBLISH_REJECTION_REASONS).toContain('entry-load-failed')
    expect(PUBLISH_REJECTION_REASONS).toContain('missing-export')
    expect(PUBLISH_REJECTION_REASONS).toContain('validator-failed')
  })

  it('recognises only the declared kinds', () => {
    expect(isProjectKind('sandbox-lab')).toBe(true)
    expect(isProjectKind('experiment-lab')).toBe(true)
    expect(isProjectKind('arcade')).toBe(false)
    expect(isProjectKind(undefined)).toBe(false)
  })
})

describe('resolveProjectContract', () => {
  it('maps sandbox-lab to one canonical entry, validator, and opposite kind', () => {
    const contract = resolveProjectContract('sandbox-lab')

    expect(contract.kind).toBe('sandbox-lab')
    expect(contract.entryPath).toBe('src/content/missions.ts')
    expect(contract.validatorExportName).toBe('validateSandboxLabMission')
    expect(contract.oppositeKind).toBe('experiment-lab')
  })

  it('maps experiment-lab to one canonical entry, validator, and opposite kind', () => {
    const contract = resolveProjectContract('experiment-lab')

    expect(contract.kind).toBe('experiment-lab')
    expect(contract.entryPath).toBe('src/content/game.ts')
    expect(contract.validatorExportName).toBe('validateExperimentMission')
    expect(contract.oppositeKind).toBe('sandbox-lab')
  })

  it('rejects an unknown kind instead of falling back to a default', () => {
    expect(() => resolveProjectContract('platformer')).toThrow(UnknownProjectKindError)
    expect(() => resolveProjectContract(undefined)).toThrow(/Supported kinds/)
  })
})

describe('shape predicates', () => {
  it('accepts its own kind and rejects the opposite kind (sandbox-lab)', () => {
    const contract = resolveProjectContract('sandbox-lab')

    expect(contract.matchesShape(sandboxMission)).toBe(true)
    expect(contract.matchesShape(experimentGame)).toBe(false)
    expect(contract.matchesOppositeShape(experimentGame)).toBe(true)
    expect(contract.matchesOppositeShape(sandboxMission)).toBe(false)
  })

  it('accepts its own kind and rejects the opposite kind (experiment-lab)', () => {
    const contract = resolveProjectContract('experiment-lab')

    expect(contract.matchesShape(experimentGame)).toBe(true)
    expect(contract.matchesShape(sandboxMission)).toBe(false)
    expect(contract.matchesOppositeShape(sandboxMission)).toBe(true)
    expect(contract.matchesOppositeShape(experimentGame)).toBe(false)
  })

  it('rejects non-objects and near-misses', () => {
    for (const kind of PROJECT_KINDS) {
      const contract = resolveProjectContract(kind)
      expect(contract.matchesShape(null)).toBe(false)
      expect(contract.matchesShape('a string')).toBe(false)
      expect(contract.matchesShape({})).toBe(false)
      expect(contract.matchesShape({ scenario: {}, presentation: {} })).toBe(false)
      expect(contract.matchesShape({ definition: {}, categories: [], levels: [] })).toBe(
        false,
      )
    }
  })
})

describe('labelFor', () => {
  it('names a sandbox mission by scenario id, then presentation, then position', () => {
    const contract = resolveProjectContract('sandbox-lab')

    expect(contract.labelFor(sandboxMission, 0)).toBe('acid-base')
    expect(
      contract.labelFor({ presentation: { scenarioId: 'from-presentation' } }, 0),
    ).toBe('from-presentation')
    expect(contract.labelFor({}, 2)).toBe('mission-3')
  })

  it('names an experiment by id, then title, then position', () => {
    const contract = resolveProjectContract('experiment-lab')

    expect(contract.labelFor(experimentGame, 0)).toBe('particles')
    expect(contract.labelFor({ title: 'Untitled Bench' }, 0)).toBe('Untitled Bench')
    expect(contract.labelFor(null, 4)).toBe('experiment-5')
  })
})

describe('selectValidator', () => {
  it('pulls the kind-specific validator out of a loaded core namespace', () => {
    const validateSandboxLabMission = () => ({ ok: true, errors: [] })
    const validateExperimentMission = () => ({ ok: true, errors: [] })
    const core = { validateSandboxLabMission, validateExperimentMission }

    expect(resolveProjectContract('sandbox-lab').selectValidator(core)).toBe(
      validateSandboxLabMission,
    )
    expect(resolveProjectContract('experiment-lab').selectValidator(core)).toBe(
      validateExperimentMission,
    )
  })

  it('throws when the validator is missing rather than passing the game', () => {
    expect(() => resolveProjectContract('experiment-lab').selectValidator({})).toThrow(
      /validateExperimentMission is not exported/,
    )
  })
})
