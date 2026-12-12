/**
 * Juice: particles, shockwave rings, judgement pop-ups, combo bumps, screen
 * shake. Particles live in preallocated typed arrays, so a dense passage
 * doesn't churn the garbage collector mid-song.
 *
 * Time is passed in (seconds), and randomness comes from a seeded RNG, so a
 * frame is fully determined by its inputs (the demo video relies on this).
 */
import { JUDGEMENTS } from '../config.js';
import { clamp, easeOutBack, easeOutCubic } from '../util/math.js';
import { createRng } from '../util/rng.js';

const MAX_PARTICLES = 700;
const MAX_RINGS = 24;

export class Effects {
  constructor(seed = 7) {
    this.rng = createRng(seed);
    this.px = new Float32Array(MAX_PARTICLES);
    this.py = new Float32Array(MAX_PARTICLES);
    this.vx = new Float32Array(MAX_PARTICLES);
    this.vy = new Float32Array(MAX_PARTICLES);
    this.life = new Float32Array(MAX_PARTICLES);
    this.maxLife = new Float32Array(MAX_PARTICLES);
    this.size = new Float32Array(MAX_PARTICLES);
    this.sprite = new Uint8Array(MAX_PARTICLES);
    this.count = 0;

    this.rings = Array.from({ length: MAX_RINGS }, () => ({ alive: false, x: 0, y: 0, r: 0, t0: 0, dur: 0, color: '#fff', width: 3 }));
    this.popup = null; // { label, color, sub, t0 }
    this.comboBump = -10;
    this.multiplierBump = -10;
    this.milestone = null; // { text, t0 }
    this.shakeT0 = -10;
    this.shakeAmp = 0;
    this.reduced = false;
  }

  reset() {
    this.count = 0;
    this.rings.forEach((r) => (r.alive = false));
    this.popup = null;
    this.milestone = null;
    this.shakeAmp = 0;
  }

  /** Spray sparks from (x, y). `sprite` indexes the renderer's glow sprites. */
  burst(x, y, sprite, amount, power = 1) {
    if (this.reduced) amount = Math.ceil(amount / 4);
    const rng = this.rng;
    for (let k = 0; k < amount; k++) {
      let i = this.count;
      if (i >= MAX_PARTICLES) i = Math.floor(rng() * MAX_PARTICLES); // recycle a random one
      else this.count++;
      const angle = -Math.PI / 2 + (rng() - 0.5) * Math.PI * 1.25;
      const speed = (180 + rng() * 520) * power;
      this.px[i] = x + (rng() - 0.5) * 30;
      this.py[i] = y;
      this.vx[i] = Math.cos(angle) * speed;
      this.vy[i] = Math.sin(angle) * speed;
      this.maxLife[i] = this.life[i] = 0.35 + rng() * 0.45;
      this.size[i] = 6 + rng() * 14;
      this.sprite[i] = sprite;
    }
  }

  ring(x, y, color, radius, now, dur = 0.35, width = 3) {
    let slot = this.rings.find((r) => !r.alive);
    if (!slot) slot = this.rings.reduce((a, b) => (a.t0 < b.t0 ? a : b));
    Object.assign(slot, { alive: true, x, y, r: radius, t0: now, dur, color, width });
  }

  judgement(name, now, sub = '') {
    const j = JUDGEMENTS[name];
    this.popup = { label: j.label, color: j.color, sub, t0: now };
  }

  bumpCombo(now) {
    this.comboBump = now;
  }

  bumpMultiplier(now) {
    this.multiplierBump = now;
  }

  celebrate(text, now) {
    this.milestone = { text, t0: now };
  }

  shake(amp, now) {
    if (this.reduced) return;
    this.shakeAmp = amp;
    this.shakeT0 = now;
  }

  /** Current camera offset from screen shake. */
  shakeOffset(now) {
    const t = now - this.shakeT0;
    if (t > 0.25 || this.shakeAmp === 0) return 0;
    return Math.sin(t * 90) * this.shakeAmp * (1 - t / 0.25);
  }

