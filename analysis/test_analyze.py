"""Tests for ``analysis/analyze.py``, mostly on synthetic audio with known notes.

Run from the repository root with ``python3 -m pytest analysis -q``.

Onsets count as found when within +-50 ms of the truth and pitches as right
when within half a semitone, the same criteria used to tune the analyzer on
the bundled demo song.
"""

import json
import math
import os
import subprocess
import sys

import numpy as np
import pytest
import soundfile as sf

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
ANALYZE = os.path.join(HERE, "analyze.py")
sys.path.insert(0, HERE)

import analyze  # noqa: E402
from evaluate import score  # noqa: E402

SR = 22050
RNG_SEED = 1234

# (onset seconds, MIDI pitch): leaps, steps, a repeated note, C4..C6.
MELODY = [
    (0.40, 60), (0.80, 64), (1.20, 67), (1.55, 72), (2.00, 71), (2.30, 69),
    (2.60, 69), (3.10, 65), (3.50, 62), (4.00, 74), (4.35, 76), (4.70, 79),
    (5.20, 84), (5.60, 77), (6.10, 72),
]


# ---------------------------------------------------------------------------
# Synthetic audio
# ---------------------------------------------------------------------------


def midi_hz(midi):
    """Return the frequency of a MIDI note (A4 = 440 Hz)."""
    return 440.0 * 2.0 ** ((midi - 69) / 12.0)


def pluck(midi, dur, amp=0.4, sr=SR):
    """Synthesise a plucked harmonic tone: 8 partials, 5 ms attack, exponential decay."""
    t = np.arange(int(dur * sr)) / sr
    f0 = midi_hz(midi)
    out = np.zeros_like(t)
    for k in range(1, 9):
        if k * f0 < 0.45 * sr:
            out += np.sin(2 * np.pi * k * f0 * t + k) * np.exp(-(2.5 + 1.5 * k) * t) / k
    env = np.clip(t / 0.005, 0, 1) * np.clip((dur - t) / 0.03, 0, 1)
    return amp * out * env


def render(notes, total, amp=0.4, sr=SR):
    """Mix plucks into a buffer; each note lasts until the next one starts."""
    y = np.zeros(int(total * sr))
    for i, (t, midi) in enumerate(notes):
        end = notes[i + 1][0] if i + 1 < len(notes) else min(t + 0.6, total)
        tone = pluck(midi, end - t, amp, sr)
        start = int(t * sr)
        y[start : start + len(tone)] += tone[: len(y) - start]
    return y


def write(directory, name, y, sr=SR):
    """Write ``y`` as a 16-bit WAV file and return its path."""
    path = os.path.join(str(directory), name)
    sf.write(path, np.clip(y, -1, 1), sr, subtype="PCM_16")
    return path


def as_truth(notes):
    """Convert (time, midi) pairs to the ``{"time", "midi"}`` dicts ``score`` expects."""
    return [{"time": t, "midi": m} for t, m in notes]


def assert_valid_analysis(result):
    """Check a result against the Analysis JSON contract in docs/ARCHITECTURE.md."""
    json.dumps(result, allow_nan=False)  # raises on NaN / Infinity
    assert set(result) >= {"version", "source", "duration", "tempo", "beats", "notes"}
    assert result["version"] == 2
    assert result["source"] in ("python-melodia", "python-pyin")
    assert isinstance(result["duration"], float) and result["duration"] > 0
    assert result["tempo"] is None or (isinstance(result["tempo"], float) and result["tempo"] > 0)
    beats = result["beats"]
    assert all(isinstance(b, float) for b in beats)
    assert beats == sorted(beats)
    times = [n["time"] for n in result["notes"]]
    assert times == sorted(times)
    for note in result["notes"]:
        assert set(note) >= {"time", "pitch", "midi", "strength"}
        assert all(isinstance(note[k], float) for k in ("time", "pitch", "midi", "strength"))
        assert 0 <= note["time"] <= result["duration"]
        assert note["pitch"] > 0
        assert 0 <= note["strength"] <= 1
        assert note["midi"] == pytest.approx(69 + 12 * math.log2(note["pitch"] / 440), abs=0.011)
        assert round(note["time"], 3) == note["time"]


def run_cli(*args):
    """Run analyze.py in a subprocess; return (exit status, parsed stdout, raw stdout)."""
    proc = subprocess.run(
        [sys.executable, ANALYZE, *args], capture_output=True, text=True, timeout=300
    )
    return proc.returncode, json.loads(proc.stdout), proc.stdout


