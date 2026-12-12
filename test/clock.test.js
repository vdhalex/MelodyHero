import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AudioClock } from '../public/js/core/clock.js';

/** A fake AudioContext whose output timestamp we control. */
function fakeCtx() {
  return {
    contextTime: 10,
    performanceTime: 5000,
    getOutputTimestamp() {
      return { contextTime: this.contextTime, performanceTime: this.performanceTime };
    },
    /** Advance real time by `ms`, with the audio clock reporting `jitterMs` error. */
    advance(ms, jitterMs = 0) {
      this.performanceTime += ms;
      this.contextTime += (ms + jitterMs) / 1000;
    },
  };
}

describe('AudioClock', () => {
  it('maps performance time to song time via the output timestamp', () => {
    const ctx = fakeCtx();
    const clock = new AudioClock(ctx);
    clock.start(12); // song position 0 is audible at context time 12
    clock.sync();
    // perf 5000 ↔ ctx 10, so ctx 12 ↔ perf 7000.
    assert.ok(Math.abs(clock.songTimeAt(7000)) < 1e-9);
    assert.ok(Math.abs(clock.songTimeAt(8500) - 1.5) < 1e-9);
    assert.ok(Math.abs(clock.songTimeAt(6000) + 1) < 1e-9); // lead-in: negative
  });

  it('applies the calibration offset', () => {
    const ctx = fakeCtx();
    const clock = new AudioClock(ctx);
    clock.start(10);
    clock.offsetSec = 0.03;
    clock.sync();
    assert.ok(Math.abs(clock.songTimeAt(6000) - 0.97) < 1e-9);
  });

  it('smooths timestamp jitter instead of passing it through', () => {
    const ctx = fakeCtx();
    const clock = new AudioClock(ctx);
    clock.start(10);
    clock.sync();
    let worst = 0;
    for (let i = 0; i < 300; i++) {
      ctx.advance(16.667, i % 2 ? 4 : -4); // ±4 ms jitter each frame
      clock.sync();
      const truth = (ctx.performanceTime - 5000) / 1000;
      worst = Math.max(worst, Math.abs(clock.songTimeAt(ctx.performanceTime) - truth));
    }
    assert.ok(worst < 0.0045, `worst error ${worst}`);
  });

  it('never runs backwards between frames', () => {
    const ctx = fakeCtx();
    const clock = new AudioClock(ctx);
    clock.start(10);
    const a = clock.now(6000);
    ctx.contextTime -= 0.02; // audio clock reports a small step back
    clock.sync();
    const b = clock.now(6001);
    assert.ok(b >= a);
  });

  it('freezes while paused and resumes without a jump backwards', () => {
    const ctx = fakeCtx();
    const clock = new AudioClock(ctx);
    clock.start(10);
    clock.sync();
    const before = clock.now(6000);
    clock.freeze(6000);
    assert.equal(clock.now(9000), before);
    // While suspended the audio clock stood still; perf time moved on 3 s.
    ctx.performanceTime += 3000;
    ctx.contextTime += 0;
    clock.unfreeze();
    const after = clock.now(ctx.performanceTime);
    assert.ok(after >= before - 1e-9);
  });
});
