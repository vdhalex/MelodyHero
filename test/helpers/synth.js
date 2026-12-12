// Deterministic synthetic test material for the browser analyzer: a melody of
// enveloped harmonic tones with known onsets and pitches, optionally over drum-
// like transients and broadband noise.

/** Small fast seeded PRNG (mulberry32). Returns () => [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);
const C_MAJOR = [0, 2, 4, 5, 7, 9, 11];

function pickWeighted(rand, entries) {
  let total = 0;
  for (const [, w] of entries) total += w;
  let r = rand() * total;
  for (const [v, w] of entries) {
    r -= w;
    if (r <= 0) return v;
  }
  return entries[entries.length - 1][0];
}

/**
 * Compose a melody on a 16th-note grid.
 * Each note: { time, duration, midi, legato } where `legato` means the note is
 * slurred from the previous one (same voice, no new attack, pitch just moves).
 */
export function composeMelody({
  seed = 1, bpm = 90, seconds = 30, minMidi = 48, maxMidi = 84,
  restProb = 0.1, repeatProb = 0.15, legatoProb = 0.25, leapProb = 0.12, startTime = 0.5,
} = {}) {
  const rand = mulberry32(seed);
  const slot = 60 / bpm / 4;
  const scale = [];
  for (let m = minMidi; m <= maxMidi; m++) if (C_MAJOR.includes(((m % 12) + 12) % 12)) scale.push(m);
  let idx = Math.floor(scale.length / 2);
  const notes = [];
  let t = startTime;
  let prevEnd = -1;
  let prevMidi = null;
  // visit the extremes early so every test covers the whole C3..C6 range
  const forced = [0, scale.length - 1];
  while (t < startTime + seconds) {
    if (notes.length > 0 && rand() < restProb) {
      t += slot * pickWeighted(rand, [[1, 0.3], [2, 0.4], [4, 0.3]]);
      prevEnd = -1;
      continue;
    }
    const slots = pickWeighted(rand, [[1, 0.15], [2, 0.6], [3, 0.2], [4, 0.05]]);
    let midi;
    if (forced.length && notes.length % 6 === 3) {
      idx = forced.shift();
    } else if (prevMidi !== null && rand() < repeatProb) {
      // keep idx: repeated pitch
    } else if (rand() < leapProb) {
      idx += (rand() < 0.5 ? -1 : 1) * (4 + Math.floor(rand() * 4));
    } else {
      let step = 0;
      while (step === 0) step = Math.floor(rand() * 7) - 3;
      idx += step;
    }
    if (idx < 0) idx = -idx;
    if (idx >= scale.length) idx = 2 * (scale.length - 1) - idx;
    idx = Math.max(0, Math.min(scale.length - 1, idx));
    midi = scale[idx];
    const contiguous = Math.abs(prevEnd - t) < 1e-9;
    // repeated pitches are always re-articulated; slurs need a pitch change
    const legato = contiguous && prevMidi !== null && midi !== prevMidi && rand() < legatoProb;
    notes.push({ time: t, duration: slots * slot, midi, legato });
    prevMidi = midi;
    t += slots * slot;
    prevEnd = t;
  }
  return { notes, bpm, slot };
}

/**
 * Render notes as harmonic tones. Legato notes continue the previous voice
 * (phase-continuous, 10 ms glide, no new attack); others get their own
 * attack/decay/release envelope and stop ~12% before their nominal end.
 */