# ---------------------------------------------------------------------------
# Fixtures: each synthetic file is analysed once per test session.
# ---------------------------------------------------------------------------


@pytest.fixture(scope="session")
def audio_dir(tmp_path_factory):
    return tmp_path_factory.mktemp("audio")


# Bass roots (onset seconds, MIDI), changing independently of the melody.
BASS = [(0.40, 36), (1.20, 41), (2.40, 43), (3.60, 38), (4.80, 41), (6.00, 36)]


def bass_line(roots, total, amp=0.15, sr=SR):
    """Synthesise sustained bass notes (fundamental plus 2nd and 3rd harmonics)."""
    t = np.arange(int(total * sr)) / sr
    y = np.zeros_like(t)
    for i, (start, midi) in enumerate(roots):
        end = roots[i + 1][0] if i + 1 < len(roots) else total
        seg = (t >= start) & (t < end)
        tt, f = t[seg] - start, midi_hz(midi)
        tone = sum(np.sin(2 * np.pi * k * f * tt) / 2 ** (k - 1) for k in (1, 2, 3))
        y[seg] += amp * tone * np.clip(tt / 0.01, 0, 1) * np.clip((end - start - tt) / 0.01, 0, 1)
    return y


@pytest.fixture(scope="session")
def melody_file(audio_dir):
    """A plucked melody over a sustained bass line, with a faint noise floor.

    The bass is loud enough that pYIN on the raw mix follows it for most
    notes; the analyzer's bass-attenuating pre-filter is what keeps it on
    the melody.
    """
    rng = np.random.default_rng(RNG_SEED)
    total = 7.0
    y = render(MELODY, total) + bass_line(BASS, total)
    y += 0.002 * rng.standard_normal(len(y))
    return write(audio_dir, "melody.wav", y)


@pytest.fixture(scope="session")
def melody_result(melody_file):
    return analyze.analyze(melody_file)


# Notes separated by quiet gaps that hold faint pitched blips 45 dB down (like
# a distant echo or a reverb tail) over a noise floor. The blips are clear
# enough to be detected and pitched; only RMS gating keeps them out.
GAP_NOTES = [(0.30, 67), (0.70, 71), (1.10, 74), (3.60, 72), (4.00, 69), (4.40, 65)]
GAPS = [(1.75, 3.50), (5.05, 6.50)]


@pytest.fixture(scope="session")
def gaps_file(audio_dir):
    rng = np.random.default_rng(RNG_SEED + 1)
    total = 6.6
    y = render(GAP_NOTES[:3], 1.7)
    y = np.concatenate([y, np.zeros(int((total - 1.7) * SR))])
    second = render([(t - 3.6, m) for t, m in GAP_NOTES[3:]], 1.45)
    start = int(3.6 * SR)
    y[start : start + len(second)] += second
    for lo, hi in GAPS:
        for t0 in np.arange(lo + 0.1, hi - 0.2, 0.3):
            blip = pluck(int(rng.integers(60, 80)), 0.2, amp=0.4 * 10 ** (-45 / 20))
            i = int(t0 * SR)
            y[i : i + len(blip)] += blip
        i, j = int(lo * SR), int(hi * SR)
        y[i:j] += 10 ** (-80 / 20) * rng.standard_normal(j - i)
    return write(audio_dir, "gaps.wav", y)


# A held note with clap-like noise bursts underneath, then the same note plucked again.
HELD = [(0.30, 69), (2.10, 69)]
HITS = [0.80, 1.30, 1.70]


@pytest.fixture(scope="session")
def held_file(audio_dir):
    rng = np.random.default_rng(RNG_SEED + 2)
    total = 3.2
    t = np.arange(int(total * SR)) / SR
    y = np.zeros_like(t)
    for start, end in [(0.30, 2.05), (2.10, 3.10)]:
        seg = (t >= start) & (t < end)
        tt = t[seg] - start
        tone = sum(np.sin(2 * np.pi * k * 440.0 * tt) / k for k in range(1, 7))
        env = np.clip(tt / 0.005, 0, 1) * (0.5 + 0.5 * np.exp(-3 * tt)) * np.clip((end - start - tt) / 0.02, 0, 1)
        y[seg] += 0.3 * tone * env
    for c in HITS:  # broadband clap-like noise bursts
        n = int(0.06 * SR)
        burst = rng.standard_normal(n) * np.exp(-np.arange(n) / (0.012 * SR))
        i = int(c * SR)
        y[i : i + n] += 0.12 * burst
    return write(audio_dir, "held.wav", y)


