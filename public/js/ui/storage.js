/** Settings and personal bests in localStorage (fails soft in private mode). */
import { DEFAULT_SETTINGS } from '../config.js';

const SETTINGS_KEY = 'melodyhero.settings.v2';
const BEST_KEY = 'melodyhero.best.v2';

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or unavailable: not worth interrupting play */
  }
}

export function loadSettings() {
  return { ...DEFAULT_SETTINGS, ...read(SETTINGS_KEY, {}) };
}

export function saveSettings(settings) {
  write(SETTINGS_KEY, settings);
}

/** @returns {{ score: number, accuracy: number, grade: string, fullCombo: boolean } | null} */
export function getBest(songId, difficulty) {
  return read(BEST_KEY, {})[`${songId}|${difficulty}`] || null;
}

/** Store `result` if it beats the previous best. @returns {boolean} new best? */
export function recordBest(songId, difficulty, result) {
  const all = read(BEST_KEY, {});
  const key = `${songId}|${difficulty}`;
  const prev = all[key];
  if (prev && prev.score >= result.score) return false;
  all[key] = { score: result.score, accuracy: result.accuracy, grade: result.grade, fullCombo: result.fullCombo };
  write(BEST_KEY, all);
  return true;
}
