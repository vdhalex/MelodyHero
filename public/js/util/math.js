export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const easeOutCubic = (t) => 1 - (1 - t) ** 3;
export const easeOutBack = (t) => {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2;
};

/** Hz → fractional MIDI note number. */
export const hzToMidi = (hz) => 69 + 12 * Math.log2(hz / 440);

/** Fold a frequency by octaves into [lo, hi) so hit sounds stay pleasant. */
export function foldFrequency(hz, lo = 262, hi = 1046) {
  if (!(hz > 0) || !Number.isFinite(hz)) return lo;
  while (hz < lo) hz *= 2;
  while (hz >= hi) hz /= 2;
  return hz;
}

/** "#rrggbb" → [r, g, b] */
export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export const rgba = (hex, a) => {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r},${g},${b},${a})`;
};
