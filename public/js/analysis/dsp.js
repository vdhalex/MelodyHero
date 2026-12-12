// Pure DSP building blocks for the in-browser melody analyzer.
//
// Everything in here is a plain function or a small class over typed arrays:
// no DOM, no Worker, no globals touched at import time, so the module loads
// unchanged in a browser, a module Web Worker and Node (for the tests).

// ---------------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------------

export function hzToMidi(hz) {
  return 69 + 12 * Math.log2(hz / 440);
}

export function midiToHz(midi) {
  return 440 * 2 ** ((midi - 69) / 12);
}

/** Median of an array-like (copies; does not reorder the input). */
export function median(values) {
  const n = values.length;
  if (n === 0) return NaN;
  const a = Float64Array.from(values).sort();
  const h = n >> 1;
  return n % 2 ? a[h] : 0.5 * (a[h - 1] + a[h]);
}

/** Linear-interpolated percentile, p in 0..100. */
export function percentile(values, p) {
  const n = values.length;
  if (n === 0) return NaN;
  const a = Float64Array.from(values).sort();
  const pos = (Math.min(100, Math.max(0, p)) / 100) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  return a[lo] + (a[hi] - a[lo]) * (pos - lo);
}

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// ---------------------------------------------------------------------------
// Channel mixing and decimation
// ---------------------------------------------------------------------------

/** Average any number of channels into a new mono Float32Array. */
export function mixToMono(channels) {
  if (!channels || channels.length === 0) return new Float32Array(0);
  let n = Infinity;
  for (const ch of channels) n = Math.min(n, ch.length);
  const out = new Float32Array(n);
  if (channels.length === 1) {
    out.set(channels[0].subarray ? channels[0].subarray(0, n) : channels[0].slice(0, n));
    return out;
  }
  for (const ch of channels) {
    for (let i = 0; i < n; i++) out[i] += ch[i];
  }
  const g = 1 / channels.length;
  for (let i = 0; i < n; i++) out[i] *= g;
  return out;
}

/**
 * Windowed-sinc (Blackman) linear-phase low-pass FIR.
 * @param {number} numTaps odd number of taps
 * @param {number} cutoff  cutoff as a fraction of the sample rate (0..0.5)
 */
export function designLowpassFIR(numTaps, cutoff) {
  if (numTaps % 2 === 0) numTaps += 1;
  const h = new Float64Array(numTaps);
  const m = (numTaps - 1) / 2;
  let sum = 0;
  for (let i = 0; i < numTaps; i++) {
    const k = i - m;
    const sinc = k === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * k) / (Math.PI * k);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (numTaps - 1)) +
      0.08 * Math.cos((4 * Math.PI * i) / (numTaps - 1));
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < numTaps; i++) h[i] /= sum;
  return h;
}

/**
 * Anti-aliased integer decimation (zero-phase FIR, only the kept samples are
 * computed). Returns a new Float32Array of length ceil(x.length / factor).
 */
export function decimate(x, factor, { tapsPerFactor = 16 } = {}) {
  factor = Math.max(1, Math.round(factor));
  if (factor === 1) return Float32Array.from(x);
  const h = designLowpassFIR(tapsPerFactor * factor + 1, 0.45 / factor);
  const taps = h.length;
  const m = (taps - 1) >> 1; // centre tap; h is symmetric: h[m - k] === h[m + k]
  const n = x.length;
  const outLen = Math.ceil(n / factor);
  const out = new Float32Array(outLen);
  for (let j = 0; j < outLen; j++) {
    const c = j * factor;
    let acc = h[m] * x[c];
    if (c - m >= 0 && c + m < n) {
      for (let k = 1; k <= m; k++) acc += h[m + k] * (x[c - k] + x[c + k]);
    } else {
      for (let k = 1; k <= m; k++) {
        const l = c - k >= 0 ? x[c - k] : 0;
        const r = c + k < n ? x[c + k] : 0;
        acc += h[m + k] * (l + r);
      }
    }
    out[j] = acc;
  }
  return out;
}

/**
 * Pick an integer decimation factor that brings `sampleRate` close to (but not
 * much below) `targetRate`, and decimate. Returns { samples, sampleRate }.
 */
