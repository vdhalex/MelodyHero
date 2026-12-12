#!/usr/bin/env python3
"""Compose and render "Lantern Run", MelodyHero's original demo song.

Everything here is written from scratch for MelodyHero: the melody, the
chord progression and the arrangement are original, and every sound is
synthesised with numpy (no samples, no soundfonts). Rendering is
deterministic (fixed random seed), so running this script again produces the
same file bit for bit.

Because the lead melody is known exactly, the script also writes the ground
truth that the analyzer is evaluated against (``analysis/evaluate.py``)::

    public/samples/lantern-run.wav          44.1 kHz, mono, 16-bit PCM, peak -1 dBFS
    public/samples/lantern-run.truth.json   [{"time": seconds, "midi": int}, ...]

Form (D major, 108 BPM, 4/4, 27 bars, about 62 s)::

    Intro  2 bars   G | A(sus4)                      pad, bass, kick and hats
    A      4 bars   D | F#m | G | A                  lead enters
    A'     4 bars   D | F#m | G A | D                answering phrase, cadence
    B      8 bars   Bm | G | D | A | Bm | G | Em | A contrast, builds to A5
    A''    8 bars   A + A' varied, fuller drums      climax and final cadence
    Outro  1 bar    D                                chord rings out

Usage::

    python3 scripts/compose_lantern_run.py [--out-dir public/samples]

Only numpy and the standard library are needed.
"""

import argparse
import json
import os
import wave

import numpy as np

SR = 44100
BPM = 108.0
EIGHTH = 60.0 / BPM / 2.0  # seconds per eighth note
BAR = 8 * EIGHTH  # seconds per 4/4 bar
N_BARS = 27
TAIL = 1.8  # seconds of release after the last bar
SEED = 352  # EECS 352, where MelodyHero started

NOTE_OFFSETS = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}

# ---------------------------------------------------------------------------
# The score
# ---------------------------------------------------------------------------

# Lead melody, one string per bar: "NOTE:slot:length" with slot/length in
# eighth notes (slot 0 = beat 1, slot 2 = beat 2, ...). Bars 0-1 are the intro.
MELODY = {
    # A -- D | F#m | G | A
    2: "F#4:0:1 A4:1:1 D5:2:2 E5:4:1 F#5:5:3",
    3: "E5:0:1 F#5:1:1 E5:2:1 C#5:3:1 A4:4:3",
    4: "B4:0:1 D5:1:1 G5:2:2 F#5:4:1 E5:5:1 D5:6:2",
    5: "C#5:0:1 D5:1:1 E5:2:2 C#5:4:1 A4:5:2",
    # A' -- D | F#m | G A | D
    6: "F#4:0:1 A4:1:1 D5:2:2 E5:4:1 F#5:5:2 A5:7:1",
    7: "A5:0:2 F#5:2:1 E5:3:1 C#5:4:2 E5:6:2",
    8: "D5:0:1 D5:1:1 B4:2:2 C#5:4:1 D5:5:1 E5:6:2",
    9: "D5:0:4",
    # B -- Bm | G | D | A | Bm | G | Em | A
    10: "F#4:1:1 B4:2:2 D5:4:1 C#5:5:1 B4:6:2",
    11: "B4:1:1 D5:2:1 B4:3:1 G4:4:1 E4:5:1 G4:6:1 B4:7:1",
    12: "A4:0:1 B4:1:1 A4:2:1 F#4:3:1 A4:4:1 D5:5:3",
    13: "C#5:0:1 E5:1:1 C#5:2:1 B4:3:1 A4:4:2",
    14: "B4:0:1 D5:1:1 F#5:2:2 F#5:4:1 E5:5:1 D5:6:1 E5:7:1",
    15: "D5:0:2 B4:2:2 G5:4:2 F#5:6:1 E5:7:1",
    16: "E5:0:2 G5:2:1 F#5:3:1 E5:4:2 D5:6:1 C#5:7:1",
    17: "A4:0:1 C#5:1:1 E5:2:1 A5:3:3",
    # A'' -- D | F#m | G | A | D | F#m | G A | D
    18: "F#4:0:1 A4:1:1 D5:2:2 E5:4:1 F#5:5:3",
    19: "E5:0:2 D5:2:1 C#5:3:1 A4:4:1 C#5:5:1 E5:6:2",
    20: "B4:0:1 D5:1:1 G5:2:2 F#5:4:1 E5:5:1 D5:6:1 E5:7:1",
    21: "C#5:0:2 E5:2:2 A5:4:3",
    22: "F#5:0:1 F#5:1:1 A5:2:2 F#5:4:1 E5:5:1 D5:6:2",
    23: "C#5:0:1 E5:1:1 A5:2:2 F#5:4:2 E5:6:2",
    24: "D5:0:1 E5:1:1 F#5:2:2 E5:4:1 D5:5:1 C#5:6:1 E5:7:1",
    25: "D5:0:3 A4:3:1 D5:4:4",
}

