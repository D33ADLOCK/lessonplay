# Invisible Particle Detective (invisible-particle-detective)

A bespoke, dark-glowing cause-and-effect chemistry game for Class 6: tell
**solutions, suspensions, and colloids** apart by reading what a side light, a
stand-and-wait, and a filter reveal — never by guessing.

It is the hand-crafted, postable reference for the ExperimentLab archetype
(issues #82 / #83). The gameplay brain is the already-tested
[`@learn-loop/core`](../../packages/learn-loop-core) engine — rule engine,
session reducer, quality analyzer, and validator — so correctness, winnability,
and "can't be brute-forced" are inherited, not re-implemented. The effort here
is the visual layer: a glowing beaker whose **Tyndall light beam** is the hero
moment for a screenshot or short screen-recording.

## Run

From the repo root (workspace consumer):

```bash
npm install
npm run dev --workspace invisible-particle-detective      # http://localhost:5184
npm run build --workspace invisible-particle-detective    # static bundle in dist/
npm test  --workspace invisible-particle-detective        # the content gate
```

## How it is built

- **UI — the shared viewport.** `src/ui/App.tsx` is a thin consumer of
  `ExperimentLabViewport` from `@learn-loop/core/ui` (imported alongside its CSS
  `@learn-loop/core/ui/experiment.css`). The dark-glow lab, the Tyndall beam,
  the settle/residue animations, the live observe-and-record loop, and the
  readings grid all live in the package now — this game just passes its data.
  The viewport's default skin reproduces the original hand-built look exactly;
  it also accepts an optional `theme` (palette / accent / intensity).
- **Logic — reused, not rewritten.** The viewport renders from the tested
  `@learn-loop/core` session reducer (`createExperimentSession` /
  `reduceExperimentSession` / `canClassify`); the game data is validated by
  `validateExperimentMission`. No headless gameplay logic lives in this folder.
- **Content — authored here.** `src/content/game.ts` is the `ExperimentGame`:
  one hidden `particleSize` axis drives a side light, a settle, and a filter.
  The designed ambiguity (light scatters for *both* the colloid and the
  suspension) forces the learner to combine causes. `src/style.css` is now just
  the full-height dark page shell the 9:16 viewport centres inside.

## Learning loop

It plays as an open experiment, not a quiz. You pick a sample and tap a tool;
the effect **plays out live on the beaker** (the beam sweeps in, sediment
settles, residue builds) and the reading **auto-records into a sample × tool
notebook grid**. You experiment freely, compare the readings, and only then make
the call — solution / suspension / colloid — reasoning from your own notes.
There is no "predict what will happen" prompt; the engine's `predictionRequired`
is off. Concept names are revealed only at the end, as the payoff.

Two-rung ladder: a guided tutorial (one cause, the light) then the full case
(three unknowns + a water control, all tools, hints on request).

## Test

One committed gate (`tests/content-gate.test.ts`): the authored game must pass
`validateExperimentMission` — structurally valid, and per the analyzer every
level is winnable, not railed, and not brute-forceable. Visual QA is manual.
