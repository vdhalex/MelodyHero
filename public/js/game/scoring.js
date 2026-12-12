/**
 * Judgement, combo and score bookkeeping. Pure logic, no timing or I/O.
 */
import {
  COMBO_MILESTONE,
  COMBO_PER_MULTIPLIER,
  JUDGEMENTS,
  JUDGEMENT_ORDER,
  MAX_MULTIPLIER,
} from '../config.js';

/**
 * Classify a timing error (seconds, negative = early).
 * @returns {'perfect'|'great'|'good'|null} null when outside every window.
 */
export function judge(delta) {
  const err = Math.abs(delta);
  for (const name of JUDGEMENT_ORDER) {
    if (err <= JUDGEMENTS[name].window) return name;
  }
  return null;
}

export const multiplierFor = (combo) => Math.min(MAX_MULTIPLIER, 1 + Math.floor(combo / COMBO_PER_MULTIPLIER));

export function gradeFor(accuracy, misses) {
  if (accuracy >= 0.95 && misses === 0) return 'S';
  if (accuracy >= 0.9) return 'A';
  if (accuracy >= 0.8) return 'B';
  if (accuracy >= 0.7) return 'C';
  return 'D';
}

export class Scorer {
  constructor(totalNotes) {
    this.totalNotes = totalNotes;
    this.reset();
  }

  reset() {
    this.score = 0;
    this.combo = 0;
    this.maxCombo = 0;
    this.judged = 0;
    this.weightSum = 0;
    this.counts = { perfect: 0, great: 0, good: 0, miss: 0 };
  }

  get multiplier() {
    return multiplierFor(this.combo);
  }

  /** Accuracy over the notes judged so far (1 before any note). */
  get accuracy() {
    return this.judged === 0 ? 1 : this.weightSum / this.judged;
  }

  /**
   * Record a hit.
   * @returns {{ points: number, combo: number, multiplier: number, multiplierUp: boolean, milestone: boolean }}
   */
  hit(judgement) {
    const info = JUDGEMENTS[judgement];
    const before = this.multiplier;
    const points = info.points * before;
    this.score += points;
    this.combo += 1;
    this.maxCombo = Math.max(this.maxCombo, this.combo);
    this.judged += 1;
    this.weightSum += info.weight;
    this.counts[judgement] += 1;
    const multiplier = this.multiplier;
    return {
      points,
      combo: this.combo,
      multiplier,
      multiplierUp: multiplier > before,
      milestone: this.combo % COMBO_MILESTONE === 0,
    };
  }

  /** Record a miss. @returns {{ brokenCombo: number }} the combo that was lost. */
  miss() {
    const brokenCombo = this.combo;
    this.combo = 0;
    this.judged += 1;
    this.counts.miss += 1;
    return { brokenCombo };
  }

  summary() {
    const accuracy = this.accuracy;
    return {
      score: this.score,
      maxCombo: this.maxCombo,
      counts: { ...this.counts },
      accuracy,
      grade: gradeFor(accuracy, this.counts.miss),
      fullCombo: this.counts.miss === 0 && this.judged === this.totalNotes && this.totalNotes > 0,
      totalNotes: this.totalNotes,
    };
  }
}
