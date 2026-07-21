# LessonPlay — chemistry learning-game studio

Give LessonPlay a chemistry chapter, activity, or concept, and it produces a
playable, interactive lab that teaches it. This repository contains the product,
the shared Learn Loop engine, and one reference lab template. Generated games are
working artifacts and are not committed.

`AGENTS.md` is a symlink to this file, so Claude Code and Codex read the same guidance.

## The two lab surfaces

The product builds exactly two kinds of game, declared as `ProjectKind` in
`my-app/lib/agent/project-contract.mjs`. Everything else follows from this:

| Kind | Surface | Content file | Validator |
| :-- | :-- | :-- | :-- |
| `experiment-lab` | ExperimentLab — dark-glow discovery bench | `src/content/game.ts` | `validateExperimentMission` |
| `sandbox-lab` | ChemQuest Lab — guided 9:16 investigation | `src/content/missions.ts` | `validateSandboxLabMission` |

Declaring the wrong kind at publish time is refused, not guessed around.

**ExperimentLab** is the default for discovery and classification: the learner
applies tools to hidden samples, reads the effects, and reasons to a category.
**ChemQuest Lab** is for guided, stage-based procedures that walk to a conclusion
card. When a concept is fundamentally "look at what happens and work out which
category each unknown belongs to," choose ExperimentLab.

## Skills

`.agents/skills/` (mirrored to `.claude/skills/` and `my-app/skills/`) holds the
skills that design and build these games:

| Skill | Use it to |
| :-- | :-- |
| `discovery-game-planner` | Turn a chapter or concept into an approved `# Discovery Game Brief` — categories, tools-from-Activities, the designed ambiguity, the level ladder — then hand off. |
| `experiment-lab-game` | Author a cause-and-effect discovery game on the ExperimentLab engine, gated by `validateExperimentMission` / `solveExperiment`. |
| `chemquest-lab-game` | Build a guided chemistry investigation on the fixed ChemQuest Lab 9:16 template. |

- **Claude Code** auto-discovers these from `.claude/skills/` (invoke via the Skill tool).
- **Codex** and other agents read the `SKILL.md` files under `.agents/skills/`.

All three are advertised to the runtime agent, which reads them from
`process.cwd()/skills` — so they must stay **byte-identical** across
`.agents/skills/`, `.claude/skills/`, and `my-app/skills/`. `REQUIRED_SKILLS` in
`my-app/lib/agent/skills.ts` is the list the agent actually sees; a skill that is
present on disk but missing from that list is invisible to the agent.

## Workflow: build a discovery game

Plan and build in two steps, and stop between them.

1. **Plan.** From a chapter or raw concept, use `discovery-game-planner` to
   produce a `# Discovery Game Brief` covering archetype fit, the categories to
   discover, which chapter Activities become tools, the designed ambiguity, and
   the level ladder. Get it approved, then stop.
2. **Build.** From the approved brief, use `experiment-lab-game` to author one
   `ExperimentGame` — a rule-driven `ExperimentDefinition` plus categories and a
   guided → hinted → open level ladder — gate it with `validateExperimentMission`
   and `solveExperiment`, and render it through `ExperimentLabViewport` from
   `@learn-loop/core/ui` with `@learn-loop/core/ui/experiment.css`.

The planner stays at the pedagogy level and never names engine tool / visual /
readout ids; the builder and `validateExperimentMission` own what is buildable.
That split is the anti-drift boundary — the plan cannot over-promise a capability
it never names, and an over-ambitious plan simply fails the build-time gate.

Do not hand-build a substitute lab UI.

## Workflow: build a guided ChemQuest game

Use `chemquest-lab-game`. Render `SandboxLabViewport` as the page root, keep
mystery labels, evidence ids, stages, interactions, and conclusions in data, and
follow: question → choose material/tool → observe → record evidence → infer →
confirm.

Identification, classification, comparison, and method-choice games must be
investigations: use public labels such as Unknown A, keep the answer out of
headings, hints, and station labels, and reveal it only after an evidence-backed
conclusion. Do not publish a linear worksheet that names the exact next material
and tool at every stage.

## Reference template

`games/chemistry-lab-bench/` is the only checked-in game folder — a minimal
working starter that consumes `@learn-loop/core` and renders `SandboxLabViewport`.
Keep its adapter thin and replace only its mission data. It is a template, not a
portfolio; do not expand it into a collection of finished games.

## Repository checks

`my-app` is deliberately outside the root npm workspaces and uses pnpm, so the
root test command does not cover it. Run both:

```bash
npm test && npm run typecheck   # engine packages + reference template
cd my-app && pnpm test          # product application
```

## Constraints

- Generated games are working artifacts. Do not commit anything under `games/`
  except `chemistry-lab-bench/`.
- Author virtual source files through `writeLearnLoopFiles`, not repo files. Each
  call replaces the whole project, so any file omitted is deleted.
- Call `publishLearnLoopGame` exactly once per build, declaring the kind.
- The publish gate refuses to publish anything it cannot prove winnable. If it
  rejects a game as unwinnable, railed, or brute-forceable, fix the content and
  retry rather than working around the gate.
- Never put a concept name or inference in observation text; the validator
  rejects it. Concept names are revealed only after a correct classification.

## Credits

The `@learn-loop/core` engine and the chemistry skills are original to this
project. Earlier revisions of this repository included one-button game-creation
skills and a GA balance harness ported from
[abagames/claude-one-button-game-creation](https://github.com/abagames/claude-one-button-game-creation);
those were removed when the product narrowed to chemistry. See `NOTICE` for
attribution covering the product application's origins.