export function renderMelody(notes, sampleRate, totalSeconds, { seed = 7, harmonics = 8, vibratoCents = 12, level = 0.3 } = {}) {
  const rand = mulberry32(seed);
  const out = new Float32Array(Math.ceil(totalSeconds * sampleRate));
  // group into voices: a voice starts at a non-legato note and absorbs the following legato notes
  const voices = [];
  for (const n of notes) {
    if (n.legato && voices.length) voices[voices.length - 1].push(n);
    else voices.push([n]);
  }
  for (let v = 0; v < voices.length; v++) {
    const voice = voices[v];
    const t0 = voice[0].time;
    const last = voice[voice.length - 1];
    const gateEnd = last.time + last.duration * 0.88;
    const release = 0.04;
    // monophonic instrument: the next note cuts off this one's release (5 ms fade)
    const cut = v + 1 < voices.length ? voices[v + 1][0].time : Infinity;
    const i0 = Math.round(t0 * sampleRate);
    const i1 = Math.min(out.length, Math.round(Math.min(gateEnd + release, cut) * sampleRate));
    const tilt = 0.8 + 0.6 * rand();
    const amps = Array.from({ length: harmonics }, (_, h) => 1 / (h + 1) ** tilt);
    const phases = Array.from({ length: harmonics }, () => rand() * 2 * Math.PI);
    const vibRate = 4.5 + rand() * 1.5;
    const velocity = 0.7 + 0.3 * rand();
    let vi = 0;
    let freq = midiToHz(voice[0].midi);
    let phase = 0;
    const glide = 0.01;
    for (let i = i0; i < i1; i++) {
      const t = i / sampleRate;
      while (vi + 1 < voice.length && t >= voice[vi + 1].time) vi++;
      const target = midiToHz(voice[vi].midi);
      const since = t - voice[vi].time;
      if (vi > 0 && since < glide) {
        const from = midiToHz(voice[vi - 1].midi);
        freq = from * (target / from) ** (since / glide);
      } else {
        freq = target;
      }
      const vib = 2 ** ((vibratoCents / 1200) * Math.sin(2 * Math.PI * vibRate * (t - t0)) * Math.min(1, (t - t0) / 0.3));
      phase += (2 * Math.PI * freq * vib) / sampleRate;
      const dt = t - t0;
      let env;
      if (dt < 0.008) env = dt / 0.008;
      else env = 0.65 + 0.35 * Math.exp(-(dt - 0.008) / 0.08);
      env *= Math.exp(-dt / 3);
      if (t > gateEnd) env *= Math.max(0, 1 - (t - gateEnd) / release);
      if (t > cut - 0.005) env *= Math.max(0, (cut - t) / 0.005);
      let v = 0;
      for (let h = 0; h < harmonics; h++) {
        if (freq * (h + 1) * vib >= sampleRate * 0.45) break;
        v += amps[h] * Math.sin(phase * (h + 1) + phases[h]);
      }
      out[i] += level * velocity * env * v;
    }
  }
  return out;
}

/** Drum-like transients: kick on beats 1 & 3, snare on 2 & 4, hi-hat on 8ths. */
export function renderDrums(sampleRate, totalSeconds, { bpm = 90, start = 0.5, seed = 11, level = 0.3 } = {}) {
  const rand = mulberry32(seed);
  const out = new Float32Array(Math.ceil(totalSeconds * sampleRate));
  const beat = 60 / bpm;
  const add = (t, len, fn) => {
    const i0 = Math.round(t * sampleRate);
    const n = Math.min(out.length - i0, Math.round(len * sampleRate));
    for (let i = 0; i < n; i++) out[i0 + i] += fn(i / sampleRate);
  };
  let hpPrev = 0;
  for (let k = 0; start + k * beat / 2 < totalSeconds - 0.3; k++) {
    const t = start + (k * beat) / 2;
    const beatIdx = k / 2;
    // hi-hat: high-passed noise, 25 ms decay
    const hv = level * 0.35 * (0.6 + 0.4 * rand());
    add(t, 0.12, (s) => {
      const w = rand() * 2 - 1;
      const hp = w - hpPrev;
      hpPrev = w;
      return hv * 0.5 * hp * Math.exp(-s / 0.025);
    });
    if (k % 2 === 0) {
      if (beatIdx % 2 === 0) {
        // kick: decaying sine sweep 120 -> 45 Hz
        let ph = 0;
        add(t, 0.35, (s) => {
          const f = 45 + 75 * Math.exp(-s / 0.04);
          ph += (2 * Math.PI * f) / sampleRate;
          return level * 0.9 * Math.sin(ph) * Math.exp(-s / 0.12);
        });
      } else {
        // snare: noise burst + 185 Hz body
        add(t, 0.25, (s) => level * 0.5 * ((rand() * 2 - 1) * Math.exp(-s / 0.06) + 0.6 * Math.sin(2 * Math.PI * 185 * s) * Math.exp(-s / 0.04)));
      }
    }
  }
  return out;
}

/**
 * Accompaniment under the melody: a bass line on beats 1 and 3 (C2..B2,
 * sine plus 2nd/3rd harmonics) and a sustained, slightly detuned pad triad
 * (C3..B3) per bar, cycling I-vi-IV-V in C major.
 */
