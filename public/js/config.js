/**
 * Game-wide tuning. Everything that affects feel lives here so it can be
 * adjusted in one place.
 */

/** The four lanes, left to right. `codes` are KeyboardEvent.code values. */
export const LANES = Object.freeze([
  { key: 'D', codes: ['KeyD', 'ArrowLeft'], color: '#3ee8b5', tone: 523.25 },
  { key: 'F', codes: ['KeyF', 'ArrowDown'], color: '#ff5c8a', tone: 659.25 },
  { key: 'J', codes: ['KeyJ', 'ArrowUp'], color: '#ffd23f', tone: 783.99 },
  { key: 'K', codes: ['KeyK', 'ArrowRight'], color: '#4cc9ff', tone: 1046.5 },
]);

export const LANE_COUNT = LANES.length;

/**
 * Timing windows in seconds (each side of the note). A press further from
 * every note than the widest window is a harmless "ghost" tap.
 */
export const JUDGEMENTS = Object.freeze({
  perfect: { window: 0.045, points: 300, weight: 1, label: 'PERFECT', color: '#7df9ff' },
  great: { window: 0.09, points: 200, weight: 2 / 3, label: 'GREAT', color: '#9dff6a' },
  good: { window: 0.135, points: 100, weight: 1 / 3, label: 'GOOD', color: '#ffd23f' },
  miss: { window: Infinity, points: 0, weight: 0, label: 'MISS', color: '#ff4d6d' },
});

/** Ordered tightest-first; used to classify a timing error. */
export const JUDGEMENT_ORDER = Object.freeze(['perfect', 'great', 'good']);

/** Widest window: a note this late is a miss. */
export const MISS_WINDOW = JUDGEMENTS.good.window;

export const COMBO_PER_MULTIPLIER = 10;
export const MAX_MULTIPLIER = 4;
export const COMBO_MILESTONE = 50;

/**
 * Chart density per difficulty. `minGap` is the minimum time between two
 * notes; `jackGap` is how close two notes may be and still share a lane.
 */
export const DIFFICULTIES = Object.freeze({
  easy: { label: 'Easy', minGap: 0.42, jackGap: 0.42 },
  normal: { label: 'Normal', minGap: 0.2, jackGap: 0.26 },
  hard: { label: 'Hard', minGap: 0.1, jackGap: 0.16 },
});

/** Seconds a note is visible before it reaches the hit line at speed 1. */
export const BASE_APPROACH_TIME = 1.6;

/** Minimum silence before the first note so it can scroll in. */
export const MIN_LEAD_IN = 2.2;

/** Seconds of song after the last note before the results screen. */
export const OUTRO_TIME = 2.5;

export const DEFAULT_SETTINGS = Object.freeze({
  speed: 1,
  offsetMs: 0,
  musicVolume: 0.8,
  sfxVolume: 0.55,
  difficulty: 'normal',
  reducedEffects: false,
  showTiming: true,
});