export function resampleForAnalysis(x, sampleRate, targetRate = 22050) {
  const factor = Math.max(1, Math.round(sampleRate / targetRate));
  if (factor === 1) return { samples: x, sampleRate };
  return { samples: decimate(x, factor), sampleRate: sampleRate / factor };
}

// ---------------------------------------------------------------------------
// FFT
// ---------------------------------------------------------------------------

/** Periodic Hann window (the right one for STFT analysis). */
export function hannWindow(n) {
  const w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
  return w;
}

/**
 * Radix-2 FFT of a real signal of length n (power of two, >= 4), computed as an
 * n/2-point complex FFT plus a split step. Twiddles and bit-reversal tables are
 * precomputed; all scratch buffers are owned by the instance and reused, so an
 * instance must not be used re-entrantly.
 */
export class RealFFT {
  constructor(n) {
    if (n < 4 || (n & (n - 1)) !== 0) throw new RangeError(`RealFFT size must be a power of two >= 4, got ${n}`);
    this.n = n;
    const m = n >> 1;
    this.m = m;
    // split twiddles exp(-2πik/n), k <= m
    this.wr = new Float64Array(m + 1);
    this.wi = new Float64Array(m + 1);
    for (let k = 0; k <= m; k++) {
      this.wr[k] = Math.cos((2 * Math.PI * k) / n);
      this.wi[k] = -Math.sin((2 * Math.PI * k) / n);
    }
    // per-stage twiddles stored contiguously (stage with half-size h at offset h)
    this.twr = new Float64Array(Math.max(2, m));
    this.twi = new Float64Array(Math.max(2, m));
    for (let half = 1; half < m; half <<= 1) {
      for (let k = 0; k < half; k++) {
        this.twr[half + k] = Math.cos((Math.PI * k) / half);
        this.twi[half + k] = -Math.sin((Math.PI * k) / half);
      }
    }
    // bit reversal permutation for size m
    this.rev = new Uint32Array(m);
    let bits = 0;
    while (1 << bits < m) bits++;
    for (let i = 0; i < m; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.zr = new Float64Array(m);
    this.zi = new Float64Array(m);
  }

  /** In-place complex FFT of size m on (re, im); inverse = unscaled conj FFT. */
  _complex(re, im, inverse) {
    const m = this.m;
    const rev = this.rev;
    for (let i = 0; i < m; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const sgn = inverse ? -1 : 1;
    // size-2 and size-4 butterflies need no twiddle multiplications
    for (let a = 0; a < m; a += 2) {
      const b = a + 1;
      const tr = re[b], ti = im[b];
      re[b] = re[a] - tr; im[b] = im[a] - ti;
      re[a] += tr; im[a] += ti;
    }
    if (m >= 4) {
      for (let a = 0; a < m; a += 4) {
        // k = 0: w = 1
        let tr = re[a + 2], ti = im[a + 2];
        re[a + 2] = re[a] - tr; im[a + 2] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        // k = 1: w = -i (forward) or +i (inverse)
        const xr = sgn * im[a + 3], xi = -sgn * re[a + 3];
        re[a + 3] = re[a + 1] - xr; im[a + 3] = im[a + 1] - xi;
        re[a + 1] += xr; im[a + 1] += xi;
      }
    }
    const twr = this.twr;
    const twi = this.twi;
    for (let half = 4; half < m; half <<= 1) {
      const size = half << 1;
      for (let start = 0; start < m; start += size) {
        for (let k = 0; k < half; k++) {
          const wr = twr[half + k];
          const wi = sgn * twi[half + k];
          const a = start + k;
          const b = a + half;
          const br = re[b], bi = im[b];
          const xr = br * wr - bi * wi;
          const xi = br * wi + bi * wr;
          re[b] = re[a] - xr;
          im[b] = im[a] - xi;
          re[a] += xr;
          im[a] += xi;
        }
      }
    }
  }

  /**
   * Forward transform. `input` has length n (shorter inputs are zero-padded).
   * Writes bins 0..n/2 into outRe/outIm (length >= n/2 + 1).
   */
  forward(input, outRe, outIm) {
    const m = this.m;
    const zr = this.zr;
    const zi = this.zi;
    const len = input.length;
    for (let i = 0; i < m; i++) {
      const a = 2 * i;
      zr[i] = a < len ? input[a] : 0;
      zi[i] = a + 1 < len ? input[a + 1] : 0;
    }
    this._complex(zr, zi, false);
    const wr = this.wr;
    const wi = this.wi;
    for (let k = 0; k <= m; k++) {
      const k1 = k === m ? 0 : k;
      const k2 = k === 0 ? 0 : m - k;
      const ar = zr[k1], ai = zi[k1];
      const br = zr[k2], bi = -zi[k2]; // conj(Z[m-k])
      const er = 0.5 * (ar + br), ei = 0.5 * (ai + bi);
      // (Z[k] - conj(Z[m-k])) / (2i)
      const or_ = 0.5 * (ai - bi), oi = -0.5 * (ar - br);
      outRe[k] = er + wr[k] * or_ - wi[k] * oi;
      outIm[k] = ei + wr[k] * oi + wi[k] * or_;
    }
  }

  /** Inverse of `forward` for a Hermitian half spectrum (bins 0..n/2). */
  inverse(re, im, out) {
    const m = this.m;
    const zr = this.zr;
    const zi = this.zi;
    const wr = this.wr;
    const wi = this.wi;
    for (let k = 0; k < m; k++) {
      const xr = re[k], xi = im[k];
      const yr = re[m - k], yi = -im[m - k]; // conj(X[m-k])
      const er = 0.5 * (xr + yr), ei = 0.5 * (xi + yi);
      const dr = 0.5 * (xr - yr), di = 0.5 * (xi - yi);
      // Xo = d * exp(+2πik/n)
      const or_ = dr * wr[k] + di * wi[k];
      const oi = di * wr[k] - dr * wi[k];
      // Z = Xe + i Xo
      zr[k] = er - oi;
      zi[k] = ei + or_;
    }
    this._complex(zr, zi, true);
    const s = 1 / m;
    for (let i = 0; i < m; i++) {
      out[2 * i] = zr[i] * s;
      out[2 * i + 1] = zi[i] * s;
    }
  }
}

// ---------------------------------------------------------------------------
// Spectrogram + onset envelope
// ---------------------------------------------------------------------------

/**
 * Triangular filters on a logarithmic frequency axis (madmom style: centre
 * frequencies are quantised to FFT bins and de-duplicated, every filter has
 * unit area). Returns [{ start, weights }].
 */
export function logFilterbank(nFft, sampleRate, { fmin = 30, fmax = 8000, bandsPerOctave = 12 } = {}) {
  const nBins = (nFft >> 1) + 1;
  const binHz = sampleRate / nFft;
  fmax = Math.min(fmax, sampleRate / 2);
  const bins = [];
  for (let f = fmin; f <= fmax * 1.0001; f *= 2 ** (1 / bandsPerOctave)) {
    const b = Math.round(f / binHz);
    if (b >= nBins) break;
    if (bins.length === 0 || b > bins[bins.length - 1]) bins.push(b);
  }
  const filters = [];
  for (let i = 0; i + 2 < bins.length; i++) {
    const start = bins[i], center = bins[i + 1], stop = bins[i + 2];
    const w = new Float32Array(stop - start);
    let sum = 0;
    for (let b = start; b < stop; b++) {
      const v = b < center ? (b - start) / (center - start) : (stop - b) / (stop - center);
      w[b - start] = v;
      sum += v;
    }
    if (sum <= 0) {
      w.fill(0);
      w[center - start] = 1;
      sum = 1;
    }
    for (let j = 0; j < w.length; j++) w[j] /= sum;
    // drop leading zeros so the inner loop is tight
    let s = 0;
    while (s < w.length - 1 && w[s] === 0) s++;
    filters.push({ start: start + s, weights: w.subarray(s) });
  }
  return filters;
}

/**
 * Short-time analysis in one pass: per frame (centred at frame*hop) we keep the
 * log-filterbank magnitudes and the RMS of the hop-sized block around the
 * centre. Returns { bands (Float32Array frames*nBands), nBands, rms, frames }.
 */
export function analyzeFrames(x, sampleRate, {
  nFft = 1024, hop = 256, fmin = 30, fmax = 8000, bandsPerOctave = 12, onProgress, progressFrom = 0, progressTo = 1,
} = {}) {
  const fft = new RealFFT(nFft);
  const win = hannWindow(nFft);
  const filters = logFilterbank(nFft, sampleRate, { fmin, fmax, bandsPerOctave });
  const nBands = filters.length;
  // flatten the filterbank into typed arrays for the inner loop
  const fStart = new Int32Array(nBands);
  const fLen = new Int32Array(nBands);
  const fOff = new Int32Array(nBands);
  let total = 0;
  filters.forEach((f, b) => { fStart[b] = f.start; fLen[b] = f.weights.length; fOff[b] = total; total += f.weights.length; });
  const fW = new Float32Array(total);
  filters.forEach((f, b) => fW.set(f.weights, fOff[b]));
  const frames = Math.max(1, Math.floor(x.length / hop) + 1);
  const bands = new Float32Array(frames * nBands);
  const rms = new Float32Array(frames);
  const buf = new Float64Array(nFft);
  const re = new Float64Array((nFft >> 1) + 1);
  const im = new Float64Array((nFft >> 1) + 1);
  const mag = new Float64Array((nFft >> 1) + 1);
  // scale so that a full-scale sinusoid gives a band peak of ~1
  const scale = 2 / (nFft / 2);
  const half = nFft >> 1;
  const n = x.length;
  const progressEvery = 512;
  for (let f = 0; f < frames; f++) {
    const c = f * hop;
    const s0 = c - half;
    if (s0 >= 0 && s0 + nFft <= n) {
      for (let i = 0; i < nFft; i++) buf[i] = x[s0 + i] * win[i];
    } else {
      for (let i = 0; i < nFft; i++) {
        const j = s0 + i;
        buf[i] = j >= 0 && j < n ? x[j] * win[i] : 0;
      }
    }
    fft.forward(buf, re, im);
    for (let k = 0; k <= half; k++) mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * scale;
    const o = f * nBands;
    for (let b = 0; b < nBands; b++) {
      const st = fStart[b], len = fLen[b], off = fOff[b];
      let acc = 0;
      for (let j = 0; j < len; j++) acc += fW[off + j] * mag[st + j];
      bands[o + b] = acc;
    }
    // RMS of the hop-long block centred on the frame
    const r0 = Math.max(0, c - (hop >> 1));
    const r1 = Math.min(n, c + (hop >> 1));
    let e = 0;
    for (let i = r0; i < r1; i++) e += x[i] * x[i];
    rms[f] = r1 > r0 ? Math.sqrt(e / (r1 - r0)) : 0;
    if (onProgress && f % progressEvery === 0) {
      onProgress(progressFrom + ((progressTo - progressFrom) * f) / frames);
    }
  }
  return { bands, nBands, rms, frames, filters };
}

/**
 * Sliding median of `src[offset + i*stride]`, i < n, over ±radius, written to
 * dst with the same layout. `win` is scratch space of length >= 2*radius+1;
 * the window is kept sorted with binary search + shifting (tiny windows).
 */
function slidingMedianStrided(src, dst, offset, stride, n, radius, win) {
  let len = 0;
  for (let i = -radius; i < n; i++) {
    // add the sample entering the window
    const ia = i + radius;
    if (ia < n) {
      const v = src[offset + ia * stride];
      let lo = 0, hi = len;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (win[mid] < v) lo = mid + 1; else hi = mid; }
      for (let j = len; j > lo; j--) win[j] = win[j - 1];
      win[lo] = v;
      len++;
    }
    // drop the sample leaving it
    const ir = i - radius - 1;
    if (ir >= 0) {
      const v = src[offset + ir * stride];
      let lo = 0, hi = len;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (win[mid] < v) lo = mid + 1; else hi = mid; }
      len--;
      for (let j = lo; j < len; j++) win[j] = win[j + 1];
    }
    if (i >= 0) {
      const h = len >> 1;
      dst[offset + i * stride] = len % 2 ? win[h] : 0.5 * (win[h - 1] + win[h]);
    }
  }
}

