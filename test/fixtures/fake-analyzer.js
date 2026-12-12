// Stand-in for analysis/analyze.py, run as `node fake-analyzer.js <file>|--check`.
// Mimics the CLI contract from docs/ARCHITECTURE.md. Behaviour is steered by:
//
// * the uploaded file's text (one directive per line):
//     SLEEP <ms>        wait before answering
//     ERROR <message>   print {"error": message} and exit 1
//     CRASH             print a traceback on stderr, nothing on stdout, exit 1
//     GARBAGE           print non-JSON on stdout, exit 0
// * env FAKE_ANALYZER_CHECK = ok (default) | melodia | fail | crash | garbage   (for --check)
// * env FAKE_ANALYZER_LOG   = path; one JSON line is appended per invocation
//   ({mode, file, size, pid, concurrent}), where `concurrent` is how many analyses
//   were running (this one included) when it started.
// * env FAKE_ANALYZER_STATE = directory used to count concurrent analyses.

import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);

function log(entry) {
  if (process.env.FAKE_ANALYZER_LOG) {
    appendFileSync(process.env.FAKE_ANALYZER_LOG, `${JSON.stringify({ ...entry, pid: process.pid })}\n`);
  }
}

// Set the exit code instead of calling process.exit() so piped output is flushed.
function answer({ stdout = '', stderr = '', code = 0 }) {
  if (stderr) process.stderr.write(stderr);
  if (stdout) process.stdout.write(stdout);
  process.exitCode = code;
}

const errorJson = (message) => ({ stdout: `${JSON.stringify({ error: message })}\n`, code: 1 });

function check() {
  log({ mode: 'check' });
  switch (process.env.FAKE_ANALYZER_CHECK || 'ok') {
    case 'fail':
      return errorJson('librosa is not installed');
    case 'crash':
      return { stderr: "Traceback (most recent call last):\nModuleNotFoundError: No module named 'numpy'\n", code: 1 };
    case 'garbage':
      return { stdout: 'hello\n' };
    case 'melodia':
      return { stdout: '{"librosa": "0.10.2", "melodia": true}\n' };
    default:
      return { stdout: '{"librosa": "0.10.2", "melodia": false}\n' };
  }
}

async function analyze(file) {
  let bytes;
  try {
    bytes = readFileSync(file);
  } catch (err) {
    return errorJson(`could not read ${file}: ${err.code}`);
  }
  const text = bytes.toString('utf8');
  const directive = (name) => {
    const m = text.match(new RegExp(`^${name}(?:[ \\t]+(.*))?$`, 'm'));
    return m ? (m[1] ?? '').trim() : undefined;
  };

  let runningFile;
  let concurrent = 1;
  const stateDir = process.env.FAKE_ANALYZER_STATE;
  if (stateDir) {
    mkdirSync(stateDir, { recursive: true });
    runningFile = path.join(stateDir, `running-${process.pid}`);
    writeFileSync(runningFile, '');
    concurrent = readdirSync(stateDir).filter((n) => n.startsWith('running-')).length;
  }
  log({ mode: 'analyze', file, size: bytes.length, concurrent });

  try {
    const sleep = Number(directive('SLEEP'));
    if (sleep > 0) await delay(sleep);
  } finally {
    if (runningFile) rmSync(runningFile, { force: true });
  }

  const error = directive('ERROR');
  if (error !== undefined) return errorJson(error || 'analysis failed');
  if (directive('CRASH') !== undefined) {
    return { stderr: 'Traceback (most recent call last):\n  File "analyze.py", line 1\nRuntimeError: boom\n', code: 1 };
  }
  if (directive('GARBAGE') !== undefined) return { stdout: 'this is not json\n' };

  const analysis = {
    version: 2,
    source: 'python-pyin',
    duration: 2.0,
    tempo: 120.0,
    beats: [0.5, 1.0, 1.5],
    notes: [
      { time: 0.5, pitch: 261.63, midi: 60.0, strength: 1.0 },
      { time: 1.0, pitch: 293.66, midi: 62.0, strength: 0.8 },
      { time: 1.5, pitch: 329.63, midi: 64.0, strength: 0.6 },
    ],
    bytes: bytes.length,
  };
  return { stdout: `${JSON.stringify(analysis)}\n`, stderr: 'fake-analyzer: done\n' };
}

// `node --test` with its default globs also picks up files under test/: be a no-op there.
if (args.length === 0 && process.env.NODE_TEST_CONTEXT) {
  // nothing to do
} else if (args.length !== 1) {
  answer(errorJson('usage: fake-analyzer.js <audio-file> | --check'));
} else if (args[0] === '--check') {
  answer(check());
} else {
  answer(await analyze(args[0]));
}
