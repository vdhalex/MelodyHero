/**
 * Deterministic capture mode (`?capture`), used to film the demo video.
 *
 * Real-time screen recording in a headless browser drops frames, which would
 * misrepresent a game whose whole point is smoothness. Instead we drive the
 * app frame by frame from a scripted clock: the same code paths as real play,
 * but every frame is computed for an exact timestamp, and the soundtrack
 * (song + hit sounds) is rendered offline through the same audio engine.
 *
 *   window.capture.setup({ sampleId, difficulty, fps, ... }) → { frames, duration }
 *   window.capture.frame(i)                                   → renders frame i
 *   window.capture.renderAudio()                              → base64 WAV
 */
import { AudioEngine } from './audio/engine.js';
import { buildChart } from './game/chart.js';
import { fetchArrayBuffer, fetchJson, loadSampleList } from './services/analysis.js';
import { createRng } from './util/rng.js';

/** Song time = fake ms / 1000 - leadIn: frame 0 is the start of the lead-in. */
class LinearClock {
  constructor(leadIn) {
    this.leadIn = leadIn;
    this.offsetSec = 0;
    this.running = true;
  }
  sync() {}
  freeze() {}
  unfreeze() {}
  songTimeAt(ms) {
    return ms / 1000 - this.leadIn;
  }
  now(ms) {
    return this.songTimeAt(ms);
  }
}

/** Stands in for AudioEngine during capture: records what would have played. */
class RecordingAudio {
  constructor(real) {
    this.real = real;
    this.events = [];
    this.songTime = 0;
  }
  ensure() {
    return this.real.ensure();
  }
  decode(d) {
    return this.real.decode(d);
  }
  unlock() {
    return Promise.resolve();
  }
  ensureRunning() {
    return Promise.resolve();
  }
  resume() {
    return Promise.resolve();
  }
  suspend() {
    return Promise.resolve();
  }
  setVolumes() {}
  setMuted() {}
  playSong() {}
  stopSong(fade = 0) {
    this.events.push({ type: 'stop', t: this.songTime, fade });
  }
  beginRun() {}
  endRun() {}
  hit(pitch, judgement) {
    this.events.push({ type: 'hit', t: this.songTime, pitch, judgement });
  }
  miss(strong) {
    this.events.push({ type: 'miss', t: this.songTime, strong });
  }
  ghost() {}
  tone() {}
  tick(accent, songTime) {
    this.events.push({ type: 'tick', t: songTime, accent });
  }
}

