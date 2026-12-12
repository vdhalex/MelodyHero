/**
 * Song clocks. A clock answers "what song time is it at performance-time T?"
 * Note positions and judgement both derive from this, so the chart can never
 * drift from the music, whatever the frame rate does.
 */

/**
 * Follows an AudioContext. `AudioContext.currentTime` moves in coarse steps
 * and doesn't account for output latency, so we map audio time onto
 * `performance.now()` using `getOutputTimestamp()` (what is audible *now*),
 * smooth the mapping, and never let song time run backwards.
 */
export class AudioClock {
  /** @param {AudioContext} ctx */
  constructor(ctx) {
    this.ctx = ctx;
    this.running = false;
    this.songStartCtxTime = 0; // context time at which song position 0 is audible
    this.offsetSec = 0; // player calibration: positive = judge later
    this._skew = null; // smoothed (contextTime - perfTime/1000)
    this._frozenAt = 0;
    this._last = -Infinity;
  }

  /** The song's position 0 plays at context time `ctxTime`. */
  start(ctxTime) {
    this.songStartCtxTime = ctxTime;
    this.running = true;
    this._skew = null;
    this._last = -Infinity;
  }

  /** Freeze at the current song time (pause / end). */
  freeze(perfNow = performance.now()) {
    this._frozenAt = this.songTimeAt(perfNow);
    this.running = false;
  }

  /** Resume after the AudioContext has resumed: re-measure from scratch. */
  unfreeze() {
    this.running = true;
    this._skew = null;
  }

  _measureSkew() {
    const ctx = this.ctx;
    let contextTime;
    let perfTime;
    const ts = typeof ctx.getOutputTimestamp === 'function' ? ctx.getOutputTimestamp() : null;
    if (ts && ts.performanceTime > 0 && ts.contextTime > 0) {
      contextTime = ts.contextTime;
      perfTime = ts.performanceTime;
    } else {
      // Fallback: currentTime minus the known output latency.
      contextTime = ctx.currentTime - (ctx.outputLatency || 0) - (ctx.baseLatency || 0);
      perfTime = performance.now();
    }
    return contextTime - perfTime / 1000;
  }

  /** Call once per frame to refine the audio→performance mapping. */
  sync() {
    if (!this.running) return;
    const measured = this._measureSkew();
    if (this._skew === null || Math.abs(measured - this._skew) > 0.05) {
      this._skew = measured; // first sample or a real jump (device change): snap
    } else {
      this._skew += (measured - this._skew) * 0.04; // filter out timestamp jitter
    }
  }

  /** Song time (seconds) at performance time `perfNow` (ms). */
  songTimeAt(perfNow) {
    if (!this.running) return this._frozenAt;
    if (this._skew === null) this.sync();
    return perfNow / 1000 + this._skew - this.songStartCtxTime - this.offsetSec;
  }

  /** Song time for rendering this frame: monotonic. */
  now(perfNow = performance.now()) {
    const t = this.songTimeAt(perfNow);
    if (this.running && t < this._last) return this._last;
    this._last = t;
    return t;
  }
}

/** A clock that is set explicitly: tests, attract mode and video capture. */
export class ManualClock {
  constructor(t = 0) {
    this.t = t;
    this.running = true;
  }
  set(t) {
    this.t = t;
  }
  sync() {}
  freeze() {}
  unfreeze() {}
  songTimeAt() {
    return this.t;
  }
  now() {
    return this.t;
  }
}
