// In-browser fallback melody analyzer. Produces the same Analysis JSON as the
// Python analyzer (docs/ARCHITECTURE.md), with "source": "browser".
//
//   analyzeSamples(mono, sampleRate, { onProgress, signal })  -> Analysis  (sync, pure)
//   analyzeAudioBuffer(audioBuffer, { onProgress, signal })   -> Promise<Analysis>
//
// analyzeAudioBuffer runs the work in a module Web Worker and falls back to the
// main thread when a worker cannot be started.

import {
  resampleForAnalysis, analyzeFrames, spectralFlux, harmonicMask, highpass, pickPeaks, parabolicPeak, percentile,
  median, Yin, hzToMidi, midiToHz, estimateTempo, beatGrid, mixToMono, RealFFT, hannWindow,
} from './dsp.js';

export const ANALYSIS_VERSION = 2;

const ANALYSIS_RATE = 22050;

/** Tuned on synthetic material (see test/browser-analyzer.test.js). */
export const DEFAULT_PARAMS = Object.freeze({
  fluxFmin: 100,          // Hz; below this live kick drums and bass, not melody partials
  fluxFmax: 8000,
  bandsPerOctave: 24,
  hpss: true,             // suppress percussive energy before the spectral flux
  hpssTimeRadius: 6,      // frames (~70 ms)
  hpssFreqRadius: 8,      // bands
  fluxGain: 100,
  fluxLag: 2,
  delta: 0.08,
  onsetOffset: -0.010,    // s; measured detection latency
  gateDb: -35,            // drop onsets this far below the song's loud level
  yinHighpass: 100,       // Hz; keeps kick drums and bass out of the YIN frames
  yinFmin: 65,
  yinFmax: 2100,
  yinThreshold: 0.15,
  yinMaxAperiodicity: 0.3,
  yinHop: 0.01,           // s between YIN frames after an onset
  minPitchFrames: 4,      // a pitch needs this many agreeing YIN frames...
  minPitchFraction: 0.5,  // ...or this fraction of the frames tried
  reattackRatio: 2,       // same-pitch onset needs this much partial-energy rise
  reattackBefore: [4, 2], // frames before the onset peak where the dip is looked for
  minClusterFraction: 0.2, // secondary YIN pitch clusters considered as candidates
  heldShare: 0.5,         // a held note "continues" unless something else rose twice as much
  strongShare: 0.8,       // candidates within this share of the best rise compete on height
  peakSeparation: 1.5,    // semitones; weaker salience peaks closer than this are merged
  agreeSemitones: 1,      // a YIN cluster this close to the chosen candidate supplies the pitch
  riseCap: 2,             // per-partial rise cap: a note needs several partials, a drum has one
  minSalience: 1.5,       // rise needed to trust the salience over YIN
  minSalienceWeak: 0,     // below minSalience, YIN alone needs at least this much rise
  minSalienceUnvoiced: 3, // rise needed to accept an onset YIN found no pitch for
  minRefinedFraction: 0.3,
  salienceHarmonics: 10,
  salienceDecay: 0.8,
  riseBefore: [-0.045, -0.03], // s around the onset: reference spectra (averaged)...
  riseAfter: [0.03, 0.045, 0.06], // ...and attack spectra (max)
  refineMaxAperiodicity: 0.6,
  registerMinNotes: 8,
  registerSpan: 24,       // notes further below the median note than this are dropped
  unconfirmedRegisterSpan: 12,
});

const round = (v, digits) => {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
};

function abortError() {
  if (typeof DOMException === 'function') return new DOMException('Analysis aborted', 'AbortError');
  const err = new Error('Analysis aborted');
  err.name = 'AbortError';
  return err;
}

function emptyAnalysis(duration) {
  return { version: ANALYSIS_VERSION, source: 'browser', duration: round(duration, 3), tempo: null, beats: [], notes: [] };
}

/**
 * Summarise the YIN frames after an onset into one pitch (MIDI, fractional),
 * or null if there is no confident, stable pitch. Frames vote for every frame
 * within half a semitone; earlier and more periodic frames weigh more, since
 * later frames are likelier to be polluted by whatever comes next.
 */
