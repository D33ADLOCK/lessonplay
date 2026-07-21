import { describe, expect, it } from "vitest";
import { EXPERIMENT_VISUALS } from "../src/model/experimentLab";
import {
  cueForPhase,
  cueForPredictionOutcome,
  cueForVisual,
  cueProfile,
  FEEDBACK_CUES,
  MAX_CUE_GAIN,
  type FeedbackCue,
} from "../src/ui/experimentLabFeedback";

const VALID_OSCILLATOR_TYPES: readonly OscillatorType[] = [
  "sine",
  "square",
  "sawtooth",
  "triangle",
];

// Cues whose emotional direction the design commits to: successes/payoffs rise,
// the missed prediction falls. Asserted as feel invariants, not implementation.
const RISING_CUES: readonly FeedbackCue[] = [
  "predict-correct",
  "reveal",
  "case-closed",
];
const FALLING_CUES: readonly FeedbackCue[] = ["predict-wrong"];

describe("experimentLabFeedback cue mapping", () => {
  it("maps every ExperimentVisual to a defined cue with a profile", () => {
    for (const visual of EXPERIMENT_VISUALS) {
      const cue = cueForVisual(visual);
      expect(FEEDBACK_CUES).toContain(cue);
      expect(cueProfile(cue)).toBeDefined();
    }
  });

  it("gives every cue a valid, quiet, well-formed audio shape", () => {
    for (const cue of FEEDBACK_CUES) {
      const { audio } = cueProfile(cue);
      expect(VALID_OSCILLATOR_TYPES).toContain(audio.type);
      // Exponential WebAudio ramps require strictly positive frequencies.
      expect(audio.start).toBeGreaterThan(0);
      expect(audio.end).toBeGreaterThan(0);
      expect(Number.isFinite(audio.start)).toBe(true);
      expect(Number.isFinite(audio.end)).toBe(true);
      // Positive, finite envelope.
      expect(audio.duration).toBeGreaterThan(0);
      expect(Number.isFinite(audio.duration)).toBe(true);
      // Audible but restrained — sound sits under the visuals.
      expect(audio.gain).toBeGreaterThan(0);
      expect(audio.gain).toBeLessThanOrEqual(MAX_CUE_GAIN);
    }
  });

  it("rises for successes/payoffs and falls for a missed prediction", () => {
    for (const cue of RISING_CUES) {
      const { audio } = cueProfile(cue);
      expect(audio.end).toBeGreaterThan(audio.start);
    }
    for (const cue of FALLING_CUES) {
      const { audio } = cueProfile(cue);
      expect(audio.end).toBeLessThan(audio.start);
    }
  });

  it("gives every cue a defined, non-negative-integer haptic pattern", () => {
    for (const cue of FEEDBACK_CUES) {
      const { haptic } = cueProfile(cue);
      expect(Array.isArray(haptic)).toBe(true);
      for (const ms of haptic) {
        expect(Number.isInteger(ms)).toBe(true);
        expect(ms).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("is deterministic — the same cue yields the same profile", () => {
    for (const cue of FEEDBACK_CUES) {
      expect(cueProfile(cue)).toEqual(cueProfile(cue));
    }
  });

  it("derives prediction cues with matching emotional direction", () => {
    expect(cueForPredictionOutcome("correct")).toBe("predict-correct");
    expect(cueForPredictionOutcome("wrong")).toBe("predict-wrong");
    const correct = cueProfile(cueForPredictionOutcome("correct")).audio;
    const wrong = cueProfile(cueForPredictionOutcome("wrong")).audio;
    expect(correct.end).toBeGreaterThan(correct.start);
    expect(wrong.end).toBeLessThan(wrong.start);
  });

  it("derives a cue only for the reveal and complete phases", () => {
    expect(cueForPhase("revealed")).toBe("reveal");
    expect(cueForPhase("complete")).toBe("case-closed");
    for (const phase of [
      "intro",
      "exploring",
      "observing",
      "predicting",
      "classifying",
    ]) {
      expect(cueForPhase(phase)).toBeNull();
    }
  });
});
