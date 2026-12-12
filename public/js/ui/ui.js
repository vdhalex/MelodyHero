/**
 * DOM overlays: menu, loading, pause, results, settings, toasts. The UI never
 * touches game state directly; it reports intent through the callbacks given
 * to its constructor.
 */
import { DIFFICULTIES, JUDGEMENTS } from '../config.js';

const $ = (sel) => document.querySelector(sel);
const SCREENS = ['menu', 'loading', 'pause', 'results'];
const GRADE_COLORS = { S: '#7df9ff', A: '#9dff6a', B: '#ffd23f', C: '#ff9f43', D: '#ff4d6d' };

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const c of [].concat(children)) node.append(c);
  return node;
}

export class UI {
  /**
   * @param {{
   *   onFile: (file: File) => void,
   *   onSample: (entry: object) => void,
   *   onDifficulty: (d: string) => void,
   *   onAction: (name: 'resume'|'restart'|'quit') => void,
   *   onCancel: () => void,
   *   onSettings: (patch: object) => void,
   *   onMute: () => void,
   *   onPause: () => void,
   *   onApplyOffset: (ms: number) => void,
   * }} handlers
   */
  constructor(handlers) {
    this.h = handlers;
    this.current = 'menu';
    this._toastTimer = 0;
    this._bindMenu();
    this._bindSettings();

    document.querySelectorAll('[data-action]').forEach((b) =>
      b.addEventListener('click', () => this.h.onAction(b.dataset.action)),
    );
    $('#btn-cancel').addEventListener('click', () => this.h.onCancel());
    $('#btn-mute').addEventListener('click', () => this.h.onMute());
    $('#btn-pause').addEventListener('click', () => this.h.onPause());
    $('#btn-settings').addEventListener('click', () => this.openSettings());
  }

