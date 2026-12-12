// Runs the Python melody analyzer (analysis/analyze.py) as a child process.
//
//   const analyzer = createAnalyzer();
//   await analyzer.checkAvailability(); // { available, melody: 'melodia'|'pyin'|null, error? }
//   const { analysis, cache } = await analyzer.analyze('/tmp/song.mp3');
//
// * one `execFile` per analysis, with a timeout and a generous stdout buffer;
// * stdout is parsed as a single JSON document (see docs/ARCHITECTURE.md);
// * at most `maxConcurrent` analyses run at once, the rest wait in a bounded queue;
// * results are cached by the SHA-256 of the file bytes (in-memory LRU), and
//   identical uploads that arrive while an analysis is running share it.
//
// Failures are reported as AnalyzerError with a `code`:
//   UNAVAILABLE  Python/librosa missing        (HTTP 503: client falls back)
//   BUSY         queue full                     (HTTP 503)
//   TIMEOUT      analysis took too long         (HTTP 500)
//   FAILED       analyzer reported an error / crashed / printed garbage (HTTP 500)

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const DEFAULT_SCRIPT = fileURLToPath(new URL('../analysis/analyze.py', import.meta.url));
export const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_CHECK_TIMEOUT_MS = 60_000; // first librosa import can be slow (numba)
const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 300;

export class AnalyzerError extends Error {
  /**
   * @param {'UNAVAILABLE'|'BUSY'|'TIMEOUT'|'FAILED'} code
   * @param {string} message  safe to show to clients
   * @param {{ detail?: string, cause?: unknown }} [extra]  detail is for server logs only
   */
  constructor(code, message, { detail, cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'AnalyzerError';
    this.code = code;
    if (detail) this.detail = detail;
  }
}

/** Small LRU on top of Map's insertion order. */
export class LruCache {
  constructor(maxEntries) {
    this.maxEntries = Math.max(0, maxEntries | 0);
    this.map = new Map();
  }

  get size() {
    return this.map.size;
  }

  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key, value) {
    if (this.maxEntries === 0) return;
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxEntries) {
      this.map.delete(this.map.keys().next().value);
    }
  }
}

/** Runs async jobs with at most `max` in flight; extra jobs wait in a FIFO queue. */
function createLimiter(max, maxQueue) {
  let active = 0;
  const queue = [];

  function pump() {
    while (active < max && queue.length > 0) {
      const { job, resolve, reject } = queue.shift();
      active++;
      Promise.resolve()
        .then(job)
        .then(resolve, reject)
        .finally(() => {
          active--;
          pump();
        });
    }
  }

  return {
    get active() {
      return active;
    },
    get queued() {
      return queue.length;
    },
    run(job) {
      if (active >= max && queue.length >= maxQueue) {
        return Promise.reject(
          new AnalyzerError('BUSY', 'The server is busy analysing other songs; try again shortly.'),
        );
      }
      return new Promise((resolve, reject) => {
        queue.push({ job, resolve, reject });
        pump();
      });
    },
    rejectQueued(err) {
      for (const { reject } of queue.splice(0)) reject(err);
    },
  };
}

