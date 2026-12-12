/**
 * Canvas renderer: a perspective note highway, receptors, beat lines, HUD.
 *
 * Every note's position is computed from the song clock each frame
 * (`u = (note.time - songTime) / approachTime`, 1 = far end, 0 = hit line),
 * so motion is perfectly smooth at any refresh rate and can't drift.
 */
import { JUDGEMENTS, LANES, LANE_COUNT } from '../config.js';
import { NoteState } from '../game/session.js';
import { clamp, rgba } from '../util/math.js';
import { glowSprite, noteSprite, receptorSprite } from './sprites.js';

/** On-screen scale of the far end of the highway (perspective strength). */
const P_FAR = 0.42;
const MULTIPLIER_COLORS = ['#c8d0ff', '#7df9ff', '#9dff6a', '#ff7de9'];
const FONT = 'Orbitron, system-ui, sans-serif';

/** Indices into `this.glows` (lane colours first). */
export const GLOW_WHITE = LANE_COUNT;
export const GLOW_RED = LANE_COUNT + 1;

export class Renderer {
  /** @param {HTMLCanvasElement} canvas */
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    this.w = 0;
    this.h = 0;
    this.dpr = 1;
    this.L = null;
    this.showKeyLabels = true;
    this._noteCursor = 0;
    this._beatCursor = 0;
    this._lastSongTime = -Infinity;
  }

  /** Recompute layout and re-bake sprites for the current window size. */
  resize(w = window.innerWidth, h = window.innerHeight, dpr = Math.min(2, window.devicePixelRatio || 1)) {
    this.w = w;
    this.h = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this._layout();
    this._bake();
  }

  setKeyLabels(show) {
    if (show === this.showKeyLabels) return;
    this.showKeyLabels = show;
    if (this.L) this._bakeStatic();
  }

  _layout() {
    const { w, h } = this;
    const portrait = h > w * 1.1;
    const laneW = portrait ? clamp(w * 0.21, 56, 120) : clamp(Math.min(w * 0.085, h * 0.125), 60, 132);
    const highwayW = laneW * LANE_COUNT;
    const hitY = Math.round(h * (portrait ? 0.82 : 0.8));
    const topY = Math.round(h * (portrait ? 0.15 : 0.06));
    const zFar = 1 / P_FAR - 1;
    const vanishY = (topY - hitY * P_FAR) / (1 - P_FAR);
    const noteW = laneW * 0.84;
    const noteH = Math.max(16, Math.round(laneW * 0.3));
    // Perspective scale where the highway leaves the bottom of the screen.
    const pBottom = (h + noteH * 2 - vanishY) / (hitY - vanishY);
    this.L = {
      portrait,
      laneW,
      highwayW,
      hitY,
      topY,
      zFar,
      vanishY,
      cx: w / 2,
      noteW,
      noteH,
      pBottom,
      uBottom: (1 / pBottom - 1) / zFar,
      ui: clamp(laneW / 100, 0.7, 1.25),
      sidePanels: !portrait && w - highwayW > 560,
    };
  }

  /** Perspective scale for approach fraction u. */
  scaleAt(u) {
    return 1 / (1 + u * this.L.zFar);
  }

  yAt(p) {
    return this.L.vanishY + (this.L.hitY - this.L.vanishY) * p;
  }

  /** x of lane boundary `edge` (0..LANE_COUNT) at scale p. */
  edgeX(edge, p) {
    return this.L.cx + (edge - LANE_COUNT / 2) * this.L.laneW * p;
  }

  laneCenterX(lane, p = 1) {
    return this.edgeX(lane + 0.5, p);
  }

  /** Which lane a touch at (x, y) means, or -1. Generous on narrow screens. */
  laneAt(x) {
    const L = this.L;
    const left = L.cx - L.highwayW / 2;
    const lane = Math.floor((x - left) / L.laneW);
    if (L.portrait) return clamp(lane, 0, LANE_COUNT - 1);
    if (lane < -1 || lane > LANE_COUNT) return -1;
    return clamp(lane, 0, LANE_COUNT - 1);
  }

  /** Where hit effects for a lane originate. */
  receptorPos(lane) {
    return { x: this.laneCenterX(lane, 1), y: this.L.hitY };
  }

  _bake() {
    const { dpr } = this;
    const { noteW, noteH } = this.L;
    this.noteSprites = LANES.map((l) => noteSprite(l.color, noteW, noteH, dpr));
    this.dullSprite = noteSprite('#888888', noteW, noteH, dpr, { dull: true });
    this.receptorIdle = LANES.map((l) => receptorSprite(l.color, noteW, noteH, dpr, false));
    this.receptorDown = LANES.map((l) => receptorSprite(l.color, noteW, noteH, dpr, true));
    this.glows = [...LANES.map((l) => glowSprite(l.color, 48, dpr)), glowSprite('#ffffff', 48, dpr), glowSprite('#ff4d6d', 48, dpr)];
    this.bigGlow = glowSprite('#6c4bff', 256, 1);
    this._bakeStatic();
    this._bakeGradients();
  }

  /** Background, highway body, lane dividers, key labels, vignette. */
  _bakeStatic() {
    const { w, h, dpr } = this;
    const L = this.L;
    const c = document.createElement('canvas');
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    const ctx = c.getContext('2d');
    ctx.scale(dpr, dpr);

    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#0b0820');
    bg.addColorStop(0.55, '#120c33');
    bg.addColorStop(1, '#05040f');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // Faint horizon glow behind the far end of the highway.
    const hg = ctx.createRadialGradient(L.cx, L.topY, 0, L.cx, L.topY, Math.max(w, h) * 0.6);
    hg.addColorStop(0, 'rgba(120, 80, 255, 0.22)');
    hg.addColorStop(1, 'rgba(120, 80, 255, 0)');
    ctx.fillStyle = hg;
    ctx.fillRect(0, 0, w, h);

    const pT = P_FAR;
    const pB = L.pBottom;
    const yT = L.topY;
    const yB = this.yAt(pB);

    // Highway body.
    ctx.beginPath();
    ctx.moveTo(this.edgeX(0, pT), yT);
    ctx.lineTo(this.edgeX(LANE_COUNT, pT), yT);
    ctx.lineTo(this.edgeX(LANE_COUNT, pB), yB);
    ctx.lineTo(this.edgeX(0, pB), yB);
    ctx.closePath();
    const body = ctx.createLinearGradient(0, yT, 0, h);
    body.addColorStop(0, 'rgba(14, 14, 40, 0)');
    body.addColorStop(0.18, 'rgba(14, 14, 40, 0.88)');
    body.addColorStop((L.hitY - yT) / (h - yT), 'rgba(22, 20, 58, 0.96)');
    body.addColorStop(1, 'rgba(8, 8, 24, 0.98)');
    ctx.fillStyle = body;
    ctx.fill();

    // Per-lane tint + dividers.
    LANES.forEach((lane, i) => {
      ctx.beginPath();
      ctx.moveTo(this.edgeX(i, pT), yT);
      ctx.lineTo(this.edgeX(i + 1, pT), yT);
      ctx.lineTo(this.edgeX(i + 1, pB), yB);
      ctx.lineTo(this.edgeX(i, pB), yB);
      ctx.closePath();
      const tint = ctx.createLinearGradient(0, yT, 0, L.hitY);
      tint.addColorStop(0, rgba(lane.color, 0));
      tint.addColorStop(1, rgba(lane.color, 0.06));
      ctx.fillStyle = tint;
      ctx.fill();
    });
    ctx.lineWidth = 1;
    for (let i = 1; i < LANE_COUNT; i++) {
      const g = ctx.createLinearGradient(0, yT, 0, h);
      g.addColorStop(0, 'rgba(255,255,255,0)');
      g.addColorStop(0.3, 'rgba(255,255,255,0.07)');
      g.addColorStop(1, 'rgba(255,255,255,0.1)');
      ctx.strokeStyle = g;
      ctx.beginPath();
      ctx.moveTo(this.edgeX(i, pT), yT);
      ctx.lineTo(this.edgeX(i, pB), yB);
      ctx.stroke();
    }

    if (this.showKeyLabels) {
      ctx.font = `700 ${Math.round(15 * L.ui)}px ${FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      LANES.forEach((lane, i) => {
        ctx.fillStyle = rgba(lane.color, 0.55);
        ctx.fillText(lane.key, this.laneCenterX(i, 1), L.hitY + L.noteH * 1.55);
      });
    }

    // Vignette.
    const v = ctx.createRadialGradient(L.cx, h * 0.55, Math.min(w, h) * 0.35, L.cx, h * 0.55, Math.max(w, h) * 0.85);
    v.addColorStop(0, 'rgba(0,0,0,0)');
    v.addColorStop(1, 'rgba(0,0,0,0.55)');
    ctx.fillStyle = v;
    ctx.fillRect(0, 0, w, h);

    this.staticLayer = c;
  }

  _bakeGradients() {
    const { ctx } = this;
    const L = this.L;
    this.beamTop = this.scaleAt(0.6);
    const yTop = this.yAt(this.beamTop);
    this.beamGradients = LANES.map((lane) => {
      const g = ctx.createLinearGradient(0, L.hitY, 0, yTop);
      g.addColorStop(0, rgba(lane.color, 0.55));
      g.addColorStop(0.35, rgba(lane.color, 0.18));
      g.addColorStop(1, rgba(lane.color, 0));
      return g;
    });
    // Rails, one gradient per multiplier colour (alpha is applied at draw time).
    this.railGradients = MULTIPLIER_COLORS.map((color) => {
      const g = ctx.createLinearGradient(0, L.topY, 0, L.hitY);
      g.addColorStop(0, rgba(color, 0));
      g.addColorStop(1, rgba(color, 1));
      return g;
    });
    const pg = ctx.createLinearGradient(0, 0, this.w, 0);
    pg.addColorStop(0, '#3ee8b5');
    pg.addColorStop(0.5, '#4cc9ff');
    pg.addColorStop(1, '#ff5c8a');
    this.progressGradient = pg;
    const red = ctx.createLinearGradient(0, L.hitY + L.noteH, 0, yTop);
    red.addColorStop(0, 'rgba(255,60,90,0.5)');
    red.addColorStop(1, 'rgba(255,60,90,0)');
    this.missGradient = red;
  }

  _laneQuad(ctx, lane, pNear, pFar) {
    const yN = this.yAt(pNear);
    const yF = this.yAt(pFar);
    ctx.beginPath();
    ctx.moveTo(this.edgeX(lane, pFar), yF);
    ctx.lineTo(this.edgeX(lane + 1, pFar), yF);
    ctx.lineTo(this.edgeX(lane + 1, pNear), yN);
    ctx.lineTo(this.edgeX(lane, pNear), yN);
    ctx.closePath();
  }

  /**
   * Draw one frame.
   * @param {object} scene  see App#scene
   * @param {import('./effects.js').Effects} fx
   * @param {number} now  effect time in seconds
   */
  draw(scene, fx, now) {
    const { ctx, w, h, dpr } = this;
    const L = this.L;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.drawImage(this.staticLayer, 0, 0, w, h);

    // Beat pulse behind the highway.
    if (scene.pulse > 0.01) {
      ctx.globalCompositeOperation = 'lighter';
      ctx.globalAlpha = scene.pulse * 0.35;
      const s = L.highwayW * 2.4;
      ctx.drawImage(this.bigGlow.canvas, L.cx - s / 2, L.topY - s * 0.35, s, s * 0.7);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
    }

    const shake = fx.shakeOffset(now);
    ctx.save();
    ctx.translate(shake, 0);

    this._drawBeatLines(scene);
    this._drawLaneLights(scene);
    this._drawRails(scene);
    this._drawReceptors(scene);
    if (scene.notes) this._drawNotes(scene);
    fx.drawWorld(ctx, this.glows, now);
    ctx.restore();

    if (scene.mode === 'play' || scene.mode === 'paused' || scene.mode === 'resuming') {
      this._drawHud(scene, fx, now);
      fx.drawPopup(ctx, L.cx, L.hitY - L.laneW * 1.75, L.ui, now, scene.showTiming);
      fx.drawMilestone(ctx, L.cx, (L.topY + L.hitY) * 0.42, L.ui, now);
    }
    if (scene.countdown) this._drawCountdown(scene.countdown);
    if (scene.dim > 0) {
      ctx.fillStyle = `rgba(4, 3, 14, ${scene.dim})`;
      ctx.fillRect(0, 0, w, h);
    }
  }

  _drawBeatLines(scene) {
    const { ctx } = this;
    const L = this.L;
    const t = scene.songTime;
    const A = scene.approach;
    const tMin = t + L.uBottom * A;
    const tMax = t + A;
    const line = (time, strong) => {
      const u = (time - t) / A;
      const p = this.scaleAt(u);
      const y = this.yAt(p);
      const fade = u > 0.75 ? clamp((1 - u) / 0.25, 0, 1) : 1;
      ctx.globalAlpha = fade * (strong ? 0.32 : 0.12);
      ctx.lineWidth = strong ? 2 : 1;
      ctx.beginPath();
      ctx.moveTo(this.edgeX(0, p), y);
      ctx.lineTo(this.edgeX(LANE_COUNT, p), y);
      ctx.stroke();
    };
    ctx.save();
    ctx.strokeStyle = '#b9b4ff';
    const beats = scene.beats;
    if (beats && beats.length) {
      if (t < this._lastSongTime) this._beatCursor = 0;
      while (this._beatCursor < beats.length && beats[this._beatCursor] < tMin) this._beatCursor++;
      for (let i = this._beatCursor; i < beats.length && beats[i] <= tMax; i++) line(beats[i], i % 4 === 0);
    } else {
      // No beat grid: evenly spaced guide lines still sell the motion.
      const step = 0.5;
      for (let k = Math.ceil(tMin / step); k * step <= tMax; k++) line(k * step, k % 4 === 0);
    }
    ctx.restore();
  }

  _drawLaneLights(scene) {
    const { ctx } = this;
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (let i = 0; i < LANE_COUNT; i++) {
      const lane = scene.lanes[i];
      if (lane.glow > 0.01) {
        ctx.globalAlpha = Math.min(1, lane.glow);
        ctx.fillStyle = this.beamGradients[i];
        this._laneQuad(ctx, i, 1, this.beamTop);
        ctx.fill();
      }
      if (lane.flash > 0.01) {
        ctx.globalAlpha = lane.flash;
        ctx.fillStyle = this.missGradient;
        this._laneQuad(ctx, i, this.scaleAt(-0.05), this.beamTop);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  _drawRails(scene) {
    const { ctx } = this;
    const L = this.L;
    const rail = this.railGradients[(scene.hud?.multiplier || 1) - 1];
    const pT = P_FAR;
    const pB = L.pBottom;
    const yT = L.topY;
    const yB = this.yAt(pB);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.strokeStyle = rail;
    ctx.lineWidth = 3;
    ctx.globalAlpha = Math.min(1, 0.55 + scene.pulse * 0.3);
    for (const edge of [0, LANE_COUNT]) {
      ctx.beginPath();
      ctx.moveTo(this.edgeX(edge, pT), yT);
      ctx.lineTo(this.edgeX(edge, pB), yB);
      ctx.stroke();
    }
    // Hit line.
    ctx.globalAlpha = 0.35 + scene.pulse * 0.35;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(this.edgeX(0, 1), L.hitY);
    ctx.lineTo(this.edgeX(LANE_COUNT, 1), L.hitY);
    ctx.stroke();
    ctx.restore();
  }

  _drawReceptors(scene) {
    const { ctx } = this;
    const L = this.L;
    for (let i = 0; i < LANE_COUNT; i++) {
      const down = scene.lanes[i].held;
      const s = down ? this.receptorDown[i] : this.receptorIdle[i];
      const k = down ? 0.93 : 1;
      const dw = s.w * k;
      const dh = s.h * k;
      ctx.drawImage(s.canvas, this.laneCenterX(i, 1) - dw / 2, L.hitY - dh / 2, dw, dh);
    }
  }

  _drawNotes(scene) {
    const { ctx } = this;
    const L = this.L;
    const notes = scene.notes;
    const t = scene.songTime;
    const A = scene.approach;
    if (t < this._lastSongTime) this._noteCursor = 0; // restarted
    this._lastSongTime = t;
    while (this._noteCursor < notes.length && (notes[this._noteCursor].time - t) / A < L.uBottom) this._noteCursor++;

    // Draw far-to-near so closer notes overlap farther ones.
    let end = this._noteCursor;
    while (end < notes.length && (notes[end].time - t) / A <= 1.06) end++;
    for (let i = end - 1; i >= this._noteCursor; i--) {
      const n = notes[i];
      if (n.state === NoteState.HIT) continue;
      const u = (n.time - t) / A;
      const p = this.scaleAt(u);
      const missed = n.state === NoteState.MISSED;
      const sprite = missed ? this.dullSprite : this.noteSprites[n.lane];
      const fade = u > 0.82 ? clamp((1.06 - u) / 0.24, 0, 1) : 1;
      ctx.globalAlpha = missed ? fade * 0.5 : fade;
      const sw = sprite.w * p;
      const sh = sprite.h * p;
      ctx.drawImage(sprite.canvas, this.laneCenterX(n.lane, p) - sw / 2, this.yAt(p) - sh / 2, sw, sh);
    }
    ctx.globalAlpha = 1;
  }

  _drawHud(scene, fx, now) {
    const { ctx, w } = this;
    const L = this.L;
    const hud = scene.hud;
    const s = L.ui;
    const multColor = MULTIPLIER_COLORS[hud.multiplier - 1];

    // Song progress along the top edge.
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(0, 0, w, 4);
    ctx.fillStyle = this.progressGradient;
    ctx.fillRect(0, 0, w * clamp(hud.progress, 0, 1), 4);

    ctx.textBaseline = 'alphabetic';
    const label = (text, x, y, align) => {
      ctx.textAlign = align;
      ctx.font = `700 ${Math.round(11 * s)}px ${FONT}`;
      ctx.fillStyle = 'rgba(200, 200, 255, 0.55)';
      ctx.fillText(text, x, y);
    };

    let comboX;
    let comboY;
    let scoreX;
    let scoreY;
    let comboAlign;
    let scoreAlign;
    if (L.sidePanels) {
      comboX = L.cx - L.highwayW / 2 - 40 * s;
      scoreX = L.cx + L.highwayW / 2 + 40 * s;
      comboY = scoreY = L.hitY - 70 * s;
      comboAlign = 'right';
      scoreAlign = 'left';
    } else {
      // Below the top-right buttons (40 px + margin).
      comboX = 18;
      scoreX = w - 18;
      comboY = scoreY = 64 + 52 * s;
      comboAlign = 'left';
      scoreAlign = 'right';
    }

    // Combo + multiplier.
    label('COMBO', comboX, comboY - 46 * s, comboAlign);
    ctx.save();
    ctx.translate(comboX, comboY);
    const cs = fx.comboScale(now);
    ctx.scale(cs, cs);
    ctx.textAlign = comboAlign;
    ctx.font = `900 ${Math.round(44 * s)}px ${FONT}`;
    ctx.fillStyle = hud.combo > 0 ? '#ffffff' : 'rgba(255,255,255,0.35)';
    ctx.fillText(String(hud.combo), 0, 0);
    ctx.restore();

    ctx.save();
    ctx.translate(comboX, comboY + 34 * s);
    const ms = fx.multiplierScale(now);
    ctx.scale(ms, ms);
    ctx.textAlign = comboAlign;
    ctx.font = `900 ${Math.round(22 * s)}px ${FONT}`;
    ctx.fillStyle = multColor;
    ctx.globalAlpha = hud.multiplier > 1 ? 1 : 0.45;
    ctx.fillText(`×${hud.multiplier}`, 0, 0);
    ctx.restore();

    // Score + accuracy.
    label('SCORE', scoreX, scoreY - 46 * s, scoreAlign);
    ctx.textAlign = scoreAlign;
    ctx.font = `900 ${Math.round(36 * s)}px ${FONT}`;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(Math.round(hud.score).toLocaleString('en-US'), scoreX, scoreY);
    ctx.font = `700 ${Math.round(16 * s)}px ${FONT}`;
    ctx.fillStyle = 'rgba(200, 220, 255, 0.75)';
    ctx.fillText(`${(hud.accuracy * 100).toFixed(1)}%`, scoreX, scoreY + 30 * s);

    if (L.sidePanels && hud.title) {
      ctx.textAlign = 'left';
      ctx.font = `700 ${Math.round(12 * s)}px ${FONT}`;
      ctx.fillStyle = 'rgba(220, 220, 255, 0.6)';
      ctx.fillText(hud.title.toUpperCase(), 20, 32);
      ctx.fillStyle = 'rgba(200, 200, 255, 0.4)';
      ctx.fillText(hud.subtitle.toUpperCase(), 20, 52);
    }
  }

  _drawCountdown(cd) {
    const { ctx } = this;
    const L = this.L;
    const k = cd.phase; // 0..1 within the current step
    const scale = 1.5 - 0.5 * Math.min(1, k * 4);
    ctx.save();
    ctx.globalAlpha = k < 0.75 ? 1 : 1 - (k - 0.75) / 0.25;
    ctx.translate(L.cx, (L.topY + L.hitY) / 2);
    ctx.scale(scale, scale);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = `900 ${Math.round(84 * L.ui)}px ${FONT}`;
    ctx.lineWidth = 8;
    ctx.strokeStyle = 'rgba(5,6,20,0.7)';
    ctx.strokeText(cd.label, 0, 0);
    ctx.fillStyle = cd.label === 'GO!' ? JUDGEMENTS.perfect.color : '#ffffff';
    ctx.fillText(cd.label, 0, 0);
    ctx.restore();
  }
}
