import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DIFFICULTIES, JUDGEMENTS, LANE_COUNT, MISS_WINDOW } from '../public/js/config.js';
import { assignLanes, buildChart, laneThresholds, normaliseNotes, thinNotes } from '../public/js/game/chart.js';
import { Scorer, gradeFor, judge, multiplierFor } from '../public/js/game/scoring.js';
import { GameSession, NoteState } from '../public/js/game/session.js';

const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

/** A melody: n notes `gap` seconds apart walking around C major. */
function melody(n, gap = 0.3, start = 1) {
  const scale = [60, 62, 64, 65, 67, 69, 71, 72];
  return {
    duration: start + n * gap + 2,
    tempo: 120,
    beats: Array.from({ length: Math.ceil((n * gap) / 0.5) }, (_, i) => start + i * 0.5),
    notes: Array.from({ length: n }, (_, i) => {
      const midi = scale[(i * 3) % scale.length];
      return { time: start + i * gap, pitch: midiToHz(midi), midi, strength: ((i * 7) % 10) / 10 };
    }),
  };
}

describe('chart', () => {
  it('drops invalid notes and sorts', () => {
    const out = normaliseNotes([
      { time: 2, pitch: 440 },
      { time: -1, pitch: 440 },
      { time: 1, pitch: 0 },
      { time: NaN, pitch: 300 },
      { time: 1, pitch: 220, strength: 7 },
    ]);
    assert.deepEqual(out.map((n) => n.time), [1, 2]);
    assert.equal(out[0].strength, 1);
    assert.ok(Math.abs(out[1].midi - 69) < 1e-9);
  });

  it('thins to the minimum gap, keeping the stronger onset', () => {
    const notes = [
      { time: 1.0, strength: 0.2 },
      { time: 1.05, strength: 0.9 },
      { time: 1.5, strength: 0.5 },
    ];
    const kept = thinNotes(notes, 0.2);
    assert.deepEqual(kept.map((n) => n.time), [1.05, 1.5]);
  });

  it('respects every difficulty gap', () => {
    const analysis = melody(200, 0.08);
    for (const [name, preset] of Object.entries(DIFFICULTIES)) {
      const { notes } = buildChart(analysis, { difficulty: name });
      assert.ok(notes.length > 0, name);
      for (let i = 1; i < notes.length; i++) {
        assert.ok(notes[i].time - notes[i - 1].time >= preset.minGap - 1e-9, `${name} gap at ${i}`);
      }
    }
    const easy = buildChart(analysis, { difficulty: 'easy' }).notes.length;
    const hard = buildChart(analysis, { difficulty: 'hard' }).notes.length;
    assert.ok(hard > easy * 2);
  });

  it('uses every lane, roughly evenly', () => {
    const { notes } = buildChart(melody(160));
    const counts = new Array(LANE_COUNT).fill(0);
    notes.forEach((n) => counts[n.lane]++);
    for (const c of counts) assert.ok(c > notes.length / LANE_COUNT / 2.5, `lane counts ${counts}`);
  });

  it('moves lanes with the melody contour', () => {
    const notes = [60, 62, 64, 65, 64, 62, 60].map((m, i) => ({ time: i * 0.5, midi: m }));
    const lanes = assignLanes(notes, { jackGap: 0.2, seed: 3 });
    for (let i = 1; i < notes.length; i++) {
      const step = Math.sign(notes[i].midi - notes[i - 1].midi);
      const move = Math.sign(lanes[i] - lanes[i - 1]);
      if (lanes[i - 1] > 0 && lanes[i - 1] < LANE_COUNT - 1) assert.equal(move, step, `step ${i}: ${lanes}`);
    }
  });

  it('keeps slow repeated notes on one key and splits fast ones', () => {
    const slow = [64, 64, 64].map((m, i) => ({ time: i * 0.5, midi: m }));
    const fast = [64, 64, 64].map((m, i) => ({ time: i * 0.1, midi: m }));
    const s = assignLanes(slow, { jackGap: 0.26, seed: 1 });
    const f = assignLanes(fast, { jackGap: 0.26, seed: 1 });
    assert.equal(new Set(s).size, 1);
    assert.notEqual(f[0], f[1]);
    assert.notEqual(f[1], f[2]);
  });

  it('is deterministic for the same song', () => {
    const a = buildChart(melody(120, 0.15), { difficulty: 'hard' });
    const b = buildChart(melody(120, 0.15), { difficulty: 'hard' });
    assert.deepEqual(a.notes.map((n) => n.lane), b.notes.map((n) => n.lane));
  });

  it('computes lane thresholds as quantiles', () => {
    assert.deepEqual(laneThresholds([1, 2, 3, 4, 5, 6, 7, 8], 4), [3, 5, 7]);
  });

  it('carries beats, tempo and duration through', () => {
    const chart = buildChart(melody(10));
    assert.equal(chart.tempo, 120);
    assert.ok(chart.beats.length > 0);
    assert.ok(chart.duration > chart.notes.at(-1).time);
  });
});

