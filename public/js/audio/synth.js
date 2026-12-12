/**
 * Short synthesized sounds. Each function schedules a self-contained voice on
 * any BaseAudioContext (live or offline, so the demo video can render the same
 * sounds) and stops every node it creates, so nothing leaks.
 */

function envelope(ctx, when, peak, attack, decay) {
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, when);
  g.gain.exponentialRampToValueAtTime(peak, when + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, when + attack + decay);
  return g;
}

/**
 * A bright pluck at `freq`, used for hits. `sparkle` adds a high shimmer
 * partial (perfect hits).
 */
export function pluck(ctx, dest, when, freq, gain = 0.2, sparkle = false) {
  const end = when + 0.6;
  const env = envelope(ctx, when, gain, 0.004, 0.42);
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.Q.value = 0.8;
  filter.frequency.setValueAtTime(Math.min(16000, freq * 9), when);
  filter.frequency.exponentialRampToValueAtTime(Math.max(200, freq * 1.6), when + 0.3);

  const body = ctx.createOscillator();
  body.type = 'triangle';
  body.frequency.value = freq;
  const octave = ctx.createOscillator();
  octave.type = 'sine';
  octave.frequency.value = freq * 2;
  const octaveGain = ctx.createGain();
  octaveGain.gain.value = 0.3;

  body.connect(filter);
  octave.connect(octaveGain).connect(filter);
  filter.connect(env).connect(dest);
  body.start(when);
  octave.start(when);
  body.stop(end);
  octave.stop(end);

  if (sparkle) {
    const s = ctx.createOscillator();
    s.type = 'sine';
    s.frequency.value = freq * 3;
    const sEnv = envelope(ctx, when, gain * 0.22, 0.002, 0.18);
    s.connect(sEnv).connect(dest);
    s.start(when);
    s.stop(when + 0.25);
  }
}

/** A soft low thud with a falling pitch, used for misses. */
export function thud(ctx, dest, when, gain = 0.25) {
  const osc = ctx.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(150, when);
  osc.frequency.exponentialRampToValueAtTime(52, when + 0.16);
  const env = envelope(ctx, when, gain, 0.003, 0.2);
  osc.connect(env).connect(dest);
  osc.start(when);
  osc.stop(when + 0.26);
}

/** A short blip for the count-in. */
export function tick(ctx, dest, when, accent = false, gain = 0.16) {
  const osc = ctx.createOscillator();
  osc.type = 'square';
  osc.frequency.value = accent ? 1568 : 1046.5;
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.value = 3000;
  const env = envelope(ctx, when, gain, 0.002, 0.07);
  osc.connect(filter).connect(env).connect(dest);
  osc.start(when);
  osc.stop(when + 0.1);
}

/** A quiet muted click for presses that hit nothing. */
export function click(ctx, dest, when, gain = 0.05) {
  const osc = ctx.createOscillator();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(420, when);
  osc.frequency.exponentialRampToValueAtTime(180, when + 0.04);
  const env = envelope(ctx, when, gain, 0.001, 0.05);
  osc.connect(env).connect(dest);
  osc.start(when);
  osc.stop(when + 0.08);
}