function notePitch(est, tried, P, prevMidi) {
  if (est.length === 0 || tried === 0) return null;
  const weight = (e) => (1 - Math.min(0.9, e.ap)) / (1 + 0.15 * Math.max(0, e.idx - 4));
  const near = (m, list = est) => list.filter((e) => Math.abs(e.midi - m) <= 0.5);
  // greedy clustering: densest (weighted) half-semitone neighbourhood first
  const clusters = [];
  let rest = est.slice();
  while (rest.length) {
    let best = 0, bestSupport = -1;
    for (let i = 0; i < rest.length; i++) {
      let support = 0;
      for (const e of rest) if (Math.abs(e.midi - rest[i].midi) <= 0.5) support += weight(e);
      if (support > bestSupport) { bestSupport = support; best = i; }
    }
    const members = near(rest[best].midi, rest);
    clusters.push({ midi: median(members.map((e) => e.midi)), count: members.length, support: bestSupport });
    rest = rest.filter((e) => !members.includes(e));
  }
  const top = clusters[0];
  if (top.count < Math.min(P.minPitchFrames, tried) && top.count < P.minPitchFraction * tried) return null;
  const kept = clusters.filter((c, i) => i === 0 || c.count >= Math.max(2, P.minClusterFraction * tried));
  // A short pitched transient (drum body) over a held note: the early frames
  // show the transient, the rest of the window is back on the held pitch.
  if (prevMidi !== null && Math.abs(top.midi - prevMidi) > 0.5) {
    const half = Math.floor(tried / 2);
    const tail = est.filter((e) => e.idx >= half);
    const held = near(prevMidi, tail);
    const main = near(top.midi, tail);
    if (held.length >= 2 && held.length > main.length) {
      return { midi: median(near(prevMidi).map((e) => e.midi)), held: true, clusters: kept };
    }
  }
  return { midi: top.midi, held: false, clusters: kept };
}

/**
 * Analyse mono samples. Synchronous and free of DOM/Worker dependencies.
 * @param {Float32Array} channelData mono samples (-1..1)
 * @param {number} sampleRate Hz
 * @param {{ onProgress?: (p: number) => void, signal?: AbortSignal }} [options]
 */
