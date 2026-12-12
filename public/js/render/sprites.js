/**
 * Pre-rendered bitmaps. Glows and gradients are expensive to draw every frame
 * (the old game used shadowBlur per note per frame); we bake them once per
 * layout and just blit them.
 */
import { rgba } from '../util/math.js';

function makeCanvas(w, h, dpr) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.ceil(w * dpr));
  c.height = Math.max(1, Math.ceil(h * dpr));
  const ctx = c.getContext('2d');
  ctx.scale(dpr, dpr);
  return { canvas: c, ctx, w, h };
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
}

/**
 * A note gem with a soft outer glow.
 * @returns {{ canvas: HTMLCanvasElement, w: number, h: number, bodyW: number, bodyH: number }}
 */
export function noteSprite(color, bodyW, bodyH, dpr, { dull = false } = {}) {
  const pad = Math.ceil(bodyH * 0.8);
  const s = makeCanvas(bodyW + pad * 2, bodyH + pad * 2, dpr);
  const { ctx } = s;
  const r = bodyH * 0.42;
  const base = dull ? '#5b6177' : color;

  if (!dull) {
    ctx.save();
    ctx.shadowColor = rgba(color, 0.85);
    ctx.shadowBlur = pad * 0.9;
    roundRect(ctx, pad, pad, bodyW, bodyH, r);
    ctx.fillStyle = rgba(color, 0.9);
    ctx.fill();
    ctx.restore();
  }

  const g = ctx.createLinearGradient(0, pad, 0, pad + bodyH);
  g.addColorStop(0, dull ? '#8a90a6' : mix(color, '#ffffff', 0.55));
  g.addColorStop(0.45, base);
  g.addColorStop(1, dull ? '#3a3f52' : mix(color, '#000000', 0.35));
  roundRect(ctx, pad, pad, bodyW, bodyH, r);
  ctx.fillStyle = g;
  ctx.fill();

  // Glassy highlight and a crisp rim.
  roundRect(ctx, pad + bodyH * 0.25, pad + bodyH * 0.16, bodyW - bodyH * 0.5, bodyH * 0.22, bodyH * 0.11);
  ctx.fillStyle = `rgba(255,255,255,${dull ? 0.18 : 0.55})`;
  ctx.fill();
  roundRect(ctx, pad + 0.75, pad + 0.75, bodyW - 1.5, bodyH - 1.5, r);
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = `rgba(255,255,255,${dull ? 0.15 : 0.6})`;
  ctx.stroke();

  return { ...s, bodyW, bodyH };
}

/** The target at the hit line, idle and pressed. */
export function receptorSprite(color, bodyW, bodyH, dpr, pressed) {
  const pad = Math.ceil(bodyH * 1.1);
  const s = makeCanvas(bodyW + pad * 2, bodyH + pad * 2, dpr);
  const { ctx } = s;
  const r = bodyH * 0.42;
  if (pressed) {
    ctx.save();
    ctx.shadowColor = color;
    ctx.shadowBlur = pad;
    roundRect(ctx, pad, pad, bodyW, bodyH, r);
    ctx.fillStyle = rgba(color, 0.75);
    ctx.fill();
    ctx.restore();
    roundRect(ctx, pad + 3, pad + 3, bodyW - 6, bodyH - 6, r * 0.8);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fill();
  } else {
    roundRect(ctx, pad, pad, bodyW, bodyH, r);
    ctx.fillStyle = rgba(color, 0.1);
    ctx.fill();
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = rgba(color, 0.8);
    ctx.stroke();
    roundRect(ctx, pad + 5, pad + 5, bodyW - 10, bodyH - 10, r * 0.7);
    ctx.lineWidth = 1;
    ctx.strokeStyle = rgba(color, 0.3);
    ctx.stroke();
  }
  return { ...s, bodyW, bodyH };
}

/** A soft round glow, white-hot in the middle. */
export function glowSprite(color, size, dpr) {
  const s = makeCanvas(size, size, dpr);
  const g = s.ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.18, rgba(color, 0.95));
  g.addColorStop(0.5, rgba(color, 0.3));
  g.addColorStop(1, rgba(color, 0));
  s.ctx.fillStyle = g;
  s.ctx.fillRect(0, 0, size, size);
  return s;
}

/** Mix two #rrggbb colours. */
export function mix(a, b, t) {
  const pa = parseInt(a.slice(1), 16);
  const pb = parseInt(b.slice(1), 16);
  const ch = (shift) => Math.round(((pa >> shift) & 255) * (1 - t) + ((pb >> shift) & 255) * t);
  return `#${((1 << 24) | (ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).slice(1)}`;
}