  update(dt) {
    const { px, py, vx, vy, life } = this;
    const drag = Math.exp(-3.2 * dt);
    let n = this.count;
    for (let i = 0; i < n; i++) {
      life[i] -= dt;
      if (life[i] <= 0) {
        // swap-remove with the last live particle
        n--;
        px[i] = px[n]; py[i] = py[n]; vx[i] = vx[n]; vy[i] = vy[n];
        life[i] = life[n]; this.maxLife[i] = this.maxLife[n]; this.size[i] = this.size[n]; this.sprite[i] = this.sprite[n];
        i--;
        continue;
      }
      vx[i] *= drag;
      vy[i] = vy[i] * drag + 900 * dt; // gravity
      px[i] += vx[i] * dt;
      py[i] += vy[i] * dt;
    }
    this.count = n;
  }

  /** Additive world-space effects (particles + rings). */
  drawWorld(ctx, sprites, now) {
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const r of this.rings) {
      if (!r.alive) continue;
      const t = (now - r.t0) / r.dur;
      if (t >= 1 || t < 0) {
        if (t >= 1) r.alive = false;
        continue;
      }
      const e = easeOutCubic(t);
      ctx.globalAlpha = (1 - t) * 0.9;
      ctx.strokeStyle = r.color;
      ctx.lineWidth = r.width * (1 - t) + 0.5;
      ctx.beginPath();
      ctx.ellipse(r.x, r.y, r.r * (0.35 + e), r.r * (0.35 + e) * 0.45, 0, 0, Math.PI * 2);
      ctx.stroke();
    }
    const { px, py, life, maxLife, size, sprite } = this;
    for (let i = 0; i < this.count; i++) {
      const k = life[i] / maxLife[i];
      const s = size[i] * (0.4 + k * 0.6);
      ctx.globalAlpha = k;
      ctx.drawImage(sprites[sprite[i]].canvas, px[i] - s / 2, py[i] - s / 2, s, s);
    }
    ctx.restore();
  }

  /** Judgement text, centred at (x, y). */
  drawPopup(ctx, x, y, scale, now, showSub) {
    const p = this.popup;
    if (!p) return;
    const t = now - p.t0;
    if (t > 0.65) {
      this.popup = null;
      return;
    }
    const pop = t < 0.12 ? 1.35 - 0.35 * easeOutBack(t / 0.12) : 1;
    const alpha = t < 0.45 ? 1 : 1 - (t - 0.45) / 0.2;
    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.translate(x, y - t * 14 * scale);
    ctx.scale(pop, pop);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${Math.round(30 * scale)}px Orbitron, system-ui, sans-serif`;
    ctx.lineWidth = 5 * scale;
    ctx.strokeStyle = 'rgba(5,6,20,0.75)';
    ctx.strokeText(p.label, 0, 0);
    ctx.fillStyle = p.color;
    ctx.fillText(p.label, 0, 0);
    if (showSub && p.sub) {
      ctx.font = `700 ${Math.round(13 * scale)}px Orbitron, system-ui, sans-serif`;
      ctx.fillStyle = 'rgba(255,255,255,0.75)';
      ctx.fillText(p.sub, 0, 26 * scale);
    }
    ctx.restore();
  }

  /** Scale factor for the combo counter's bump animation. */
  comboScale(now) {
    const t = now - this.comboBump;
    return t < 0.14 ? 1 + 0.22 * (1 - easeOutCubic(t / 0.14)) : 1;
  }

  multiplierScale(now) {
    const t = now - this.multiplierBump;
    return t < 0.35 ? 1 + 0.5 * (1 - easeOutCubic(t / 0.35)) : 1;
  }

  drawMilestone(ctx, x, y, scale, now) {
    const m = this.milestone;
    if (!m) return;
    const t = now - m.t0;
    if (t > 1.1) {
      this.milestone = null;
      return;
    }
    const alpha = t < 0.8 ? 1 : 1 - (t - 0.8) / 0.3;
    const grow = 0.8 + 0.2 * easeOutBack(Math.min(1, t / 0.25));
    ctx.save();
    ctx.globalAlpha = clamp(alpha, 0, 1);
    ctx.translate(x, y);
    ctx.scale(grow, grow);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${Math.round(40 * scale)}px Orbitron, system-ui, sans-serif`;
    const g = ctx.createLinearGradient(-150 * scale, 0, 150 * scale, 0);
    g.addColorStop(0, '#7df9ff');
    g.addColorStop(0.5, '#ffffff');
    g.addColorStop(1, '#ff7de9');
    ctx.lineWidth = 6 * scale;
    ctx.strokeStyle = 'rgba(5,6,20,0.7)';
    ctx.strokeText(m.text, 0, 0);
    ctx.fillStyle = g;
    ctx.fillText(m.text, 0, 0);
    ctx.restore();
  }
}