/**
 * Median-filtering harmonic/percussive separation (Fitzgerald 2010) applied
 * as a soft mask: returns a copy of `bands` with percussive (vertical,
 * broadband, short) energy attenuated. Median filters preserve step edges, so
 * the onsets of sustained (pitched) notes stay where they were.
 */
export function harmonicMask(bands, nBands, frames, { timeRadius = 6, freqRadius = 8, power = 2 } = {}) {
  const H = new Float32Array(bands.length);
  const P = new Float32Array(bands.length);
  const win = new Float32Array(2 * Math.max(timeRadius, freqRadius) + 2);
  for (let b = 0; b < nBands; b++) slidingMedianStrided(bands, H, b, nBands, frames, timeRadius, win);
  for (let f = 0; f < frames; f++) slidingMedianStrided(bands, P, f * nBands, 1, nBands, freqRadius, win);
  const out = new Float32Array(bands.length);
  for (let i = 0; i < bands.length; i++) {
    const h = H[i] ** power;
    const p = P[i] ** power;
    const den = h + p;
    out[i] = den > 0 ? (bands[i] * h) / den : 0;
  }
  return out;
}

/**
 * Zero-phase high-pass (2nd-order Butterworth biquad run forwards and
 * backwards, i.e. 4th order magnitude). Returns a new Float32Array.
 */