export function analyzeSamples(channelData, sampleRate, { onProgress, signal, params, debug } = {}) {
  const P = { ...DEFAULT_PARAMS, ...params };
  if (!channelData || typeof channelData.length !== 'number') throw new TypeError('analyzeSamples: channelData must be a Float32Array');
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) throw new RangeError('analyzeSamples: invalid sampleRate');
  let lastReported = -1;
  const progress = (p) => {
    if (signal && signal.aborted) throw abortError();
    if (!onProgress) return;
    p = Math.max(0, Math.min(1, p));
    if (p === 1 || p - lastReported >= 0.01) {
      lastReported = p;
      onProgress(p);
    }
  };
  progress(0);
  const duration = channelData.length / sampleRate;

  // --- 1. resample to ~22 kHz, sanitise, normalise loudness ----------------
  let { samples: x, sampleRate: sr } = resampleForAnalysis(channelData, sampleRate, ANALYSIS_RATE);
  if (x === channelData) x = Float32Array.from(channelData);
  for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) x[i] = 0;
  progress(0.08);

  const hop = Math.max(32, Math.round(sr * 0.0116));
  const nFft = 2 ** Math.round(Math.log2(sr * 0.0464));
  const frameRate = sr / hop;

  // loudness reference: 95th percentile of block RMS
  const block = hop;
  const nBlocks = Math.floor(x.length / block);
  const blockRms = new Float32Array(nBlocks);
  for (let b = 0; b < nBlocks; b++) {
    let e = 0;
    for (let i = b * block, end = i + block; i < end; i++) e += x[i] * x[i];
    blockRms[b] = Math.sqrt(e / block);
  }
  const ref = nBlocks ? percentile(blockRms, 95) : 0;
  if (!(ref > 1e-4)) {
    progress(1);
    return emptyAnalysis(duration);
  }
  const gain = 0.1 / ref; // reference level -> -20 dBFS RMS
  for (let i = 0; i < x.length; i++) x[i] *= gain;
  progress(0.1);

  // --- 2. spectrogram, onset envelopes -------------------------------------
  const { bands, nBands, rms, frames, filters } = analyzeFrames(x, sr, {
    nFft, hop, fmin: 30, fmax: P.fluxFmax, bandsPerOctave: P.bandsPerOctave,
    onProgress: progress, progressFrom: 0.1, progressTo: 0.4,
  });
  const binHz = sr / nFft;
  const bandHz = filters.map(({ start, weights }) => {
    let best = 0;
    for (let j = 1; j < weights.length; j++) if (weights[j] > weights[best]) best = j;
    return (start + best) * binHz;
  });
  let firstBand = 0;
  while (firstBand < nBands - 1 && bandHz[firstBand] < P.fluxFmin) firstBand++;
  const bandOf = (hz) => {
    let lo = 0, hi = nBands - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (bandHz[mid] < hz) lo = mid + 1; else hi = mid; }
    if (lo > 0 && Math.abs(bandHz[lo - 1] - hz) < Math.abs(bandHz[lo] - hz)) lo--;
    return lo;
  };
  // full-band flux (drums included) drives the tempo estimate; the melody
  // onsets come from the flux of the harmonic (percussion-suppressed) part
  const tempoEnv = spectralFlux(bands, nBands, frames, { gain: P.fluxGain, lag: P.fluxLag, maxRadius: 1 });
  const harmonic = P.hpss
    ? harmonicMask(bands, nBands, frames, { timeRadius: P.hpssTimeRadius, freqRadius: P.hpssFreqRadius })
    : bands;
  progress(0.47);
  const env = spectralFlux(harmonic, nBands, frames, { gain: P.fluxGain, lag: P.fluxLag, maxRadius: 1, firstBand });
  progress(0.5);

  // normalise the envelope by the height of its typical peaks
  const scale = percentile(env, 99) || 1;
  for (let i = 0; i < env.length; i++) env[i] /= scale;

  const sec = (s) => Math.max(1, Math.round(s * frameRate));
  const peaks = pickPeaks(env, {
    preMax: sec(0.03), postMax: sec(0.03), preAvg: sec(0.1), postAvg: sec(0.07),
    medianRadius: sec(0.15), medianScale: 1, delta: P.delta, wait: sec(0.06),
  });
  progress(0.55);
  if (debug) { debug.env = env; debug.frameRate = frameRate; debug.peaks = peaks; }

  // --- 3. RMS gate ----------------------------------------------------------
  const rmsRef = 0.1; // after normalisation
  const gateLevel = rmsRef * 10 ** (P.gateDb / 20);
  const onsetOffset = P.onsetOffset;
  const onsets = [];
  for (const f of peaks) {
    let mx = 0;
    for (let j = f; j <= Math.min(frames - 1, f + sec(0.06)); j++) if (rms[j] > mx) mx = rms[j];
    if (mx < gateLevel) { if (debug) (debug.gated ||= []).push(f / frameRate); continue; }
    const pos = parabolicPeak(env, f);
    onsets.push({ frame: f, time: pos / frameRate + onsetOffset, strength: env[f] });
  }

  // energy of the first partials of f0 in the harmonic spectrogram at a frame
  const partialEnergy = (frame, f0) => {
    if (frame < 0 || frame >= frames) return 0;
    let e = 0;
    const o = frame * nBands;
    for (let h = 1; h <= 8 && h * f0 < P.fluxFmax; h++) {
      const v = harmonic[o + bandOf(h * f0)];
      e += v * v;
    }
    return e;
  };

  // --- 4. pitch per onset ---------------------------------------------------
  // YIN on the frames after the onset gives precise, confident pitches for a
  // solo line. In a mix it often reports the bass, the pad or a common
  // sub-harmonic instead, so each onset also gets a "rise spectrum" (what got
  // louder across the onset) and a harmonic-sum salience over it: the note
  // that just started is the one whose partials rose. YIN's answer is kept when
  // it agrees with that; otherwise the salience winner is refined with YIN
  // restricted to a narrow range around it.
  const half = nFft >> 1;
  const riseFft = new RealFFT(nFft);
  const riseWin = hannWindow(nFft);
  const fbuf = new Float64Array(nFft);
  const fre = new Float64Array(half + 1);
  const fim = new Float64Array(half + 1);
  const logMag = new Float64Array(half + 1);
  const before = new Float64Array(half + 1);
  const after = new Float64Array(half + 1);
  const rise = new Float64Array(half + 1);
  const magScale = 2 / half;
  const logSpectrumAt = (time) => {
    const s0 = Math.round(time * sr) - half;
    for (let i = 0; i < nFft; i++) {
      const j = s0 + i;
      fbuf[i] = j >= 0 && j < x.length ? x[j] * riseWin[i] : 0;
    }
    riseFft.forward(fbuf, fre, fim);
    for (let k = 0; k <= half; k++) logMag[k] = Math.log1p(P.fluxGain * magScale * Math.sqrt(fre[k] * fre[k] + fim[k] * fim[k]));
    return logMag;
  };
  const maxBin = Math.min(half - 1, Math.floor(P.fluxFmax / binHz));
  const computeRise = (t) => {
    before.fill(0);
    after.fill(0);
    for (const dt of P.riseBefore) {
      const m = logSpectrumAt(t + dt);
      for (let k = 0; k <= half; k++) before[k] += m[k] / P.riseBefore.length;
    }
    for (const dt of P.riseAfter) {
      const m = logSpectrumAt(t + dt);
      for (let k = 0; k <= half; k++) if (m[k] > after[k]) after[k] = m[k];
    }
    for (let k = 0; k <= half; k++) rise[k] = Math.max(0, after[k] - before[k]);
    // broadband rises (drum hits, noise) lift every candidate alike: remove the floor
    const lo = Math.max(1, Math.round(P.fluxFmin / binHz));
    const floor = percentile(rise.subarray(lo, maxBin + 1), 50);
    for (let k = 0; k <= half; k++) rise[k] = Math.max(0, rise[k] - floor);
  };
  const salience = (hz) => {
    let sum = 0, w = 1;
    for (let m = 1; m <= P.salienceHarmonics; m++, w *= P.salienceDecay) {
      const pos = (m * hz) / binHz;
      const k = Math.floor(pos);
      if (k + 1 > maxBin) break;
      sum += w * Math.min(P.riseCap, Math.max(rise[k], rise[k + 1]));
    }
    return sum;
  };
  const gridLo = hzToMidi(Math.max(P.yinFmin, P.fluxFmin));
  const gridHi = hzToMidi(P.yinFmax);
  const gridStep = 1 / 3;
  const gridN = Math.floor((gridHi - gridLo) / gridStep) + 1;
  const gridScore = new Float64Array(gridN);
  /** Local maxima of the salience over the semitone/3 grid, strongest first. */
  const gridPeaks = () => {
    for (let i = 0; i < gridN; i++) gridScore[i] = salience(midiToHz(gridLo + i * gridStep));
    const out = [];
    for (let i = 0; i < gridN; i++) {
      const v = gridScore[i];
      if (v <= 0) continue;
      if ((i > 0 && gridScore[i - 1] > v) || (i < gridN - 1 && gridScore[i + 1] >= v)) continue;
      out.push({ midi: gridLo + parabolicPeak(gridScore, i) * gridStep, score: v });
    }
    out.sort((a, b) => b.score - a.score);
    // one peak per neighbourhood: low partials are only a few FFT bins apart,
    // so a single note smears over adjacent grid points
    const kept = [];
    for (const p of out) if (!kept.some((q) => Math.abs(q.midi - p.midi) < P.peakSeparation)) kept.push(p);
    return kept;
  };

  const xp = P.yinHighpass > 0 ? highpass(x, sr, P.yinHighpass) : x;
  const yin = new Yin(sr, { fmin: P.yinFmin, fmax: P.yinFmax, threshold: P.yinThreshold, maxAperiodicity: P.yinMaxAperiodicity });
  const yinHop = Math.round(P.yinHop * sr);
  let notes = [];
  for (let k = 0; k < onsets.length; k++) {
    const o = onsets[k];
    const next = k + 1 < onsets.length ? onsets[k + 1].time : duration;
    const regionStart = Math.round((o.time + 0.02) * sr);
    const regionEnd = Math.min(x.length, Math.round(Math.min(o.time + 0.15, next - 0.01) * sr));
    const starts = [];
    let W = yin.windowSize;
    if (regionEnd - regionStart >= yin.span) {
      for (let s = regionStart; s + yin.span <= regionEnd; s += yinHop) starts.push(s);
    } else {
      // short note: one frame with a shortened window, starting as early as allowed
      const s = Math.max(0, Math.round((o.time + 0.01) * sr));
      W = Math.max(yin.windowSize >> 1, Math.min(yin.windowSize, regionEnd - s - yin.tauMax - 1));
      starts.push(s);
    }
    const est = [];
    starts.forEach((s, idx) => {
      const r = yin.estimate(xp, s, W);
      if (r.f0 > 0) est.push({ midi: hzToMidi(r.f0), ap: r.aperiodicity, idx });
    });
    const tried = starts.length;
    if (k % 16 === 0) progress(0.55 + (0.33 * k) / onsets.length);
    const dbg = debug ? { time: o.time, strength: o.strength, f0s: est.map((e) => 440 * 2 ** ((e.midi - 69) / 12)), tried } : null;
    if (dbg) (debug.onsets ||= []).push(dbg);
    const prev = notes.length ? notes[notes.length - 1] : null;
    const np = notePitch(est, tried, P, prev ? prev.midi : null);
    computeRise(o.time);
    const peaks = gridPeaks();
    const G = peaks.length ? peaks[0].score : 0;
    if (dbg) { dbg.G = G; dbg.peaks = peaks.slice(0, 4).map((p) => `${p.midi.toFixed(1)}:${p.score.toFixed(2)}`); }

    let midi = null;
    let path = '';
    // the melody is the upper voice: the highest of the strongly rising candidates
    let target = null;
    for (const p of peaks) if (p.score >= P.strongShare * G && (!target || p.midi > target.midi)) target = p;
    if (np && prev && (np.held || Math.abs(np.midi - prev.midi) < 0.6) && o.time - prev.time < 4 &&
        (!target || target.midi < prev.midi + 0.5 || salience(midiToHz(prev.midi)) >= P.heldShare * G)) {
      // YIN says the previous note simply carries on and nothing above it
      // started: the re-attack check below decides whether it was struck again
      midi = np.midi;
      path = 'continuing';
    } else if (G >= (np ? P.minSalience : P.minSalienceUnvoiced)) {
      const agree = np ? np.clusters.find((c) => Math.abs(c.midi - target.midi) <= P.agreeSemitones) : null;
      if (agree) {
        midi = agree.midi;
        path = 'yin+salience';
      } else {
        const hint = midiToHz(target.midi);
        const refined = [];
        for (const s of starts) {
          const r = yin.estimateNear(xp, s, hint, 0.7, W);
          if (r.f0 > 0 && r.aperiodicity < P.refineMaxAperiodicity) refined.push(hzToMidi(r.f0));
        }
        if (refined.length >= Math.max(1, P.minRefinedFraction * starts.length)) {
          midi = median(refined);
          path = 'salience';
        } else if (np) {
          midi = target.midi;
          path = 'salience-grid';
        }
      }
    } else if (np && G >= P.minSalienceWeak) {
      midi = np.midi;
      path = 'yin-weak';
    }
    if (dbg) dbg.path = path;
    if (midi === null) { if (dbg) dbg.reason = np ? 'weak' : 'unpitched'; continue; }
    const pitch = 440 * 2 ** ((midi - 69) / 12);

    // same pitch as the note sounding before it: only a real re-attack of that
    // pitch's partials counts (drum hits over a held note do not)
    if (P.reattackRatio > 0 && prev && Math.abs(prev.midi - midi) < 0.6 && o.time - prev.time < 4) {
      let pre = Infinity;
      for (let j = o.frame - P.reattackBefore[0]; j <= o.frame - P.reattackBefore[1]; j++) pre = Math.min(pre, partialEnergy(j, pitch));
      let post = 0;
      for (let j = o.frame; j <= o.frame + sec(0.06); j++) post = Math.max(post, partialEnergy(j, pitch));
      const ratio = post / Math.max(pre, 1e-12);
      if (dbg) dbg.ratio = ratio;
      if (ratio < P.reattackRatio) { if (dbg) dbg.reason = 'no-reattack'; continue; }
    }
    if (dbg) dbg.kept = true;
    // "confirmed": YIN's own (unrestricted) estimate backs this pitch. A pitch
    // taken from the salience while YIN heard another voice is not confirmed.
    const confirmed = path !== 'salience-grid' && !(path === 'salience' && np);
    notes.push({ time: o.time, midi, strength: o.strength, confirmed, dbg });
  }

  // second pass: the melody is the upper voice; notes far below the song's
  // melodic register are the bass line peeking through between melody notes
  // (pitches YIN did not confirm get a tighter floor: in a mix they are
  // mostly bass notes and chord changes under a held melody note)
  if (notes.length >= P.registerMinNotes) {
    const center = median(notes.map((n) => n.midi));
    notes = notes.filter((n) => {
      if (n.midi >= center - (n.confirmed ? P.registerSpan : P.unconfirmedRegisterSpan)) return true;
      if (n.dbg) { n.dbg.reason = 'below-register'; n.dbg.kept = false; }
      return false;
    });
  }
  for (const n of notes) n.pitch = 440 * 2 ** ((n.midi - 69) / 12);
  progress(0.9);

  // --- 5. tempo + beats -----------------------------------------------------
  const tempoEst = estimateTempo(tempoEnv, frameRate);
  let beats = [];
  if (tempoEst.tempo !== null && notes.length) {
    const first = notes[0].time * frameRate - tempoEst.period;
    const last = notes[notes.length - 1].time * frameRate + tempoEst.period;
    beats = beatGrid(tempoEnv, tempoEst.period, Math.max(0, first), Math.min(frames - 1, last))
      .map((f) => f / frameRate + onsetOffset);
  }
  progress(0.97);

  // --- 6. assemble ------------------------------------------------------------
  const maxStrength = notes.reduce((m, n) => Math.max(m, n.strength), 0) || 1;
  const outNotes = [];
  for (const n of notes) {
    const time = round(Math.max(0, n.time), 3);
    const pitch = round(n.pitch, 2);
    if (!(pitch > 0) || !Number.isFinite(time)) continue;
    outNotes.push({
      time,
      pitch,
      midi: round(hzToMidi(pitch), 4),
      strength: round(Math.min(1, Math.max(0, n.strength / maxStrength)), 3),
    });
  }
  outNotes.sort((a, b) => a.time - b.time);
  const result = {
    version: ANALYSIS_VERSION,
    source: 'browser',
    duration: round(duration, 3),
    tempo: tempoEst.tempo !== null && Number.isFinite(tempoEst.tempo) ? round(tempoEst.tempo, 2) : null,
    beats: beats.filter((b) => Number.isFinite(b) && b >= 0 && b <= duration).map((b) => round(b, 3)),
    notes: outNotes,
  };
  progress(1);
  return result;
}

