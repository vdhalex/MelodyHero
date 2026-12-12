// Server tests: run with `node --test test/server.test.js`.
// The Python analyzer is replaced by test/fixtures/fake-analyzer.js, run with
// this Node binary as the "python" interpreter.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AnalyzerError, LruCache, createAnalyzer } from '../server/analyzer.js';
import { createApp } from '../server/app.js';

const FAKE_ANALYZER = fileURLToPath(new URL('./fixtures/fake-analyzer.js', import.meta.url));
const INDEX_MARKER = '<!-- melodyhero-test-index -->';

async function makeTempDir() {
  return mkdtemp(path.join(os.tmpdir(), 'melodyhero-test-'));
}

async function readCalls(logFile) {
  let text = '';
  try {
    text = await readFile(logFile, 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Fake-analyzer backed analyzer writing its invocation log into `dir`. */
function fakeAnalyzer(dir, { check = 'ok', ...options } = {}) {
  return createAnalyzer({
    python: process.execPath,
    script: FAKE_ANALYZER,
    env: {
      FAKE_ANALYZER_CHECK: check,
      FAKE_ANALYZER_LOG: path.join(dir, 'calls.log'),
      FAKE_ANALYZER_STATE: path.join(dir, 'state'),
    },
    ...options,
  });
}

/**
 * Start an app on an ephemeral port. Everything is torn down after the test.
 * @returns {Promise<{base, dir, uploadDir, analyzer, logs, calls: () => Promise<object[]>, analyzeCalls}>}
 */
async function startServer(t, { check, analyzer: analyzerOptions = {}, app: appOptions = {} } = {}) {
  const dir = await makeTempDir();
  const publicDir = path.join(dir, 'public');
  const uploadDir = path.join(dir, 'uploads');
  await mkdir(publicDir);
  await writeFile(path.join(publicDir, 'index.html'), `<!doctype html><title>MelodyHero</title>${INDEX_MARKER}\n`);
  await writeFile(path.join(publicDir, 'app.js'), 'export const ok = true;\n');

  const analyzer = fakeAnalyzer(dir, { check, ...analyzerOptions });
  const logs = [];
  const logger = {
    log: (...args) => logs.push(args.join(' ')),
    warn: (...args) => logs.push(args.join(' ')),
    error: (...args) => logs.push(args.map(String).join(' ')),
  };
  const app = createApp({ analyzer, publicDir, uploadDir, logger, ...appOptions });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  t.after(async () => {
    analyzer.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const calls = () => readCalls(path.join(dir, 'calls.log'));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    dir,
    uploadDir,
    analyzer,
    logs,
    calls,
    analyzeCalls: async () => (await calls()).filter((c) => c.mode === 'analyze'),
  };
}

function postAudio(base, content, { filename = 'song.wav', type = 'audio/wav', field = 'audio' } = {}) {
  const form = new FormData();
  form.append(field, new Blob([content], { type }), filename);
  return fetch(`${base}/api/analyze`, { method: 'POST', body: form });
}

async function listUploads(uploadDir) {
  try {
    return await readdir(uploadDir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

/** Assert a JSON error response with exactly {"error": string} and no stack trace. */
async function assertJsonError(res, status, pattern) {
  assert.equal(res.status, status);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
  const body = await res.json();
  assert.deepEqual(Object.keys(body), ['error']);
  assert.equal(typeof body.error, 'string');
  assert.ok(body.error.length > 0);
  assert.doesNotMatch(body.error, /\n\s+at |Traceback/);
  if (pattern) assert.match(body.error, pattern);
  return body;
}

/** Raw GET that bypasses fetch's URL normalisation (for traversal checks). */
function rawGet(base, rawPath) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: rawPath, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('GET /api/health', () => {
  test('reports an available analyzer', async (t) => {
    const { base } = await startServer(t);
    const res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.deepEqual(await res.json(), { ok: true, analyzer: { available: true, melody: 'pyin' } });
  });

  test('reports melodia when the check says so', async (t) => {
    const { base } = await startServer(t, { check: 'melodia' });
    const body = await (await fetch(`${base}/api/health`)).json();
    assert.deepEqual(body.analyzer, { available: true, melody: 'melodia' });
  });

  test('reports an unavailable analyzer with the reason', async (t) => {
    const { base } = await startServer(t, { check: 'fail' });
    const res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      analyzer: { available: false, melody: null, error: 'librosa is not installed' },
    });
  });

  test('reports a missing interpreter as unavailable', async (t) => {
    const { base } = await startServer(t, { analyzer: { python: '/nonexistent/python3' } });
    const body = await (await fetch(`${base}/api/health`)).json();
    assert.equal(body.ok, true);
    assert.equal(body.analyzer.available, false);
    assert.equal(body.analyzer.melody, null);
    assert.match(body.analyzer.error, /not found/);
  });

  test('reports a crashing check as unavailable without a traceback', async (t) => {
    const { base } = await startServer(t, { check: 'crash' });
    const body = await (await fetch(`${base}/api/health`)).json();
    assert.equal(body.analyzer.available, false);
    assert.match(body.analyzer.error, /No module named 'numpy'/);
    assert.doesNotMatch(body.analyzer.error, /Traceback/);
  });
});

describe('POST /api/analyze', () => {
  test('returns the analysis JSON and deletes the temp file', async (t) => {
    const { base, uploadDir, analyzeCalls, logs } = await startServer(t);
    const content = 'RIFF fake wav bytes';
    const res = await postAudio(base, content);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const body = await res.json();

    assert.equal(body.version, 2);
    assert.equal(body.source, 'python-pyin');
    assert.equal(typeof body.duration, 'number');
    assert.ok(Array.isArray(body.beats));
    assert.ok(Array.isArray(body.notes) && body.notes.length > 0);
    for (const note of body.notes) {
      for (const key of ['time', 'pitch', 'midi', 'strength']) assert.equal(typeof note[key], 'number');
    }
    assert.equal(body.bytes, Buffer.byteLength(content));

    const calls = await analyzeCalls();
    assert.equal(calls.length, 1);
    assert.ok(path.isAbsolute(calls[0].file));
    assert.equal(path.dirname(calls[0].file), uploadDir);
    assert.equal(path.extname(calls[0].file), '.wav', 'temp file keeps the audio extension');
    assert.equal(existsSync(calls[0].file), false, 'temp file deleted');
    assert.deepEqual(await listUploads(uploadDir), []);
    assert.ok(logs.some((l) => /\[analyze\] .*B in \d+ ms, cache miss/.test(l)), logs.join('\n'));
  });

  test('accepts an audio extension even with a generic mimetype', async (t) => {
    const { base, analyzeCalls } = await startServer(t);
    const res = await postAudio(base, 'ID3 fake mp3', { filename: 'song.MP3', type: 'application/octet-stream' });
    assert.equal(res.status, 200);
    const [call] = await analyzeCalls();
    assert.equal(path.extname(call.file), '.mp3');
  });

  test('accepts an audio mimetype without an extension', async (t) => {
    const { base, analyzeCalls } = await startServer(t);
    const res = await postAudio(base, 'OggS fake', { filename: 'recording', type: 'audio/ogg' });
    assert.equal(res.status, 200);
    const [call] = await analyzeCalls();
    assert.equal(path.extname(call.file), '.ogg');
  });

  test('400 when no file is sent', async (t) => {
    const { base, analyzeCalls } = await startServer(t);

    const form = new FormData();
    form.append('title', 'no file here');
    await assertJsonError(await fetch(`${base}/api/analyze`, { method: 'POST', body: form }), 400, /No audio file/);

    await assertJsonError(await fetch(`${base}/api/analyze`, { method: 'POST' }), 400, /No audio file/);

    const json = await fetch(`${base}/api/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"audio":"x"}',
    });
    await assertJsonError(json, 400, /No audio file/);

    assert.equal((await analyzeCalls()).length, 0);
  });

  test('400 when the file is in the wrong field', async (t) => {
    const { base, uploadDir, analyzeCalls } = await startServer(t);
    await assertJsonError(await postAudio(base, 'RIFF', { field: 'file' }), 400, /"audio"/);
    assert.equal((await analyzeCalls()).length, 0);
    assert.deepEqual(await listUploads(uploadDir), []);
  });

  test('400 for an empty file', async (t) => {
    const { base, uploadDir, analyzeCalls } = await startServer(t);
    await assertJsonError(await postAudio(base, ''), 400, /empty/);
    assert.equal((await analyzeCalls()).length, 0);
    assert.deepEqual(await listUploads(uploadDir), []);
  });

  test('400 for a non-audio file', async (t) => {
    const { base, uploadDir, analyzeCalls } = await startServer(t);
    const res = await postAudio(base, 'just some notes', { filename: 'notes.txt', type: 'text/plain' });
    await assertJsonError(res, 400, /Not an audio file/);
    assert.equal((await analyzeCalls()).length, 0);
    assert.deepEqual(await listUploads(uploadDir), []);
  });

  test('400 for a malformed multipart body', async (t) => {
    const { base } = await startServer(t);
    const res = await fetch(`${base}/api/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=xyz' },
      body: '--xyz\r\nContent-Disposition: form-data; name="audio"; filename="a.wav"\r\n\r\ntruncated',
    });
    await assertJsonError(res, 400);
  });

  test('413 when the file is too large, and nothing is left on disk', async (t) => {
    const { base, uploadDir, analyzeCalls } = await startServer(t, { app: { maxUploadBytes: 1024 } });
    await assertJsonError(await postAudio(base, Buffer.alloc(4096, 1)), 413, /too large/);
    assert.equal((await analyzeCalls()).length, 0);
    assert.deepEqual(await listUploads(uploadDir), []);

    // Exactly at the limit is fine.
    const ok = await postAudio(base, Buffer.alloc(1024, 2));
    assert.equal(ok.status, 200);
    assert.deepEqual(await listUploads(uploadDir), []);
  });

  test('503 when the analyzer is unavailable, without storing the upload', async (t) => {
    const { base, uploadDir, analyzeCalls } = await startServer(t, { check: 'fail' });
    await assertJsonError(await postAudio(base, 'RIFF'), 503, /unavailable.*librosa is not installed/);
    assert.equal((await analyzeCalls()).length, 0);
    assert.deepEqual(await listUploads(uploadDir), []);
  });

  test('503 when the Python interpreter does not exist', async (t) => {
    const { base } = await startServer(t, { analyzer: { python: '/nonexistent/python3' } });
    await assertJsonError(await postAudio(base, 'RIFF'), 503, /unavailable/);
  });

  test('500 with the analyzer error message when analysis fails', async (t) => {
    const { base, uploadDir, analyzeCalls } = await startServer(t);
    const res = await postAudio(base, 'ERROR Could not decode audio\n');
    await assertJsonError(res, 500, /^Analysis failed: Could not decode audio$/);
    const [call] = await analyzeCalls();
    assert.equal(existsSync(call.file), false, 'temp file deleted after failure');
    assert.deepEqual(await listUploads(uploadDir), []);
  });

  test('500 without internals when the analyzer crashes or prints garbage', async (t) => {
    const { base, logs } = await startServer(t);
    const crash = await assertJsonError(await postAudio(base, 'CRASH\n'), 500, /Analysis failed/);
    assert.doesNotMatch(crash.error, /RuntimeError|boom/);
    assert.ok(logs.some((l) => /RuntimeError: boom/.test(l)), 'stderr is logged server-side');

    await assertJsonError(await postAudio(base, 'GARBAGE\n'), 500, /invalid output/);
  });

  test('500 when the analysis times out, and the temp file is still deleted', async (t) => {
    const { base, uploadDir } = await startServer(t, { analyzer: { timeoutMs: 300 } });
    const started = Date.now();
    await assertJsonError(await postAudio(base, 'SLEEP 20000\n'), 500, /timed out/);
    assert.ok(Date.now() - started < 10_000, 'did not wait for the analyzer');
    assert.deepEqual(await listUploads(uploadDir), []);
  });

  test('caches results by file content', async (t) => {
    const { base, analyzeCalls, logs } = await startServer(t);
    const first = await postAudio(base, 'same song bytes', { filename: 'a.wav' });
    const second = await postAudio(base, 'same song bytes', { filename: 'renamed.wav' });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), await first.json());
    assert.equal((await analyzeCalls()).length, 1, 'analyzer ran once');
    assert.ok(logs.some((l) => /cache hit/.test(l)), logs.join('\n'));

    const other = await postAudio(base, 'a different song');
    assert.equal(other.status, 200);
    assert.equal((await analyzeCalls()).length, 2);
  });

  test('runs at most two analyses at once', async (t) => {
    const { base, uploadDir, analyzeCalls } = await startServer(t);
    const started = Date.now();
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) => postAudio(base, `SLEEP 300\nsong ${i}\n`)),
    );
    const elapsed = Date.now() - started;
    for (const res of responses) assert.equal(res.status, 200);

    const calls = await analyzeCalls();
    assert.equal(calls.length, 5);
    const peak = Math.max(...calls.map((c) => c.concurrent));
    assert.equal(peak, 2, `peak concurrency was ${peak}`);
    assert.ok(elapsed >= 3 * 300 - 50, `5 jobs of 300 ms in pairs take >= 900 ms (took ${elapsed} ms)`);
    assert.deepEqual(await listUploads(uploadDir), []);
  });
});