export function highpass(x, sampleRate, cutoff) {
  const w0 = (2 * Math.PI * cutoff) / sampleRate;
  const cosw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  const b0 = (1 + cosw) / 2 / a0, b1 = -(1 + cosw) / a0, b2 = (1 + cosw) / 2 / a0;
  const a1 = (-2 * cosw) / a0, a2 = (1 - alpha) / a0;
  const n = x.length;
  const y = new Float32Array(n);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < n; i++) {
    const v = x[i];
    const o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = v; y2 = y1; y1 = o;
    y[i] = o;
  }
  x1 = x2 = y1 = y2 = 0;
  for (let i = n - 1; i >= 0; i--) {
    const v = y[i];
    const o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = v; y2 = y1; y1 = o;
    y[i] = o;
  }
  return y;
}

/**
 * Log-compressed spectral flux with a maximum filter over frequency on the
 * reference frame (SuperFlux, Böck & Widmer 2013) – the max filter stops
 * vibrato and slow glides from producing onsets.
 *
 * @param {Float32Array} bands frames*nBands magnitudes
 * @returns {Float32Array} onset strength per frame (>= 0)
 */
export function spectralFlux(bands, nBands, frames, { gain = 100, lag = 2, maxRadius = 1, firstBand = 0 } = {}) {
  const logS = new Float32Array(bands.length);
  for (let i = 0; i < bands.length; i++) logS[i] = Math.log1p(gain * bands[i]);
  const env = new Float32Array(frames);
  const ref = new Float32Array(nBands);
  for (let f = lag; f < frames; f++) {
    const p = (f - lag) * nBands;
    for (let b = firstBand; b < nBands; b++) {
      let mx = logS[p + b];
      for (let r = 1; r <= maxRadius; r++) {
        if (b - r >= 0 && logS[p + b - r] > mx) mx = logS[p + b - r];
        if (b + r < nBands && logS[p + b + r] > mx) mx = logS[p + b + r];
      }
      ref[b] = mx;
    }
    const o = f * nBands;
    let acc = 0;
    for (let b = firstBand; b < nBands; b++) {
      const d = logS[o + b] - ref[b];
      if (d > 0) acc += d;
    }
    env[f] = acc;
  }
  return env;
}

