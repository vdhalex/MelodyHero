// Minimal RIFF/WAVE decoder for tests: PCM integer (8/16/24/32-bit) and IEEE
// float (32/64-bit), including WAVE_FORMAT_EXTENSIBLE; unknown chunks (JUNK,
// LIST, bext, ...) are skipped. Returns one Float32Array per channel.

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

/**
 * @param {ArrayBuffer|ArrayBufferView} input
 * @returns {{ sampleRate: number, channels: Float32Array[], bitsPerSample: number, format: 'pcm'|'float' }}
 */
export function decodeWav(input) {
  const bytes = input instanceof ArrayBuffer
    ? new Uint8Array(input)
    : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a RIFF/WAVE file');

  let fmt = null;
  let dataOffset = -1;
  let dataLength = 0;
  let o = 12;
  while (o + 8 <= bytes.length) {
    const id = tag(o);
    const size = view.getUint32(o + 4, true);
    const body = o + 8;
    if (id === 'fmt ') {
      let format = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const blockAlign = view.getUint16(body + 12, true);
      const bitsPerSample = view.getUint16(body + 14, true);
      if (format === FORMAT_EXTENSIBLE && size >= 40) format = view.getUint16(body + 24, true);
      fmt = { format, channels, sampleRate, blockAlign, bitsPerSample };
    } else if (id === 'data') {
      dataOffset = body;
      // some writers leave the size as 0 / 0xffffffff when streaming
      dataLength = size === 0 || size === 0xffffffff || body + size > bytes.length ? bytes.length - body : size;
      break;
    }
    o = body + size + (size & 1);
  }
  if (!fmt) throw new Error('missing fmt chunk');
  if (dataOffset < 0) throw new Error('missing data chunk');

  const { format, channels: nch, sampleRate, blockAlign, bitsPerSample } = fmt;
  const bytesPer = bitsPerSample >> 3;
  if (format !== FORMAT_PCM && format !== FORMAT_FLOAT) throw new Error(`unsupported WAVE format ${format}`);
  if (format === FORMAT_FLOAT && bitsPerSample !== 32 && bitsPerSample !== 64) throw new Error('unsupported float width');
  if (format === FORMAT_PCM && ![8, 16, 24, 32].includes(bitsPerSample)) throw new Error('unsupported PCM width');
  const frames = Math.floor(dataLength / blockAlign);
  const channels = Array.from({ length: nch }, () => new Float32Array(frames));

  for (let i = 0; i < frames; i++) {
    const base = dataOffset + i * blockAlign;
    for (let c = 0; c < nch; c++) {
      const p = base + c * bytesPer;
      let v;
      if (format === FORMAT_FLOAT) {
        v = bitsPerSample === 32 ? view.getFloat32(p, true) : view.getFloat64(p, true);
      } else if (bitsPerSample === 8) {
        v = (bytes[p] - 128) / 128;
      } else if (bitsPerSample === 16) {
        v = view.getInt16(p, true) / 32768;
      } else if (bitsPerSample === 24) {
        let s = bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16);
        if (s & 0x800000) s -= 0x1000000;
        v = s / 8388608;
      } else {
        v = view.getInt32(p, true) / 2147483648;
      }
      channels[c][i] = v;
    }
  }
  return { sampleRate, channels, bitsPerSample, format: format === FORMAT_FLOAT ? 'float' : 'pcm' };
}
