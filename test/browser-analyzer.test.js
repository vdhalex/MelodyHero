// Tests for the in-browser fallback analyzer (public/js/analysis/).
//
// Synthetic songs come from test/helpers/synth.js: enveloped harmonic tones
// with known onsets/pitches (C3..C6, ~3 notes/s, repeated pitches, slurred
// legato transitions, rests) over drum-like transients and white noise.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';

import { analyzeSamples, analyzeAudioBuffer, audioBufferToMono } from '../public/js/analysis/browser-analyzer.js';
import { RealFFT, Yin, mixToMono, decimate, hzToMidi, pickPeaks } from '../public/js/analysis/dsp.js';
import { synthSong, matchNotes, mulberry32 } from './helpers/synth.js';
import { decodeWav } from './helpers/wav.js';

const SAMPLES_DIR = fileURLToPath(new URL('../public/samples/', import.meta.url));

/** Throws unless `a` satisfies the Analysis JSON contract (docs/ARCHITECTURE.md). */
function assertValidAnalysis(a, expectedDuration) {
  assert.equal(a.version, 2);
  assert.equal(a.source, 'browser');
  assert.ok(Number.isFinite(a.duration) && a.duration >= 0, 'duration');
  if (expectedDuration !== undefined) assert.ok(Math.abs(a.duration - expectedDuration) < 0.002, 'duration value');
  assert.ok(a.tempo === null || (Number.isFinite(a.tempo) && a.tempo > 0), 'tempo is null or a positive number');
  assert.ok(Array.isArray(a.beats));
  for (let i = 0; i < a.beats.length; i++) {
    assert.ok(Number.isFinite(a.beats[i]) && a.beats[i] >= 0 && a.beats[i] <= a.duration, 'beat in range');
    if (i) assert.ok(a.beats[i] > a.beats[i - 1], 'beats ascending');
  }
  if (a.tempo === null) assert.equal(a.beats.length, 0, 'no beats without a tempo');
  assert.ok(Array.isArray(a.notes));
  for (let i = 0; i < a.notes.length; i++) {
    const n = a.notes[i];
    for (const k of ['time', 'pitch', 'midi', 'strength']) assert.ok(Number.isFinite(n[k]), `note.${k} finite`);
    assert.ok(n.time >= 0 && n.time <= a.duration, 'note time in range');
    if (i) assert.ok(n.time >= a.notes[i - 1].time, 'notes sorted by time');
    assert.ok(n.pitch > 0, 'pitch > 0');
    assert.ok(Math.abs(n.midi - (69 + 12 * Math.log2(n.pitch / 440))) < 1e-3, 'midi = 69 + 12*log2(pitch/440)');
    assert.ok(n.strength >= 0 && n.strength <= 1, 'strength in 0..1');
  }
  // the JSON must survive a round trip unchanged (no NaN/Infinity/undefined)
  assert.deepEqual(JSON.parse(JSON.stringify(a)), a);
}

function evaluate(song, analysis) {
  const r = matchNotes(song.notes, analysis.notes, 0.05);
  const mean = r.timing.reduce((s, v) => s + v, 0) / Math.max(1, r.timing.length);
  return { ...r, meanOffsetMs: mean * 1000 };
}

const fmt = (r) => `P=${r.precision.toFixed(3)} R=${r.recall.toFixed(3)} pitch=${r.pitchAccuracy.toFixed(3)} ` +
  `mean offset=${r.meanOffsetMs.toFixed(1)} ms`;

function fakeAudioBuffer(channels, sampleRate) {
  return {
    numberOfChannels: channels.length,
    sampleRate,
    length: channels[0].length,
    duration: channels[0].length / sampleRate,
    getChannelData: (c) => channels[c],
    copyFromChannel: (dest, c) => dest.set(channels[c].subarray(0, dest.length)),
  };
}

// ---------------------------------------------------------------------------

