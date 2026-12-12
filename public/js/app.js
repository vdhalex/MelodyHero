/**
 * The application: owns the single loop and moves between screens
 * (menu → loading → play ⇄ paused → results), wiring input, audio, the game
 * session, effects and rendering together.
 */
import { AudioEngine } from './audio/engine.js';
import { BASE_APPROACH_TIME, DIFFICULTIES, LANES, MIN_LEAD_IN, OUTRO_TIME } from './config.js';
import { AudioClock } from './core/clock.js';
import { Loop } from './core/loop.js';
import { buildChart } from './game/chart.js';
import { GameSession } from './game/session.js';
import { Input } from './input/input.js';
import { Effects } from './render/effects.js';
import { GLOW_WHITE, Renderer } from './render/renderer.js';
import { analyzeFile, fetchArrayBuffer, fetchJson, loadSampleList } from './services/analysis.js';
import { getBest, loadSettings, recordBest, saveSettings } from './ui/storage.js';
import { UI } from './ui/ui.js';
import { hashString } from './util/rng.js';

const AUDIO_EXT = /\.(wav|mp3|ogg|oga|flac|m4a|aac|webm|opus)$/i;
const DIM = { menu: 0.45, loading: 0.6, play: 0, resuming: 0.15, paused: 0.55, results: 0.6 };