// ---------------------------------------------------------------------------
// Moving statistics and peak picking
// ---------------------------------------------------------------------------

/** Centred moving mean over [i-before, i+after] (window clipped at the ends). */
export function movingMean(x, before, after = before) {
  const n = x.length;
  const cs = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cs[i + 1] = cs[i] + x[i];
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - before);
    const b = Math.min(n, i + after + 1);
    out[i] = (cs[b] - cs[a]) / (b - a);
  }
  return out;
}

/** Centred moving median over [i-radius, i+radius] (sorted sliding window). */
export function movingMedian(x, radius) {
  const n = x.length;
  const out = new Float32Array(n);
  if (n === 0) return out;
  const win = [];
  const insert = (v) => {
    let lo = 0, hi = win.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (win[mid] < v) lo = mid + 1; else hi = mid; }
    win.splice(lo, 0, v);
  };
  const remove = (v) => {
    let lo = 0, hi = win.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (win[mid] < v) lo = mid + 1; else hi = mid; }
    win.splice(lo, 1);
  };
  for (let i = 0; i < Math.min(n, radius); i++) insert(x[i]);
  for (let i = 0; i < n; i++) {
    const add = i + radius;
    if (add < n) insert(x[add]);
    const drop = i - radius - 1;
    if (drop >= 0) remove(x[drop]);
    const h = win.length >> 1;
    out[i] = win.length % 2 ? win[h] : 0.5 * (win[h - 1] + win[h]);
  }
  return out;
}