describe('dsp building blocks', () => {
  test('RealFFT matches a naive DFT and inverts exactly', () => {
    const rand = mulberry32(3);
    for (const n of [4, 16, 256]) {
      const fft = new RealFFT(n);
      const x = Float64Array.from({ length: n }, () => rand() * 2 - 1);
      const re = new Float64Array(n / 2 + 1);
      const im = new Float64Array(n / 2 + 1);
      fft.forward(x, re, im);
      for (let k = 0; k <= n / 2; k++) {
        let r = 0, i = 0;
        for (let j = 0; j < n; j++) {
          r += x[j] * Math.cos((2 * Math.PI * j * k) / n);
          i -= x[j] * Math.sin((2 * Math.PI * j * k) / n);
        }
        assert.ok(Math.abs(r - re[k]) < 1e-9 && Math.abs(i - im[k]) < 1e-9, `bin ${k} of ${n}`);
      }
      const back = new Float64Array(n);
      fft.inverse(re, im, back);
      for (let j = 0; j < n; j++) assert.ok(Math.abs(back[j] - x[j]) < 1e-12);
    }
  });

  test('YIN finds the pitch of harmonic tones from C2 to C7 within 0.1 semitone', () => {
    const sr = 22050;
    const yin = new Yin(sr);
    for (let midi = 36; midi <= 96; midi++) {
      const f0 = 440 * 2 ** ((midi - 69) / 12);
      const x = new Float32Array(4096);
      for (let i = 0; i < x.length; i++) {
        let v = 0;
        for (let h = 1; h <= 6 && h * f0 < sr / 2; h++) v += Math.sin((2 * Math.PI * f0 * h * i) / sr + h) / h;
        x[i] = 0.3 * v;
      }
      const { f0: est } = yin.estimate(x, 200);
      assert.ok(Math.abs(hzToMidi(est) - midi) < 0.1, `midi ${midi}: got ${hzToMidi(est)}`);
    }
  });

  test('mono mixdown averages channels; decimation keeps in-band tones', () => {
    const mono = mixToMono([Float32Array.of(1, 0, -1), Float32Array.of(0, 1, 1)]);
    assert.deepEqual(Array.from(mono), [0.5, 0.5, 0]);
    const sr = 44100;
    const x = Float32Array.from({ length: sr }, (_, i) => Math.sin((2 * Math.PI * 1000 * i) / sr));
    const y = decimate(x, 2);
    assert.equal(y.length, sr / 2);
    let peak = 0;
    for (let i = 1000; i < y.length - 1000; i++) peak = Math.max(peak, Math.abs(y[i]));
    assert.ok(Math.abs(peak - 1) < 0.01, `1 kHz amplitude after decimation: ${peak}`);
  });

  test('peak picking honours the minimum spacing', () => {
    const env = new Float32Array(100);
    env[20] = 1; env[22] = 0.8; env[60] = 0.9;
    assert.deepEqual(pickPeaks(env, { preMax: 1, postMax: 1, wait: 5, delta: 0.1 }), [20, 60]);
  });
});