/** Largest index i with arr[i] <= t, or -1. */
function lastIndexAtOrBefore(arr, t) {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Count-in step: one beat, folded into a comfortable 0.45–0.9 s. */
function countInStep(tempo) {
  if (!tempo) return 0.6;
  let step = 60 / tempo;
  while (step < 0.45) step *= 2;
  while (step > 0.9) step /= 2;
  return step;
}

export class App {
  /** @param {{ canvas: HTMLCanvasElement, audio?: AudioEngine }} opts */
  constructor({ canvas, audio = new AudioEngine() }) {
    this.canvas = canvas;
    this.settings = loadSettings();
    this.audio = audio;
    this.renderer = new Renderer(canvas);
    this.fx = new Effects();
    this.mode = 'menu';
    this.song = null;
    this.chart = null;
    this.session = null;
    this.clock = null;
    this.idleTime = 0;
    this.loadAbort = null;
    this.runId = 0;
    this.samples = [];
    this.muted = false;

    this.scene = {
      mode: 'menu',
      songTime: 0,
      approach: BASE_APPROACH_TIME,
      notes: null,
      beats: [],
      lanes: LANES.map(() => ({ held: false, glow: 0, flash: 0 })),
      hud: { score: 0, accuracy: 1, combo: 0, multiplier: 1, progress: 0, title: '', subtitle: '' },
      pulse: 0,
      countdown: null,
      dim: DIM.menu,
      showTiming: true,
    };

    this.ui = new UI({
      onFile: (f) => this.loadFile(f),
      onSample: (e) => this.loadSample(e),
      onDifficulty: (d) => this.updateSettings({ difficulty: d }),
      onAction: (a) => this.action(a),
      onCancel: () => this.cancelLoading(),
      onSettings: (patch) => this.updateSettings(patch),
      onMute: () => this.toggleMute(),
      onPause: () => this.pause(),
      onApplyOffset: (ms) => this.updateSettings({ offsetMs: Math.max(-200, Math.min(200, ms)) }),
    });

    this.input = new Input(canvas, {
      laneAt: (x) => this.renderer.laneAt(x),
      onLaneDown: (lane, ts) => this.laneDown(lane, ts),
      onLaneUp: () => {},
      onCommand: (cmd) => this.command(cmd),
      enabled: () => !this.ui.settingsOpen,
    });

    this.loop = new Loop((now, dt) => this.frame(now / 1000, dt));
    this.applySettings();
  }

  async init() {
    // Canvas text needs the web font loaded before we bake labels.
    await Promise.race([document.fonts.load('900 20px Orbitron'), new Promise((r) => setTimeout(r, 1500))]);
    this.renderer.resize();
    window.addEventListener('resize', () => this.renderer.resize());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && this.mode === 'play') this.pause();
    });
    this.ui.show('menu');
    this.loop.start();
    this.samples = await loadSampleList().catch(() => []);
    this.refreshSongList();
  }

  // ---------------------------------------------------------------- settings

  applySettings() {
    const s = this.settings;
    this.audio.setVolumes({ music: s.musicVolume, sfx: s.sfxVolume });
    this.fx.reduced = s.reducedEffects;
    this.scene.showTiming = s.showTiming;
    this.scene.approach = BASE_APPROACH_TIME / s.speed;
    if (this.clock) this.clock.offsetSec = s.offsetMs / 1000;
    this.ui.syncSettings(s);
  }

  updateSettings(patch) {
    Object.assign(this.settings, patch);
    saveSettings(this.settings);
    this.applySettings();
    if ('difficulty' in patch) this.refreshSongList();
    if ('offsetMs' in patch && this.mode === 'results') this.ui.toast(`Audio offset: ${this.settings.offsetMs} ms`);
  }

  refreshSongList() {
    this.ui.renderSongList(this.samples, (id) => getBest(`sample:${id}`, this.settings.difficulty));
  }

  toggleMute() {
    this.muted = !this.muted;
    this.audio.setMuted(this.muted);
    this.ui.setMuted(this.muted);
  }

  // ----------------------------------------------------------------- loading

  beginLoading(title) {
    this.loadAbort?.abort();
    this.loadAbort = new AbortController();
    this.setMode('loading');
    this.ui.setLoading({ title, stage: 'Loading…', progress: null });
    this.ui.show('loading');
    return this.loadAbort.signal;
  }

  cancelLoading() {
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.toMenu();
  }

  loadFailed(err) {
    if (err?.name === 'AbortError') return;
    console.error(err);
    this.toMenu();
    const msg =
      err?.name === 'EncodingError'
        ? "Your browser couldn't decode that file. Try a WAV or MP3."
        : err?.message || 'Something went wrong loading that song.';
    this.ui.toast(msg, { error: true, duration: 5000 });
  }

  async loadSample(entry) {
    this.audio.unlock();
    const signal = this.beginLoading(entry.title);
    try {
      this.ui.setLoading({ stage: 'Loading audio…' });
      const [data, analysis] = await Promise.all([
        fetchArrayBuffer(entry.audio, signal),
        fetchJson(entry.analysis, signal),
      ]);
      this.ui.setLoading({ stage: 'Decoding…', progress: 0.8 });
      const buffer = await this.audio.decode(data);
      if (signal.aborted) return;
      this.song = { id: `sample:${entry.id}`, title: entry.title, artist: entry.artist || '', buffer, analysis };
      await this.startPlay();
    } catch (err) {
      this.loadFailed(err);
    }
  }

  async loadFile(file) {
    if (!file.type.startsWith('audio/') && !AUDIO_EXT.test(file.name)) {
      this.ui.toast("That doesn't look like an audio file.", { error: true });
      return;
    }
    this.audio.unlock();
    const title = file.name.replace(/\.[^.]+$/, '');
    const signal = this.beginLoading(title);
    try {
      const bufferPromise = file.arrayBuffer().then((d) => this.audio.decode(d));
      bufferPromise.catch(() => {}); // surfaced below
      const { analysis, via } = await analyzeFile(file, bufferPromise, {
        signal,
        onStage: (stage) => this.ui.setLoading({ stage }),
        onProgress: (progress) => this.ui.setLoading({ progress }),
      });
      const buffer = await bufferPromise;
      if (signal.aborted) return;
      this.song = {
        id: `file:${hashString(`${file.name}|${file.size}`)}`,
        title,
        artist: via === 'server' ? 'Melody extracted with librosa' : 'Melody extracted in your browser',
        buffer,
        analysis,
      };
      await this.startPlay();
    } catch (err) {
      this.loadFailed(err);
    }
  }

  // -------------------------------------------------------------------- play

  setMode(mode) {
    this.mode = mode;
    this.scene.mode = mode;
    this.ui.setMode(mode);
  }

  async startPlay() {
    const run = ++this.runId; // a later navigation invalidates this start
    const { song, settings } = this;
    this.chart = buildChart(song.analysis, { difficulty: settings.difficulty });
    if (this.chart.notes.length === 0) {
      this.toMenu();
      this.ui.toast("Couldn't find a melody to play in that song.", { error: true });
      return;
    }
    this.session = new GameSession(this.chart);
    this.fx.reset();
    const hud = this.scene.hud;
    Object.assign(hud, {
      score: 0,
      accuracy: 1,
      combo: 0,
      multiplier: 1,
      progress: 0,
      title: song.title,
      subtitle: `${DIFFICULTIES[settings.difficulty].label}${song.artist ? ` · ${song.artist}` : ''}`,
    });
    this.scene.notes = this.session.notes;
    this.scene.beats = this.chart.beats;

    const first = this.chart.notes[0].time;
    this.countStep = countInStep(this.chart.tempo);
    this.leadIn = Math.max(MIN_LEAD_IN, 4 * this.countStep + 0.25, this.scene.approach + 0.4 - first);
    const last = this.session.lastNoteTime;
    this.endTime = Math.max(last + 0.6, Math.min(song.buffer.duration, last + OUTRO_TIME));

    await this.audio.ensureRunning(() => {
      this.setMode('loading');
      this.ui.setLoading({ stage: 'Ready! Click or press any key to start.', progress: 1 });
      this.ui.show('loading');
    });
    if (run !== this.runId) return;
    document.activeElement?.blur?.(); // a focused form control would swallow lane keys
    this.ui.show(null);
    this.clock = this.startClock(this.leadIn);
    this.setMode('play');
  }

  /** Start the song after `leadIn` seconds and return the clock that follows it. */
  startClock(leadIn) {
    const ctx = this.audio.ensure();
    const startAt = ctx.currentTime + leadIn + 0.05;
    this.audio.beginRun();
    this.audio.playSong(this.song.buffer, startAt);
    for (let k = 4; k >= 1; k--) {
      const t = -k * this.countStep;
      if (t >= -leadIn) this.audio.tick(k === 1, startAt + t);
    }
    const clock = new AudioClock(ctx);
    clock.offsetSec = this.settings.offsetMs / 1000;
    clock.start(startAt);
    return clock;
  }

  pause() {
    if (this.mode !== 'play') return;
    this.clock.freeze();
    this.audio.suspend();
    this.setMode('paused');
    this.ui.show('pause');
  }

  resume() {
    if (this.mode !== 'paused') return;
    this.ui.show(null);
    this.setMode('resuming');
    this.resumeAt = performance.now() / 1000 + 1.5;
    this._resuming = false;
  }

  async restart() {
    if (!this.song) return;
    this.audio.stopSong();
    this.audio.endRun();
    await this.audio.resume();
    await this.startPlay();
  }

  async toMenu() {
    this.runId++;
    if (this.song) {
      this.audio.stopSong(0.25);
      this.audio.endRun();
      await this.audio.resume();
    }
    this.clock = null;
    this.session = null;
    this.scene.notes = null;
    this.scene.beats = [];
    this.scene.countdown = null;
    this.scene.hud.multiplier = 1;
    this.setMode('menu');
    this.ui.show('menu');
  }

  finish() {
    this.setMode('results');
    this.audio.stopSong(1.5);
    this.audio.endRun();
    this.scene.countdown = null;
    const r = this.session.summary();
    const newBest = recordBest(this.song.id, this.settings.difficulty, r);
    this.ui.showResults(r, {
      title: this.song.title,
      difficulty: this.settings.difficulty,
      newBest,
      offsetMs: this.settings.offsetMs,
    });
    this.refreshSongList();
  }

  action(name) {
    if (name === 'resume') this.resume();
    else if (name === 'restart') this.restart();
    else if (name === 'quit') this.toMenu();
  }

  command(cmd) {
    if (this.ui.settingsOpen) return;
    if (cmd === 'mute') this.toggleMute();
    else if (cmd === 'pause') {
      if (this.mode === 'play') this.pause();
      else if (this.mode === 'paused') this.resume();
      else if (this.mode === 'results') this.toMenu();
      else if (this.mode === 'loading') this.cancelLoading();
    } else if (cmd === 'restart' && (this.mode === 'paused' || this.mode === 'results')) {
      this.restart();
    }
  }

  // ------------------------------------------------------------------- input

  laneDown(lane, timeStamp, now = performance.now() / 1000) {
    const laneFx = this.scene.lanes[lane];
    laneFx.glow = Math.max(laneFx.glow, 0.9);
    if (this.mode === 'play') {
      const t = this.clock.songTimeAt(timeStamp);
      const result = this.session.press(lane, t);
      if (result.type === 'hit') this.onHit(lane, result, now);
      else this.audio.ghost();
    } else if (this.mode === 'menu' || this.mode === 'results') {
      // Free play: the menu highway doubles as a warm-up instrument.
      this.audio.unlock();
      this.audio.tone(LANES[lane].tone);
      const { x, y } = this.renderer.receptorPos(lane);
      this.fx.burst(x, y, lane, 8, 0.75);
      this.fx.ring(x, y, LANES[lane].color, this.renderer.L.laneW * 0.8, now);
    }
  }

  onHit(lane, r, now) {
    const { x, y } = this.renderer.receptorPos(lane);
    const L = this.renderer.L;
    const j = r.judgement;
    this.audio.hit(r.note.pitch, j);
    this.fx.burst(x, y, lane, j === 'perfect' ? 26 : j === 'great' ? 16 : 9, j === 'perfect' ? 1.15 : 0.9);
    this.fx.ring(x, y, LANES[lane].color, L.laneW * 0.95, now, 0.32, 3);
    if (j === 'perfect') {
      this.fx.ring(x, y, '#ffffff', L.laneW * 0.6, now, 0.22, 2);
      this.fx.burst(x, y, GLOW_WHITE, 6, 0.8);
    }
    this.fx.judgement(j, now, j === 'perfect' ? '' : r.delta < 0 ? 'EARLY' : 'LATE');
    this.fx.bumpCombo(now);
    if (r.multiplierUp) this.fx.bumpMultiplier(now);
    if (r.milestone) {
      this.fx.celebrate(`${r.combo} COMBO`, now);
      this.fx.ring(L.cx, L.hitY, '#ffffff', L.highwayW * 0.9, now, 0.6, 4);
    }
    this.scene.lanes[lane].glow = 1.3;
  }

  onMiss(m, now) {
    this.scene.lanes[m.note.lane].flash = 1;
    this.fx.judgement('miss', now);
    const strong = m.brokenCombo >= 10;
    if (strong) this.fx.shake(7, now);
    this.audio.miss(strong);
  }

  // ------------------------------------------------------------------- frame

  countdownAt(t) {
    const step = this.countStep;
    if (t >= 0 || t <= -4 * step) return null;
    const k = Math.floor(-t / step);
    return { label: k === 0 ? 'GO!' : String(k), phase: 1 - (-t / step - k) };
  }

  /** One frame. `now` is in seconds (effect time), `dt` in seconds. */
  frame(now, dt) {
    const s = this.scene;
    const mode = this.mode;

    if (mode === 'play') {
      this.clock.sync();
      const t = this.clock.now(now * 1000);
      s.songTime = t;
      for (const m of this.session.update(t)) this.onMiss(m, now);
      s.countdown = this.countdownAt(t);
      const scorer = this.session.scorer;
      const hud = s.hud;
      hud.score += (scorer.score - hud.score) * (1 - Math.exp(-dt * 14));
      if (Math.abs(scorer.score - hud.score) < 1) hud.score = scorer.score;
      hud.combo = scorer.combo;
      hud.multiplier = scorer.multiplier;
      hud.accuracy = scorer.accuracy;
      hud.progress = t / this.endTime;
      const beats = s.beats;
      const bi = beats.length ? lastIndexAtOrBefore(beats, t) : -1;
      s.pulse = bi >= 0 ? Math.exp(-(t - beats[bi]) * 8) * (bi % 4 === 0 ? 1 : 0.55) : 0;
      if (t >= this.endTime && this.session.finished) this.finish();
    } else if (mode === 'resuming') {
      const remaining = this.resumeAt - now;
      if (remaining > 0) {
        const k = Math.ceil(remaining / 0.5);
        s.countdown = { label: String(k), phase: 1 - (remaining / 0.5 - (k - 1)) };
      } else if (!this._resuming) {
        this._resuming = true;
        s.countdown = null;
        this.audio.resume().then(() => {
          if (this.mode !== 'resuming') return;
          this.clock.unfreeze();
          this.setMode('play');
        });
      }
    } else if (mode !== 'paused') {
      this.idleTime += dt * 0.6;
      s.songTime = this.idleTime;
      s.pulse *= Math.exp(-dt * 6);
    }

    for (let i = 0; i < s.lanes.length; i++) {
      const lane = s.lanes[i];
      lane.held = this.input.isDown(i) && mode !== 'paused';
      lane.glow = lane.held ? Math.max(0.55, lane.glow - dt * 4) : Math.max(0, lane.glow - dt * 6);
      lane.flash = Math.max(0, lane.flash - dt * 4);
    }

    const dimTarget = DIM[mode] ?? 0;
    s.dim += (dimTarget - s.dim) * (1 - Math.exp(-dt * 10));
    this.renderer.setKeyLabels(!this.input.usingTouch);
    this.fx.update(dt);
    this.renderer.draw(s, this.fx, now);
    if (mode === 'results') this.ui.update(performance.now());
  }
}