# ---------------------------------------------------------------------------
# Accuracy on synthetic audio
# ---------------------------------------------------------------------------


def test_melody_onsets_and_pitches(melody_result):
    assert_valid_analysis(melody_result)
    result = score(as_truth(MELODY), melody_result["notes"], tolerance=0.05)
    assert result["recall"] >= 0.9, result
    assert result["precision"] >= 0.9, result
    assert result["pitch_accuracy"] >= 0.9, result["wrong_pitch"]


def test_melody_notes_are_melody_not_bass(melody_result):
    # The bass line (MIDI 36-43) must not capture the pitch tracker.
    assert all(n["midi"] > 55 for n in melody_result["notes"])


def test_silence_has_no_notes(audio_dir):
    path = write(audio_dir, "silence.wav", np.zeros(3 * SR))
    result = analyze.analyze(path)
    assert_valid_analysis(result)
    assert result["notes"] == []
    assert result["tempo"] is None
    assert result["beats"] == []
    assert result["duration"] == pytest.approx(3.0, abs=0.01)


def test_quiet_gaps_produce_no_notes(gaps_file):
    result = analyze.analyze(gaps_file)
    assert_valid_analysis(result)
    in_gaps = [n for n in result["notes"] if any(lo + 0.1 < n["time"] < hi for lo, hi in GAPS)]
    assert in_gaps == []
    found = score(as_truth(GAP_NOTES), result["notes"], tolerance=0.05)
    assert found["recall"] >= 5 / 6, found
    assert found["pitch_accuracy"] >= 0.9, found["wrong_pitch"]


def test_drum_hits_under_held_note_are_not_notes(held_file):
    result = analyze.analyze(held_file)
    assert_valid_analysis(result)
    found = score(as_truth(HELD), result["notes"], tolerance=0.05)
    assert found["recall"] == 1.0, found  # including the re-plucked repeat
    assert found["spurious"] == [], found["spurious"]


def test_bundled_demo_song_accuracy():
    wav = os.path.join(REPO, "public", "samples", "lantern-run.wav")
    truth_path = os.path.join(REPO, "public", "samples", "lantern-run.truth.json")
    if not (os.path.exists(wav) and os.path.exists(truth_path)):
        pytest.skip("demo song not present")
    with open(truth_path) as f:
        truth = json.load(f)
    result = analyze.analyze(wav)
    assert_valid_analysis(result)
    found = score(truth, result["notes"], tolerance=0.05)
    assert found["recall"] >= 0.85 and found["precision"] >= 0.85, found
    assert found["pitch_accuracy"] >= 0.9, found["wrong_pitch"]
    assert result["tempo"] == pytest.approx(108, abs=3)


# ---------------------------------------------------------------------------
# Building blocks
# ---------------------------------------------------------------------------


def test_pitch_is_read_at_the_onset_time_not_its_index():
    # chroma.py looked up onset i at i seconds; with onsets at 0.5 s and 1.7 s
    # that read the pitch at 0 s and 1 s instead.
    times = np.arange(0, 3, 0.01)
    f0 = np.where(times < 1.5, 220.0, 330.0)
    f0[(times > 0.9) & (times < 1.1)] = 880.0  # what index 1 -> 1 s would see
    pitches = analyze.pitch_at_onsets(np.array([0.5, 1.7]), times, f0, np.ones_like(times), 3.0)
    assert pitches == pytest.approx([220.0, 330.0])


def test_pitch_window_stops_before_next_onset_and_skips_unvoiced():
    times = np.arange(0, 2, 0.01)
    f0 = np.where(times < 1.0, 440.0, 660.0)
    f0[(times >= 0.0) & (times < 0.06)] = np.nan
    pitches = analyze.pitch_at_onsets(np.array([0.0, 0.95, 1.0]), times, f0, np.ones_like(times), 2.0)
    assert pitches[0] == pytest.approx(440.0)  # only the voiced frames, 60-150 ms
    assert pitches[1] == pytest.approx(440.0)  # window clipped at 0.99 s, before the change
    assert pitches[2] == pytest.approx(660.0)