describe('scoring', () => {
  it('classifies timing errors by window', () => {
    assert.equal(judge(0), 'perfect');
    assert.equal(judge(-JUDGEMENTS.perfect.window), 'perfect');
    assert.equal(judge(0.06), 'great');
    assert.equal(judge(-0.12), 'good');
    assert.equal(judge(MISS_WINDOW + 0.001), null);
  });

  it('ramps the multiplier every 10 combo up to x4', () => {
    assert.equal(multiplierFor(0), 1);
    assert.equal(multiplierFor(9), 1);
    assert.equal(multiplierFor(10), 2);
    assert.equal(multiplierFor(35), 4);
    assert.equal(multiplierFor(500), 4);
  });

  it('scores with the multiplier and tracks combo, accuracy and grade', () => {
    const s = new Scorer(12);
    let up = 0;
    for (let i = 0; i < 10; i++) if (s.hit('perfect').multiplierUp) up++;
    assert.equal(s.score, 3000);
    assert.equal(up, 1);
    assert.equal(s.hit('great').points, 400); // x2 now
    assert.equal(s.miss().brokenCombo, 11);
    assert.equal(s.combo, 0);
    const sum = s.summary();
    assert.equal(sum.maxCombo, 11);
    assert.equal(sum.counts.miss, 1);
    assert.ok(Math.abs(sum.accuracy - (10 + 2 / 3) / 12) < 1e-9);
    assert.equal(sum.fullCombo, false);
  });

  it('grades', () => {
    assert.equal(gradeFor(1, 0), 'S');
    assert.equal(gradeFor(0.97, 1), 'A');
    assert.equal(gradeFor(0.85, 3), 'B');
    assert.equal(gradeFor(0.5, 9), 'D');
  });
});

describe('session', () => {
  const chart = {
    notes: [
      { id: 0, time: 1.0, lane: 0, pitch: 440, midi: 69, strength: 1 },
      { id: 1, time: 1.1, lane: 0, pitch: 440, midi: 69, strength: 1 },
      { id: 2, time: 1.5, lane: 2, pitch: 440, midi: 69, strength: 1 },
      { id: 3, time: 2.0, lane: 1, pitch: 440, midi: 69, strength: 1 },
    ],
  };

  it('judges one note per press: the earliest one in its window', () => {
    const s = new GameSession(chart);
    const a = s.press(0, 1.04);
    assert.equal(a.type, 'hit');
    assert.equal(a.note.id, 0);
    assert.equal(a.judgement, 'perfect');
    const b = s.press(0, 1.05);
    assert.equal(b.note.id, 1);
    assert.equal(b.judgement, 'great');
    assert.equal(s.press(0, 1.06).type, 'ghost');
  });

  it('ignores presses far from any note and in the wrong lane', () => {
    const s = new GameSession(chart);
    assert.equal(s.press(3, 1.5).type, 'ghost');
    assert.equal(s.press(2, 1.0).type, 'ghost');
    assert.equal(s.notes[2].state, NoteState.PENDING);
  });

  it('misses notes that pass the window, exactly once', () => {
    const s = new GameSession(chart);
    s.press(0, 1.0);
    assert.equal(s.update(1.1 + MISS_WINDOW - 0.001).length, 0);
    const missed = s.update(1.1 + MISS_WINDOW + 0.001);
    assert.deepEqual(missed.map((m) => m.note.id), [1]);
    assert.equal(missed[0].brokenCombo, 1);
    assert.equal(s.update(1.3).length, 0);
    assert.equal(s.press(0, 1.2).type, 'ghost'); // already missed
  });

  it('finishes when every note is judged, and summarises timing', () => {
    const s = new GameSession(chart);
    s.press(0, 1.02);
    s.press(0, 1.12);
    s.press(2, 1.52);
    s.update(10);
    assert.ok(s.finished);
    const sum = s.summary();
    assert.equal(sum.counts.miss, 1);
    assert.equal(sum.hits, 3);
    assert.ok(Math.abs(sum.meanOffset - 0.02) < 1e-9);
  });
});
