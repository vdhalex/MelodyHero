#!/usr/bin/env node
/**
 * Precompute the Analysis JSON of every bundled sample song.
 *
 * Reads public/samples/index.json and, for each entry, runs
 *   $PYTHON analysis/analyze.py public/<entry.audio>
 * writing the result to public/<entry.analysis>, then prints a short summary
 * (note count, pitch range, tempo, duration) so a bad analysis is easy to spot.
 *
 * Usage:
 *   node scripts/build-samples.js            # all samples
 *   node scripts/build-samples.js trumpet    # only the listed ids
 *   PYTHON=.venv/bin/python npm run samples  # pick the interpreter (default: python3)
 *
 * Exits non-zero if any sample fails to analyse; the others are still written.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const MANIFEST = path.join(PUBLIC_DIR, 'samples', 'index.json');
const ANALYZER = path.join(ROOT, 'analysis', 'analyze.py');
const PYTHON = process.env.PYTHON || 'python3';

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

/** Name of the nearest equal-tempered note, e.g. 69.02 -> "A4". */
function noteName(midi) {
  const m = Math.round(midi);
  return `${NOTE_NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}

/**
 * Run the Python analyzer on one file.
 * Resolves with the parsed Analysis JSON; rejects with the analyzer's error message.
 */
function analyze(audioPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, [ANALYZER, audioPath], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => reject(new Error(`could not run ${PYTHON}: ${err.message}`)));
    child.on('close', (code) => {
      let data = null;
      try {
        data = JSON.parse(stdout);
      } catch {
        // fall through: report the raw output below
      }
      if (code === 0 && data && !data.error) {
        resolve(data);
      } else {
        const detail = data?.error || stderr.trim().split('\n').slice(-3).join(' | ') || `exit status ${code}`;
        reject(new Error(detail));
      }
    });
  });
}

/**
 * Serialise an analysis with one note per line: valid JSON that stays readable
 * and produces small diffs when a sample is re-analysed.
 */
function formatAnalysis(analysis) {
  const { notes = [], ...rest } = analysis;
  const head = Object.entries(rest).map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  const body = notes.length
    ? `[\n${notes.map((note) => `    ${JSON.stringify(note)}`).join(',\n')}\n  ]`
    : '[]';
  return `{\n${[...head, `  "notes": ${body}`].join(',\n')}\n}\n`;
}

/** One-line description of an analysis, for eyeballing the results. */
function summarize(analysis) {
  const { notes, tempo, duration, source } = analysis;
  const parts = [`${notes.length} notes`];
  if (notes.length) {
    const midis = notes.map((n) => n.midi);
    const lo = Math.min(...midis);
    const hi = Math.max(...midis);
    parts.push(`${noteName(lo)}-${noteName(hi)} (MIDI ${lo.toFixed(1)}-${hi.toFixed(1)})`);
  }
  parts.push(tempo ? `${tempo.toFixed(1)} BPM` : 'tempo unknown');
  parts.push(`${duration.toFixed(1)} s`, source);
  const opening = notes.slice(0, 10).map((n) => noteName(n.midi)).join(' ');
  return `${parts.join(', ')}\n    opens: ${opening}${notes.length > 10 ? ' ...' : ''}`;
}

async function main() {
  const only = new Set(process.argv.slice(2));
  const manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
  const entries = manifest.filter((entry) => only.size === 0 || only.has(entry.id));
  for (const id of only) {
    if (!manifest.some((entry) => entry.id === id)) console.warn(`unknown sample id: ${id}`);
  }

  let failures = 0;
  for (const entry of entries) {
    const audio = path.join(PUBLIC_DIR, entry.audio);
    const output = path.join(PUBLIC_DIR, entry.analysis);
    const started = Date.now();
    try {
      if (!existsSync(audio)) throw new Error(`missing audio file ${path.relative(ROOT, audio)}`);
      const analysis = await analyze(audio);
      await writeFile(output, formatAnalysis(analysis));
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`${entry.id}: ${summarize(analysis)}\n    -> ${path.relative(ROOT, output)} (${seconds} s)`);
    } catch (err) {
      failures += 1;
      console.error(`${entry.id}: FAILED: ${err.message}`);
    }
  }
  if (failures) {
    console.error(`${failures} of ${entries.length} samples failed`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