/** Gaussian sample from a uniform RNG (Box–Muller). */
function gaussian(rng) {
  const u = Math.max(1e-9, rng());
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

function encodeWav(buffer) {
  const ch = buffer.numberOfChannels;
  const len = buffer.length;
  const out = new DataView(new ArrayBuffer(44 + len * ch * 2));
  const str = (o, s) => [...s].forEach((c, i) => out.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  out.setUint32(4, 36 + len * ch * 2, true);
  str(8, 'WAVEfmt ');
  out.setUint32(16, 16, true);
  out.setUint16(20, 1, true);
  out.setUint16(22, ch, true);
  out.setUint32(24, buffer.sampleRate, true);
  out.setUint32(28, buffer.sampleRate * ch * 2, true);
  out.setUint16(32, ch * 2, true);
  out.setUint16(34, 16, true);
  str(36, 'data');
  out.setUint32(40, len * ch * 2, true);
  const data = [...Array(ch).keys()].map((c) => buffer.getChannelData(c));
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < ch; c++) {
      const v = Math.max(-1, Math.min(1, data[c][i]));
      out.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      o += 2;
    }
  }
  const bytes = new Uint8Array(out.buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function installCapture(app) {
  const state = {};

  async function setup({
    sampleId,
    difficulty = 'normal',
    fps = 60,
    seed = 11,
    sigma = 0.022, // bot timing spread (s): mostly Perfect, some Great
    missRate = 0.03,
    tail = 1.2, // seconds to keep filming after the results appear
    speed,
  } = {}) {
    app.loop.stop();
    const samples = await loadSampleList();
    const entry = samples.find((s) => s.id === sampleId) || samples[0];
    const [data, analysis] = await Promise.all([fetchArrayBuffer(entry.audio), fetchJson(entry.analysis)]);
    const buffer = await app.audio.decode(data);

    const recorder = new RecordingAudio(app.audio);
    app.audio = recorder;
    app.fx.rng = createRng(seed);
    if (speed) app.updateSettings({ speed });
    app.updateSettings({ difficulty, offsetMs: 0 });
    app.song = { id: `capture:${entry.id}`, title: entry.title, artist: entry.artist || '', buffer, analysis };

    // Swap the audio-driven clock for the scripted one.
    app.startClock = function startClock(leadIn) {
      for (let k = 4; k >= 1; k--) {
        const t = -k * this.countStep;
        if (t >= -leadIn) recorder.tick(k === 1, t);
      }
      return new LinearClock(leadIn);
    };
    await app.startPlay();

    // The bot: one press per note, timing drawn from N(0, sigma), a few skipped.
    const rng = createRng(seed * 7919);
    const presses = [];
    for (const n of app.session.notes) {
      if (rng() < missRate) continue;
      const err = Math.max(-0.12, Math.min(0.12, gaussian(rng) * sigma));
      presses.push({ t: n.time + err, lane: n.lane });
    }
    presses.sort((a, b) => a.t - b.t);

    const total = app.leadIn + app.endTime + tail;
    Object.assign(state, {
      fps,
      recorder,
      presses,
      cursor: 0,
      releases: [],
      buffer,
      leadIn: app.leadIn,
      duration: total,
      frames: Math.ceil(total * fps),
      finishedAtFrame: null,
    });
    return { frames: state.frames, duration: total, leadIn: app.leadIn, notes: app.session.notes.length };
  }

  /** Render frame i (call in order). */
  function frame(i) {
    const ms = (i * 1000) / state.fps;
    const songTime = ms / 1000 - state.leadIn;
    const held = app.input.held;
    // Release keys whose press has ended.
    state.releases = state.releases.filter((r) => {
      if (r.t > songTime) return true;
      held[r.lane].delete('bot');
      return false;
    });
    // Feed presses that happened since the last frame, at their exact times.
    while (state.cursor < state.presses.length && state.presses[state.cursor].t <= songTime) {
      const p = state.presses[state.cursor++];
      const pressMs = (p.t + state.leadIn) * 1000;
      state.recorder.songTime = p.t;
      held[p.lane].add('bot');
      state.releases.push({ t: p.t + 0.085, lane: p.lane });
      if (app.mode === 'play') app.laneDown(p.lane, pressMs, pressMs / 1000);
    }
    state.recorder.songTime = songTime;
    app.frame(ms / 1000, 1 / state.fps);
    if (app.mode === 'results' && state.finishedAtFrame === null) state.finishedAtFrame = i;
    return { songTime, mode: app.mode };
  }

  /** Render the soundtrack offline, aligned so t=0 is frame 0. */
  async function renderAudio(sampleRate = 48000) {
    const length = Math.ceil(state.duration * sampleRate);
    const ctx = new OfflineAudioContext(2, length, sampleRate);
    const engine = new AudioEngine({ context: ctx });
    engine.ensure();
    engine.setVolumes({ music: app.settings.musicVolume, sfx: app.settings.sfxVolume });
    const at = (songTime) => Math.max(0, songTime + state.leadIn);
    const src = ctx.createBufferSource();
    src.buffer = state.buffer;
    const songGain = ctx.createGain();
    src.connect(songGain).connect(engine.duckBus);
    src.start(at(0));
    for (const e of state.recorder.events) {
      if (e.type === 'hit') engine.hit(e.pitch, e.judgement, at(e.t));
      else if (e.type === 'miss') engine.miss(e.strong, at(e.t));
      else if (e.type === 'tick') engine.tick(e.accent, at(e.t));
      else if (e.type === 'stop') {
        songGain.gain.setValueAtTime(1, at(e.t));
        songGain.gain.linearRampToValueAtTime(0, at(e.t) + Math.max(0.01, e.fade));
        src.stop(at(e.t) + Math.max(0.01, e.fade));
      }
    }
    const rendered = await ctx.startRendering();
    return encodeWav(rendered);
  }

  window.capture = { setup, frame, renderAudio, state, app };
}
