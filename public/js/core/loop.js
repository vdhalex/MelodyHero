/**
 * The one and only animation loop. Starting it twice is a no-op, so screens
 * can never stack extra loops (the old game ended up with hundreds).
 */
export class Loop {
  /** @param {(now: number, dt: number) => void} tick  now in ms, dt in seconds */
  constructor(tick) {
    this.tick = tick;
    this.handle = 0;
    this.last = 0;
    this._frame = this._frame.bind(this);
  }

  get running() {
    return this.handle !== 0;
  }

  start() {
    if (this.handle) return;
    this.last = performance.now();
    this.handle = requestAnimationFrame(this._frame);
  }

  stop() {
    if (this.handle) cancelAnimationFrame(this.handle);
    this.handle = 0;
  }

  _frame(now) {
    this.handle = requestAnimationFrame(this._frame);
    // Clamp dt so a backgrounded tab doesn't explode particle physics.
    const dt = Math.min(0.1, Math.max(0, (now - this.last) / 1000));
    this.last = now;
    this.tick(now, dt);
  }
}