describe('routing and static files', () => {
  test('serves index.html at / and other static files', async (t) => {
    const { base } = await startServer(t);
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.equal(res.headers.get('x-powered-by'), null);
    assert.match(await res.text(), new RegExp(INDEX_MARKER));

    const js = await fetch(`${base}/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /javascript/);
  });

  test('does not serve node_modules or files outside publicDir', async (t) => {
    const { base } = await startServer(t);
    for (const p of ['/node_modules/express/package.json', '/package.json', '/server/app.js']) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 404, p);
    }
    for (const p of ['/..%2fpackage.json', '/%2e%2e/%2e%2e/package.json', '/../../package.json']) {
      const res = await rawGet(base, p);
      assert.notEqual(res.status, 200, p);
      assert.doesNotMatch(res.body, /"name"\s*:/, p);
    }
  });

  test('the default publicDir (repo public/) does not expose node_modules', async (t) => {
    const dir = await makeTempDir();
    const analyzer = fakeAnalyzer(dir);
    const app = createApp({ analyzer, uploadDir: path.join(dir, 'uploads'), logger: { log() {}, warn() {}, error() {} } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const p of ['/node_modules/express/package.json', '/package.json', '/server/index.js']) {
      assert.equal((await fetch(`${base}${p}`)).status, 404, p);
    }
  });

  test('unknown API routes get a JSON 404; wrong methods get a JSON 405', async (t) => {
    const { base } = await startServer(t);
    await assertJsonError(await fetch(`${base}/api/nope`), 404);
    await assertJsonError(await fetch(`${base}/api/nope`, { method: 'POST' }), 404);
    const res = await fetch(`${base}/api/analyze`);
    await assertJsonError(res, 405);
    assert.equal(res.headers.get('allow'), 'POST');
  });
});

describe('analyzer', () => {
  test('runs --check once and caches the result', async (t) => {
    const dir = await makeTempDir();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const analyzer = fakeAnalyzer(dir);
    const results = await Promise.all([1, 2, 3].map(() => analyzer.checkAvailability()));
    await analyzer.checkAvailability();
    for (const r of results) assert.deepEqual(r, { available: true, melody: 'pyin' });
    const checks = (await readCalls(path.join(dir, 'calls.log'))).filter((c) => c.mode === 'check');
    assert.equal(checks.length, 1);
  });

  test('reports a missing script as unavailable', async () => {
    const analyzer = createAnalyzer({ python: process.execPath, script: '/nonexistent/analyze.py' });
    assert.deepEqual(await analyzer.checkAvailability(), {
      available: false,
      melody: null,
      error: 'Analyzer script not found',
    });
  });

  test('treats invalid --check output as unavailable', async (t) => {
    const dir = await makeTempDir();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const status = await fakeAnalyzer(dir, { check: 'garbage' }).checkAvailability();
    assert.equal(status.available, false);
    assert.match(status.error, /invalid JSON/);
  });

  test('throws UNAVAILABLE from analyze() when the check fails', async (t) => {
    const dir = await makeTempDir();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'a.wav');
    await writeFile(file, 'RIFF');
    await assert.rejects(fakeAnalyzer(dir, { check: 'fail' }).analyze(file), (err) => {
      assert.ok(err instanceof AnalyzerError);
      assert.equal(err.code, 'UNAVAILABLE');
      return true;
    });
  });

  test('shares one run between identical concurrent requests', async (t) => {
    const dir = await makeTempDir();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const a = path.join(dir, 'a.wav');
    const b = path.join(dir, 'b.wav');
    await writeFile(a, 'SLEEP 200\nsame');
    await writeFile(b, 'SLEEP 200\nsame');
    const analyzer = fakeAnalyzer(dir);
    const [ra, rb] = await Promise.all([analyzer.analyze(a), analyzer.analyze(b)]);
    assert.deepEqual([ra.cache, rb.cache].sort(), ['miss', 'shared']);
    assert.deepEqual(ra.analysis, rb.analysis);
    assert.equal((await analyzer.analyze(b)).cache, 'hit');
    const runs = (await readCalls(path.join(dir, 'calls.log'))).filter((c) => c.mode === 'analyze');
    assert.equal(runs.length, 1);
  });

  test('rejects with BUSY when the queue is full', async (t) => {
    const dir = await makeTempDir();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const analyzer = fakeAnalyzer(dir, { maxConcurrent: 1, maxQueue: 1 });
    await analyzer.checkAvailability();
    const files = await Promise.all(
      [0, 1, 2].map(async (i) => {
        const f = path.join(dir, `${i}.wav`);
        await writeFile(f, `SLEEP 200\n${i}`);
        return f;
      }),
    );
    const results = await Promise.allSettled(files.map((f) => analyzer.analyze(f)));
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(rejected.length, 1, 'one running + one queued; the third is refused');
    assert.equal(rejected[0].reason.code, 'BUSY');
  });

  test('close() kills running analyses', async (t) => {
    const dir = await makeTempDir();
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'slow.wav');
    await writeFile(file, 'SLEEP 20000\n');
    const analyzer = fakeAnalyzer(dir);
    await analyzer.checkAvailability();
    const pending = analyzer.analyze(file);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    analyzer.close();
    await assert.rejects(pending, (err) => err.code === 'UNAVAILABLE');
    assert.ok(Date.now() - started < 5000);
  });

  test('LruCache evicts the least recently used entry', () => {
    const lru = new LruCache(2);
    lru.set('a', 1);
    lru.set('b', 2);
    assert.equal(lru.get('a'), 1); // a is now most recent
    lru.set('c', 3);
    assert.equal(lru.get('b'), undefined);
    assert.equal(lru.get('a'), 1);
    assert.equal(lru.get('c'), 3);
    assert.equal(lru.size, 2);
  });
});
