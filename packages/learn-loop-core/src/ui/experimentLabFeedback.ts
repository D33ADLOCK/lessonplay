import { EXPERIMENT_VISUALS, type ExperimentVisual } from "../model/experimentLab";

/**
 * The shared audio + haptics feedback layer for the ExperimentLab viewport.
 *
 * One deep, testable core — {@link cueProfile}, a pure cue → `{ audio, haptic }`
 * descriptor — sits behind one thin browser shell, {@link playCue}, that drives
 * WebAudio and `navigator.vibrate`. Every ExperimentLab game renders through the
 * shared viewport, so wiring feedback here once lifts all of them (and every
 * future game the runtime agent generates) at no per-game cost.
 *
 * Sound identity is restrained and dark-glow-appropriate: single oscillator per
 * cue, low gain that sits *under* the visuals, short envelopes, success/reveal
 * cues that rise in pitch and the wrong-prediction cue that falls. No audio
 * files, no external libraries — the WebAudio approach is ported from
 * `sandboxLabSound.ts`. Audio is enhancement, never a requirement: every cue is
 * redundant with on-screen text/colour, and browser autoplay blocks are swallowed
 * so gameplay never stalls on a missing sound.
 */

/** UI-event cues that aren't tied to a beaker reaction. */
export const FEEDBACK_UI_CUES = [
  "tool-press",
  "predict-correct",
  "predict-wrong",
  "reveal",
  "case-closed",
] as const;

export type FeedbackUiCue = (typeof FEEDBACK_UI_CUES)[number];

/**
 * The full cue vocabulary: every {@link ExperimentVisual} (so no reaction falls
 * through to silence) plus the UI-event cues above.
 */
export const FEEDBACK_CUES = [...EXPERIMENT_VISUALS, ...FEEDBACK_UI_CUES] as const;

export type FeedbackCue = ExperimentVisual | FeedbackUiCue;

/** The deterministic sound shape for a cue: one oscillator sweep + gain. */
export interface CueAudioShape {
  readonly type: OscillatorType;
  /** Starting frequency in Hz (> 0 — WebAudio ramps exponentially). */
  readonly start: number;
  /** Ending frequency in Hz (> 0). Rises for success, falls for failure. */
  readonly end: number;
  /** Envelope length in seconds (> 0). */
  readonly duration: number;
  /** Peak gain (0 < gain ≤ {@link MAX_CUE_GAIN}) — quiet, under the visuals. */
  readonly gain: number;
}

/** A `navigator.vibrate` pattern (may be empty for "no haptic"). */
export type HapticPattern = readonly number[];

export interface CueProfile {
  readonly audio: CueAudioShape;
  readonly haptic: HapticPattern;
}

/**
 * Sane loudness ceiling. Sound supports the beam/reveal heroes, it never leads,
 * so no cue is allowed above this. Also the upper bound the unit tests assert.
 */
export const MAX_CUE_GAIN = 0.05;

/**
 * The one place to tune the feel of every event. Each cue maps to its sound shape
 * and haptic pattern. A `Record` (not a `switch`) so the compiler enforces that
 * every cue is covered, mirroring the exhaustive-mapping tables elsewhere in the
 * viewport (`PREDICT_LABEL`, `VISUAL_CELL`).
 */