/** Mix an AudioBuffer (or anything shaped like one) down to a new mono Float32Array. */
export function audioBufferToMono(audioBuffer) {
  const n = audioBuffer.numberOfChannels;
  const channels = [];
  for (let c = 0; c < n; c++) {
    if (typeof audioBuffer.copyFromChannel === 'function') {
      const ch = new Float32Array(audioBuffer.length);
      audioBuffer.copyFromChannel(ch, c);
      channels.push(ch);
    } else {
      channels.push(audioBuffer.getChannelData(c));
    }
  }
  return mixToMono(channels);
}

function runOnMainThread(audioBuffer, onProgress, signal) {
  return new Promise((resolve, reject) => {
    // yield once so the caller's UI can paint before the blocking analysis
    setTimeout(() => {
      try {
        if (signal && signal.aborted) throw abortError();
        const mono = audioBufferToMono(audioBuffer);
        resolve(analyzeSamples(mono, audioBuffer.sampleRate, { onProgress, signal }));
      } catch (err) {
        reject(err);
      }
    }, 0);
  });
}

/**
 * Analyse a decoded AudioBuffer in a module Web Worker (main-thread fallback).
 * @param {AudioBuffer} audioBuffer
 * @param {{ onProgress?: (p: number) => void, signal?: AbortSignal }} [options]
 * @returns {Promise<object>} Analysis JSON
 */