describe('analyzeSamples on synthetic melodies', () => {
  const configs = [
    { name: 'melody + drums + noise (90 BPM)', seed: 1, bpm: 90 },
    { name: 'melody + drums + noise (128 BPM, more repeats and slurs)', seed: 4, bpm: 128, repeatProb: 0.3, legatoProb: 0.4 },
    { name: 'melody + loud drums + -20 dB noise, 48 kHz', seed: 6, bpm: 104, drumLevel: 0.4, noiseDb: -20, sampleRate: 48000 },
  ];
  for (const cfg of configs) {
    test(`${cfg.name}: onsets P/R >= 0.9 within ±50 ms, pitch within ±0.5 st for >= 90%`, (t) => {
      const { name, ...opts } = cfg;
      const song = synthSong({ seconds: 30, ...opts });
      const a = analyzeSamples(song.samples, song.sampleRate);
      assertValidAnalysis(a, song.samples.length / song.sampleRate);
      const r = evaluate(song, a);
      t.diagnostic(`${song.notes.length} reference notes, ${a.notes.length} detected: ${fmt(r)}, tempo ${a.tempo}`);
      assert.ok(r.precision >= 0.9, `precision ${r.precision}`);
      assert.ok(r.recall >= 0.9, `recall ${r.recall}`);
      assert.ok(r.pitchAccuracy >= 0.9, `pitch accuracy ${r.pitchAccuracy}`);
      // the material really covers what it claims to
      const midis = song.notes.map((n) => n.midi);
      assert.equal(Math.min(...midis), 48);
      assert.equal(Math.max(...midis), 84);
      assert.ok(song.notes.some((n, i) => i && n.midi === song.notes[i - 1].midi), 'has repeated pitches');
      assert.ok(song.notes.some((n) => n.legato), 'has slurred transitions');
    });
  }

  test('tempo is found (up to a factor of two) and beats form a grid', () => {
    const song = synthSong({ seconds: 30, seed: 2, bpm: 96 });
    const a = analyzeSamples(song.samples, song.sampleRate);
    assert.notEqual(a.tempo, null);
    const ratio = a.tempo / song.bpm;
    assert.ok([0.5, 1, 2].some((k) => Math.abs(ratio / k - 1) < 0.02), `tempo ${a.tempo} vs ${song.bpm}`);
    assert.ok(a.beats.length > 10);
    const period = 60 / a.tempo;
    for (let i = 1; i < a.beats.length; i++) assert.ok(Math.abs(a.beats[i] - a.beats[i - 1] - period) < 0.003);
  });

  test('strength is normalised: the strongest onset is 1', () => {
    const song = synthSong({ seconds: 15, seed: 3 });
    const a = analyzeSamples(song.samples, song.sampleRate);
    assert.equal(Math.max(...a.notes.map((n) => n.strength)), 1);
  });
});

describe('edge cases', () => {
  test('silence gives zero notes, no tempo, no beats', () => {
    const a = analyzeSamples(new Float32Array(44100 * 5), 44100);
    assertValidAnalysis(a, 5);
    assert.equal(a.notes.length, 0);
    assert.equal(a.tempo, null);
    assert.deepEqual(a.beats, []);
  });

  test('near-silent noise (-90 dBFS) gives zero notes', () => {
    const rand = mulberry32(9);
    const x = Float32Array.from({ length: 44100 * 4 }, () => (rand() * 2 - 1) * 3e-5);
    const a = analyzeSamples(x, 44100);
    assertValidAnalysis(a);
    assert.equal(a.notes.length, 0);
  });

  test('empty, tiny and non-finite input stay valid', () => {
    assertValidAnalysis(analyzeSamples(new Float32Array(0), 44100), 0);
    assertValidAnalysis(analyzeSamples(new Float32Array(100).fill(0.5), 8000));
    const x = synthSong({ seconds: 3, seed: 5, drums: false }).samples;
    x[1000] = NaN;
    x[2000] = Infinity;
    assertValidAnalysis(analyzeSamples(x, 44100));
    assert.throws(() => analyzeSamples(new Float32Array(10), 0), RangeError);
  });

  test('a lone sustained tone gives one note, a pure tone without a fundamental partner too', () => {
    const sr = 44100;
    const x = new Float32Array(sr * 2);
    for (let i = sr / 2; i < sr * 1.5; i++) x[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / sr) * Math.min(1, (i - sr / 2) / 200);
    const a = analyzeSamples(x, sr);
    assert.equal(a.notes.length, 1);
    assert.ok(Math.abs(a.notes[0].time - 0.5) < 0.03);
    assert.ok(Math.abs(a.notes[0].midi - 69) < 0.1);
  });
});