/**
 * Adaptive-threshold peak picking on an onset envelope.
 * A frame is an onset if it is the maximum of [i-preMax, i+postMax], exceeds
 * the local mean over [i-preAvg, i+postAvg] plus `delta`, and exceeds
 * `medianScale` times the local moving median plus `delta`. Peaks closer than
 * `wait` frames keep the stronger one.
 * All sizes are in frames; `delta` is in envelope units.
 * @returns {number[]} frame indices, ascending
 */
export function pickPeaks(env, {
  preMax = 3, postMax = 3, preAvg = 10, postAvg = 7, medianRadius = 15, medianScale = 1, delta = 0.05, wait = 5,
} = {}) {
  const n = env.length;
  const mean = movingMean(env, preAvg, postAvg);
  const med = movingMedian(env, medianRadius);
  const peaks = [];
  for (let i = 0; i < n; i++) {
    const v = env[i];
    if (v <= 0) continue;
    if (v < mean[i] + delta) continue;
    if (v < medianScale * med[i] + delta) continue;
    let isMax = true;
    const a = Math.max(0, i - preMax);
    const b = Math.min(n - 1, i + postMax);
    for (let j = a; j <= b; j++) {
      // ties resolve to the earliest frame
      if (env[j] > v || (env[j] === v && j < i)) { isMax = false; break; }
    }
    if (!isMax) continue;
    const last = peaks.length ? peaks[peaks.length - 1] : -Infinity;
    if (i - last < wait) {
      if (v > env[last]) peaks[peaks.length - 1] = i;
    } else {
      peaks.push(i);
    }
  }
  return peaks;
}

/** Sub-frame position of a peak by parabolic interpolation, in frames. */
export function parabolicPeak(y, i) {
  if (i <= 0 || i >= y.length - 1) return i;
  const a = y[i - 1], b = y[i], c = y[i + 1];
  const den = a - 2 * b + c;
  if (den === 0) return i;
  const d = (0.5 * (a - c)) / den;
  return i + Math.max(-0.5, Math.min(0.5, d));
}

// ---------------------------------------------------------------------------
// YIN pitch estimation
// ---------------------------------------------------------------------------

/**
 * YIN fundamental-frequency estimator (de Cheveigné & Kawahara 2002) with the
 * difference function computed through an FFT cross-correlation, cumulative
 * mean normalisation, absolute threshold and parabolic interpolation.
 */
export class Yin {
  constructor(sampleRate, { fmin = 65, fmax = 2100, threshold = 0.15, maxAperiodicity = 0.3, windowSize } = {}) {
    this.sampleRate = sampleRate;
    this.threshold = threshold;
    this.maxAperiodicity = maxAperiodicity;
    this.tauMin = Math.max(2, Math.floor(sampleRate / fmax));
    this.tauMax = Math.ceil(sampleRate / fmin);
    this.windowSize = windowSize ?? Math.max(this.tauMax, Math.round(0.025 * sampleRate));
    this.size = nextPow2(this.windowSize + this.tauMax + 1);
    this.fft = new RealFFT(this.size);
    const h = (this.size >> 1) + 1;
    this.a = new Float64Array(this.size);
    this.b = new Float64Array(this.size);
    this.ar = new Float64Array(h); this.ai = new Float64Array(h);
    this.br = new Float64Array(h); this.bi = new Float64Array(h);
    this.corr = new Float64Array(this.size);
    this.cmnd = new Float64Array(this.tauMax + 2);
    this.diff = new Float64Array(this.tauMax + 2);
  }

  /** Samples one frame consumes: window + tauMax (+1 for interpolation). */
  get span() { return this.windowSize + this.tauMax + 1; }

