/**
 * Turns an analysis (onsets + pitches) into a playable chart: which notes to
 * keep for the chosen difficulty, and which lane each one goes in.
 *
 * Lane choice follows the melody: higher pitches sit further right, and when
 * the melody steps up or down the note moves the same way. The mapping is
 * deterministic for a given song, so the same file always gives the same
 * chart.
 */
import { DIFFICULTIES, LANE_COUNT } from '../config.js';
import { hzToMidi } from '../util/math.js';
import { createRng, hashString } from '../util/rng.js';

/**
 * @typedef {{ time: number, pitch: number, midi?: number, strength?: number }} AnalysisNote
 * @typedef {{ notes: AnalysisNote[], beats?: number[], tempo?: number|null, duration?: number }} Analysis
 * @typedef {{ id: number, time: number, lane: number, pitch: number, midi: number, strength: number }} ChartNote
 * @typedef {{ notes: ChartNote[], beats: number[], tempo: number|null, duration: number, difficulty: string }} Chart
 */

/**
 * Keep the strongest onsets such that no two are closer than `minGap`.
 * Greedy by strength, so accents survive thinning and ghost onsets go first.
 */
export function thinNotes(notes, minGap) {
  const byStrength = notes
    .map((n, i) => ({ n, i }))
    .sort((a, b) => b.n.strength - a.n.strength || a.i - b.i);
  const keptTimes = []; // sorted
  const kept = [];
  for (const { n } of byStrength) {
    // Binary search for neighbours of n.time among kept times.
    let lo = 0;
    let hi = keptTimes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (keptTimes[mid] < n.time) lo = mid + 1;
      else hi = mid;
    }
    const prev = keptTimes[lo - 1];
    const next = keptTimes[lo];
    if ((prev !== undefined && n.time - prev < minGap) || (next !== undefined && next - n.time < minGap)) {
      continue;
    }
    keptTimes.splice(lo, 0, n.time);
    kept.push(n);
  }
  return kept.sort((a, b) => a.time - b.time);
}

/** Pitch thresholds that split the song's notes into equally full lanes. */
export function laneThresholds(midis, laneCount = LANE_COUNT) {
  const sorted = [...midis].sort((a, b) => a - b);
  const out = [];
  for (let i = 1; i < laneCount; i++) {
    out.push(sorted[Math.min(sorted.length - 1, Math.floor((i / laneCount) * sorted.length))]);
  }
  return out;
}

function laneFromThresholds(midi, thresholds) {
  let lane = 0;
  while (lane < thresholds.length && midi >= thresholds[lane]) lane++;
  return lane;
}

/**
 * Assign lanes: quantile lane by pitch, then nudge so the lane moves in the
 * same direction as the melody and fast repeats don't pile onto one key.
 */
export function assignLanes(notes, { jackGap, seed = 1, laneCount = LANE_COUNT } = {}) {
  const rng = createRng(seed);
  const thresholds = laneThresholds(notes.map((n) => n.midi), laneCount);
  const lanes = new Array(notes.length);
  const top = laneCount - 1;

  for (let i = 0; i < notes.length; i++) {
    let lane = laneFromThresholds(notes[i].midi, thresholds);
    if (i > 0) {
      const prevLane = lanes[i - 1];
      const step = notes[i].midi - notes[i - 1].midi;
      const gap = notes[i].time - notes[i - 1].time;

      if (Math.abs(step) < 0.5) {
        // Repeated pitch: same key, unless it would be an awkward fast jack.
        lane = prevLane;
        if (gap < jackGap) {
          const dir = prevLane === 0 ? 1 : prevLane === top ? -1 : rng() < 0.5 ? -1 : 1;
          lane = prevLane + dir;
        }
      } else if (step > 0 && lane <= prevLane && prevLane < top) {
        lane = prevLane + 1; // melody went up: move right
      } else if (step < 0 && lane >= prevLane && prevLane > 0) {
        lane = prevLane - 1; // melody went down: move left
      } else if (lane === prevLane && gap < jackGap) {
        lane = prevLane === 0 ? 1 : prevLane - 1;
      }
    }
    lanes[i] = lane;
  }
  return lanes;
}

/** Validate and normalise analysis notes (drops junk, fills midi/strength). */
export function normaliseNotes(raw) {
  const out = [];
  for (const n of raw || []) {
    const time = Number(n.time);
    const pitch = Number(n.pitch);
    if (!Number.isFinite(time) || time < 0 || !(pitch > 0) || !Number.isFinite(pitch)) continue;
    const midi = Number.isFinite(n.midi) ? n.midi : hzToMidi(pitch);
    const strength = Number.isFinite(n.strength) ? Math.min(1, Math.max(0, n.strength)) : 0.5;
    out.push({ time, pitch, midi, strength });
  }
  return out.sort((a, b) => a.time - b.time);
}

/**
 * Build a chart from an analysis.
 * @param {Analysis} analysis
 * @param {{ difficulty?: keyof DIFFICULTIES, seed?: number }} [options]
 * @returns {Chart}
 */
export function buildChart(analysis, { difficulty = 'normal', seed } = {}) {
  const preset = DIFFICULTIES[difficulty] || DIFFICULTIES.normal;
  const all = normaliseNotes(analysis.notes);
  const kept = thinNotes(all, preset.minGap);
  const songSeed = seed ?? hashString(kept.map((n) => n.time.toFixed(3)).join(','));
  const lanes = assignLanes(kept, { jackGap: preset.jackGap, seed: songSeed });

  const notes = kept.map((n, i) => ({
    id: i,
    time: n.time,
    lane: lanes[i],
    pitch: n.pitch,
    midi: n.midi,
    strength: n.strength,
  }));

  const lastNote = notes.length ? notes[notes.length - 1].time : 0;
  const duration = Number.isFinite(analysis.duration) && analysis.duration > 0 ? analysis.duration : lastNote + 2;
  const beats = (analysis.beats || []).filter((b) => Number.isFinite(b) && b >= 0).sort((a, b) => a - b);
  const tempo = Number.isFinite(analysis.tempo) && analysis.tempo > 0 ? analysis.tempo : null;

  return { notes, beats, tempo, duration, difficulty };
}
