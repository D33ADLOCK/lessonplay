# LessonPlay — educational-game studio

This repository contains the LessonPlay product, shared learning-game packages,
and one reference chemistry-lab template. Generated and showcase games are not
kept in the repository.

`AGENTS.md` is a symlink to this file, so Claude Code and Codex read the same guidance.

## Reference template

`games/chemistry-lab-bench/` is the only checked-in game folder. It is a minimal
working starter that consumes `@learn-loop/core` and renders the shared
`SandboxLabViewport`; it is not a collection of finished games. Keep its adapter
thin and replace only its mission data when demonstrating the current template.

## Game-creation skills

The `.agents/skills/` (and mirror `.claude/skills/`) directory holds reusable skills
for designing and building games, ported from
`abagames/claude-one-button-game-creation`:

| Skill | Use it to |
| :-- | :-- |
| `designing-one-button-games` | Invent an original one-button (tap/hold/release) game from a theme or tags. |
| `designing-mini-games` | Design compact games that allow more than one input. |
| `implementing-gameplay-invariants` | Turn risk/reward prose into concrete, engine-neutral implementation invariants. |
| `developing-with-crisp-game-lib` | Implement a browser mini-game with crisp-game-lib. |
| `evaluating-gameplay-balance` | Diagnose and structurally improve balance from telemetry. |
| `maximizing-game-feel` | Add tactile polish to a game that runs but feels flat. |
| `chapter-to-game` | Convert chapter material into a mechanic choice and scaffolded learning game. |
| `chemquest-lab-game` | Build a chemistry game plan with the fixed ChemQuest Lab 9:16 template. |
| `discovery-game-planner` | Turn a chapter or concept into an approved `# Discovery Game Brief` (categories, tools-from-Activities, the designed ambiguity, the level ladder) before any building — then hand off to `experiment-lab-game`. |
| `experiment-lab-game` | Author a cause-and-effect discovery game on the `@learn-loop/core` ExperimentLab engine (rule-driven simulation, Predict → Act → Observe → Reconcile, with validator + analyzer gates). |

- **Claude Code** auto-discovers these from `.claude/skills/` (invoke via the Skill tool).
- **Codex** and other agents should read the `SKILL.md` files under `.agents/skills/`
  directly as referenced below.

Runtime-advertised skills also live at `my-app/skills/`, which the LessonPlay
agent reads from `process.cwd()/skills`. Those runtime skills must remain
byte-identical across `.agents/skills/`, `.claude/skills/`, and `my-app/skills/`.
Developer-only orchestration skills, such as `chapter-to-game`, live only in the
two agent-integration directories.

## Workflow: create a new one-button game with crisp-game-lib

1. Select tags as creative seeds:

   ```bash
   node scripts/random_tag_selector.js
   ```

2. Design the game with `.agents/skills/designing-one-button-games/SKILL.md`.
3. Convert balance-critical idle / hold-only / mashing / skilled-play claims into
   implementation invariants with `.agents/skills/implementing-gameplay-invariants/SKILL.md`.
4. Implement with `.agents/skills/developing-with-crisp-game-lib/SKILL.md`, preserving the invariants.
5. Run static checks, then the full GA gate against the temporary game folder:

   ```bash
   node scripts/check_generated_game.js games/<slug> --no-ga
   node scripts/check_generated_game.js games/<slug>
   ```

6. If the checker reports `needs_improvement`, inspect verbose output and improve with
   `.agents/skills/evaluating-gameplay-balance/SKILL.md`:

   ```bash
   node scripts/check_generated_game.js games/<slug> --verbose
   ```

7. Repeat evaluation and improvement up to 3 total improvement attempts. Stop when the
   checker passes or after the third attempt.

Use `.agents/skills/designing-mini-games/SKILL.md` only when the task explicitly allows
multiple inputs. Use `.agents/skills/maximizing-game-feel/SKILL.md` after core rules and
balance are stable, or when visual polish/readability changes could affect play.

## Workflow: create a chapter-to-game learning game

Use `.agents/skills/chapter-to-game/SKILL.md` when starting from an NCERT chapter,
chapter summary, textbook activity, or target concept. For the guided-sim archetype,
new games should import `@learn-loop/core`, author `Scenario` data plus
`GuidedLabMissionPresentation` metadata, and render with `GuidedLabViewport` from
`@learn-loop/core/ui`. Keep `games/chemistry-lab-bench/` as the minimal current
template consumer rather than expanding it into a portfolio of finished games.

For chemistry chapters or lab concepts, the app runtime uses one sequential
agent: first produce a chemistry game plan and stop, then build from that plan
when the user asks to proceed. Use `.agents/skills/chemquest-lab-game/SKILL.md`
for ChemQuest implementation guidance. Do not repeat the same plan when the user
has asked to build.