  _bindMenu() {
    const input = $('#file-input');
    input.addEventListener('change', () => {
      if (input.files?.[0]) this.h.onFile(input.files[0]);
      input.value = '';
    });
    const dz = $('#dropzone');
    // Accept drops anywhere on the page while the menu is up.
    let depth = 0;
    window.addEventListener('dragenter', (e) => {
      if (this.current !== 'menu') return;
      e.preventDefault();
      depth++;
      dz.classList.add('dragging');
    });
    window.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) dz.classList.remove('dragging');
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      dz.classList.remove('dragging');
      const file = e.dataTransfer?.files?.[0];
      if (file && this.current === 'menu') this.h.onFile(file);
    });

    $('#difficulty').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-value]');
      if (btn) this.h.onDifficulty(btn.dataset.value);
    });
  }

  _bindSettings() {
    const bind = (id, key, fmt, parse = Number) => {
      const input = $(`#set-${id}`);
      const out = $(`#out-${id}`);
      input.addEventListener('input', () => {
        out.textContent = fmt(parse(input.value));
        this.h.onSettings({ [key]: parse(input.value) });
      });
      this._settingsInputs ??= [];
      this._settingsInputs.push({ input, out, key, fmt });
    };
    bind('speed', 'speed', (v) => `${v.toFixed(1)}×`);
    bind('offset', 'offsetMs', (v) => `${v > 0 ? '+' : ''}${v} ms`);
    bind('music', 'musicVolume', (v) => `${Math.round(v * 100)}%`);
    bind('sfx', 'sfxVolume', (v) => `${Math.round(v * 100)}%`);
    $('#set-timing').addEventListener('change', (e) => this.h.onSettings({ showTiming: e.target.checked }));
    $('#set-reduced').addEventListener('change', (e) => this.h.onSettings({ reducedEffects: e.target.checked }));
  }

  /** Reflect settings in the controls. */
  syncSettings(s) {
    for (const { input, out, key, fmt } of this._settingsInputs) {
      input.value = s[key];
      out.textContent = fmt(Number(s[key]));
    }
    $('#set-timing').checked = s.showTiming;
    $('#set-reduced').checked = s.reducedEffects;
    document.querySelectorAll('#difficulty button').forEach((b) =>
      b.setAttribute('aria-checked', String(b.dataset.value === s.difficulty)),
    );
  }

  openSettings() {
    const d = $('#settings');
    if (!d.open) d.showModal();
  }

  get settingsOpen() {
    return $('#settings').open;
  }

  setMode(mode) {
    document.body.className = `mode-${mode}`;
  }

  setMuted(muted) {
    $('#btn-mute').setAttribute('aria-pressed', String(muted));
  }

  show(screen) {
    this.current = screen;
    for (const name of SCREENS) $(`#screen-${name}`).classList.toggle('hidden', name !== screen);
    const focusable = screen && $(`#screen-${screen} .btn.primary, #screen-${screen} .song`);
    if (focusable && screen !== 'menu') focusable.focus({ preventScroll: true });
  }

  renderSongList(entries, bestFor) {
    const list = $('#song-list');
    list.replaceChildren();
    for (const entry of entries) {
      const best = bestFor(entry.id);
      const btn = el('button', { class: 'song', type: 'button' }, [
        el('span', { class: 'play', html: '<svg viewBox="0 0 10 12"><path d="M0 0l10 6-10 6z"/></svg>' }),
        el('span', { class: 'meta' }, [el('div', { class: 'title' }, entry.title), el('div', { class: 'artist' }, entry.artist || '')]),
        el('span', { class: 'best' }, best ? [el('b', {}, String(best.grade)), Number(best.score).toLocaleString('en-US')] : []),
      ]);
      btn.addEventListener('click', () => this.h.onSample(entry));
      list.append(el('li', {}, btn));
    }
  }

  setLoading({ title, stage, progress }) {
    if (title !== undefined) $('#loading-title').textContent = title;
    if (stage !== undefined) $('#loading-stage').textContent = stage;
    const bar = $('#loading-bar');
    const wrap = bar.parentElement;
    if (progress === null) {
      wrap.classList.add('indeterminate');
    } else if (progress !== undefined) {
      wrap.classList.remove('indeterminate');
      bar.style.width = `${Math.round(progress * 100)}%`;
    }
  }

  showResults(r, { title, difficulty, newBest, offsetMs }) {
    $('#results-song').textContent = `${title} · ${DIFFICULTIES[difficulty]?.label ?? difficulty}`;
    const grade = $('#results-grade');
    grade.textContent = r.grade;
    grade.style.setProperty('--grade-color', GRADE_COLORS[r.grade]);
    // Restart the entrance animation.
    grade.style.animation = 'none';
    void grade.offsetWidth;
    grade.style.animation = '';
    $('#badge-best').classList.toggle('hidden', !newBest);
    $('#badge-fc').classList.toggle('hidden', !r.fullCombo);
    $('#results-sub').textContent = `${(r.accuracy * 100).toFixed(1)}% accuracy · max combo ${r.maxCombo}`;

    const grid = $('#results-judgements');
    grid.replaceChildren(
      ...['perfect', 'great', 'good', 'miss'].map((k) =>
        el('div', { class: 'judge', style: `--c:${JUDGEMENTS[k].color}` }, [
          el('div', { class: 'n' }, String(r.counts[k])),
          el('div', { class: 'l' }, JUDGEMENTS[k].label),
        ]),
      ),
    );

    // Count the score up (driven by the app's loop via update()).
    this._countUp = { el: $('#results-score'), target: r.score, start: performance.now() };
    this._countUp.el.textContent = '0';

    // Calibration hint from the average timing error.
    const hint = $('#results-timing');
    hint.replaceChildren();
    const ms = Math.round(r.meanOffset * 1000);
    if (r.hits >= 8 && Math.abs(ms) >= 15) {
      hint.append(`You hit ${Math.abs(ms)} ms ${ms > 0 ? 'late' : 'early'} on average.`);
      const btn = el('button', { type: 'button' }, `Set offset to ${offsetMs + ms > 0 ? '+' : ''}${offsetMs + ms} ms`);
      btn.addEventListener('click', () => {
        this.h.onApplyOffset(offsetMs + ms);
        hint.textContent = 'Offset updated. Try again!';
      });
      hint.append(btn);
    } else if (r.hits >= 8) {
      hint.textContent = `Timing: ${ms >= 0 ? '+' : ''}${ms} ms on average. Nicely calibrated.`;
    }
    this.show('results');
  }

  /** Per-frame DOM animation, called from the app's single loop. */
  update(nowMs) {
    const c = this._countUp;
    if (!c) return;
    const k = Math.min(1, (nowMs - c.start) / 900);
    c.el.textContent = Math.round(c.target * (1 - (1 - k) ** 3)).toLocaleString('en-US');
    if (k >= 1) this._countUp = null;
  }

  toast(message, { error = false, duration = 3200 } = {}) {
    const t = $('#toast');
    t.textContent = message;
    t.classList.toggle('error', error);
    t.classList.add('show');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => t.classList.remove('show'), duration);
  }
}
