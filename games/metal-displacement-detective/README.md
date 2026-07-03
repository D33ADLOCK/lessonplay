# Metal Displacement Detective

A Class 10 **"Metals and Non-metals"** discovery game on the `@learn-loop/core`
ExperimentLab engine. The player dips mystery metal strips into salt solutions,
watches which ones grow a fresh metal coating, and reasons out the **reactivity
series** — a metal displaces the ion in solution only when it is more reactive.

It is the reference example for the two ExperimentLab primitives added in
issue #96:

- **Binary / combination tool** — `dip` is a two-operand tool: a metal sample
  **plus** a salt-solution reagent from the shared shelf. One rule per salt fires
  when the metal outranks that salt's ion, so all 4 × 4 metal × salt outcomes are
  *derived from hidden properties through shared rules*, never hand-authored.
- **Numeric state** — each metal carries a hidden numeric `reactivity` and each
  salt an `ionRank`; the deposit rule is a numeric comparison
  (`reactivity > ionRank`).

No single dip separates the four metals, so the level is only winnable by
combining the evidence from several dips — a genuine "combine causes" experiment.
Concept names (the reactivity ranking) are withheld until the reveal.

## Status

The authored content is gated end-to-end by `validateExperimentMission` in
[`tests/content-gate.test.ts`](tests/content-gate.test.ts) — structural validity
plus the per-level quality analysis (winnable, not railed, not brute-forceable)
over the `(tool, operand)` action space.

**Live play of the binary dip is pending the viewport UI slice.** The shared
`ExperimentLabViewport` renders the game, but the operand-picker (choosing *which*
solution to dip into) and the animated combination are the follow-up UI work
noted in issue #96 (stories 16–18). Until then, the content-gate test is the
proof of correctness; run it with:

```bash
npm test --workspace metal-displacement-detective
```

## Run

```bash
npm install          # from the repo root (npm workspaces)
npm run dev --workspace metal-displacement-detective
```
