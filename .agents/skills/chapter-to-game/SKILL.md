---
name: chapter-to-game
description: "Turn an NCERT chapter, textbook section, summary, or target concept into a new educational game scaffold. Use when choosing a mechanic archetype, interviewing for teaching intent, creating a guided-sim game with @learn-loop/core, or routing to contraption/arcade/sort-classify game workflows."
---

# Chapter to Game

Use this skill to convert chapter material into a playable learning game without
copying an existing game engine.

## Workflow

1. Ingest the chapter text, PDF notes, summary, or target concept.
2. Extract 3-7 teachable concepts, activities, observations, and built-in
   predict/observe/explain moments.
3. Interview the user before scaffolding:
   - target grade and chapter scope
   - single concept or whole chapter
   - desired player decision
   - tone and session length
   - win/lose or mastery-loop expectations
4. Pick a mechanic archetype using `references/archetype-catalog.md`.
5. Scaffold a new `games/<slug>`; do not clone an existing game wholesale.
6. Author learning content as data first, then add the smallest needed skin.
7. Validate with the archetype's gates before reporting completion.

## Sandbox Lab Archetype

Use sandbox lab as the default for chemistry and mixture chapters when the
source material is best learned through `Explore -> Observe -> Conclude`:
selecting a material, applying a tool, seeing cause-and-effect, collecting
evidence, and choosing a conclusion.

Implementation rules:
- Use `packages/learn-loop-core` through the scoped npm workspace.
- The game owns scenario data, sandbox presentation metadata, any small
  chapter-specific styling, and the app shell.
- Scenario content must use `Scenario`, `Entity`, `Rule`, and declarative
  transforms from `@learn-loop/core`.
- Sandbox intent must use `SandboxLabMissionPresentation` from
  `@learn-loop/core`; do not invent custom React layout for a sandbox lab game.
- Render the game with `SandboxLabViewport` from `@learn-loop/core/ui` unless
  the user explicitly asks for a different archetype.
- Import `@learn-loop/core/ui/styles.css` before the game's local stylesheet so
  the shared 9:16 shell, overlays, apparatus shapes, and reaction effects are
  reused instead of rewritten.
- Every sandbox mission must ask one simple visible `question`.
- Break each mission into 2-4 `stages`. Each stage must define `title`,
  plain-language `goal`, visible `materialIds`, visible `toolIds`,
  `requiredEvidence`, and a short `nextPrompt`.
- Author content as `Material + Tool = Observation`; every useful tool click
  should collect an evidence id.
- Every authored interaction must include a feedback card with action, result,
  why it matters, next step, and notebook evidence copy.
- Every authored interaction must include a validated `soundCue` and
  `reactionEffect` from `@learn-loop/core`.
- Feedback cards are required for meaningful actions and gate progression; the
  learner must dismiss the card before the next stage/tool unlocks.
- Each stage should usually expose 2-3 meaningful tool choices where possible,
  including useful wrong choices when they teach a property difference.
- Wrong or unhelpful tools should produce authored observations or useful
  non-results, not hard failure. Undefined material/tool pairs may rely on the
  shared generic non-result.
- Write observations in plain cause-and-effect language first. Introduce terms
  such as filtration, evaporation, colloid, suspension, and distillation only
  after evidence is collected, through explanations, notebook text, or
  conclusion feedback.
- Include conclusion cards, but they should appear only after the final stage
  has collected its required evidence.
- The notebook should log evidence cards from dismissed feedback, not every raw
  click.
- Use a collapsible mission drawer and notebook/i-card; do not add a
  high-level "Run Experiment" button.
- Use only the shared station visual kinds, validated effect tags, validated
  reaction effects, and validated sound cues from
  `@learn-loop/core`.
- Prefer the shared reaction kit vocabulary for common chemistry scenes:
  `test-tube`, `beaker`, `filter`, `evaporating-dish`, `distillation`,
  `condenser`, `burner`, `paper`, `receiver`, and `magnet`.
- Use semantic reaction/effect ids such as `dissolve`, `settle`,
  `filter-residue`, `vapour`, `gas-bubbles`, `gas-up-arrow`, `crystals`,
  `light-scatter`, `chromatography-bands`, `color-change`, and
  `magnetic-pull`; do not invent visual class names in game content.
- Treat the salt/sand mission shape as the golden pattern: one beaker for the
  starting mixture, filter for residue, evaporating dish for filtrate, one
  action feedback card per tool, and evidence before conclusion.
- Do not modify `games/chemistry-lab-bench`; it is reference-only.
- Keep new workspace membership explicit in the root `package.json`.

Validation for sandbox lab:

```bash
npm run typecheck --workspace @learn-loop/core
npm test --workspace @learn-loop/core
npm run typecheck --workspace <game-package-name>
npm test --workspace <game-package-name>
npm run build --workspace <game-package-name>
```

Also validate every scenario/presentation pair with `validateScenario` and
`validateSandboxLabPresentation`.

## Guided-Sim Archetype

Use guided-sim when the source material is about choosing an action, observing a
visible outcome, and explaining why it happened, but the user wants a more
linear step-by-step lab rather than a free experiment sandbox.

Implementation rules:
- Use `packages/learn-loop-core` through the scoped npm workspace.
- The game owns scenario data, guided-lab presentation metadata, any small
  chapter-specific styling, and the app shell.
- Scenario content must use `Scenario`, `Entity`, `Rule`, and declarative
  transforms from `@learn-loop/core`.
- Visual intent must use `GuidedLabMissionPresentation` from `@learn-loop/core`;
  do not invent custom React layout for a guided-lab game.
- Render the game with `GuidedLabViewport` from `@learn-loop/core/ui` unless the
  user explicitly asks for a different archetype.
- Use only the v1 station visual kinds: `test-tube`, `beaker`, `dish`, `filter`,
  `evaporating-dish`, `distillation`, `condenser`, `burner`, `paper`,
  `receiver`, and `magnet`.
- Use only the v1 effect tags: `scatter-light`, `settle-particles`,
  `trap-residue`, `grow-crystals`, `distil-vapour`, and
  `chromatography-bands`, `gas-bubbles`, `gas-up-arrow`, `dissolve`, `heat`,
  `vapour`, `filter-residue`, `color-change`, and `magnetic-pull`.
- Do not modify `games/chemistry-lab-bench`; it is reference-only.
- Keep new guided-sim workspace membership explicit in the root `package.json`.

Validation for guided-sim:

```bash
npm run typecheck --workspace @learn-loop/core
npm test --workspace @learn-loop/core
npm run typecheck --workspace <game-package-name>
npm test --workspace <game-package-name>
npm run build --workspace <game-package-name>
```

Also validate every scenario/presentation pair with `validateScenario` and
`validateGuidedLabPresentation`.

## Routing

- For one-button crisp-game-lib games, use `designing-one-button-games`,
  `implementing-gameplay-invariants`, then `developing-with-crisp-game-lib`.
- For compact multi-input game concepts, use `designing-mini-games`.
- For contraption concepts, use `designing-mini-games` and author the mechanic
  directly; this repository no longer carries a separate contraption-pack engine.
- For balance failures in generated arcade games, use `evaluating-gameplay-balance`.

Never skip the user interview when the chapter can support multiple mechanic
shapes; the player's core decision is a product choice, not a parser result.
