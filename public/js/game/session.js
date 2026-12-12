/**
 * One play-through of a chart: matches presses to notes, detects misses and
 * feeds the scorer. All times are song seconds; the caller decides what "now"
 * is, which keeps this deterministic and testable.
 */
import { LANE_COUNT, MISS_WINDOW } from '../config.js';
import { Scorer, judge } from './scoring.js';

export const NoteState = Object.freeze({ PENDING: 0, HIT: 1, MISSED: 2 });

export class GameSession {
  /** @param {import('./chart.js').Chart} chart */
  constructor(chart) {
    this.chart = chart;
    this.notes = chart.notes.map((n) => ({ ...n, state: NoteState.PENDING, delta: 0, judgement: null }));
    this.scorer = new Scorer(this.notes.length);
    /** Per lane: note indices in time order, and a cursor to the first unjudged one. */
    this.laneNotes = Array.from({ length: LANE_COUNT }, () => []);
    this.notes.forEach((n, i) => this.laneNotes[n.lane].push(i));
    this.laneCursor = new Array(LANE_COUNT).fill(0);
    this.missCursor = 0; // first note (by index) that might still be missed
    this.remaining = this.notes.length;
    /** Signed timing errors of every hit, for the results screen. */
    this.offsets = [];
  }

  get lastNoteTime() {
    return this.notes.length ? this.notes[this.notes.length - 1].time : 0;
  }

  get finished() {
    return this.remaining === 0;
  }

  _advanceLaneCursor(lane) {
    const list = this.laneNotes[lane];
    let c = this.laneCursor[lane];
    while (c < list.length && this.notes[list[c]].state !== NoteState.PENDING) c++;
    this.laneCursor[lane] = c;
    return c;
  }

  /**
   * A key went down in `lane` at song time `t`. Judges the earliest pending
   * note in that lane whose window contains `t`.
   * @returns {{ type: 'hit', note: object, judgement: string, delta: number } & object | { type: 'ghost' }}
   */
  press(lane, t) {
    const list = this.laneNotes[lane];
    for (let c = this._advanceLaneCursor(lane); c < list.length; c++) {
      const note = this.notes[list[c]];
      if (note.state !== NoteState.PENDING) continue;
      const delta = t - note.time;
      if (delta < -MISS_WINDOW) break; // every later note is further away
      const judgement = judge(delta);
      if (!judgement) continue; // (only reachable for late notes about to be missed)
      note.state = NoteState.HIT;
      note.delta = delta;
      note.judgement = judgement;
      note.judgedAt = t;
      this.remaining--;
      this.offsets.push(delta);
      return { type: 'hit', note, judgement, delta, ...this.scorer.hit(judgement) };
    }
    return { type: 'ghost' };
  }

  /**
   * Advance to song time `t`: every pending note now further than the miss
   * window in the past becomes a miss.
   * @returns {Array<{ note: object, brokenCombo: number }>}
   */
  update(t) {
    const missed = [];
    const notes = this.notes;
    while (this.missCursor < notes.length && notes[this.missCursor].time < t - MISS_WINDOW) {
      const note = notes[this.missCursor++];
      if (note.state !== NoteState.PENDING) continue;
      note.state = NoteState.MISSED;
      note.judgement = 'miss';
      note.judgedAt = t;
      this.remaining--;
      missed.push({ note, ...this.scorer.miss() });
    }
    return missed;
  }

  /** Mean signed timing error in seconds (positive = late), or 0. */
  meanOffset() {
    if (this.offsets.length === 0) return 0;
    return this.offsets.reduce((a, b) => a + b, 0) / this.offsets.length;
  }

  summary() {
    return { ...this.scorer.summary(), meanOffset: this.meanOffset(), hits: this.offsets.length };
  }
}