# One chord per half bar: (bass root, pad voicing kept below the lead's range).
CHORDS = {
    "D": ("D2", ["F#3", "A3", "D4"]),
    "F#m": ("F#2", ["F#3", "A3", "C#4"]),
    "G": ("G2", ["G3", "B3", "D4"]),
    "A": ("A2", ["E3", "A3", "C#4"]),
    "Asus4": ("A2", ["E3", "A3", "D4"]),
    "Bm": ("B1", ["F#3", "B3", "D4"]),
    "Em": ("E2", ["E3", "G3", "B3"]),
}

PROGRESSION = [
    ("G", "G"), ("Asus4", "A"),  # intro
    ("D", "D"), ("F#m", "F#m"), ("G", "G"), ("A", "A"),  # A
    ("D", "D"), ("F#m", "F#m"), ("G", "A"), ("D", "D"),  # A'
    ("Bm", "Bm"), ("G", "G"), ("D", "D"), ("A", "A"),  # B
    ("Bm", "Bm"), ("G", "G"), ("Em", "Em"), ("A", "A"),
    ("D", "D"), ("F#m", "F#m"), ("G", "G"), ("A", "A"),  # A''
    ("D", "D"), ("F#m", "F#m"), ("G", "A"), ("D", "D"),
    ("D", "D"),  # outro
]


def section_of(bar):
    """Name the formal section a bar belongs to.

    Parameters
    ----------
    bar : int
        Zero-based bar index.

    Returns
    -------
    str
        One of ``"intro"``, ``"A"``, ``"A'"``, ``"B"``, ``"A''"``, ``"outro"``.
    """
    if bar < 2:
        return "intro"
    if bar < 6:
        return "A"
    if bar < 10:
        return "A'"
    if bar < 18:
        return "B"
    if bar < 26:
        return "A''"
    return "outro"


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def note_to_midi(name):
    """Convert a note name such as ``"F#4"`` or ``"Bb3"`` to a MIDI number.

    Parameters
    ----------
    name : str
        Letter, optional ``#``/``b`` accidental, octave (C4 = 60).

    Returns
    -------
    int
        MIDI note number.
    """
    letter, rest = name[0].upper(), name[1:]
    shift = 0
    while rest and rest[0] in "#b":
        shift += 1 if rest[0] == "#" else -1
        rest = rest[1:]
    return 12 * (int(rest) + 1) + NOTE_OFFSETS[letter] + shift


def midi_to_hz(midi):
    """Convert a MIDI note number to frequency in Hz (A4 = 440 Hz).

    Parameters
    ----------
    midi : float
        MIDI note number.

    Returns
    -------
    float
        Frequency in Hz.
    """
    return 440.0 * 2.0 ** ((midi - 69.0) / 12.0)


def add_at(buf, start, signal):
    """Mix ``signal`` into ``buf`` starting at sample ``start`` (clipped to fit).

    Parameters
    ----------
    buf : numpy.ndarray
        Destination mix buffer (modified in place).
    start : int
        Sample index where ``signal`` begins.
    signal : numpy.ndarray
        Samples to add.
    """
    start = max(int(start), 0)
    end = min(start + len(signal), len(buf))
    if end > start:
        buf[start:end] += signal[: end - start]


def one_pole_lowpass(x, cutoff):
    """Filter ``x`` with a simple one-pole low-pass (6 dB/octave).

    Parameters
    ----------
    x : numpy.ndarray
        Input signal.
    cutoff : float
        -3 dB frequency in Hz.

    Returns
    -------
    numpy.ndarray
        Filtered signal, same length as ``x``.
    """
    a = np.exp(-2.0 * np.pi * cutoff / SR)
    spec = np.fft.rfft(x, n=2 * len(x))
    freqs = np.fft.rfftfreq(2 * len(x), 1.0 / SR)
    z = np.exp(-2j * np.pi * freqs / SR)
    response = (1.0 - a) / (1.0 - a * z)
    return np.fft.irfft(spec * response)[: len(x)]


