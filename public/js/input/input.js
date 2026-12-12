/**
 * Keyboard and touch input → lane presses. Each press carries the event's own
 * timestamp (same time base as performance.now()), so judgement reflects when
 * the player actually pressed, not when the next frame ran.
 */
import { LANES } from '../config.js';

const CODE_TO_LANE = new Map();
LANES.forEach((lane, i) => lane.codes.forEach((code) => CODE_TO_LANE.set(code, i)));

const COMMANDS = {
  Escape: 'pause',
  KeyP: 'pause',
  KeyR: 'restart',
  KeyM: 'mute',
};

const isFormField = (el) =>
  el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName));

export class Input {
  /**
   * @param {HTMLElement} surface   element that receives touches (the canvas)
   * @param {{
   *   laneAt: (x: number, y: number) => number,
   *   onLaneDown: (lane: number, timeStamp: number) => void,
   *   onLaneUp: (lane: number, timeStamp: number) => void,
   *   onCommand: (name: string, event: KeyboardEvent) => void,
   *   enabled?: () => boolean,
   * }} handlers
   */
  constructor(surface, handlers) {
    this.surface = surface;
    this.h = handlers;
    this.held = LANES.map(() => new Set()); // sources holding each lane down
    this.pointerLane = new Map();
    this.usingTouch = false;

    this._keydown = this._keydown.bind(this);
    this._keyup = this._keyup.bind(this);
    this._pointerdown = this._pointerdown.bind(this);
    this._pointerup = this._pointerup.bind(this);
    this._blur = () => this.releaseAll(performance.now());

    window.addEventListener('keydown', this._keydown);
    window.addEventListener('keyup', this._keyup);
    window.addEventListener('blur', this._blur);
    surface.addEventListener('pointerdown', this._pointerdown);
    window.addEventListener('pointerup', this._pointerup);
    window.addEventListener('pointercancel', this._pointerup);
  }

  isDown(lane) {
    return this.held[lane].size > 0;
  }

  _press(lane, source, ts) {
    const set = this.held[lane];
    const wasDown = set.size > 0;
    set.add(source);
    if (!wasDown) this.h.onLaneDown(lane, ts);
  }

  _release(lane, source, ts) {
    const set = this.held[lane];
    if (!set.delete(source)) return;
    if (set.size === 0) this.h.onLaneUp(lane, ts);
  }

  releaseAll(ts) {
    this.held.forEach((set, lane) => {
      if (set.size) {
        set.clear();
        this.h.onLaneUp(lane, ts);
      }
    });
    this.pointerLane.clear();
  }

  _keydown(e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (isFormField(e.target) && e.code !== 'Escape') return;
    const lane = CODE_TO_LANE.get(e.code);
    if (lane !== undefined && (!this.h.enabled || this.h.enabled())) {
      e.preventDefault();
      if (!e.repeat) this._press(lane, e.code, e.timeStamp);
      return;
    }
    const cmd = COMMANDS[e.code];
    if (cmd && !e.repeat) this.h.onCommand(cmd, e);
  }

  _keyup(e) {
    const lane = CODE_TO_LANE.get(e.code);
    if (lane !== undefined) this._release(lane, e.code, e.timeStamp);
  }

  _pointerdown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (this.h.enabled && !this.h.enabled()) return;
    if (e.pointerType !== 'mouse') this.usingTouch = true;
    e.preventDefault();
    const lane = this.h.laneAt(e.clientX, e.clientY);
    if (lane < 0) return;
    const source = `p${e.pointerId}`;
    this.pointerLane.set(e.pointerId, lane);
    this._press(lane, source, e.timeStamp);
  }

  _pointerup(e) {
    const lane = this.pointerLane.get(e.pointerId);
    if (lane === undefined) return;
    this.pointerLane.delete(e.pointerId);
    this._release(lane, `p${e.pointerId}`, e.timeStamp);
  }
}
