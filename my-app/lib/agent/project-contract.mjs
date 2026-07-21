/**
 * ProjectContract — the one place that knows what each Learn Loop game *kind*
 * is made of.
 *
 * A generated project is either a ChemQuest / SandboxLab game or an
 * ExperimentLab game. Each kind maps to exactly one canonical entry file, one
 * expected export shape, one validator, and one way to name a game in an error
 * message. Publication asks this table what to prove, then proves it — instead
 * of walking the source tree and guessing which export happens to look like a
 * game.
 *
 * This module is pure and dependency-free on purpose: it does no I/O, imports
 * nothing, and is shared verbatim by the TypeScript publish path and by the
 * plain-Node solvability worker. Adding a future engine is one entry here.
 */

/**
 * @typedef {'sandbox-lab' | 'experiment-lab'} ProjectKind
 */

/**
 * A named reason publication was refused. Callers (and the agent) can branch on
 * these instead of pattern-matching prose.
 *
 * @typedef {'unknown-kind'
 *   | 'entry-missing'
 *   | 'entry-load-failed'
 *   | 'missing-export'
 *   | 'cross-kind'
 *   | 'validator-unavailable'
 *   | 'validator-failed'} PublishRejectionReason
 */

/**
 * @typedef {Object} ProjectContract
 * @property {ProjectKind} kind
 *   The declared kind this contract describes.
 * @property {string} kindLabel
 *   Human name for the kind, used in rejection messages.
 * @property {string} entryPath
 *   The single canonical, project-relative entry file. Nothing else is
 *   authoritative.
 * @property {string} expectedExport
 *   Human description of what the entry must export.
 * @property {string} noun
 *   How one unit of content is named in errors ("Mission" / "Experiment").
 * @property {(value: unknown) => boolean} matchesShape
 *   True when a value is this kind's game/mission data.
 * @property {ProjectKind} oppositeKind
 *   The kind whose data must never appear in this kind's entry.
 * @property {(value: unknown) => boolean} matchesOppositeShape
 *   True when a value is the *other* kind's data — a loud, specific failure.
 * @property {string} validatorExportName
 *   The `@learn-loop/core` export that gates this kind.
 * @property {(core: Record<string, unknown>) => (game: unknown) => { ok: boolean, errors: string[] }} selectValidator
 *   Pulls the validator out of a loaded `@learn-loop/core` namespace. Throws
 *   when the export is missing, so a stale core can never silently pass a game.
 * @property {(value: unknown, index: number) => string} labelFor
 *   Names one game in an error message.
 */

/** Every kind the publisher understands, in declaration order. */
export const PROJECT_KINDS = /** @type {readonly ['sandbox-lab', 'experiment-lab']} */ ([
  'sandbox-lab',
  'experiment-lab',
])

/** Every named rejection reason the publish gate can return. */
export const PUBLISH_REJECTION_REASONS =
  /** @type {readonly PublishRejectionReason[]} */ ([
    'unknown-kind',
    'entry-missing',
    'entry-load-failed',
    'missing-export',
    'cross-kind',
    'validator-unavailable',
    'validator-failed',
  ])

/** Thrown when a caller asks for a kind this table does not define. */
export class UnknownProjectKindError extends Error {
  /** @param {unknown} kind */
  constructor(kind) {
    super(
      `Unknown project kind ${JSON.stringify(kind)}. Supported kinds: ${PROJECT_KINDS.join(', ')}.`,
    )
    this.name = 'UnknownProjectKindError'
    /** @type {PublishRejectionReason} */
    this.reason = 'unknown-kind'
  }
}

/**
 * A ChemQuest / SandboxLab mission: `{ scenario, presentation }` where the
 * presentation carries the stage ladder, the interaction table, and the
 * conclusions the winnability solver walks.
 *
 * @param {unknown} value
 */