  /**
   * Fill this.cmnd (cumulative mean normalised difference, tau 0..tauMax+1)
   * for the frame starting at x[offset]. Returns false for silent / truncated frames.
   */
  _cmndf(x, offset, W) {
    const tauMax = this.tauMax;
    const total = W + tauMax + 1;
    if (offset < 0 || offset + total > x.length || W < 8) return false;
    const a = this.a, b = this.b;
    a.fill(0); b.fill(0);
    let e0 = 0;
    for (let j = 0; j < W; j++) { const v = x[offset + j]; a[j] = v; e0 += v * v; }
    for (let j = 0; j < total; j++) b[j] = x[offset + j];
    if (e0 < 1e-10 * W) return false;
    this.fft.forward(a, this.ar, this.ai);
    this.fft.forward(b, this.br, this.bi);
    const h = this.size >> 1;
    // conj(A) * B
    const ar = this.ar, ai = this.ai, br = this.br, bi = this.bi;
    for (let k = 0; k <= h; k++) {
      const r = ar[k] * br[k] + ai[k] * bi[k];
      const i = ar[k] * bi[k] - ai[k] * br[k];
      br[k] = r; bi[k] = i;
    }
    this.fft.inverse(br, bi, this.corr);
    const corr = this.corr;
    const d = this.cmnd, raw = this.diff;
    // e_tau = sum_{j=tau}^{tau+W-1} x^2, slid incrementally
    let et = e0;
    d[0] = 1;
    raw[0] = 0;
    let running = 0;
    for (let tau = 1; tau <= tauMax + 1; tau++) {
      const out = b[tau - 1], inn = b[tau - 1 + W];
      et += inn * inn - out * out;
      let diff = e0 + et - 2 * corr[tau];
      if (diff < 0) diff = 0;
      raw[tau] = diff;
      running += diff;
      d[tau] = running > 0 ? (diff * tau) / running : 1;
    }
    return true;
  }

  // Parabolic interpolation on the raw difference function, which is much closer
  // to a parabola around its minimum than the cumulative-mean-normalised curve.
  _refine(tau) {
    const d = this.diff;
    if (tau > 1 && tau < this.tauMax + 1) {
      const y0 = d[tau - 1], y1 = d[tau], y2 = d[tau + 1];
      const den = y0 - 2 * y1 + y2;
      if (den > 0) return tau + Math.max(-1, Math.min(1, (0.5 * (y0 - y2)) / den));
    }
    return tau;
  }

  /**
   * Estimate f0 for the frame starting at x[offset] (window W <= windowSize).
   * Returns { f0, aperiodicity } with f0 = 0 when unvoiced / not confident.
   */
  estimate(x, offset, W = this.windowSize) {
    W = Math.min(W, this.windowSize);
    if (!this._cmndf(x, offset, W)) return { f0: 0, aperiodicity: 1 };
    const d = this.cmnd;
    const tauMin = this.tauMin, tauMax = this.tauMax;
    // absolute threshold: first dip below threshold, then walk to its minimum
    let tau = -1;
    for (let t = tauMin; t <= tauMax; t++) {
      if (d[t] < this.threshold) {
        while (t + 1 <= tauMax && d[t + 1] < d[t]) t++;
        tau = t;
        break;
      }
    }
    if (tau < 0) {
      // no dip under the threshold: best global minimum, accepted only if it is
      // still reasonably periodic
      let best = tauMin;
      for (let t = tauMin + 1; t <= tauMax; t++) if (d[t] < d[best]) best = t;
      if (d[best] > this.maxAperiodicity) return { f0: 0, aperiodicity: d[best] };
      tau = best;
    }
    return { f0: this.sampleRate / this._refine(tau), aperiodicity: d[tau] };
  }

  /**
   * Period search restricted to within `semitones` of `f0Hint` (for refining a
   * pitch chosen by other means, e.g. in a polyphonic mix where the global YIN
   * answer is another voice). Returns { f0, aperiodicity }; f0 = 0 when the
   * restricted range holds no local minimum.
   */
  estimateNear(x, offset, f0Hint, semitones = 0.7, W = this.windowSize) {
    W = Math.min(W, this.windowSize);
    if (!this._cmndf(x, offset, W)) return { f0: 0, aperiodicity: 1 };
    const d = this.cmnd;
    const r = 2 ** (semitones / 12);
    const lo = Math.max(this.tauMin, Math.floor(this.sampleRate / (f0Hint * r)));
    const hi = Math.min(this.tauMax, Math.ceil((this.sampleRate * r) / f0Hint));
    let best = -1;
    for (let t = lo; t <= hi; t++) {
      if (d[t] <= d[t - 1] && d[t] <= d[t + 1] && (best < 0 || d[t] < d[best])) best = t;
    }
    if (best < 0) return { f0: 0, aperiodicity: 1 };
    return { f0: this.sampleRate / this._refine(best), aperiodicity: d[best] };
  }
}