def bandpass_noise(rng, n, lo, hi):
    """Generate band-limited white noise by masking its spectrum.

    Parameters
    ----------
    rng : numpy.random.Generator
        Random source.
    n : int
        Number of samples.
    lo, hi : float
        Pass band in Hz.

    Returns
    -------
    numpy.ndarray
        Noise with unit-ish RMS restricted to ``[lo, hi]``.
    """
    spec = np.fft.rfft(rng.standard_normal(n))
    freqs = np.fft.rfftfreq(n, 1.0 / SR)
    spec[(freqs < lo) | (freqs > hi)] = 0.0
    out = np.fft.irfft(spec, n)
    return out / (np.sqrt(np.mean(out**2)) + 1e-12)


# ---------------------------------------------------------------------------
# Instruments
# ---------------------------------------------------------------------------


def lead_pluck(midi, dur, velocity):
    """Render one note of the bright, plucky lead.

    A clean additive tone (harmonics 1-12, roughly sawtooth-shaped spectrum)
    with a 4 ms attack and per-harmonic exponential decay, so higher partials
    fade first, like a plucked string. Long notes get a little delayed vibrato.

    Parameters
    ----------
    midi : int
        MIDI pitch.
    dur : float
        Sounding length in seconds before the release.
    velocity : float
        Linear gain, roughly 0.8-1.0.

    Returns
    -------
    numpy.ndarray
        Mono samples (note plus a 90 ms release).
    """
    f0 = midi_to_hz(midi)
    release = 0.09
    n = int((dur + release) * SR)
    t = np.arange(n) / SR
    vib_depth = np.zeros(n)
    if dur > 0.5:
        # 5.5 Hz, +-12 cents, fading in after 220 ms.
        ramp = np.clip((t - 0.22) / 0.25, 0.0, 1.0)
        vib_depth = 0.12 * ramp * np.sin(2 * np.pi * 5.5 * t)
    inst_freq = f0 * 2.0 ** (vib_depth / 12.0)
    phase = 2 * np.pi * np.cumsum(inst_freq) / SR
    out = np.zeros(n)
    for k in range(1, 13):
        if k * f0 > 0.45 * SR:
            break
        amp = 1.0 / k**1.15
        if k % 2 == 0:
            amp *= 0.8  # slightly hollow, more "pluck" than "saw"
        decay = 2.2 + 1.6 * (k - 1)
        env = 0.82 * np.exp(-decay * t) + 0.18 * np.exp(-0.9 * t)
        out += amp * env * np.sin(k * phase + 0.3 * k)
    attack = np.clip(t / 0.004, 0.0, 1.0)
    rel = np.where(t > dur, np.exp(-(t - dur) / (release / 4.0)), 1.0)
    return velocity * out * attack * rel


def pad_chord(midis, dur):
    """Render a soft, slowly swelling pad chord.

    Each chord tone is three slightly detuned voices with a dark harmonic
    spectrum (1/k^2 rolloff), a 300 ms attack and a 400 ms release.

    Parameters
    ----------
    midis : list of int
        MIDI pitches of the chord tones.
    dur : float
        Length in seconds before the release.

    Returns
    -------
    numpy.ndarray
        Mono samples.
    """
    release = 0.4
    n = int((dur + release) * SR)
    t = np.arange(n) / SR
    out = np.zeros(n)
    for midi in midis:
        for detune in (-0.07, 0.0, 0.06):
            f = midi_to_hz(midi + detune)
            for k in range(1, 7):
                out += np.sin(2 * np.pi * k * f * t + 1.7 * k + detune) / k**2
    env = np.clip(t / 0.3, 0.0, 1.0) * np.where(t > dur, np.exp(-(t - dur) / 0.12), 1.0)
    return out * env / (3.0 * len(midis))


def bass_note(midi, dur):
    """Render one round, soft bass note (sine plus a little 2nd/3rd harmonic).

    Parameters
    ----------
    midi : int
        MIDI pitch.
    dur : float
        Length in seconds before the release.

    Returns
    -------
    numpy.ndarray
        Mono samples.
    """
    release = 0.07
    n = int((dur + release) * SR)
    t = np.arange(n) / SR
    f = midi_to_hz(midi)
    out = np.sin(2 * np.pi * f * t) + 0.3 * np.sin(4 * np.pi * f * t) + 0.08 * np.sin(6 * np.pi * f * t)
    env = np.clip(t / 0.012, 0.0, 1.0) * (0.6 + 0.4 * np.exp(-t / 0.25))
    env *= np.where(t > dur, np.exp(-(t - dur) / 0.02), 1.0)
    return out * env


