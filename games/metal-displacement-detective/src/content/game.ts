import type { ExperimentGame } from "@learn-loop/core";

/**
 * Metal Displacement Detective — a Class 10 "Metals and Non-metals" game built on
 * the ExperimentLab engine's two new primitives (issue #96): a **binary** tool
 * (dip a metal into a salt solution) and a **numeric** rule (a metal displaces
 * the ion in solution only when its hidden `reactivity` clears that ion's
 * threshold).
 *
 * The world is the reactivity series. Every metal carries a hidden numeric
 * `reactivity` (Zn 4 > Fe 3 > Cu 2 > Ag 1); every salt solution names the `ion`
 * dissolved in it. One shared rule per salt fires when the metal's reactivity is
 * greater than that ion's rank, depositing the freed metal — so the outcome of
 * all sixteen metal × salt combinations is *derived*, never hand-authored per
 * pair. No single dip separates the four metals, so the learner must combine the
 * evidence from several dips: a genuine "combine causes" experiment.
 *
 * Observation text is strictly *what is seen* (a coating, crystals, no change);
 * the reactivity ranking — the concept — is named only at the reveal.
 *
 * The game is gated end-to-end by `validateExperimentMission` in
 * `tests/content-gate.test.ts`.
 */
export const game: ExperimentGame = {
  id: "metal-displacement-detective",
  title: "Metal Displacement Detective",
  conceptName: "Reactivity series & displacement (Class 10)",
  definition: {
    samples: [
      {
        id: "metal-zn",
        label: "Metal 1",
        properties: { reactivity: 4 },
        categoryId: "very-reactive",
        revealLabel: "zinc",
      },
      {
        id: "metal-fe",
        label: "Metal 2",
        properties: { reactivity: 3 },
        categoryId: "reactive",
        revealLabel: "iron",
      },
      {
        id: "metal-cu",
        label: "Metal 3",
        properties: { reactivity: 2 },
        categoryId: "slightly-reactive",
        revealLabel: "copper",
      },
      {
        id: "metal-ag",
        label: "Metal 4",
        properties: { reactivity: 1 },
        categoryId: "unreactive",
        revealLabel: "silver",
      },
    ],
    reagents: [
      { id: "silver-nitrate", label: "Silver nitrate solution", properties: { ion: "silver" } },
      { id: "copper-sulfate", label: "Copper sulfate solution", properties: { ion: "copper" } },
      { id: "iron-sulfate", label: "Iron sulfate solution", properties: { ion: "iron" } },
      { id: "zinc-sulfate", label: "Zinc sulfate solution", properties: { ion: "zinc" } },
    ],
    tools: [
      {
        id: "dip",
        label: "Dip in a salt solution",
        description: "Lower the metal strip into a beaker of salt solution and watch.",
        operand: { kind: "reagent" },
      },
    ],
    ruleSet: {
      // One rule per salt: the metal deposits the freed metal when its hidden
      // `reactivity` clears that ion's rank. The threshold is a literal — the
      // ion's own rank (silver 1, copper 2, iron 3, zinc 4) — so the whole 4×4
      // outcome table is derived from the single `reactivity` number, never
      // hand-authored per metal × salt pair.
      rules: [
        {
          toolId: "dip",
          when: {},
          whenOperand: { ion: "silver" },
          numericWhen: { reactivity: { op: ">", value: 1 } },
          effect: {
            observationId: "deposit-silver",
            observation: "Glittering needle-like crystals grow on the strip.",
            visual: "color-change",
            readout: { kind: "color", value: "silvery" },
          },
        },
        {
          toolId: "dip",
          when: {},
          whenOperand: { ion: "copper" },
          numericWhen: { reactivity: { op: ">", value: 2 } },
          effect: {
            observationId: "deposit-copper",
            observation: "A reddish-brown coating creeps over the strip; the blue fades.",
            visual: "color-change",
            readout: { kind: "color", value: "reddish" },
          },
        },
        {
          toolId: "dip",
          when: {},
          whenOperand: { ion: "iron" },
          numericWhen: { reactivity: { op: ">", value: 3 } },
          effect: {
            observationId: "deposit-iron",
            observation: "A dull grey layer builds up on the strip.",
            visual: "color-change",
            readout: { kind: "color", value: "grey" },
          },
        },
        {
          toolId: "dip",
          when: {},
          whenOperand: { ion: "zinc" },
          numericWhen: { reactivity: { op: ">", value: 4 } },
          effect: {
            observationId: "deposit-zinc",
            observation: "A pale silvery-grey crust forms on the strip.",
            visual: "color-change",
            readout: { kind: "color", value: "pale-grey" },
          },
        },
      ],
      defaultEffect: {
        observationId: "no-change",
        observation: "The strip stays bright; the solution's colour is unchanged.",
        visual: "none",
      },
    },
  },
  categories: [
    {
      id: "very-reactive",
      label: "Top of the series",
      definition: "Pushes every other metal here out of its salt — it sits highest.",
    },
    {
      id: "reactive",
      label: "Upper middle",
      definition: "Displaces the metals below it but is itself displaced by the one above.",
    },
    {
      id: "slightly-reactive",
      label: "Lower middle",
      definition: "Only displaces the least reactive metal; the others displace it.",
    },
    {
      id: "unreactive",
      label: "Bottom of the series",
      definition: "Displaces nothing here — every other metal pushes it out of solution.",
    },
  ],
  levels: [
    {
      id: "first-dip",
      title: "One metal, one beaker",
      intro:
        "Dip the strip into the silver nitrate solution and watch what forms. That coating is a metal being pushed out of solution.",
      outro: "A fresh coating means your strip was the more eager of the two metals.",
      sampleIds: ["metal-cu", "metal-ag"],
      toolIds: ["dip"],
      goal: { classifyIds: ["metal-ag"], categoryIds: ["slightly-reactive", "unreactive"] },
      scaffolding: "guided",
      predictionRequired: false,
      hints: [{ id: "h1", text: "If nothing forms, your strip was the less eager metal." }],
    },
    {
      id: "three-metals",
      title: "Three strips to rank",
      intro:
        "One dip won't rank these. Try each strip in several solutions and combine what the coatings tell you.",
      sampleIds: ["metal-fe", "metal-cu", "metal-ag"],
      toolIds: ["dip"],
      goal: {
        classifyIds: ["metal-fe", "metal-cu", "metal-ag"],
        categoryIds: ["reactive", "slightly-reactive", "unreactive"],
      },
      scaffolding: "hinted",
      predictionRequired: false,
      hints: [
        { id: "h1", text: "A strip that coats in a solution is more reactive than that solution's metal." },
        { id: "h2", text: "The strip that coats in the most solutions sits highest." },
      ],
    },
    {
      id: "full-bench",
      title: "The whole ladder",
      intro:
        "Four strips, four solutions, no hints. Dip freely and place every metal in the series.",
      sampleIds: ["metal-zn", "metal-fe", "metal-cu", "metal-ag"],
      toolIds: ["dip"],
      goal: {
        classifyIds: ["metal-zn", "metal-fe", "metal-cu", "metal-ag"],
        categoryIds: ["very-reactive", "reactive", "slightly-reactive", "unreactive"],
      },
      scaffolding: "open",
      predictionRequired: false,
      hints: [],
    },
  ],
};