function isSandboxLabMissionShaped(value) {
  if (!value || typeof value !== 'object') {
    return false
  }
  const mission = /** @type {Record<string, any>} */ (value)
  const { scenario, presentation } = mission
  return (
    !!scenario &&
    typeof scenario === 'object' &&
    !!presentation &&
    typeof presentation === 'object' &&
    Array.isArray(presentation.stages) &&
    Array.isArray(presentation.conclusions) &&
    Array.isArray(presentation.interactions)
  )
}

/**
 * An ExperimentLab `ExperimentGame`: a rule-driven discovery game shaped as
 * `{ definition: { samples, tools, ruleSet }, categories[], levels[] }`.
 *
 * @param {unknown} value
 */
function isExperimentGameShaped(value) {
  if (!value || typeof value !== 'object') {
    return false
  }
  const game = /** @type {Record<string, any>} */ (value)
  const { definition } = game
  return (
    !!definition &&
    typeof definition === 'object' &&
    Array.isArray(definition.samples) &&
    Array.isArray(definition.tools) &&
    !!definition.ruleSet &&
    typeof definition.ruleSet === 'object' &&
    Array.isArray(game.categories) &&
    Array.isArray(game.levels)
  )
}

/**
 * @param {string} exportName
 * @returns {(core: Record<string, unknown>) => (game: unknown) => { ok: boolean, errors: string[] }}
 */
function validatorSelector(exportName) {
  return (core) => {
    const validator = core?.[exportName]
    if (typeof validator !== 'function') {
      throw new Error(`${exportName} is not exported from @learn-loop/core`)
    }
    return /** @type {(game: unknown) => { ok: boolean, errors: string[] }} */ (validator)
  }
}

/** @type {Record<ProjectKind, ProjectContract>} */
const CONTRACTS_BY_KIND = {
  'sandbox-lab': {
    kind: 'sandbox-lab',
    kindLabel: 'ChemQuest / SandboxLab',
    entryPath: 'src/content/missions.ts',
    expectedExport: 'at least one SandboxLabMission ({ scenario, presentation })',
    noun: 'Mission',
    matchesShape: isSandboxLabMissionShaped,
    oppositeKind: 'experiment-lab',
    matchesOppositeShape: isExperimentGameShaped,
    validatorExportName: 'validateSandboxLabMission',
    selectValidator: validatorSelector('validateSandboxLabMission'),
    labelFor: (value, index) => {
      const mission = /** @type {Record<string, any> | null} */ (
        value && typeof value === 'object' ? value : null
      )
      return (
        mission?.scenario?.id ??
        mission?.presentation?.scenarioId ??
        `mission-${index + 1}`
      )
    },
  },
  'experiment-lab': {
    kind: 'experiment-lab',
    kindLabel: 'ExperimentLab',
    entryPath: 'src/content/game.ts',
    expectedExport:
      'at least one ExperimentGame ({ definition, categories, levels })',
    noun: 'Experiment',
    matchesShape: isExperimentGameShaped,
    oppositeKind: 'sandbox-lab',
    matchesOppositeShape: isSandboxLabMissionShaped,
    validatorExportName: 'validateExperimentMission',
    selectValidator: validatorSelector('validateExperimentMission'),
    labelFor: (value, index) => {
      const game = /** @type {Record<string, any> | null} */ (
        value && typeof value === 'object' ? value : null
      )
      return game?.id ?? game?.title ?? `experiment-${index + 1}`
    },
  },
}

/**
 * @param {unknown} value
 * @returns {value is ProjectKind}
 */
export function isProjectKind(value) {
  return (
    typeof value === 'string' &&
    PROJECT_KINDS.includes(/** @type {ProjectKind} */ (value))
  )
}

/**
 * Resolve the contract for a declared kind. Unknown kinds are refused here so
 * no caller can fall through to a "best guess" default.
 *
 * @param {unknown} kind
 * @returns {ProjectContract}
 */
export function resolveProjectContract(kind) {
  if (!isProjectKind(kind)) {
    throw new UnknownProjectKindError(kind)
  }
  return CONTRACTS_BY_KIND[kind]
}