def kick():
    """Render a soft kick drum: a sine sweeping from ~135 Hz down to 45 Hz.

    Returns
    -------
    numpy.ndarray
        Mono samples (350 ms).
    """
    t = np.arange(int(0.35 * SR)) / SR
    freq = 45.0 + 90.0 * np.exp(-t / 0.035)
    phase = 2 * np.pi * np.cumsum(freq) / SR
    return np.sin(phase) * np.exp(-t / 0.13) * np.clip(t / 0.002, 0.0, 1.0)


def hat(rng):
    """Render a short closed hi-hat: high-passed noise with a 25 ms decay.

    Parameters
    ----------
    rng : numpy.random.Generator
        Random source.

    Returns
    -------
    numpy.ndarray
        Mono samples (90 ms).
    """
    n = int(0.09 * SR)
    t = np.arange(n) / SR
    return bandpass_noise(rng, n, 7000.0, 16000.0) * np.exp(-t / 0.022)


def clap(rng):
    """Render a light clap: three quick band-passed noise bursts and a short tail.

    Parameters
    ----------
    rng : numpy.random.Generator
        Random source.

    Returns
    -------
    numpy.ndarray
        Mono samples (180 ms).
    """
    n = int(0.18 * SR)
    t = np.arange(n) / SR
    env = np.exp(-t / 0.05)
    for offset in (0.0, 0.011, 0.022):
        env += 0.6 * np.exp(-np.clip(t - offset, 0, None) / 0.004) * (t >= offset)
    return bandpass_noise(rng, n, 900.0, 5000.0) * env * 0.5


def reverb_ir(rng, seconds=1.6, rt60=1.3, predelay=0.018):
    """Build a simple synthetic room impulse response (decaying, darkened noise).

    Parameters
    ----------
    rng : numpy.random.Generator
        Random source.
    seconds : float
        IR length.
    rt60 : float
        Time for the tail to decay by 60 dB.
    predelay : float
        Gap before the tail starts, in seconds.

    Returns
    -------
    numpy.ndarray
        Impulse response normalised to unit energy.
    """
    n = int(seconds * SR)
    t = np.arange(n) / SR
    ir = rng.standard_normal(n) * np.exp(-6.91 * t / rt60)
    ir = one_pole_lowpass(ir, 3500.0)
    ir[: int(predelay * SR)] = 0.0
    return ir / np.sqrt(np.sum(ir**2))