def test_pitch_median_ignores_octave_slips():
    times = np.arange(0, 1, 0.01)
    f0 = np.full_like(times, 300.0)
    f0[5:8] = 600.0
    pitches = analyze.pitch_at_onsets(np.array([0.0]), times, f0, np.ones_like(times), 1.0)
    assert pitches[0] == pytest.approx(300.0)


def test_merge_close_onsets_keeps_strongest_of_each_cluster():
    times = np.array([1.00, 1.03, 1.05, 1.50, 1.58])
    strengths = np.array([0.2, 0.9, 0.1, 0.5, 0.4])
    t, s = analyze.merge_close_onsets(times, strengths, min_gap=0.06)
    assert t.tolist() == [1.03, 1.50, 1.58]
    assert s.tolist() == [0.9, 0.5, 0.4]


def test_merge_same_pitch_only_merges_equal_pitches():
    times = np.array([1.0, 1.08, 2.0, 2.08])
    strengths = np.array([0.3, 0.8, 0.5, 0.5])
    pitches = np.array([440.0, 441.0, 440.0, 494.0])
    keep = analyze.merge_same_pitch(times, strengths, pitches)
    assert keep.tolist() == [False, True, True, True]


def test_rms_gate_drops_onsets_in_near_silence():
    y = np.zeros(4 * SR, dtype=np.float32)
    y[: 2 * SR] = 0.3 * np.sin(2 * np.pi * 440 * np.arange(2 * SR) / SR)
    y[3 * SR : 3 * SR + 2205] = 0.003 * np.sin(2 * np.pi * 440 * np.arange(2205) / SR)  # -40 dB
    keep = analyze.rms_gate(np.array([0.5, 1.5, 3.0, 3.5]), y, SR)
    assert keep.tolist() == [True, True, False, False]


def test_weighted_median():
    assert analyze.weighted_median([1, 2, 3], [1, 1, 1]) == 2
    assert analyze.weighted_median([1, 2, 3], [0, 0, 5]) == 3
    assert analyze.weighted_median([5, 1], [0, 0]) == 1  # zero weights count equally


def test_normalise_strengths():
    s = analyze.normalise_strengths(np.array([0.0, 1.0, 2.0, 100.0]))
    assert s.min() >= 0 and s.max() == 1.0
    assert analyze.normalise_strengths(np.array([])).size == 0
    assert analyze.normalise_strengths(np.zeros(3)).tolist() == [1.0, 1.0, 1.0]


def test_finite_or_none():
    assert analyze.finite_or_none(1.23456, 3) == 1.235
    assert analyze.finite_or_none(float("nan"), 3) is None
    assert analyze.finite_or_none(float("inf"), 3) is None
    assert analyze.finite_or_none(None, 3) is None
    assert type(analyze.finite_or_none(np.float32(2.5), 2)) is float


def test_hz_to_midi():
    assert float(analyze.hz_to_midi(440.0)) == pytest.approx(69.0)
    assert float(analyze.hz_to_midi(261.6256)) == pytest.approx(60.0, abs=1e-4)


# ---------------------------------------------------------------------------
# Command line
# ---------------------------------------------------------------------------


def test_cli_check():
    status, data, raw = run_cli("--check")
    assert status == 0
    assert isinstance(data["librosa"], str) and data["librosa"]
    assert isinstance(data["melodia"], bool)
    assert raw.count("\n") == 1  # one JSON document, nothing else


def test_cli_outputs_only_json(melody_file):
    status, data, raw = run_cli(melody_file)
    assert status == 0
    assert_valid_analysis(data)
    assert raw.strip().startswith("{") and raw.count("\n") == 1


def test_cli_pretty(audio_dir):
    path = write(audio_dir, "short.wav", render(MELODY[:3], 1.6))
    status, data, raw = run_cli(path, "--pretty")
    assert status == 0
    assert_valid_analysis(data)
    assert raw.startswith("{\n  ")


@pytest.mark.parametrize(
    "args",
    [
        ["/definitely/not/here.wav"],
        [os.path.join(HERE, "requirements.txt")],  # exists, but is not audio
        [],
        ["--no-such-flag"],
    ],
)
def test_cli_errors_are_json_with_nonzero_exit(args):
    status, data, _ = run_cli(*args)
    assert status == 1
    assert set(data) == {"error"} and data["error"]
