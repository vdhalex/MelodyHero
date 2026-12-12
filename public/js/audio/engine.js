/**
 * Owns the AudioContext: song playback (the game's master clock), the mix,
 * and sound effects.
 *
 *   song source ─► duck ─► music ─┐
 *   effects ──────────────► sfx ──┴─► compressor ─► destination
 */
import { foldFrequency } from '../util/math.js';
import { click, pluck, thud, tick } from './synth.js';

const HIT_GAIN = { perfect: 0.24, great: 0.2, good: 0.15 };

export class AudioEngine {
  /** @param {{ context?: BaseAudioContext }} [opts]  inject e.g. an OfflineAudioContext */
  constructor({ context = null } = {}) {
    /** @type {BaseAudioContext|null} */
    this.ctx = null;
    this._injected = context;
    this.song = null;
    this.musicVolume = 0.8;
    this.sfxVolume = 0.55;
    this.muted = false;
  }

  /** Create the context lazily (browsers require a user gesture to start it). */
  ensure() {
    if (this.ctx) return this.ctx;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = this._injected || new Ctx({ latencyHint: 'interactive' });
    this.ctx = ctx;

    this.compressor = ctx.createDynamicsCompressor();
    this.compressor.threshold.value = -10;
    this.compressor.knee.value = 8;
    this.compressor.ratio.value = 4;
    this.master = ctx.createGain();
    this.compressor.connect(this.master).connect(ctx.destination);

    this.musicBus = ctx.createGain();
    this.duckBus = ctx.createGain();
    this.duckBus.connect(this.musicBus).connect(this.compressor);
    this.sfxBus = ctx.createGain();
    this.sfxBus.connect(this.compressor);
    this._applyVolumes();
    return ctx;
  }

  async unlock() {
    const ctx = this.ensure();
    if (ctx.state === 'suspended') await ctx.resume();
  }

  /**
   * Resolve once audio is running. Browsers only start audio after a user
   * gesture; a file drop doesn't count, so if we're blocked, call `onBlocked`
   * and wait for the next click or key press.
   */
  async ensureRunning(onBlocked) {
    const ctx = this.ensure();
    if (ctx.state === 'running') return;
    const resumed = await Promise.race([
      ctx.resume().then(() => true, () => false),
      new Promise((r) => setTimeout(() => r(false), 350)),
    ]);
    if (resumed && ctx.state === 'running') return;
    onBlocked?.();
    await new Promise((resolve) => {
      const go = () => {
        window.removeEventListener('pointerdown', go, true);
        window.removeEventListener('keydown', go, true);
        ctx.resume().then(resolve, resolve);
      };
      window.addEventListener('pointerdown', go, true);
      window.addEventListener('keydown', go, true);
    });
  }

  get now() {
    return this.ctx ? this.ctx.currentTime : 0;
  }

  /** @param {ArrayBuffer} data */
  decode(data) {
    return this.ensure().decodeAudioData(data);
  }

  setVolumes({ music = this.musicVolume, sfx = this.sfxVolume } = {}) {
    this.musicVolume = music;
    this.sfxVolume = sfx;
    this._applyVolumes();
  }

  setMuted(muted) {
    this.muted = muted;
    this._applyVolumes();
  }

  _applyVolumes() {
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    this.master.gain.setTargetAtTime(this.muted ? 0 : 1, t, 0.015);
    this.musicBus.gain.setTargetAtTime(this.musicVolume, t, 0.015);
    this.sfxBus.gain.setTargetAtTime(this.sfxVolume, t, 0.015);
  }

  /**
   * Start `buffer` so that song position 0 is at context time `startAt`
   * (which may be in the future for a lead-in, or the past to resume midway).
   */
  playSong(buffer, startAt) {
    this.stopSong();
    const ctx = this.ensure();
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    const gain = ctx.createGain(); // per song, so a fade-out can't touch the next song
    src.connect(gain).connect(this.duckBus);
    const now = ctx.currentTime;
    if (startAt >= now) src.start(startAt, 0);
    else src.start(now, Math.min(buffer.duration, now - startAt));
    this.song = { src, gain, startAt };
    return this.song;
  }

  /** Stop the song, optionally fading out over `fade` seconds. */
  stopSong(fade = 0) {
    if (!this.song) return;
    const { src, gain } = this.song;
    this.song = null;
    const t = this.ctx.currentTime;
    try {
      if (fade > 0) {
        gain.gain.setValueAtTime(1, t);
        gain.gain.linearRampToValueAtTime(0, t + fade);
        src.stop(t + fade);
      } else {
        src.stop();
      }
    } catch {
      /* already stopped */
    }
    src.onended = () => gain.disconnect();
  }

  async suspend() {
    if (this.ctx && this.ctx.state === 'running') await this.ctx.suspend();
  }

  async resume() {
    if (this.ctx && this.ctx.state === 'suspended') await this.ctx.resume();
  }

  /** Briefly pull the music down: the "you fumbled" cue. */
  duck(t = this.now) {
    const g = this.duckBus.gain;
    g.cancelScheduledValues(t);
    g.setTargetAtTime(0.5, t, 0.012);
    g.setTargetAtTime(1, t + 0.09, 0.14);
  }

  hit(pitch, judgement, when = this.now) {
    if (!this.ctx) return;
    pluck(this.ctx, this.sfxBus, when, foldFrequency(pitch), HIT_GAIN[judgement] ?? 0.15, judgement === 'perfect');
  }

  /** @param {boolean} strong  a combo was broken: louder, and duck the music */
  miss(strong = false, when = this.now) {
    if (!this.ctx) return;
    thud(this.ctx, this.sfxBus, when, strong ? 0.28 : 0.13);
    if (strong) this.duck(when);
  }

  /**
   * Sounds scheduled ahead of time (the count-in) go through a per-run bus,
   * so restarting or quitting can silence them all at once.
   */
  beginRun() {
    this.endRun();
    this.runBus = this.ensure().createGain();
    this.runBus.connect(this.sfxBus);
  }

  endRun() {
    if (!this.runBus) return;
    this.runBus.disconnect();
    this.runBus = null;
  }

  tick(accent, when = this.now) {
    if (this.ctx) tick(this.ctx, this.runBus || this.sfxBus, when, accent);
  }

  ghost(when = this.now) {
    if (this.ctx) click(this.ctx, this.sfxBus, when);
  }

  /** Free-play tone (menu warm-up). */
  tone(freq, when = this.now) {
    if (this.ctx) pluck(this.ctx, this.sfxBus, when, freq, 0.18, false);
  }
}
