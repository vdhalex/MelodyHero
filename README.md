# MelodyHero

Turn any song into a rhythm game. MelodyHero extracts the melody from an audio
file (note onsets + pitches), charts it onto a four-lane highway, and plays the
song while you hit the notes in time.

Originally built for EECS 352: Machine Perception of Music and Audio. Version 2
is a refactor focused on making the game run smoothly and feel good. See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it fits together.

## Demo video

[![MelodyHero demo: refactor walkthrough and gameplay](docs/media/demo-poster.jpg)](docs/media/melodyhero-demo.mp4)

[Watch the 3-minute demo](docs/media/melodyhero-demo.mp4) (MP4, 1080p60, 37 MB).
It covers what was broken, how the code is now organised, the timing model, and a
full run of the bundled track *Lantern Run*. There's a transcript in
[docs/media/demo-transcript.md](docs/media/demo-transcript.md).

## Quick start

```bash
npm install
npm start            # http://localhost:3000
```

That's enough to play: the bundled tracks are pre-analyzed, and uploaded songs
are analyzed in your browser if the Python analyzer isn't installed.

The server only accepts connections from this machine. To play from a phone or
another computer on your network, run `HOST=0.0.0.0 npm start` (it has no login
or rate limiting, so don't expose it to the internet as is).

For the full Python melody-extraction pipeline (recommended for uploads):

```bash
pip install -r analysis/requirements.txt
npm start            # or: PYTHON=/path/to/venv/bin/python npm start
```

The analyzer uses [librosa](https://librosa.org/)'s pYIN pitch tracker. If the
`vamp` package and Justin Salamon's [Melodia](https://www.upf.edu/web/mtg/melodia)
plugin are installed, it uses Melodia instead, which is better at picking the
melody out of a full mix.

## How to play

| Action | Keys |
| --- | --- |
| Lanes | <kbd>D</kbd> <kbd>F</kbd> <kbd>J</kbd> <kbd>K</kbd> (or the arrow keys, or tap the lanes) |
| Pause / resume | <kbd>Esc</kbd> or <kbd>P</kbd> |
| Restart (paused or on results) | <kbd>R</kbd> |
| Mute | <kbd>M</kbd> |

Hit each note as it crosses the line. **Perfect** (±45 ms), **Great** (±90 ms)
and **Good** (±135 ms) build your combo; every 10 combo raises the multiplier,
up to ×4. A miss resets it. Each hit plays the pitch the analyzer detected for
that note.

If you're consistently early or late (Bluetooth headphones, for example), the
results screen offers to set the audio offset for you. You can also adjust it
in Settings, along with note speed, volumes and a reduced-effects mode.

## What changed in v2

**Structure**
- The game was served from a hand-edited webpack bundle that no longer matched
  `lib/`. The client is now native ES modules in `public/js/` with no build
  step, so the source is what runs.
- `node_modules/`, `.DS_Store` and ~60 MB of uploaded WAVs were committed; they
  are gone and git-ignored. The server no longer serves `node_modules/`.
- The server (`server/`) validates uploads (type, 50 MB cap), always deletes
  temp files, times out stuck analyses, limits concurrency, and caches results
  by content hash. It runs the analyzer with `execFile` and parses JSON, instead
  of scraping printed lines.

**Analysis**
- The old script looked up the pitch for onset *i* at *i seconds* instead of at
  the onset's time, so most pitches were wrong. Fixed, and each note's pitch is
  now the median over a short window after the onset.
- Melodia is optional (pYIN fallback), modern librosa APIs are used, and the
  unfinished RMS gating is implemented (onsets in near-silence are dropped).
- Beat tracking drives the highway's beat lines and pulse.
- New in-browser analyzer (spectral-flux onsets + YIN, in a Web Worker) used
  when the server can't analyze.

**Feel**
- The song now plays. Its audio clock is the master clock: note positions are
  computed from it every frame, so they cannot drift or stutter.
- Presses are judged at the key event's timestamp, against a single note: the
  earliest one in that lane still inside its timing window. The old version
  scored every overlapping note per press and skipped notes while removing them
  from the array mid-loop.
- Lanes follow the melody's contour, fast repeats are split across keys,
  difficulty thins notes by onset strength, and the same song always gives the
  same chart.
- Perspective highway, glow sprites baked once (no per-frame `shadowBlur`),
  pooled particles, judgement pop-ups, combo/multiplier, beat pulse, lane
  flashes, screen shake on combo breaks, count-in and pause count-back.
- Bugs fixed: render loops stacked up with every song (257 after one replay),
  the results screen re-bound its upload handler every frame (one file pick
  sent 255 uploads), and oscillators were started but never stopped.

## Development

```bash
npm test                        # client logic, clock, server, browser analyzer
python3 -m pytest analysis -q   # Python analyzer (needs the requirements)
npm run samples                 # re-analyze public/samples/* with Python
npm run dev                     # server with auto-restart
```

Add `?debug` to the URL to expose the app as `window.melodyHero`.

## Credits

- Melody extraction: J. Salamon and E. Gómez, "Melody Extraction from Polyphonic
  Music Signals using Pitch Contour Characteristics", *IEEE Transactions on Audio,
  Speech and Language Processing*, 20(6):1759–1770, Aug. 2012; M. Mauch and
  S. Dixon, "pYIN: A Fundamental Frequency Estimator Using Probabilistic Threshold
  Distributions", ICASSP 2014.
- Gameplay originally adapted from PianoHero.
- Font: [Orbitron](https://github.com/theleagueof/orbitron) (SIL Open Font
  License, see `public/assets/fonts/OFL.txt`).
- "Lantern Run" is an original track composed and synthesized for this project.