export function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(filePath)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function parseJson(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Tolerate stray prints before the document: try the last non-empty line.
    const lines = trimmed.split(/\r?\n/);
    try {
      return JSON.parse(lines[lines.length - 1]);
    } catch {
      return undefined;
    }
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lastLine(text) {
  const lines = (text || '').trim().split(/\r?\n/).filter((l) => l.trim());
  return lines.length ? lines[lines.length - 1].trim() : '';
}

function tail(text, max = 2000) {
  const t = (text || '').trim();
  return t.length > max ? `...${t.slice(-max)}` : t;
}

function clip(message) {
  const m = String(message).trim();
  return m.length > MAX_MESSAGE_LENGTH ? `${m.slice(0, MAX_MESSAGE_LENGTH)}...` : m;
}

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * @param {object} [options]
 * @param {string} [options.python]          interpreter (env PYTHON, default 'python3')
 * @param {string} [options.script]          analyzer script (default <repo>/analysis/analyze.py)
 * @param {number} [options.timeoutMs]       per-analysis timeout (env ANALYZE_TIMEOUT_MS, default 120000)
 * @param {number} [options.checkTimeoutMs]  timeout for `--check` (default 60000)
 * @param {number} [options.maxConcurrent]   analyses running at once (default 2)
 * @param {number} [options.maxQueue]        analyses allowed to wait (default 16)
 * @param {number} [options.cacheSize]       cached results (default 50)
 * @param {number} [options.maxBuffer]       max stdout/stderr bytes (default 64 MB)
 * @param {Record<string,string>} [options.env]  extra environment for the child
 */
export function createAnalyzer(options = {}) {
  const python = options.python || process.env.PYTHON || 'python3';
  const script = options.script || DEFAULT_SCRIPT;
  const timeoutMs = options.timeoutMs ?? parsePositiveInt(process.env.ANALYZE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
  const checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', ...options.env };

  const limiter = createLimiter(options.maxConcurrent ?? 2, options.maxQueue ?? 16);
  const cache = new LruCache(options.cacheSize ?? 50);
  const inflight = new Map(); // sha256 -> Promise<analysis>
  const shutdown = new AbortController();
  let availability = null; // Promise<{available, melody, error?}>

  function run(args, timeout) {
    return new Promise((resolve) => {
      const child = execFile(
        python,
        [script, ...args],
        {
          timeout,
          maxBuffer,
          env,
          encoding: 'utf8',
          killSignal: 'SIGKILL',
          windowsHide: true,
          signal: shutdown.signal,
        },
        (error, stdout, stderr) => resolve({ error, stdout, stderr }),
      );
      child.stdin?.end();
    });
  }

  function notFound(error) {
    return error && (error.code === 'ENOENT' || error.code === 'EACCES') && error.syscall?.startsWith('spawn');
  }

  async function check() {
    try {
      await access(script);
    } catch {
      return { available: false, melody: null, error: 'Analyzer script not found' };
    }
    const { error, stdout, stderr } = await run(['--check'], checkTimeoutMs);
    if (notFound(error)) {
      return { available: false, melody: null, error: `Python interpreter "${python}" not found` };
    }
    const out = parseJson(stdout);
    if (isPlainObject(out) && typeof out.error === 'string') {
      return { available: false, melody: null, error: clip(out.error) };
    }
    if (error) {
      const why = error.killed ? 'timed out' : `failed (exit code ${error.code ?? error.signal})`;
      const hint = lastLine(stderr);
      return {
        available: false,
        melody: null,
        error: clip(`Analyzer check ${why}${hint ? `: ${hint}` : ''}`),
      };
    }
    if (!isPlainObject(out)) {
      return { available: false, melody: null, error: 'Analyzer check printed invalid JSON' };
    }
    if (!out.librosa) {
      return { available: false, melody: null, error: 'librosa is not installed' };
    }
    return { available: true, melody: out.melodia ? 'melodia' : 'pyin' };
  }

  /** Runs `--check` once and caches the outcome. Pass {refresh:true} to re-run it. */
  function checkAvailability({ refresh = false } = {}) {
    if (!availability || refresh) {
      availability = check().catch((err) => ({
        available: false,
        melody: null,
        error: clip(err?.message || 'Analyzer check failed'),
      }));
    }
    return availability;
  }

  async function runAnalysis(filePath) {
    if (shutdown.signal.aborted) throw new AnalyzerError('UNAVAILABLE', 'The server is shutting down.');
    const { error, stdout, stderr } = await run([filePath], timeoutMs);
    const scrub = (text) => clip(String(text).split(filePath).join('<upload>'));

    if (notFound(error)) {
      throw new AnalyzerError('UNAVAILABLE', `Python interpreter "${python}" not found`, { cause: error });
    }
    if (error?.name === 'AbortError') {
      throw new AnalyzerError('UNAVAILABLE', 'The server is shutting down.');
    }
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new AnalyzerError('FAILED', 'Analyzer output was too large', { cause: error });
    }
    if (error?.killed) {
      throw new AnalyzerError('TIMEOUT', `Analysis timed out after ${Math.round(timeoutMs / 1000)} s`, {
        detail: tail(stderr),
      });
    }

    const out = parseJson(stdout);
    if (isPlainObject(out) && typeof out.error === 'string') {
      throw new AnalyzerError('FAILED', scrub(out.error) || 'Analysis failed', { detail: tail(stderr) });
    }
    if (error) {
      throw new AnalyzerError('FAILED', `Analyzer exited with ${error.signal || `code ${error.code}`}`, {
        detail: tail(stderr),
      });
    }
    if (!isPlainObject(out) || !Array.isArray(out.notes)) {
      throw new AnalyzerError('FAILED', 'Analyzer produced invalid output', {
        detail: `stdout: ${tail(stdout, 500)}\nstderr: ${tail(stderr)}`,
      });
    }
    return out;
  }

  /**
   * Analyse an audio file. Resolves to { analysis, cache: 'hit'|'miss'|'shared' }.
   * The caller owns `filePath` (it is never moved or deleted here).
   */
  async function analyze(filePath) {
    const status = await checkAvailability();
    if (!status.available) {
      throw new AnalyzerError('UNAVAILABLE', status.error || 'Analyzer unavailable');
    }

    const key = await hashFile(filePath);
    const cached = cache.get(key);
    if (cached) return { analysis: cached, cache: 'hit' };

    const pending = inflight.get(key);
    if (pending) return { analysis: await pending, cache: 'shared' };

    const job = limiter
      .run(() => runAnalysis(filePath))
      .then((analysis) => {
        cache.set(key, analysis);
        return analysis;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, job);
    return { analysis: await job, cache: 'miss' };
  }

  /** Kill running analyses and reject queued ones (for graceful shutdown). */
  function close() {
    limiter.rejectQueued(new AnalyzerError('UNAVAILABLE', 'The server is shutting down.'));
    shutdown.abort();
  }

  return {
    python,
    script,
    timeoutMs,
    analyze,
    checkAvailability,
    close,
    stats: () => ({ active: limiter.active, queued: limiter.queued, cached: cache.size }),
  };
}