For **discovery-driven** science games — where the player must reason from
evidence to classify hidden samples rather than follow a guided demonstration —
plan and build in two steps, like the ChemQuest flow above. First, when starting
from a chapter or raw concept, use `.agents/skills/discovery-game-planner/SKILL.md`
to produce and get approval on a `# Discovery Game Brief` (archetype fit, the
categories to discover, which chapter Activities become tools, the designed
ambiguity, and the level ladder), then stop. Second, build from the approved
brief with `.agents/skills/experiment-lab-game/SKILL.md`: it authors an
`ExperimentGame` (rule-driven `ExperimentDefinition` + categories + a
guided→hinted→open level ladder), gates it with `validateExperimentMission` /
`solveExperiment` from `@learn-loop/core`, and renders the validated game through
`ExperimentLabViewport` from `@learn-loop/core/ui` with
`@learn-loop/core/ui/experiment.css`. Do not hand-build a substitute lab UI.

The planner stays at the pedagogy level and never names engine tool / visual /
readout ids; the builder + `validateExperimentMission` own what is buildable.
That split is the anti-drift boundary — the plan cannot over-promise a capability
it never names, and an over-ambitious plan simply fails the build-time gate.

Generated games are working artifacts and are not committed to this repository.
Only `games/chemistry-lab-bench/` is retained after generation work is complete.

## Stable project constraints (one-button crisp-game-lib games)

- During development, new one-button games live in `games/<slug>/`; do not commit
  completed generated games to this repository.
- Required deliverables are `README.md`, `index.html`, and `main.js`.
- Tags are seeds for inspiration, not design specifications. Contradicting tags should
  create design tension rather than forcing literal implementation.
- The default game must use exactly one binary input: tap, hold, and/or release.
- Use crisp-game-lib only for generated browser games.
- Generated `index.html` files must pin `crisp-game-lib@1.5.0`; do not use `@latest`.
- Generated `main.js` must include `title`, `description`, `characters`, `options`, and `update()`.
- `options` should set `audioSeed` for reproducible BGM.
- Avoid white as a visible gameplay color.

For crisp-game-lib coding constraints such as helper placement, draw-before-collide order,
automatic score display, templates, and API usage, use
`.agents/skills/developing-with-crisp-game-lib/SKILL.md`.

## Validation gate

`scripts/check_generated_game.js` is the runtime gate. It checks required artifacts and
tester constraints, then runs the fixed-seed GA harness:

```text
GA ratio = ga.bestScore / monotonous.summary.maxScore
```

Outcome summary:

- `pass`: GA ratio is greater than `1.5`.
- `needs_improvement`: inspect `ratio.diagnostic` and follow `.agents/skills/evaluating-gameplay-balance/SKILL.md`.
- `fail`: required artifacts, static constraints, tester execution, or JSON output are invalid.

For `needs_improvement`, use verbose output. Analyze GA exploratory behavior first;
monotonous logs are baselines, not improvement instructions. If verbose output is too
large or insufficient, add a small invariant-specific probe instead of guessing from the
global ratio alone.

## Design deliverable

Write `games/<slug>/README.md` with the required checker-facing structure:

```markdown
# <GAME_NAME> (<slug>)

**Seeds**: #tag1, #tag2, #tag3

## 1. Core Mechanics

## 1.5 State Model and Tradeoff

### Implementation Invariants

## 2. Object Specifications

## 3. Design Principle Analysis

## 4. Relationship with Seeds

## 5. Basis for Novelty

## 6. Similarity Check
```

For section content, including idle / hold-only / mashing weakness and skilled-play
requirements, use `.agents/skills/designing-one-button-games/references/one-button-design-guide.md`.

## Improvement rules

When improving a game:

- Apply one structural improvement at a time, then rerun `scripts/check_generated_game.js`.
- If a fix changes idle / hold-only / mashing behavior, safe states, scoring pulses,
  combos, cooldowns, resource drains, or seeded early hazards/gaps, update invariants with
  `.agents/skills/implementing-gameplay-invariants/SKILL.md` before editing code.
- If the GA ratio strictly worsens, revert that change and try a different pattern; a clear
  regression is not a spent attempt.
- If `diagnostic` is `tied`, or GA does not exceed monotonous score across two consecutive
  attempts, revisit the design with `designing-one-button-games`.
- Avoid numeric-only tuning, branch-only fixes, hidden tester-specific behavior, and
  randomness as the primary answer.

## Credits

Skills and validation harness ported from
[abagames/claude-one-button-game-creation](https://github.com/abagames/claude-one-button-game-creation)
(see `LICENSE` of that project).
