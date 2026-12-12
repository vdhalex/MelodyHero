/**
 * Getting an Analysis for a song: precomputed (samples), the Python analyzer
 * on the server, or, if that's unavailable, the in-browser analyzer.
 */

let healthPromise = null;

/** Is the server-side analyzer usable? Cached for the page's lifetime. */
export function serverAnalyzerAvailable() {
  healthPromise ??= fetch('api/health', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => Boolean(j?.analyzer?.available))
    .catch(() => false);
  return healthPromise;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** POST the file with upload progress (fetch can't report that). */
function upload(file, { onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', 'api/analyze');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    xhr.onload = () => {
      if (xhr.status === 200 && xhr.response) resolve(xhr.response);
      else reject(new HttpError(xhr.status, xhr.response?.error || `Server error ${xhr.status}`));
    };
    xhr.onerror = () => reject(new HttpError(0, 'Network error'));
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', () => xhr.abort(), { once: true });
    const form = new FormData();
    form.append('audio', file, file.name);
    xhr.send(form);
  });
}

/**
 * Analyze an uploaded file.
 * @param {File} file
 * @param {Promise<AudioBuffer>} audioBufferPromise  the decoded audio (for the browser fallback)
 * @param {{ onStage?: (text: string) => void, onProgress?: (p: number) => void, signal?: AbortSignal }} opts
 * @returns {Promise<{ analysis: object, via: 'server' | 'browser' }>}
 */
export async function analyzeFile(file, audioBufferPromise, { onStage, onProgress, signal } = {}) {
  if (await serverAnalyzerAvailable()) {
    try {
      onStage?.('Uploading…');
      const analysis = await upload(file, {
        signal,
        onProgress: (p) => {
          onProgress?.(p * 0.3);
          if (p >= 1) onStage?.('Extracting the melody with librosa…');
        },
      });
      onProgress?.(1);
      return { analysis, via: 'server' };
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      // 400 means the file itself is bad; anything else, try locally.
      if (err.status === 400 || err.status === 413) throw err;
      console.warn('Server analysis failed, falling back to the browser:', err.message);
    }
  }
  onStage?.('Analyzing in your browser…');
  const [{ analyzeAudioBuffer }, buffer] = await Promise.all([
    import('../analysis/browser-analyzer.js'),
    audioBufferPromise,
  ]);
  const analysis = await analyzeAudioBuffer(buffer, { onProgress, signal });
  return { analysis, via: 'browser' };
}

export async function loadSampleList() {
  const r = await fetch('samples/index.json');
  if (!r.ok) return [];
  return r.json();
}

export async function fetchJson(url, signal) {
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`Couldn't load ${url} (${r.status})`);
  return r.json();
}

export async function fetchArrayBuffer(url, signal) {
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`Couldn't load ${url} (${r.status})`);
  return r.arrayBuffer();
}