export function renderAccompaniment(sampleRate, totalSeconds, { bpm = 90, start = 0.5, seed = 5, level = 0.3 } = {}) {
  const rand = mulberry32(seed);
  const out = new Float32Array(Math.ceil(totalSeconds * sampleRate));
  const beat = 60 / bpm;
  const bar = 4 * beat;
  const progression = [[0, 4, 7], [9, 12, 16], [5, 9, 12], [7, 11, 14]]; // C Am F G
  const tone = (t0, dur, midi, partials, attack, decay, gain) => {
    const f = 440 * 2 ** ((midi - 69) / 12);
    const i0 = Math.round(t0 * sampleRate);
    const n = Math.min(out.length - i0, Math.round((dur + 0.08) * sampleRate));
    const ph = rand() * 2 * Math.PI;
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      let env = Math.min(1, t / attack) * Math.exp(-t / decay);
      if (t > dur) env *= Math.max(0, 1 - (t - dur) / 0.08);
      let v = 0;
      for (let h = 0; h < partials.length; h++) v += partials[h] * Math.sin(2 * Math.PI * f * (h + 1) * t + ph * (h + 1));
      out[i0 + i] += gain * env * v;
    }
  };
  for (let b = 0; start + b * bar < totalSeconds - 0.5; b++) {
    const t = start + b * bar;
    const chord = progression[b % progression.length];
    // bass: root on beat 1, root or fifth on beat 3
    tone(t, beat * 1.8, 36 + chord[0] % 12, [1, 0.35, 0.15], 0.01, 0.8, level * 0.7);
    tone(t + 2 * beat, beat * 1.8, 36 + (rand() < 0.5 ? chord[0] : chord[0] + 7) % 12, [1, 0.35, 0.15], 0.01, 0.8, level * 0.7);
    // pad: triad around C3..B3, three detuned voices per tone, slow swell
    for (const iv of chord) {
      const m = 48 + (iv % 12);
      for (const detune of [-0.08, 0, 0.08]) tone(t, bar - 0.05, m + detune, [1, 0.4, 0.2, 0.1], 0.15, 6, level * 0.12);
    }
  }
  return out;
}

/**
 * A full synthetic test song. Returns { samples, sampleRate, notes, bpm, duration }.
 * notes: [{ time, midi }] ground truth onsets/pitches.
 */
export function synthSong({
  sampleRate = 44100, seconds = 30, seed = 1, bpm = 90, drums = true, noiseDb = -30, drumLevel = 0.25,
  melodyLevel = 0.3, accompaniment = 0, ...melodyOpts
} = {}) {
  const { notes } = composeMelody({ seed, bpm, seconds, ...melodyOpts });
  const total = (notes.length ? notes[notes.length - 1].time + notes[notes.length - 1].duration : 0) + 1;
  const samples = renderMelody(notes, sampleRate, total, { seed: seed * 31 + 7, level: melodyLevel });
  if (drums) {
    const d = renderDrums(sampleRate, total, { bpm, seed: seed * 17 + 3, level: drumLevel });
    for (let i = 0; i < samples.length; i++) samples[i] += d[i];
  }
  if (accompaniment > 0) {
    const a = renderAccompaniment(sampleRate, total, { bpm, seed: seed * 13 + 1, level: accompaniment });
    for (let i = 0; i < samples.length; i++) samples[i] += a[i];
  }
  if (noiseDb !== null && noiseDb !== undefined) {
    // white noise relative to the melody RMS
    let e = 0;
    for (let i = 0; i < samples.length; i++) e += samples[i] * samples[i];
    const rms = Math.sqrt(e / samples.length);
    const g = rms * 10 ** (noiseDb / 20) * Math.sqrt(3);
    const rand = mulberry32(seed * 101 + 5);
    for (let i = 0; i < samples.length; i++) samples[i] += g * (rand() * 2 - 1);
  }
  return { samples, sampleRate, notes, bpm, duration: samples.length / sampleRate };
}

/**
 * One-to-one matching of detected onsets to reference onsets within `tol`
 * seconds (greedy by smallest time difference).
 */
export function matchNotes(reference, detected, tol = 0.05) {
  const pairs = [];
  for (let i = 0; i < reference.length; i++) {
    for (let j = 0; j < detected.length; j++) {
      const d = Math.abs(reference[i].time - detected[j].time);
      if (d <= tol) pairs.push([d, i, j]);
    }
  }
  pairs.sort((a, b) => a[0] - b[0]);
  const usedR = new Set();
  const usedD = new Set();
  const matches = [];
  for (const [, i, j] of pairs) {
    if (usedR.has(i) || usedD.has(j)) continue;
    usedR.add(i);
    usedD.add(j);
    matches.push({ ref: reference[i], det: detected[j] });
  }
  const precision = detected.length ? matches.length / detected.length : reference.length ? 0 : 1;
  const recall = reference.length ? matches.length / reference.length : 1;
  const pitchOk = matches.filter((m) => Math.abs(m.det.midi - m.ref.midi) <= 0.5).length;
  const pitchAccuracy = matches.length ? pitchOk / matches.length : 0;
  const timing = matches.map((m) => m.det.time - m.ref.time);
  return { matches, precision, recall, pitchAccuracy, timing, missed: reference.filter((_, i) => !usedR.has(i)), extra: detected.filter((_, j) => !usedD.has(j)) };
}