// ---------------------------------------------------------------------------
// Tempo and beats
// ---------------------------------------------------------------------------

function interp(y, pos) {
  if (pos <= 0) return y[0];
  const i = Math.floor(pos);
  if (i >= y.length - 1) return y[y.length - 1];
  const f = pos - i;
  return y[i] * (1 - f) + y[i + 1] * f;
}

/**
 * Global tempo from the autocorrelation of the onset envelope, weighted by a
 * log-normal prior around `priorBpm`. Returns { tempo, period (frames),
 * confidence } with tempo = null when the periodicity is not convincing.
 */
export function estimateTempo(env, frameRate, {
  minBpm = 50, maxBpm = 220, priorBpm = 110, priorOctaves = 1, minConfidence = 0.12, minSeconds = 5,
} = {}) {
  const n = env.length;
  const none = { tempo: null, period: 0, confidence: 0 };
  if (n < minSeconds * frameRate) return none;
  // remove the slow-moving trend so only the pulse remains
  const trend = movingMean(env, Math.round(frameRate * 0.5));
  const y = new Float64Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) { y[i] = Math.max(0, env[i] - trend[i]); mean += y[i]; }
  mean /= n;
  for (let i = 0; i < n; i++) y[i] -= mean;
  const lagMin = Math.max(1, Math.floor((60 * frameRate) / maxBpm));
  const lagMax = Math.min(n - 1, Math.ceil((60 * frameRate) / minBpm) * 4 + 2);
  const acf = new Float64Array(lagMax + 1);
  for (let lag = 0; lag <= lagMax; lag++) {
    let s = 0;
    for (let i = 0, m = n - lag; i < m; i++) s += y[i] * y[i + lag];
    acf[lag] = s / (n - lag);
  }
  if (!(acf[0] > 0)) return none;
  const lagHi = Math.min(lagMax, Math.ceil((60 * frameRate) / minBpm));
  let best = -1, bestScore = -Infinity;
  for (let lag = lagMin; lag <= lagHi; lag++) {
    if (!(acf[lag] >= acf[lag - 1] && acf[lag] >= acf[lag + 1])) continue;
    const bpm = (60 * frameRate) / lag;
    const z = Math.log2(bpm / priorBpm) / priorOctaves;
    const score = (acf[lag] / acf[0]) * Math.exp(-0.5 * z * z);
    if (score > bestScore) { bestScore = score; best = lag; }
  }
  if (best < 0) return none;
  const confidence = acf[best] / acf[0];
  if (confidence < minConfidence) return { ...none, confidence };
  // refine the period with the peaks at its first few multiples
  let num = 0, den = 0;
  for (let k = 1; k <= 4; k++) {
    const c = Math.round(best * k);
    if (c + 1 > lagMax) break;
    let p = c;
    for (let j = Math.max(1, c - 2); j <= Math.min(lagMax - 1, c + 2); j++) if (acf[j] > acf[p]) p = j;
    const pos = parabolicPeak(acf, p);
    num += k * pos;
    den += k * k;
  }
  const period = den > 0 ? num / den : best;
  return { tempo: (60 * frameRate) / period, period, confidence };
}

/**
 * A fixed beat grid with the given period (frames) whose phase maximises the
 * onset envelope summed along the grid. Returns beat positions in frames
 * restricted to [startFrame, endFrame].
 */
export function beatGrid(env, period, startFrame = 0, endFrame = env.length - 1) {
  if (!(period > 1)) return [];
  const steps = Math.max(1, Math.round(period * 4));
  const scores = new Float64Array(steps);
  for (let s = 0; s < steps; s++) {
    const phase = (s / steps) * period;
    let acc = 0;
    for (let p = phase; p < env.length; p += period) acc += interp(env, p);
    scores[s] = acc;
  }
  let best = 0;
  for (let s = 1; s < steps; s++) if (scores[s] > scores[best]) best = s;
  const phase = (best / steps) * period;
  const beats = [];
  const k0 = Math.ceil((startFrame - phase) / period);
  for (let k = Math.max(0, k0); ; k++) {
    const pos = phase + k * period;
    if (pos > endFrame) break;
    beats.push(pos);
  }
  return beats;
}