const CUE_PROFILES: Record<FeedbackCue, CueProfile> = {
  // ---- Per-visual reaction swells (one per ExperimentVisual) ----
  // The Tyndall beam igniting — bright and rising, the hero moment.
  beam: { audio: { type: "sine", start: 660, end: 990, duration: 0.16, gain: 0.024 }, haptic: [12] },
  // Sediment sinking — a soft downward settle.
  settle: { audio: { type: "sine", start: 520, end: 300, duration: 0.2, gain: 0.02 }, haptic: [14] },
  // Residue left on the filter — a dull, low scrape.
  residue: { audio: { type: "triangle", start: 240, end: 180, duration: 0.16, gain: 0.02 }, haptic: [10] },
  // Effervescence — a light bubbly shimmer.
  fizz: { audio: { type: "triangle", start: 320, end: 460, duration: 0.18, gain: 0.02 }, haptic: [10] },
  // A colour shift — a gentle mid sweep.
  "color-change": { audio: { type: "sine", start: 420, end: 560, duration: 0.18, gain: 0.022 }, haptic: [12] },
  // Gas escaping — an airy rise off the top.
  gas: { audio: { type: "triangle", start: 360, end: 620, duration: 0.2, gain: 0.02 }, haptic: [10] },
  // The liquid turning milky — a soft downward bloom.
  precipitate: { audio: { type: "sine", start: 480, end: 340, duration: 0.2, gain: 0.02 }, haptic: [12] },
  // The test bulb glowing — a clean rising "on".
  conductivity: { audio: { type: "sine", start: 560, end: 840, duration: 0.16, gain: 0.022 }, haptic: [12] },
  // The mixture warming — a warm sawtooth swell.
  temperature: { audio: { type: "sawtooth", start: 200, end: 380, duration: 0.22, gain: 0.018 }, haptic: [14] },
  // The pH strip landing on the scale — a small mid tick.
  "ph-scale": { audio: { type: "triangle", start: 380, end: 520, duration: 0.16, gain: 0.02 }, haptic: [10] },
  // A smell released — a subtle low waft.
  odour: { audio: { type: "triangle", start: 300, end: 240, duration: 0.16, gain: 0.016 }, haptic: [8] },
  // Nothing changed — a barely-there neutral blip, no haptic.
  none: { audio: { type: "sine", start: 300, end: 300, duration: 0.1, gain: 0.014 }, haptic: [] },

  // ---- UI-event cues ----
  // A soft, short click confirming the tap.
  "tool-press": { audio: { type: "sine", start: 440, end: 380, duration: 0.05, gain: 0.02 }, haptic: [10] },
  // Prediction confirmed — rising and bright.
  "predict-correct": { audio: { type: "sine", start: 560, end: 840, duration: 0.16, gain: 0.026 }, haptic: [15] },
  // Prediction missed — a distinct falling low buzz you feel without reading.
  "predict-wrong": { audio: { type: "square", start: 200, end: 150, duration: 0.16, gain: 0.02 }, haptic: [30, 40, 30] },
  // The staged discovery payoff — a satisfying rise.
  reveal: { audio: { type: "sine", start: 523, end: 880, duration: 0.24, gain: 0.028 }, haptic: [18, 28, 18] },
  // Case closed — the on-brand rising finale (never a confetti jingle).
  "case-closed": { audio: { type: "sine", start: 560, end: 1046, duration: 0.3, gain: 0.03 }, haptic: [15, 40, 15, 40, 25] },
};

/**
 * The pure, deterministic core: a cue → its sound + haptic descriptor. No DOM, no
 * AudioContext — this is what the unit tests pin as feel invariants.
 */
export function cueProfile(cue: FeedbackCue): CueProfile {
  return CUE_PROFILES[cue];
}

/** The cue for a beaker reaction. Identity today, but a named, tested seam. */
export function cueForVisual(visual: ExperimentVisual): FeedbackCue {
  return visual;
}

/** The cue for a resolved prediction — rising when right, falling when wrong. */
export function cueForPredictionOutcome(
  outcome: "correct" | "wrong",
): FeedbackCue {
  return outcome === "correct" ? "predict-correct" : "predict-wrong";
}

/**
 * The cue for entering a session phase, or `null` for phases with no cue. The
 * viewport fires this on the `revealed` / `complete` transitions it already
 * tracks.
 */
export function cueForPhase(phase: string): FeedbackCue | null {
  if (phase === "revealed") return "reveal";
  if (phase === "complete") return "case-closed";
  return null;
}

/* ------------------------------------------------------------------ *
 * Impure edge — the thin browser shell. Not unit-tested (WebAudio /   *
 * navigator.vibrate side effects are covered by manual play-testing). *
 * ------------------------------------------------------------------ */

/**
 * Play a cue's sound and haptic. A no-op on the server, when the API is missing,
 * or when the browser blocks audio before the first gesture — gameplay always
 * continues silently. Callers gate this behind the mute state.
 */
export function playCue(cue: FeedbackCue | null): void {
  if (!cue || typeof window === "undefined") return;
  const profile = cueProfile(cue);
  playAudioShape(profile.audio);
  playHaptic(profile.haptic);
}

function playAudioShape(shape: CueAudioShape): void {
  const AudioContextClass =
    window.AudioContext ??
    (window as typeof window & { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!AudioContextClass) return;

  try {
    const context = new AudioContextClass();
    const oscillator = context.createOscillator();
    const gain = context.createGain();

    oscillator.type = shape.type;
    oscillator.frequency.setValueAtTime(shape.start, context.currentTime);
    oscillator.frequency.exponentialRampToValueAtTime(
      shape.end,
      context.currentTime + shape.duration,
    );
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(shape.gain, context.currentTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(
      0.0001,
      context.currentTime + shape.duration,
    );

    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + shape.duration);
    window.setTimeout(() => void context.close(), (shape.duration + 0.05) * 1000);
  } catch {
    // Browser audio can be blocked until a user gesture; gameplay continues silently.
  }
}

function playHaptic(pattern: HapticPattern): void {
  if (pattern.length === 0) return;
  const nav = typeof navigator === "undefined" ? undefined : navigator;
  if (!nav || typeof nav.vibrate !== "function") return;
  try {
    nav.vibrate(pattern as number[]);
  } catch {
    // Vibration can be disallowed by the platform; ignore and continue.
  }
}
