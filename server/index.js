// Entry point: `npm start` (PORT, HOST, PYTHON, ANALYZE_TIMEOUT_MS are read from the environment).

import { createAnalyzer } from './analyzer.js';
import { createApp, sweepStaleUploads } from './app.js';

const port = process.env.PORT ? Number(process.env.PORT) : 3000;
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`Invalid PORT "${process.env.PORT}"`);
  process.exit(1);
}
// Local only by default; set HOST=0.0.0.0 (or an interface address) to serve the network.
const host = process.env.HOST || '127.0.0.1';

const analyzer = createAnalyzer();
const app = createApp({ analyzer });

sweepStaleUploads().then((n) => n && console.log(`Removed ${n} stale upload(s) from a previous run.`));

const server = app.listen(port, host, () => {
  const { port: actualPort } = server.address();
  console.log(`MelodyHero listening on http://${host === '0.0.0.0' || host === '127.0.0.1' ? 'localhost' : host}:${actualPort}`);
});

server.on('error', (err) => {
  console.error(
    err.code === 'EADDRINUSE'
      ? `Port ${port} is already in use; set PORT to another port.`
      : `Server error: ${err.message}`,
  );
  process.exit(1);
});

analyzer.checkAvailability().then((status) => {
  if (status.available) {
    console.log(
      `Python analyzer ready (${analyzer.python}, melody: ${status.melody}, timeout ${analyzer.timeoutMs / 1000} s).`,
    );
  } else {
    console.warn(
      `WARNING: Python analyzer unavailable (${status.error}).\n` +
        '  /api/analyze will answer 503 and the game will fall back to in-browser analysis.\n' +
        '  To enable it: pip install -r analysis/requirements.txt (or set PYTHON=/path/to/venv/bin/python).',
    );
  }
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) {
    console.log('Forcing exit.');
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`${signal} received, shutting down...`);
  analyzer.close(); // kills running analyses; their requests get an error response
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(0);
  }, 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
