# MelodyHero architecture

MelodyHero turns an audio file into a 4-lane rhythm game. A melody-analysis step
finds note onsets and their pitches; a chart builder maps them to lanes; the game
scrolls the notes against the song, which is playing at the same time, and judges
your timing.

```
             ┌──────────────── browser ──────────────────────────────────┐
 audio file ─┼─► services/analysis.js ──► POST /api/analyze ──► server ──┼─► analysis/analyze.py (librosa)
             │        │  (falls back to)                                 │
             │        └─► analysis/browser-analyzer.js (Web Worker)      │
             │                         │                                 │
             │                   Analysis JSON                           │
             │                         ▼                                 │
             │   game/chart.js ──► Chart (notes + lanes) ──► game/session.js (judging, score)
             │                                                   ▲       │
             │   audio/engine.js (song playback = master clock) ─┘       │
             │   input/input.js (keys / touch, timestamped) ─────┘       │
             │   render/renderer.js + render/effects.js (canvas, one rAF loop)
             └───────────────────────────────────────────────────────────┘
```

## Layout

| Path | What it is |
| --- | --- |
| `server/` | Express app: serves `public/`, exposes `/api/health` and `/api/analyze`. |
| `analysis/` | Python melody analysis (`analyze.py`), its tests, `requirements.txt`, and `evaluate.py` (scores an analysis against a ground-truth melody). |
| `public/` | The game. Native ES modules, no build step. |
| `public/js/analysis/` | In-browser fallback analyzer (same output schema as the Python one). |
| `public/samples/` | Bundled songs plus their precomputed analysis JSON. |
| `scripts/` | `build-samples.js` (precompute sample analyses) and `compose_lantern_run.py` (renders the demo song and its ground truth). |
| `test/` | `node --test` suites for the client logic, clock, server and browser analyzer. |

### Client modules (`public/js/`)

| Module | Responsibility |
| --- | --- |
| `app.js` | Screen state machine, wiring, the per-frame update. |
| `core/clock.js`, `core/loop.js` | Song clock (audio-driven or manual) and the single rAF loop. |
| `audio/engine.js`, `audio/synth.js` | Mix bus, song playback, hit/miss/count-in sounds. |
| `game/chart.js` | Analysis → chart: difficulty thinning, lane assignment. |
| `game/session.js`, `game/scoring.js` | Judging presses, misses, combo, score, grade. |
| `input/input.js` | Keyboard + multi-touch → timestamped lane presses. |
| `render/renderer.js`, `render/effects.js`, `render/sprites.js` | Highway, HUD, particles/pop-ups, pre-baked sprites. |
| `ui/ui.js`, `ui/storage.js` | DOM overlays; settings and personal bests in localStorage. |
| `services/analysis.js` | Server analysis with browser fallback; sample loading. |
| `capture.js` | `?capture` mode: deterministic frame-by-frame rendering for the demo video. |

There is intentionally **no bundler**: the browser loads `public/js/main.js` as
an ES module. The old project committed a webpack bundle that had been edited by
hand until it no longer matched its sources; serving sources directly makes that
impossible.

## Contracts

### Analysis JSON (shared by the Python and browser analyzers)

```jsonc
{
  "version": 2,
  "source": "python-melodia" | "python-pyin" | "browser",
  "duration": 61.24,            // seconds
  "tempo": 104.2,               // BPM, or null when unknown
  "beats": [0.52, 1.09, ...],   // seconds, ascending; may be []
  "notes": [                    // ascending by time
    { "time": 0.523,            // onset, seconds from the start of the file
      "pitch": 440.0,           // Hz (> 0)
      "midi": 69.0,             // 69 + 12*log2(pitch/440), not rounded
      "strength": 0.83 }        // onset strength normalised to 0..1 within the song
  ]
}
```

Consumers must tolerate extra keys. Producers must never emit NaN/Infinity.
Onset times are latency-compensated: spectral-flux peaks trail the true attack
by about one analysis hop, and a constant bias like that would make every note
feel early (see `ONSET_LATENCY` in `analysis/analyze.py`).

### HTTP API

* `GET /api/health` → `200 {"ok":true,"analyzer":{"available":bool,"melody":"melodia"|"pyin"|null,"error"?:string}}`
* `POST /api/analyze` (multipart/form-data, field `audio`) →
  * `200` Analysis JSON
  * `400 {"error"}` no file / not audio · `413 {"error"}` too large (50 MB)
  * `503 {"error"}` analyzer unavailable (client falls back to the browser analyzer)
  * `500 {"error"}` analysis failed

### Python CLI

```
python3 analysis/analyze.py <audio-file> [--pretty]   # Analysis JSON on stdout, logs on stderr
python3 analysis/analyze.py --check                    # {"librosa": "1.0.1", "melodia": false}
```

On failure it prints `{"error": "..."}` on stdout and exits non-zero.

### Sample manifest — `public/samples/index.json`

```json
[{ "id": "lantern-run", "title": "Lantern Run", "artist": "MelodyHero (original)",
   "audio": "samples/lantern-run.wav", "analysis": "samples/lantern-run.analysis.json" }]
```

## Game timing model

* The **song's AudioContext clock is the master clock.** Note positions are a
  pure function of song time: `y = hitLineY - (note.time - songTime) * pxPerSecond`.
  Nothing accumulates per frame, so frame drops cannot desync the chart.
* `AudioContext.currentTime` advances in coarse blocks, so the clock is
  interpolated with `performance.now()` and gently slewed back toward the audio
  clock; output latency and the player's calibration offset are subtracted.
* Key presses use the event's own `timeStamp`, converted to song time, so
  judgement does not depend on when the next frame happens to run.
* Exactly one `requestAnimationFrame` loop exists for the lifetime of the page.

### Judgement

| Judgement | Window (±ms) | Points |
| --- | --- | --- |
| Perfect | 45 | 300 |
| Great | 90 | 200 |
| Good | 135 | 100 |
| Miss | note passes more than 135 ms late | 0, breaks combo |

Points are multiplied by the combo multiplier (×1 → ×4, one step per 10 combo).
A key press judges only the single nearest unjudged note in that lane.
