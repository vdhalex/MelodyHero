// Express app: serves public/ and exposes the analysis API (docs/ARCHITECTURE.md).
//
//   GET  /api/health   -> 200 {"ok":true,"analyzer":{available,melody,error?}}
//   POST /api/analyze  -> 200 Analysis JSON | 400 | 413 | 503 | 500  (all errors are {"error"})

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import { AnalyzerError } from './analyzer.js';

export const DEFAULT_PUBLIC_DIR = fileURLToPath(new URL('../public', import.meta.url));
export const DEFAULT_UPLOAD_DIR = path.join(os.tmpdir(), 'melodyhero-uploads');
export const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export const AUDIO_EXTENSIONS = new Set(['.wav', '.mp3', '.ogg', '.oga', '.flac', '.m4a', '.aac', '.webm', '.opus']);

// Used to give the temp file a sensible extension when the upload's name has none,
// since some decoders behind librosa pick a demuxer from it.
const MIME_EXTENSIONS = {
  'audio/wav': '.wav',
  'audio/wave': '.wav',
  'audio/x-wav': '.wav',
  'audio/vnd.wave': '.wav',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/ogg': '.ogg',
  'audio/flac': '.flac',
  'audio/x-flac': '.flac',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/aac': '.aac',
  'audio/webm': '.webm',
  'audio/opus': '.opus',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.expose = true;
  }
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function isAudioUpload(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = String(file.mimetype || '').toLowerCase();
  return mime.startsWith('audio/') || AUDIO_EXTENSIONS.has(ext);
}

function tempExtension(file) {
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (AUDIO_EXTENSIONS.has(ext)) return ext;
  return MIME_EXTENSIONS[String(file.mimetype || '').toLowerCase()] || '';
}

/** Translate multer/busboy failures into client-facing HTTP errors. */
function uploadError(err, maxUploadBytes) {
  if (err instanceof HttpError) return err;
  if (err instanceof multer.MulterError) {
    switch (err.code) {
      case 'LIMIT_FILE_SIZE':
        return new HttpError(413, `File too large (limit is ${formatBytes(maxUploadBytes)})`);
      case 'LIMIT_UNEXPECTED_FILE':
        return new HttpError(400, `Unexpected file field "${err.field}"; send the audio in the "audio" field`);
      default:
        return new HttpError(400, `Invalid upload: ${err.message}`);
    }
  }
  // fs errors (ENOSPC, EACCES...) are ours; anything else is a malformed request body.
  if (err && err.syscall) return err;
  return new HttpError(400, 'Malformed multipart upload');
}

/** Read and discard the rest of the request body, then call `done`. */
function discardBody(req, done) {
  if (req.complete || req.readableEnded) return done();
  req.once('end', done);
  req.resume();
}