describe('bundled samples', () => {
  const scale = `${SAMPLES_DIR}c-major-scale.wav`;
  test('c-major-scale.wav gives a mostly ascending pitch sequence', { skip: !existsSync(scale) && 'sample missing' }, (t) => {
    const wav = decodeWav(readFileSync(scale));
    const a = analyzeSamples(mixToMono(wav.channels), wav.sampleRate);
    assertValidAnalysis(a);
    const midis = a.notes.map((n) => n.midi);
    t.diagnostic(`notes: ${midis.map((m) => m.toFixed(2)).join(', ')}`);
    assert.ok(midis.length >= 3, 'at least three notes');
    let ascending = 0;
    for (let i = 1; i < midis.length; i++) if (midis[i] >= midis[i - 1] - 0.5) ascending++;
    assert.ok(ascending / (midis.length - 1) >= 0.75, 'mostly non-descending');
    assert.ok(midis[midis.length - 1] > midis[0], 'ends higher than it starts');
  });

  // Reported, not asserted: the demo song is produced elsewhere and may change.
  const song = `${SAMPLES_DIR}lantern-run.wav`;
  const truth = `${SAMPLES_DIR}lantern-run.truth.json`;
  test('lantern-run.wav accuracy against its ground truth (diagnostic)', { skip: !(existsSync(song) && existsSync(truth)) && 'demo song missing' }, (t) => {
    const wav = decodeWav(readFileSync(song));
    const ref = JSON.parse(readFileSync(truth, 'utf8'));
    const a = analyzeSamples(mixToMono(wav.channels), wav.sampleRate);
    assertValidAnalysis(a);
    const r = evaluate({ notes: ref }, a);
    t.diagnostic(`${ref.length} reference notes, ${a.notes.length} detected: ${fmt(r)}, tempo ${a.tempo}`);
  });
});

describe('performance', () => {
  test('a 3-minute 44.1 kHz song analyses in under 3 s', (t) => {
    // 30 s of synthetic song tiled six times (synthesis is the slow part here)
    const part = synthSong({ seconds: 29, seed: 8, bpm: 100 }).samples;
    const sr = 44100;
    const x = new Float32Array(sr * 180);
    for (let o = 0; o < x.length; o += part.length) x.set(part.subarray(0, Math.min(part.length, x.length - o)), o);
    const t0 = performance.now();
    const a = analyzeSamples(x, sr);
    const ms = performance.now() - t0;
    t.diagnostic(`3-minute analysis took ${ms.toFixed(0)} ms (${a.notes.length} notes)`);
    assertValidAnalysis(a, 180);
    assert.ok(ms < 3000, `took ${ms.toFixed(0)} ms`);
  });
});