def running_min(x, size):
    """Minimum of ``x`` over a centred window of ``size`` samples, in O(n).

    Uses the van Herk / Gil-Werman block decomposition, so the cost does not
    grow with the window length.

    Parameters
    ----------
    x : numpy.ndarray
        Input signal.
    size : int
        Odd window length in samples.

    Returns
    -------
    numpy.ndarray
        ``out[n] = min(x[n - size//2 : n + size//2 + 1])`` (edges padded with +inf).
    """
    half = size // 2
    padded = np.concatenate([np.full(half, np.inf), x, np.full(half, np.inf)])
    n_blocks = -(-len(padded) // size)
    padded = np.concatenate([padded, np.full(n_blocks * size - len(padded) + size, np.inf)])
    blocks = padded.reshape(-1, size)
    prefix = np.minimum.accumulate(blocks, axis=1).ravel()
    suffix = np.minimum.accumulate(blocks[:, ::-1], axis=1)[:, ::-1].ravel()
    idx = np.arange(len(x))
    return np.minimum(suffix[idx], prefix[idx + size - 1])


def limit(x, ceiling_db=-1.0, window=0.015):
    """Transparent look-ahead peak limiter.

    The gain each sample needs to stay under the ceiling is min-filtered over
    ``2 * window`` and then smoothed with a ``window``-long moving average, so
    the gain eases down before a peak and back up after it and can never let
    a sample exceed the ceiling.

    Parameters
    ----------
    x : numpy.ndarray
        Input signal.
    ceiling_db : float
        Maximum output peak in dBFS.
    window : float
        Smoothing time in seconds.

    Returns
    -------
    numpy.ndarray
        Limited signal.
    """
    ceiling = 10 ** (ceiling_db / 20.0)
    need = np.minimum(1.0, ceiling / np.maximum(np.abs(x), 1e-12))
    w = int(window * SR) | 1
    floor = running_min(need, 2 * w + 1)
    cumulative = np.concatenate([[0.0], np.cumsum(floor)])
    half = w // 2
    lo = np.clip(np.arange(len(x)) - half, 0, len(x))
    hi = np.clip(np.arange(len(x)) + half + 1, 0, len(x))
    gain = (cumulative[hi] - cumulative[lo]) / (hi - lo)
    return x * gain


def convolve(x, ir):
    """Convolve two signals with an FFT, truncating to the length of ``x``.

    Parameters
    ----------
    x : numpy.ndarray
        Dry signal.
    ir : numpy.ndarray
        Impulse response.

    Returns
    -------
    numpy.ndarray
        Wet signal, ``len(x)`` samples.
    """
    n = 1 << int(np.ceil(np.log2(len(x) + len(ir))))
    return np.fft.irfft(np.fft.rfft(x, n) * np.fft.rfft(ir, n), n)[: len(x)]


# ---------------------------------------------------------------------------
# Arrangement
# ---------------------------------------------------------------------------


def melody_events(rng):
    """Expand ``MELODY`` into timed lead-note events with light humanisation.

    Parameters
    ----------
    rng : numpy.random.Generator
        Random source for +-4 ms timing and velocity variation.

    Returns
    -------
    list of dict
        ``{"time", "midi", "dur", "velocity"}`` sorted by time.
    """
    events = []
    for bar, line in sorted(MELODY.items()):
        for token in line.split():
            name, slot, length = token.split(":")
            slot, length = int(slot), int(length)
            accent = {0: 1.0, 4: 0.95}.get(slot, 0.9 if slot % 2 == 0 else 0.85)
            events.append({
                "time": bar * BAR + slot * EIGHTH + rng.uniform(-0.004, 0.004),
                "midi": note_to_midi(name),
                "dur": length * EIGHTH * 0.92,
                "velocity": accent * rng.uniform(0.95, 1.05),
            })
    events.sort(key=lambda e: e["time"])
    return events


def bass_pattern(section):
    """Return the bass rhythm for a section as (slot, length, degree) triples.

    The bass stays in its own low register (roughly 45-125 Hz) and never
    jumps up an octave into the pad/lead range, which keeps the low end
    uncluttered and the lead easy to follow.

    Parameters
    ----------
    section : str
        Section name from :func:`section_of`.

    Returns
    -------
    list of tuple
        Eighth-note slot, length in eighths, and ``"root"`` or ``"fifth"``.
    """
    if section in ("intro", "A", "A'"):
        return [(0, 3, "root"), (3, 1, "root"), (4, 2, "root"), (6, 2, "fifth")]
    if section == "B":
        return [(0, 2, "root"), (2, 1, "fifth"), (3, 1, "root"), (4, 2, "root"), (6, 1, "fifth"), (7, 1, "root")]
    if section == "A''":
        return [(0, 2, "root"), (2, 1, "root"), (3, 1, "fifth"), (4, 2, "root"), (6, 1, "fifth"), (7, 1, "root")]
    return [(0, 8, "root")]


def bass_pitch(root, degree):
    """Pick the bass pitch for a chord root and scale degree.

    The fifth is taken above low roots and below higher ones so the line
    stays between B1 and A2.

    Parameters
    ----------
    root : int
        MIDI pitch of the chord root in the bass register.
    degree : str
        ``"root"`` or ``"fifth"``.

    Returns
    -------
    int
        MIDI pitch.
    """
    if degree == "root":
        return root
    return root + 7 if root < 40 else root - 5


def render(rng, stems=None):
    """Render the whole song and its ground-truth melody.

    Parameters
    ----------
    rng : numpy.random.Generator
        Random source (humanisation, noise-based drums, reverb).
    stems : dict, optional
        If given, filled with the scaled ``lead``/``pad``/``bass``/``drums``
        buses (before the final normalisation), for inspection.

    Returns
    -------
    audio : numpy.ndarray
        Mono float mix normalised to a -1 dBFS peak.
    truth : list of dict
        ``{"time", "midi"}`` for every lead note.
    """
    total = int((N_BARS * BAR + TAIL) * SR)
    lead = np.zeros(total)
    pad = np.zeros(total)
    bass = np.zeros(total)
    drums = np.zeros(total)

    events = melody_events(rng)
    for ev in events:
        add_at(lead, ev["time"] * SR, lead_pluck(ev["midi"], ev["dur"], ev["velocity"]))

    for bar, halves in enumerate(PROGRESSION):
        section = section_of(bar)
        start = bar * BAR
        last = bar == N_BARS - 1
        # Pad: one swell per distinct chord in the bar.
        if halves[0] == halves[1]:
            spans = [(halves[0], 0.0, BAR)]
        else:
            spans = [(halves[0], 0.0, BAR / 2), (halves[1], BAR / 2, BAR / 2)]
        for name, offset, length in spans:
            voicing = [note_to_midi(n) for n in CHORDS[name][1]]
            hold = length + (TAIL - 0.5 if last else 0.05)
            add_at(pad, (start + offset) * SR, pad_chord(voicing, hold))
        # Bass follows the chord sounding at each slot.
        for slot, length, degree in bass_pattern(section):
            name = halves[0] if slot < 4 else halves[1]
            root = bass_pitch(note_to_midi(CHORDS[name][0]), degree)
            dur = length * EIGHTH * 0.9 + (TAIL - 0.3 if last else 0.0)
            add_at(bass, (start + slot * EIGHTH) * SR, bass_note(root, dur))
        # Drums.
        if section != "outro":
            kicks = [0, 4] if section in ("intro", "A", "A'") else [0, 3, 4]
            for slot in kicks:
                add_at(drums, (start + slot * EIGHTH) * SR, 0.9 * kick())
            for slot in range(8):
                level = 0.10 if slot % 2 else 0.055
                if section == "intro" and bar == 0 and slot < 4:
                    level *= 0.5
                add_at(drums, (start + slot * EIGHTH) * SR, level * hat(rng))
            if section in ("B", "A''"):
                for slot in (2, 6):
                    add_at(drums, (start + slot * EIGHTH) * SR, 0.16 * clap(rng))
        else:
            add_at(drums, start * SR, 0.9 * kick())

    ir = reverb_ir(rng)
    lead_bus = lead + 0.22 * convolve(lead, ir)
    pad_bus = pad + 0.35 * convolve(pad, ir)

    buses = {"lead": 0.50 * lead_bus, "pad": 0.28 * pad_bus, "bass": 0.20 * bass, "drums": 0.28 * drums}
    mix = sum(buses.values())
    if stems is not None:
        stems.update(buses)
    # Gentle fade on the final tail.
    fade = int(1.2 * SR)
    mix[-fade:] *= np.linspace(1.0, 0.0, fade) ** 2
    # Master: drive 3 dB into a transparent limiter, then set the peak to -1 dBFS.
    mix *= 10 ** (2.0 / 20.0) / np.max(np.abs(mix))
    mix = limit(mix, ceiling_db=-1.0)
    mix *= 10 ** (-1.0 / 20.0) / np.max(np.abs(mix))

    truth = [{"time": round(ev["time"], 4), "midi": ev["midi"]} for ev in events]
    return mix, truth


def write_wav16(path, audio):
    """Write mono float audio in [-1, 1] as 16-bit PCM WAV with TPDF dither.

    Parameters
    ----------
    path : str
        Output file path.
    audio : numpy.ndarray
        Samples in [-1, 1].
    """
    rng = np.random.default_rng(SEED + 1)
    dither = (rng.uniform(-0.5, 0.5, len(audio)) + rng.uniform(-0.5, 0.5, len(audio)))
    pcm = np.clip(np.round(audio * 32767.0 + dither), -32768, 32767).astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())


def main():
    """Render the song and write the WAV file plus its ground-truth JSON."""
    here = os.path.dirname(os.path.abspath(__file__))
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--out-dir", default=os.path.normpath(os.path.join(here, "..", "public", "samples")))
    args = parser.parse_args()

    audio, truth = render(np.random.default_rng(SEED))
    os.makedirs(args.out_dir, exist_ok=True)
    wav_path = os.path.join(args.out_dir, "lantern-run.wav")
    truth_path = os.path.join(args.out_dir, "lantern-run.truth.json")
    write_wav16(wav_path, audio)
    with open(truth_path, "w") as f:
        f.write("[\n" + ",\n".join("  " + json.dumps(note) for note in truth) + "\n]\n")
    span = truth[-1]["time"] - truth[0]["time"]
    print(
        f"wrote {wav_path} ({len(audio) / SR:.1f} s, {BPM:g} BPM) and {truth_path} "
        f"({len(truth)} notes, {len(truth) / span:.2f} notes/s while the lead plays, "
        f"MIDI {min(n['midi'] for n in truth)}-{max(n['midi'] for n in truth)})"
    )


if __name__ == "__main__":
    main()