async function removeFile(filePath, logger) {
  try {
    await unlink(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn(`[analyze] could not delete temp file: ${err.message}`);
  }
}

/** Delete leftover uploads (e.g. from a crash) older than `maxAgeMs`. Never throws. */
export async function sweepStaleUploads(uploadDir = DEFAULT_UPLOAD_DIR, maxAgeMs = 60 * 60 * 1000) {
  let removed = 0;
  let names;
  try {
    names = await readdir(uploadDir);
  } catch {
    return 0;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    const file = path.join(uploadDir, name);
    try {
      const info = await stat(file);
      if (info.isFile() && info.mtimeMs < cutoff) {
        await unlink(file);
        removed++;
      }
    } catch {
      // raced with another process; ignore
    }
  }
  return removed;
}

/**
 * @param {object} options
 * @param {ReturnType<import('./analyzer.js').createAnalyzer>} options.analyzer
 * @param {string} [options.publicDir]       static root (default <repo>/public)
 * @param {string} [options.uploadDir]       temp dir for uploads (default <tmp>/melodyhero-uploads)
 * @param {number} [options.maxUploadBytes]  default 50 MB
 * @param {Pick<Console,'log'|'warn'|'error'>} [options.logger]
 */
export function createApp({
  analyzer,
  publicDir = DEFAULT_PUBLIC_DIR,
  uploadDir = DEFAULT_UPLOAD_DIR,
  maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES,
  logger = console,
} = {}) {
  if (!analyzer) throw new TypeError('createApp: an analyzer is required');

  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });

  const upload = multer({
    storage: multer.diskStorage({
      destination(req, file, cb) {
        // Created per upload so a tmp cleaner deleting the dir can't break us.
        mkdir(uploadDir, { recursive: true }).then(() => cb(null, uploadDir), cb);
      },
      filename(req, file, cb) {
        cb(null, `${randomUUID()}${tempExtension(file)}`);
      },
    }),
    limits: { fileSize: maxUploadBytes, files: 1, fields: 10, fieldSize: 64 * 1024, parts: 20, headerPairs: 100 },
    fileFilter(req, file, cb) {
      if (isAudioUpload(file)) return cb(null, true);
      cb(new HttpError(400, `Not an audio file (accepted: ${[...AUDIO_EXTENSIONS].join(' ')})`));
    },
  }).single('audio');

  const api = express.Router();

  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  api.get('/health', async (req, res, next) => {
    try {
      res.json({ ok: true, analyzer: await analyzer.checkAvailability() });
    } catch (err) {
      next(err);
    }
  });

  // Refuse early (without writing the upload to disk) when there's no analyzer.
  async function requireAnalyzer(req, res, next) {
    let status;
    try {
      status = await analyzer.checkAvailability();
    } catch (err) {
      return next(err);
    }
    if (status.available) return next();
    discardBody(req, () => {
      if (!res.headersSent) {
        res.status(503).json({ error: `Server-side analysis is unavailable: ${status.error || 'unknown reason'}` });
      }
    });
  }

  function receiveUpload(req, res, next) {
    upload(req, res, (err) => next(err ? uploadError(err, maxUploadBytes) : undefined));
  }

  api.post('/analyze', requireAnalyzer, receiveUpload, async (req, res, next) => {
    const file = req.file;
    if (!file) {
      return next(new HttpError(400, 'No audio file uploaded (expected multipart/form-data field "audio")'));
    }
    const started = performance.now();
    let outcome = 'error';
    let cache = '-';
    try {
      if (file.size === 0) throw new HttpError(400, 'The uploaded file is empty');
      const result = await analyzer.analyze(file.path);
      cache = result.cache;
      outcome = `${Array.isArray(result.analysis.notes) ? result.analysis.notes.length : '?'} notes`;
      res.json(result.analysis);
    } catch (err) {
      outcome = err instanceof AnalyzerError ? err.code : err.status || 'error';
      next(err);
    } finally {
      await removeFile(file.path, logger);
      const ms = Math.round(performance.now() - started);
      logger.log(`[analyze] ${formatBytes(file.size)} in ${ms} ms, cache ${cache}, ${outcome}`);
    }
  });

  api.all('/analyze', (req, res) => {
    res.set('Allow', 'POST').status(405).json({ error: 'Method not allowed; POST an audio file' });
  });
  api.all('/health', (req, res) => {
    res.set('Allow', 'GET, HEAD').status(405).json({ error: 'Method not allowed' });
  });

  api.use((req, res) => {
    res.status(404).json({ error: `No API route ${req.method} ${req.baseUrl}${req.path}` });
  });

  app.use('/api', api);

  app.use(express.static(publicDir, { index: 'index.html', dotfiles: 'ignore', fallthrough: true }));

  // Unknown non-API paths: express's default 404 page is fine (no stack, no internals).

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    let status = 500;
    let message = 'Internal server error';

    if (err instanceof AnalyzerError) {
      status = err.code === 'UNAVAILABLE' || err.code === 'BUSY' ? 503 : 500;
      message =
        err.code === 'UNAVAILABLE'
          ? `Server-side analysis is unavailable: ${err.message}`
          : err.code === 'FAILED'
            ? `Analysis failed: ${err.message}`
            : err.message;
      if (status === 500) {
        logger.error(`[analyze] ${err.code}: ${err.message}${err.detail ? `\n${err.detail}` : ''}`);
      }
    } else {
      const errStatus = Number(err?.status || err?.statusCode);
      if (errStatus >= 400 && errStatus < 500) {
        status = errStatus;
        message = err.expose && err.message ? err.message : 'Bad request';
      } else {
        logger.error(`[server] ${req.method} ${req.originalUrl}:`, err);
      }
    }

    if (res.headersSent) {
      req.socket?.destroy();
      return;
    }
    res.status(status).set('Cache-Control', 'no-store').json({ error: message });
  });

  return app;
}