describe('analyzeAudioBuffer', () => {
  const song = synthSong({ seconds: 8, seed: 12 });
  // a stereo buffer: the melody on both channels with different noise
  const rand = mulberry32(77);
  const left = Float32Array.from(song.samples, (v) => v + (rand() - 0.5) * 1e-3);
  const right = Float32Array.from(song.samples, (v) => v + (rand() - 0.5) * 1e-3);
  const expected = analyzeSamples(mixToMono([left, right]), song.sampleRate);

  async function withWorker(WorkerClass, fn) {
    const saved = globalThis.Worker;
    globalThis.Worker = WorkerClass;
    try {
      return await fn();
    } finally {
      if (saved === undefined) delete globalThis.Worker;
      else globalThis.Worker = saved;
    }
  }

  test('mixes to mono without touching the buffer', () => {
    const buf = fakeAudioBuffer([left, right], song.sampleRate);
    const mono = audioBufferToMono(buf);
    assert.equal(mono.length, left.length);
    assert.ok(Math.abs(mono[5000] - (left[5000] + right[5000]) / 2) < 1e-7);
    assert.notEqual(mono.buffer, left.buffer);
  });

  test('runs on the main thread when Worker is unavailable, reporting progress', async () => {
    assert.equal(typeof globalThis.Worker, 'undefined');
    const progress = [];
    const a = await analyzeAudioBuffer(fakeAudioBuffer([left, right], song.sampleRate), { onProgress: (p) => progress.push(p) });
    assert.deepEqual(a, expected);
    assert.equal(progress[0], 0);
    assert.equal(progress[progress.length - 1], 1);
    for (let i = 1; i < progress.length; i++) assert.ok(progress[i] >= progress[i - 1]);
  });

  test('runs in the module worker (worker_threads stand-in), transferring the samples', async () => {
    const created = [];
    const a = await withWorker(makeWorkerShim(created), () => {
      const progress = [];
      return analyzeAudioBuffer(fakeAudioBuffer([left, right], song.sampleRate), { onProgress: (p) => progress.push(p) })
        .then((res) => {
          assert.ok(progress.length > 3 && progress[progress.length - 1] === 1);
          return res;
        });
    });
    assert.equal(created.length, 1);
    assert.equal(created[0].options.type, 'module');
    assert.match(String(created[0].url), /analysis-worker\.js$/);
    assert.equal(created[0].transferred, true, 'samples buffer transferred');
    assert.ok(created[0].terminated, 'worker terminated after use');
    assert.deepEqual(a, expected);
  });

  test('falls back to the main thread when the worker cannot be created or fails to load', async () => {
    class Throwing { constructor() { throw new Error('blocked by CSP'); } }
    assert.deepEqual(await withWorker(Throwing, () => analyzeAudioBuffer(fakeAudioBuffer([left], song.sampleRate))),
      analyzeSamples(left, song.sampleRate));
    class FailsToLoad {
      constructor() { setTimeout(() => this.onerror && this.onerror({ message: 'module workers unsupported', preventDefault() {} }), 5); }
      postMessage() {}
      terminate() {}
    }
    assert.deepEqual(await withWorker(FailsToLoad, () => analyzeAudioBuffer(fakeAudioBuffer([left], song.sampleRate))),
      analyzeSamples(left, song.sampleRate));
  });

  test('supports AbortSignal (before start, on the main thread, and in the worker)', async () => {
    const buf = fakeAudioBuffer([left, right], song.sampleRate);
    await assert.rejects(analyzeAudioBuffer(buf, { signal: AbortSignal.abort() }), { name: 'AbortError' });

    const c1 = new AbortController();
    await assert.rejects(
      analyzeAudioBuffer(buf, { signal: c1.signal, onProgress: (p) => { if (p > 0.2) c1.abort(); } }),
      { name: 'AbortError' },
    );

    const created = [];
    const c2 = new AbortController();
    await withWorker(makeWorkerShim(created), () => assert.rejects(
      analyzeAudioBuffer(buf, { signal: c2.signal, onProgress: (p) => { if (p > 0) c2.abort(); } }),
      { name: 'AbortError' },
    ));
    assert.ok(created[0].terminated, 'worker terminated on abort');
  });
});

/**
 * A minimal Web Worker stand-in on top of worker_threads, enough to run the
 * module worker entry: `self.addEventListener('message')`, `self.postMessage`,
 * transfer lists, and messages queued until the module has been evaluated.
 */
function makeWorkerShim(created) {
  return class WorkerShim {
    constructor(url, options = {}) {
      this.url = url;
      this.options = options;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
      this.transferred = false;
      this.terminated = false;
      created.push(this);
      const bootstrap = `
        const { parentPort, workerData } = require('node:worker_threads');
        const listeners = [];
        const queue = [];
        let ready = false;
        globalThis.self = globalThis;
        globalThis.postMessage = (msg, transfer) => parentPort.postMessage(msg, transfer);
        globalThis.addEventListener = (type, fn) => { if (type === 'message') listeners.push(fn); };
        const deliver = (data) => { for (const fn of listeners) fn({ data }); };
        parentPort.on('message', (data) => (ready ? deliver(data) : queue.push(data)));
        import(workerData.url).then(() => { ready = true; queue.splice(0).forEach(deliver); });
      `;
      this.worker = new NodeWorker(bootstrap, { eval: true, workerData: { url: String(url) } });
      this.worker.on('message', (data) => this.onmessage && this.onmessage({ data }));
      this.worker.on('error', (err) => this.onerror && this.onerror({ message: err.message, preventDefault() {} }));
    }

    postMessage(msg, transfer) {
      this.worker.postMessage(msg, transfer);
      this.transferred = Boolean(transfer && transfer.length && msg.samples && msg.samples.byteLength === 0);
    }

    terminate() {
      this.terminated = true;
      this.worker.terminate();
    }
  };
}