export function analyzeAudioBuffer(audioBuffer, { onProgress, signal } = {}) {
  if (signal && signal.aborted) return Promise.reject(abortError());
  let worker = null;
  if (typeof Worker === 'function') {
    try {
      worker = new Worker(new URL('./analysis-worker.js', import.meta.url), { type: 'module' });
    } catch {
      worker = null;
    }
  }
  if (!worker) return runOnMainThread(audioBuffer, onProgress, signal);

  return new Promise((resolve, reject) => {
    let started = false;
    let settled = false;
    const cleanup = () => {
      settled = true;
      worker.terminate();
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      cleanup();
      reject(abortError());
    };
    const fallback = () => {
      cleanup();
      runOnMainThread(audioBuffer, onProgress, signal).then(resolve, reject);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    worker.onmessage = (e) => {
      if (settled) return;
      const msg = e.data || {};
      if (msg.type === 'progress') {
        started = true;
        if (onProgress) onProgress(msg.progress);
      } else if (msg.type === 'result') {
        cleanup();
        resolve(msg.result);
      } else if (msg.type === 'error') {
        cleanup();
        const err = new Error(msg.message || 'Analysis failed in worker');
        if (msg.name) err.name = msg.name;
        reject(err);
      }
    };
    worker.onerror = (e) => {
      if (settled) return;
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      // the worker never got going (module workers unsupported, blocked, 404):
      // do the work here instead
      if (!started) fallback();
      else {
        cleanup();
        reject(new Error((e && e.message) || 'Analysis worker crashed'));
      }
    };
    worker.onmessageerror = () => {
      if (!settled && !started) fallback();
    };

    const mono = audioBufferToMono(audioBuffer);
    try {
      worker.postMessage({ type: 'analyze', samples: mono, sampleRate: audioBuffer.sampleRate }, [mono.buffer]);
    } catch {
      fallback();
    }
  });
}
