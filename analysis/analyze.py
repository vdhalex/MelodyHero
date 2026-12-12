#!/usr/bin/env python3
"""Melody analysis for MelodyHero: find the notes of a song's lead melody.

Given an audio file, this module estimates *when* melody notes start (onsets)
and *which pitch* each one has, plus the song's tempo and beat grid, and
prints the result as the Analysis JSON described in ``docs/ARCHITECTURE.md``::

    {"version": 2, "source": "python-pyin", "duration": 61.8, "tempo": 107.67,
     "beats": [0.534, 1.091, ...],
     "notes": [{"time": 4.458, "pitch": 369.99, "midi": 66.0, "strength": 0.83}]}

Pipeline
--------
1. **Load** the file as mono at 22.05 kHz.
2. **Melody f0.** The MTG *Melodia* Vamp plugin when both the ``vamp`` module
   and the plugin are installed (``source: "python-melodia"``); otherwise
   ``librosa.pyin`` (``source: "python-pyin"``), run on a gently high-passed
   copy of the signal so that the bass line does not capture the tracker.
3. **Onsets.** Peaks of log-mel spectral flux (``librosa.onset.onset_detect``)
   in the 150 Hz - 5 kHz band, where melody partials are strong and kick
   drums and hi-hats are weak. Each onset's flux is kept as its strength.
4. **RMS gating.** Onsets whose local energy is far below the song's typical
   level (noise in quiet gaps, reverb tails) are dropped.
5. **De-duplication.** Onsets closer than 60 ms are merged into the stronger.
6. **Pitch per onset.** The confidence-weighted median of the voiced f0
   frames 20-150 ms after the onset, never reaching into the next note.
   Onsets with no voiced frame there are not melody notes and are dropped.
   When an accompaniment note sits an octave (or a twelfth) below the melody,
   the mixture is periodic at the *lower* note and pYIN reports it; such
   subharmonic errors are caught by checking which partials were actually
   attacked at the onset, and corrected.
7. **Re-articulation check.** An onset with the same pitch as the note
   already sounding (or an octave or a twelfth away from it, as a tracker
   mis-hears a held note) is kept only if its own harmonics carry the onset's
   spectral flux: a real re-attack, rather than a drum hit or chord change
   underneath a held note, or the note's release. Same-pitch notes less than
   100 ms apart (slow attacks detected twice) are merged.
8. **Tempo and beats** from ``librosa.beat.beat_track``, reported as unknown
   (``null`` / ``[]``) when the beat grid is implausible.

Command line
------------
::

    python3 analysis/analyze.py <audio-file> [--pretty]   # Analysis JSON on stdout
    python3 analysis/analyze.py --check                    # {"librosa": "1.0.1", "melodia": false}

Only the JSON document is written to stdout; warnings and diagnostics go to
stderr. On failure ``{"error": "..."}`` is printed and the exit status is 1.

History
-------
This replaces ``chroma.py`` from the original EECS 352 project, which looked
up the pitch of onset *i* at *i seconds* instead of at the onset's time,
called librosa with positional arguments modern versions reject, could not
run at all without Melodia, and left RMS gating as a TODO.
"""

import argparse
import contextlib
import json
import math
import os
import sys
import warnings

try:
    import numpy as np
except ImportError:  # reported as {"error": ...} by main()
    np = None

SCHEMA_VERSION = 2

#: Analysis sample rate (Hz). Melodies rarely need more than 11 kHz bandwidth.
SR = 22050
#: Hop between analysis frames, in samples (~11.6 ms at 22.05 kHz).
HOP = 256
#: pYIN frame length (~46 ms); with pYIN's default window it reaches 43 Hz.
PYIN_FRAME = 1024
#: pYIN pitch grid in semitones: twice as fast as librosa's default of 0.1 and
#: just as accurate for note-level pitch.
PYIN_RESOLUTION = 0.2
#: Melody search range: C2 .. C7.
FMIN_HZ = 65.406
FMAX_HZ = 2093.005
#: Cut-off of the gentle (12 dB/octave) high-pass applied before pYIN.
EMPHASIS_HZ = 200.0
#: Band used for onset detection (keeps kick fundamentals and hi-hats out).
ONSET_FMIN_HZ = 150.0
ONSET_FMAX_HZ = 5000.0
#: Onsets closer than this are merged (seconds).
MIN_ONSET_GAP = 0.060
#: Window after an onset in which the note's pitch is measured (seconds).
PITCH_WINDOW = (0.020, 0.150)
#: The pitch window ends at least this long before the next onset (seconds).
PITCH_GUARD = 0.010
#: RMS gating: the song's typical level is the median RMS of the frames within
#: RMS_ACTIVE_RANGE_DB of the loudest frame (silence, noise floors and long
#: fade-outs do not drag it down). Onsets more than RMS_GATE_DB below it...
RMS_ACTIVE_RANGE_DB = 40.0
RMS_GATE_DB = 26.0
#: ...or below this absolute level (dBFS) are dropped.
RMS_FLOOR_DBFS = -60.0
#: Window after an onset over which its local RMS level is measured (seconds).
RMS_WINDOW = 0.100
#: Window before an onset in which the pitch already sounding is measured (seconds).
PREVIOUS_PITCH_WINDOW = (-0.100, -0.030)
#: An onset within this many semitones of the sounding pitch -- or of an
#: octave, a twelfth or two octaves away from it, which is how a pitch tracker
#: mis-hears the same note -- may be a re-articulation...
SAME_PITCH_SEMITONES = 0.5
RELATED_INTERVALS = (0.0, 12.0, 19.02, 24.0)
#: ...kept only if the note's harmonics get this many times their fair share of
#: the spectral flux around the onset (see harmonic_flux_ratio).
REATTACK_RATIO = 1.4
#: The previous note counts as possibly still sounding for this long (seconds).
HELD_NOTE_MAX = 1.5
#: Half-width of the window over which onset flux is summed (seconds).
REATTACK_WINDOW = 0.030
#: A pitch f is replaced by k*f (k = 2, 3) when the partials of f that are not
#: partials of k*f received less than this fraction of the attack flux (per bin)
#: that the partials of k*f received.
SUBHARMONIC_RATIO = 0.35
#: Same-pitch notes closer than this are one note detected twice (seconds).
SAME_PITCH_MIN_GAP = 0.100
#: Plausible tempi (BPM), and the fewest beats that make a beat grid.
TEMPO_RANGE = (30.0, 300.0)
MIN_BEATS = 4
#: A beat grid is only reported if at least this share of its beats fall within
#: BEAT_ONSET_TOLERANCE seconds of an actual onset (music with a pulse scores
#: 0.9+, a few isolated notes about 0.15).
MIN_BEAT_SUPPORT = 0.4
BEAT_ONSET_TOLERANCE = 0.070

# Spectral flux peaks about one hop after a note's attack begins, so detected
# onsets (and the beats tracked from the same kind of envelope) land late.
# Measured on the synthetic demo song against its ground truth: +11.4 ms for
# onsets (HOP / SR = 11.6 ms), +17 ms for beats. A constant bias like this
# makes every note feel early to hit, so it's removed before output.
ONSET_LATENCY = 0.0115
BEAT_LATENCY = 0.017
MELODIA_KEY = "mtg-melodia:melodia"


class AnalysisError(Exception):
    """A problem to report to the caller as ``{"error": message}``."""


# ---------------------------------------------------------------------------
# Environment
# ---------------------------------------------------------------------------


def load_librosa():
    """Import librosa (and check numpy), turning failures into AnalysisError.

    Returns
    -------
    module
        The ``librosa`` module.

    Raises
    ------
    AnalysisError
        If numpy or librosa is not installed or fails to import.
    """
    if np is None:
        raise AnalysisError("numpy is not available")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            import librosa
    except Exception as exc:  # ImportError, or a broken numba/llvmlite install
        raise AnalysisError(f"librosa is not available: {exc}") from exc
    return librosa


def melodia_available():
    """Report whether the Melodia Vamp plugin can be used.

    Returns
    -------
    bool
        True if the ``vamp`` module imports and lists ``mtg-melodia:melodia``.
    """
    try:
        import vamp

        return MELODIA_KEY in vamp.list_plugins()
    except Exception:
        return False


@contextlib.contextmanager
def stdout_to_stderr():
    """Send everything written to stdout to stderr while the block runs.

    Third-party code (numba, audio decoders, Vamp plugins) occasionally prints
    to stdout, which would corrupt the JSON document the caller parses. Both
    ``sys.stdout`` and file descriptor 1 are redirected, so output from C
    extensions is caught too.

    Yields
    ------
    None
    """
    sys.stdout.flush()
    try:
        saved_fd = os.dup(1)
    except OSError:  # no usable fd 1; redirect at the Python level only
        saved_fd = None
    try:
        if saved_fd is not None:
            os.dup2(2, 1)
        with contextlib.redirect_stdout(sys.stderr):
            yield
    finally:
        sys.stdout.flush()
        if saved_fd is not None:
            os.dup2(saved_fd, 1)
            os.close(saved_fd)


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------


def hz_to_midi(hz):
    """Convert frequency to a fractional MIDI note number.

    Parameters
    ----------
    hz : float or numpy.ndarray
        Frequency in Hz (> 0).

    Returns
    -------
    float or numpy.ndarray
        ``69 + 12 * log2(hz / 440)``.
    """
    return 69.0 + 12.0 * np.log2(np.asarray(hz, dtype=float) / 440.0)


def weighted_median(values, weights):
    """Return the weighted median of ``values``.

    Parameters
    ----------
    values : array_like
        Sample values.
    weights : array_like
        Non-negative weights, one per value. If they sum to zero, every value
        counts equally.

    Returns
    -------
    float
        The smallest value at which the cumulative weight reaches half the total.
    """
    values = np.asarray(values, dtype=float)
    weights = np.asarray(weights, dtype=float)
    order = np.argsort(values)
    values, weights = values[order], weights[order]
    if not np.sum(weights) > 0:
        weights = np.ones_like(values)
    cumulative = np.cumsum(weights)
    return float(values[np.searchsorted(cumulative, 0.5 * cumulative[-1])])


def finite_or_none(value, digits):
    """Round a number for JSON output, mapping NaN and infinities to None.

    Parameters
    ----------
    value : float or None
        Number to round.
    digits : int
        Decimal places to keep.

    Returns
    -------
    float or None
        A plain Python float, or None when ``value`` is missing or not finite.
    """
    if value is None:
        return None
    value = float(value)
    return round(value, digits) if math.isfinite(value) else None


# ---------------------------------------------------------------------------
# Signal analysis
# ---------------------------------------------------------------------------


def load_audio(path, sr=SR):
    """Load an audio file as a mono float32 signal.

    Parameters
    ----------
    path : str
        Any file libsndfile (or librosa's fallback decoders) can read.
    sr : int
        Target sample rate.

    Returns
    -------
    y : numpy.ndarray
        Mono samples.
    sr : int
        Sample rate of ``y``.

    Raises
    ------
    AnalysisError
        If the file is missing, cannot be decoded, or is empty.
    """
    librosa = load_librosa()
    if not os.path.isfile(path):
        raise AnalysisError(f"no such file: {path}")
    try:
        y, sr = librosa.load(path, sr=sr, mono=True)
    except Exception as exc:
        raise AnalysisError(f"could not decode audio: {exc}") from exc
    y = np.nan_to_num(np.asarray(y, dtype=np.float32))
    if y.size == 0:
        raise AnalysisError("audio file contains no samples")
    return y, int(sr)


def melody_emphasis(y, sr, cutoff=EMPHASIS_HZ):
    """Attenuate the bass region so a monophonic pitch tracker follows the melody.

    YIN-style trackers measure periodicity, and in a full mix the bass line
    often makes the whole signal periodic at the *bass* note. A gentle
    2nd-order Butterworth high-pass (12 dB/octave, in the spirit of the
    equal-loudness filter Melodia applies first) suppresses bass fundamentals
    while leaving the melody's partials -- and therefore its period, even for
    low notes -- intact.

    Parameters
    ----------
    y : numpy.ndarray
        Mono audio.
    sr : int
        Sample rate.
    cutoff : float
        -3 dB frequency in Hz.

    Returns
    -------
    numpy.ndarray
        Filtered float32 audio, same length as ``y``.
    """
    from scipy.signal import butter, sosfilt

    sos = butter(2, cutoff, btype="highpass", fs=sr, output="sos")
    return sosfilt(sos, y).astype(np.float32)


def melody_pyin(y, sr, hop_length=HOP):
    """Track the melody's f0 with librosa's probabilistic YIN.

    The signal is passed through :func:`melody_emphasis` first.

    Parameters
    ----------
    y : numpy.ndarray
        Mono audio.
    sr : int
        Sample rate.
    hop_length : int
        Hop between frames, in samples.

    Returns
    -------
    times : numpy.ndarray
        Frame centre times in seconds.
    f0 : numpy.ndarray
        Frequency per frame in Hz; NaN where unvoiced.
    confidence : numpy.ndarray
        pYIN's voicing probability per frame (0..1).
    """
    librosa = load_librosa()
    f0, voiced, prob = librosa.pyin(
        melody_emphasis(y, sr),
        fmin=FMIN_HZ,
        fmax=FMAX_HZ,
        sr=sr,
        frame_length=PYIN_FRAME,
        hop_length=hop_length,
        resolution=PYIN_RESOLUTION,
    )
    f0 = np.where(voiced & np.isfinite(f0) & (f0 > 0), f0, np.nan)
    times = librosa.times_like(f0, sr=sr, hop_length=hop_length)
    return times, f0, np.nan_to_num(prob)


def melody_melodia(y, sr):
    """Track the predominant melody with the MTG Melodia Vamp plugin.

    Melodia expects 44.1 kHz input, so the signal is resampled first. Zero or
    negative values in its output mean "no melody" and become NaN.

    Parameters
    ----------
    y : numpy.ndarray
        Mono audio.
    sr : int
        Sample rate of ``y``.

    Returns
    -------
    times : numpy.ndarray
        Frame times in seconds.
    f0 : numpy.ndarray
        Frequency per frame in Hz; NaN where there is no melody.
    confidence : numpy.ndarray
        1 where there is melody, 0 elsewhere (Melodia reports no probabilities).
    """
    librosa = load_librosa()
    import vamp

    melodia_sr = 44100
    audio = librosa.resample(y, orig_sr=sr, target_sr=melodia_sr) if sr != melodia_sr else y
    step, melody = vamp.collect(audio, melodia_sr, MELODIA_KEY)["vector"]
    step = step.to_float() if hasattr(step, "to_float") else float(step)
    melody = np.asarray(melody, dtype=float)
    # Melodia's first frame is centred 8 hops into the signal.
    times = 8 * step + np.arange(len(melody)) * step
    f0 = np.where(melody > 0, melody, np.nan)
    return times, f0, np.isfinite(f0).astype(float)


def track_melody(y, sr):
    """Estimate the melody's f0 track with the best available method.

    Parameters
    ----------
    y : numpy.ndarray
        Mono audio.
    sr : int
        Sample rate.

    Returns
    -------
    times : numpy.ndarray
        Frame times in seconds.
    f0 : numpy.ndarray
        Frequency per frame in Hz; NaN where unvoiced.
    confidence : numpy.ndarray
        Per-frame weight (0..1) for pitch estimates.
    source : str
        ``"python-melodia"`` or ``"python-pyin"``.
    """
    if melodia_available():
        try:
            times, f0, confidence = melody_melodia(y, sr)
            return times, f0, confidence, "python-melodia"
        except Exception as exc:  # plugin present but broken: fall back
            print(f"melodia failed ({exc}); falling back to pyin", file=sys.stderr)
    times, f0, confidence = melody_pyin(y, sr)
    return times, f0, confidence, "python-pyin"


def onset_envelope(y, sr, hop_length=HOP):
    """Compute a melody-oriented onset strength envelope.

    Spectral flux of a log-mel spectrogram restricted to
    ``ONSET_FMIN_HZ``-``ONSET_FMAX_HZ``, where melody partials are strong and
    kick drums and hi-hats are weak. A 1024-point FFT (46 ms) keeps the
    timing tight.

    Parameters
    ----------
    y : numpy.ndarray
        Mono audio.
    sr : int
        Sample rate.
    hop_length : int
        Hop between frames, in samples.

    Returns
    -------
    numpy.ndarray
        Non-negative onset strength per frame.
    """
    librosa = load_librosa()
    env = librosa.onset.onset_strength(
        y=y,
        sr=sr,
        hop_length=hop_length,
        n_fft=1024,
        n_mels=96,
        fmin=ONSET_FMIN_HZ,
        fmax=min(ONSET_FMAX_HZ, sr / 2.0),
    )
    return np.nan_to_num(env)


def detect_onsets(env, sr, hop_length=HOP):
    """Pick onset frames from an onset strength envelope.

    Parameters
    ----------
    env : numpy.ndarray
        Onset strength envelope (see :func:`onset_envelope`).
    sr : int
        Sample rate.
    hop_length : int
        Hop between frames, in samples.

    Returns
    -------
    numpy.ndarray
        Onset frame indices, ascending.
    """
    librosa = load_librosa()
    if not np.any(env > 0):
        return np.zeros(0, dtype=int)
    frames = librosa.onset.onset_detect(
        onset_envelope=env, sr=sr, hop_length=hop_length, units="frames", backtrack=False
    )
    return np.asarray(frames, dtype=int)


def rms_gate(onset_times, y, sr, hop_length=HOP):
    """Flag onsets that carry real energy (the RMS gating ``chroma.py`` planned).

    An onset's local level is the highest frame RMS within ``RMS_WINDOW``
    after it. The song's typical level is the median RMS of the frames within
    ``RMS_ACTIVE_RANGE_DB`` of the loudest one, i.e. of the frames where the
    music is actually playing. Onsets more than ``RMS_GATE_DB`` below the
    typical level, or below ``RMS_FLOOR_DBFS``, are spurious: noise in quiet
    gaps, reverb tails and echoes, clicks in near-silence.

    Parameters
    ----------
    onset_times : numpy.ndarray
        Onset times in seconds.
    y : numpy.ndarray
        Mono audio.
    sr : int
        Sample rate.
    hop_length : int
        Hop between RMS frames, in samples.

    Returns
    -------
    numpy.ndarray
        Boolean mask, True for onsets to keep.
    """
    librosa = load_librosa()
    onset_times = np.asarray(onset_times, dtype=float)
    if onset_times.size == 0:
        return np.zeros(0, dtype=bool)
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=hop_length)[0]
    floor = 10.0 ** (RMS_FLOOR_DBFS / 20.0)
    loudest = float(rms.max()) if rms.size else 0.0
    if not loudest > floor:
        return np.zeros(onset_times.size, dtype=bool)
    active = rms[rms >= loudest * 10.0 ** (-RMS_ACTIVE_RANGE_DB / 20.0)]
    threshold = max(float(np.median(active)) * 10.0 ** (-RMS_GATE_DB / 20.0), floor)
    span = max(1, int(round(RMS_WINDOW * sr / hop_length)))
    starts = np.clip(np.round(onset_times * sr / hop_length).astype(int), 0, len(rms) - 1)
    local = np.array([rms[s : s + span + 1].max() for s in starts])
    return local >= threshold


def merge_close_onsets(times, strengths, min_gap=MIN_ONSET_GAP):
    """Merge onsets that are closer together than ``min_gap``.

    Onsets are grouped greedily in time order (an onset joins the current
    group if it is less than ``min_gap`` after the group's first onset) and
    each group is replaced by its strongest member.

    Parameters
    ----------
    times : numpy.ndarray
        Onset times in seconds, ascending.
    strengths : numpy.ndarray
        Onset strength for each time.
    min_gap : float
        Minimum spacing in seconds.

    Returns
    -------
    times : numpy.ndarray
        Surviving onset times.
    strengths : numpy.ndarray
        Their strengths.
    """
    times = np.asarray(times, dtype=float)
    strengths = np.asarray(strengths, dtype=float)
    keep = []
    i = 0
    while i < len(times):
        j = i + 1
        while j < len(times) and times[j] - times[i] < min_gap:
            j += 1
        keep.append(i + int(np.argmax(strengths[i:j])))
        i = j
    keep = np.asarray(keep, dtype=int)
    return times[keep], strengths[keep]


def pitch_at_onsets(onset_times, f0_times, f0, confidence, duration):
    """Estimate one robust pitch per onset from the f0 track.

    The pitch of the note starting at an onset is the median (in semitones,
    weighted by the tracker's confidence) of the voiced f0 frames in
    ``[onset + 20 ms, onset + 150 ms]``, clipped to end ``PITCH_GUARD`` before
    the next onset. Skipping the first 20 ms avoids the attack transient; the
    median ignores brief octave slips. (``chroma.py`` looked the pitch up at
    time ``i`` -- the onset's index -- instead of at the onset's time.)

    Parameters
    ----------
    onset_times : numpy.ndarray
        Onset times in seconds, ascending.
    f0_times : numpy.ndarray
        Times of the f0 frames, ascending.
    f0 : numpy.ndarray
        f0 in Hz per frame, NaN where unvoiced.
    confidence : numpy.ndarray
        Weight per frame (e.g. pYIN's voicing probability).
    duration : float
        Length of the audio in seconds (bounds the last window).

    Returns
    -------
    numpy.ndarray
        Pitch in Hz per onset; NaN where no voiced frame was found.
    """
    onset_times = np.asarray(onset_times, dtype=float)
    pitches = np.full(onset_times.size, np.nan)
    for i, t in enumerate(onset_times):
        end = t + PITCH_WINDOW[1]
        if i + 1 < onset_times.size:
            end = min(end, onset_times[i + 1] - PITCH_GUARD)
        lo, hi = np.searchsorted(f0_times, [t + PITCH_WINDOW[0], min(end, duration)])
        window = f0[lo:hi]
        voiced = np.isfinite(window) & (window > 0)
        if voiced.any():
            semitones = 12.0 * np.log2(window[voiced])
            pitches[i] = 2.0 ** (weighted_median(semitones, confidence[lo:hi][voiced]) / 12.0)
    return pitches


def spectral_flux(y, sr, hop_length=HOP):
    """Compute per-bin positive spectral flux of the log-magnitude spectrum.

    Parameters
    ----------
    y : numpy.ndarray
        Mono audio.
    sr : int
        Sample rate.
    hop_length : int
        Hop between frames, in samples.

    Returns
    -------
    freqs : numpy.ndarray
        Bin centre frequencies in Hz.
    times : numpy.ndarray
        Frame centre times in seconds.
    flux : numpy.ndarray
        ``(n_bins, n_frames)`` rise in log magnitude over two frames,
        clipped at zero.
    """
    librosa = load_librosa()
    n_fft = 1024
    mag = np.abs(librosa.stft(y, n_fft=n_fft, hop_length=hop_length))
    peak = float(mag.max()) if mag.size else 0.0
    log_mag = np.log1p(100.0 * mag / peak) if peak > 0 else mag
    flux = np.zeros_like(log_mag)
    flux[:, 2:] = np.maximum(log_mag[:, 2:] - log_mag[:, :-2], 0.0)
    freqs = librosa.fft_frequencies(sr=sr, n_fft=n_fft)
    times = librosa.times_like(log_mag, sr=sr, hop_length=hop_length)
    return freqs, times, flux


def harmonic_bins(freqs, f0_hz, harmonics):
    """Select the spectrogram bins near the given harmonics of a pitch.

    Parameters
    ----------
    freqs : numpy.ndarray
        Bin centre frequencies in Hz.
    f0_hz : float
        Fundamental frequency in Hz.
    harmonics : iterable of int
        Harmonic numbers to include (1 = the fundamental).

    Returns
    -------
    numpy.ndarray
        Boolean mask over ``freqs``: bins within 3 % (at least one bin) of a
        listed harmonic, restricted to ``ONSET_FMIN_HZ``-``ONSET_FMAX_HZ``.
    """
    band = (freqs >= ONSET_FMIN_HZ) & (freqs <= ONSET_FMAX_HZ)
    mask = np.zeros_like(band)
    bin_width = freqs[1] - freqs[0]
    for h in harmonics:
        f = h * f0_hz
        if f > ONSET_FMAX_HZ:
            break
        mask |= np.abs(freqs - f) <= max(1.01 * bin_width, 0.03 * f)
    return mask & band


def onset_flux(onset_time, times, flux):
    """Sum each bin's spectral flux within ``REATTACK_WINDOW`` of an onset.

    Parameters
    ----------
    onset_time : float
        Onset time in seconds.
    times, flux : numpy.ndarray
        Frame times and per-bin flux from :func:`spectral_flux`.

    Returns
    -------
    numpy.ndarray
        Flux per frequency bin around the onset.
    """
    lo, hi = np.searchsorted(times, [onset_time - REATTACK_WINDOW, onset_time + REATTACK_WINDOW])
    return flux[:, lo : hi + 1].sum(axis=1)


def correct_subharmonic(onset_time, pitch_hz, freqs, times, flux):
    """Undo pitch estimates that are a subharmonic of the note really played.

    If the melody plays C5 while the accompaniment holds C4, the mixture is
    periodic at C4 and a monophonic tracker reports C4. The onset tells them
    apart: the attack adds energy to the partials of the *new* note (C5, C6,
    G6, ...) but hardly to the partials of C4 that are not also partials of
    C5 (C4, G5, E6, ...). For k = 2 and 3, if those "only f" partials got
    less than ``SUBHARMONIC_RATIO`` of the per-bin flux that the partials of
    k*f got, the pitch becomes k*f; this repeats so 4*f can be reached.

    Parameters
    ----------
    onset_time : float
        Onset time in seconds.
    pitch_hz : float
        Pitch estimate in Hz.
    freqs, times, flux : numpy.ndarray
        Output of :func:`spectral_flux`.

    Returns
    -------
    float
        The corrected pitch in Hz (often unchanged).
    """
    attack = onset_flux(onset_time, times, flux)
    pitch = float(pitch_hz)
    for _ in range(3):
        for k in (2, 3):
            candidate = k * pitch
            if candidate > FMAX_HZ:
                continue
            own = harmonic_bins(freqs, candidate, range(1, 7))
            rest = harmonic_bins(freqs, pitch, [h for h in range(1, 6 * k + 1) if h % k]) & ~own
            if not own.any() or not rest.any():
                continue
            reference = float(attack[own].mean())
            if reference > 0 and float(attack[rest].mean()) < SUBHARMONIC_RATIO * reference:
                pitch = candidate
                break
        else:
            return pitch
    return pitch


def harmonic_flux_ratio(onset_time, pitch_hz, freqs, times, flux):
    """Measure how much of an onset's spectral flux belongs to one note.

    The flux in the onset band (``ONSET_FMIN_HZ``-``ONSET_FMAX_HZ``) within
    ``REATTACK_WINDOW`` of the onset is split between the bins within 3 % of
    a harmonic of ``pitch_hz`` and the rest. The result is the harmonic bins'
    share of the flux divided by their share of the bins: about 1 for a
    broadband event such as a clap or snare, well above 1 when this note is
    attacked, and below 1 when it is released.

    Parameters
    ----------
    onset_time : float
        Onset time in seconds.
    pitch_hz : float
        The note's fundamental frequency in Hz.
    freqs, times, flux : numpy.ndarray
        Output of :func:`spectral_flux`.

    Returns
    -------
    float
        Relative share of the flux on the note's harmonics (0 if no flux).
    """
    band = (freqs >= ONSET_FMIN_HZ) & (freqs <= ONSET_FMAX_HZ)
    harmonic = harmonic_bins(freqs, pitch_hz, range(1, 9))
    if not harmonic.any():
        return 0.0
    attack = onset_flux(onset_time, times, flux)
    total = float(attack[band].sum())
    if not total > 0:
        return 0.0
    share = float(attack[harmonic].sum()) / total
    return share / (harmonic.sum() / float(band.sum()))


def rearticulation_mask(onset_times, pitches, f0_times, f0, confidence, flux_data):
    """Flag onsets that do not start a new melody note.

    An onset whose pitch matches the note already sounding is either a
    repeated note or something happening *under* a held note: a drum hit, a
    chord change in the accompaniment, the note's own release. The sounding
    note is judged two ways: the f0 track just before the onset (over
    ``PREVIOUS_PITCH_WINDOW``) and the previous accepted note, if it started
    less than ``HELD_NOTE_MAX`` ago. "Matches" means within
    ``SAME_PITCH_SEMITONES`` of one of ``RELATED_INTERVALS`` (unison, octave,
    twelfth, two octaves) up or down, because a pitch tracker that loses a
    held note under a drum hit typically drops to one of its subharmonics.

    Such an onset is kept only if its own harmonics carry the onset's
    spectral flux (``harmonic_flux_ratio >= REATTACK_RATIO``). Onsets after
    silence, or moving to an unrelated pitch, are always kept.

    Parameters
    ----------
    onset_times : numpy.ndarray
        Onset times in seconds, ascending.
    pitches : numpy.ndarray
        Pitch in Hz of the note starting at each onset.
    f0_times, f0, confidence : numpy.ndarray
        The melody f0 track (see :func:`track_melody`).
    flux_data : tuple
        ``(freqs, times, flux)`` from :func:`spectral_flux`.

    Returns
    -------
    numpy.ndarray
        Boolean mask, True for onsets to keep.
    """
    keep = np.ones(len(onset_times), dtype=bool)
    last = None  # (time, semitones) of the last accepted note
    for i, (t, hz) in enumerate(zip(onset_times, pitches)):
        semitones = 12.0 * np.log2(hz)
        references = []
        lo, hi = np.searchsorted(f0_times, [t + PREVIOUS_PITCH_WINDOW[0], t + PREVIOUS_PITCH_WINDOW[1]])
        before = f0[lo:hi]
        voiced = np.isfinite(before) & (before > 0)
        if voiced.sum() >= 2:
            references.append(weighted_median(12.0 * np.log2(before[voiced]), confidence[lo:hi][voiced]))
        if last is not None and t - last[0] <= HELD_NOTE_MAX:
            references.append(last[1])
        related = any(
            abs(abs(semitones - ref) - interval) <= SAME_PITCH_SEMITONES
            for ref in references
            for interval in RELATED_INTERVALS
        )
        if related:
            keep[i] = harmonic_flux_ratio(t, hz, *flux_data) >= REATTACK_RATIO
        if keep[i]:
            last = (t, semitones)
    return keep


def merge_same_pitch(times, strengths, pitches, min_gap=SAME_PITCH_MIN_GAP):
    """Merge consecutive notes of the same pitch that are implausibly close.

    Slow attacks (brass, bowed strings, voice) can produce two onset peaks
    70-100 ms apart for one note. Consecutive notes within
    ``SAME_PITCH_SEMITONES`` of each other and less than ``min_gap`` apart
    are merged into the stronger one.

    Parameters
    ----------
    times : numpy.ndarray
        Note times in seconds, ascending.
    strengths : numpy.ndarray
        Onset strength per note.
    pitches : numpy.ndarray
        Pitch per note in Hz.
    min_gap : float
        Minimum spacing of same-pitch notes, in seconds.

    Returns
    -------
    numpy.ndarray
        Boolean mask, True for notes to keep.
    """
    keep = np.ones(len(times), dtype=bool)
    last = None  # index of the last kept note
    for i in range(len(times)):
        if (
            last is not None
            and times[i] - times[last] < min_gap
            and abs(12.0 * np.log2(pitches[i] / pitches[last])) <= SAME_PITCH_SEMITONES
        ):
            if strengths[i] > strengths[last]:
                keep[last] = False
                last = i
            else:
                keep[i] = False
        else:
            last = i
    return keep


def estimate_beats(y, sr, hop_length=HOP):
    """Estimate the tempo and beat times.

    The beat tracker runs on a full-band onset envelope (drums matter here)
    with a 1024-point FFT and a 256-sample hop, which places beats about
    20 ms closer to the actual hits than librosa's defaults. Implausible
    results are reported as unknown: fewer than ``MIN_BEATS`` beats, a tempo
    outside ``TEMPO_RANGE``, or a grid whose beats mostly fall where nothing
    happens (less than ``MIN_BEAT_SUPPORT`` of them near an onset), as for a
    recording of a few isolated notes.

    Parameters
    ----------
    y : numpy.ndarray
        Mono audio.
    sr : int
        Sample rate.
    hop_length : int
        Hop of the beat tracker's onset envelope, in samples.

    Returns
    -------
    tempo : float or None
        Global tempo in BPM, or None if unknown.
    beats : list of float
        Beat times in seconds, ascending; empty if the tempo is unknown.
    """
    librosa = load_librosa()
    try:
        env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=hop_length, n_fft=1024)
        tempo, frames = librosa.beat.beat_track(onset_envelope=env, sr=sr, hop_length=hop_length, units="frames")
    except Exception as exc:
        print(f"beat tracking failed: {exc}", file=sys.stderr)
        return None, []
    tempo = np.atleast_1d(np.asarray(tempo, dtype=float))
    tempo = float(tempo[0]) if tempo.size else float("nan")
    frames = np.atleast_1d(np.asarray(frames, dtype=int))
    beats = sorted(float(b) for b in librosa.frames_to_time(frames, sr=sr, hop_length=hop_length))
    if not (math.isfinite(tempo) and TEMPO_RANGE[0] <= tempo <= TEMPO_RANGE[1]) or len(beats) < MIN_BEATS:
        return None, []
    onsets = librosa.frames_to_time(detect_onsets(env, sr, hop_length), sr=sr, hop_length=hop_length)
    if onsets.size == 0:
        return None, []
    support = np.mean([np.min(np.abs(onsets - b)) <= BEAT_ONSET_TOLERANCE for b in beats])
    if support < MIN_BEAT_SUPPORT:
        return None, []
    return tempo, [max(0.0, b - BEAT_LATENCY) for b in beats]


def normalise_strengths(strengths):
    """Scale onset strengths to 0..1 within the song.

    Strengths are divided by their 95th percentile (so one freak transient
    does not flatten everything else) and clipped to ``[0, 1]``.

    Parameters
    ----------
    strengths : numpy.ndarray
        Raw onset strengths.

    Returns
    -------
    numpy.ndarray
        Normalised strengths.
    """
    strengths = np.nan_to_num(np.asarray(strengths, dtype=float))
    if strengths.size == 0:
        return strengths
    ref = float(np.percentile(strengths, 95))
    if not ref > 0:
        ref = float(strengths.max())
    if not ref > 0:
        return np.ones_like(strengths)
    return np.clip(strengths / ref, 0.0, 1.0)


# ---------------------------------------------------------------------------
# Entry points
# ---------------------------------------------------------------------------


def find_notes(y, sr):
    """Find the melody notes in a signal.

    Parameters
    ----------
    y : numpy.ndarray
        Mono audio.
    sr : int
        Sample rate.

    Returns
    -------
    times : numpy.ndarray
        Note onset times in seconds, ascending.
    pitches : numpy.ndarray
        Pitch of each note in Hz.
    strengths : numpy.ndarray
        Onset strength of each note, normalised to 0..1.
    source : str
        Which melody tracker was used.
    """
    librosa = load_librosa()
    duration = len(y) / float(sr)
    f0_times, f0, confidence, source = track_melody(y, sr)
    flux_data = spectral_flux(y, sr)

    def measure(times, strengths):
        """Pitch each onset, correct subharmonics, drop unvoiced onsets."""
        pitches = pitch_at_onsets(times, f0_times, f0, confidence, duration)
        voiced = np.isfinite(pitches) & (pitches > 0)
        times, strengths, pitches = times[voiced], strengths[voiced], pitches[voiced]
        pitches = np.array([correct_subharmonic(t, p, *flux_data) for t, p in zip(times, pitches)])
        return times, strengths, pitches.reshape(-1)

    env = onset_envelope(y, sr)
    frames = detect_onsets(env, sr)
    times = librosa.frames_to_time(frames, sr=sr, hop_length=HOP)
    strengths = env[frames] if frames.size else np.zeros(0)

    loud = rms_gate(times, y, sr)
    times, strengths = merge_close_onsets(times[loud], strengths[loud])
    times, strengths, pitches = measure(times, strengths)

    if times.size:
        new_note = rearticulation_mask(times, pitches, f0_times, f0, confidence, flux_data)
        times, strengths, pitches = times[new_note], strengths[new_note], pitches[new_note]
        distinct = merge_same_pitch(times, strengths, pitches)
        # Removing notes lets the pitch windows of their neighbours grow: re-measure.
        times, strengths, pitches = measure(times[distinct], strengths[distinct])

    times = np.maximum(0.0, times - ONSET_LATENCY)
    return times, pitches, normalise_strengths(strengths), source


def analyze(path):
    """Run the full melody analysis on an audio file.

    Parameters
    ----------
    path : str
        Audio file path.

    Returns
    -------
    dict
        Analysis JSON (schema version 2): ``version``, ``source``,
        ``duration``, ``tempo``, ``beats`` and ``notes`` (``time``, ``pitch``,
        ``midi`` and ``strength`` each). Contains no NaN or infinities.

    Raises
    ------
    AnalysisError
        If the audio cannot be loaded.
    """
    y, sr = load_audio(path)
    times, pitches, strengths, source = find_notes(y, sr)
    tempo, beats = estimate_beats(y, sr)

    notes = []
    for t, hz, s in zip(times, pitches, strengths):
        note = {
            "time": finite_or_none(t, 3),
            "pitch": finite_or_none(hz, 2),
            "midi": finite_or_none(hz_to_midi(hz), 2),
            "strength": finite_or_none(s, 3),
        }
        if None not in note.values() and note["pitch"] > 0:
            notes.append(note)
    notes.sort(key=lambda n: n["time"])

    return {
        "version": SCHEMA_VERSION,
        "source": source,
        "duration": finite_or_none(len(y) / float(sr), 3),
        "tempo": finite_or_none(tempo, 2),
        "beats": [b for b in (finite_or_none(b, 3) for b in beats) if b is not None],
        "notes": notes,
    }


def check():
    """Describe the analyzer's capabilities (``--check``).

    Returns
    -------
    dict
        ``{"librosa": <version string>, "melodia": <bool>}``.

    Raises
    ------
    AnalysisError
        If librosa cannot be imported.
    """
    librosa = load_librosa()
    return {"librosa": librosa.__version__, "melodia": melodia_available()}


class JsonArgumentParser(argparse.ArgumentParser):
    """Argument parser that raises :class:`AnalysisError` on usage errors.

    argparse normally prints to stderr and exits with status 2; raising lets
    :func:`main` keep its promise of always printing a JSON document.
    """

    def error(self, message):
        """Raise instead of exiting.

        Parameters
        ----------
        message : str
            argparse's description of the problem.

        Raises
        ------
        AnalysisError
            Always.
        """
        raise AnalysisError(f"{message} (usage: analyze.py <audio-file> [--pretty] | --check)")


def main(argv=None):
    """Command-line entry point.

    Parameters
    ----------
    argv : list of str, optional
        Arguments; defaults to ``sys.argv[1:]``.

    Returns
    -------
    int
        Exit status: 0 on success, 1 on failure.
    """
    argv = sys.argv[1:] if argv is None else list(argv)
    parser = JsonArgumentParser(description="Extract melody notes as MelodyHero Analysis JSON.")
    parser.add_argument("audio", nargs="?", help="audio file to analyse")
    parser.add_argument("--pretty", action="store_true", help="indent the JSON output")
    parser.add_argument("--check", action="store_true", help="report librosa / Melodia availability")

    status = 0
    warnings.simplefilter("ignore")  # stdout must hold nothing but the JSON
    try:
        with stdout_to_stderr():
            args = parser.parse_args(argv)
            if args.check:
                result = check()
            elif args.audio:
                result = analyze(args.audio)
            else:
                raise AnalysisError("no audio file given (usage: analyze.py <audio-file> [--pretty] | --check)")
    except AnalysisError as exc:
        result, status = {"error": str(exc)}, 1
    except Exception as exc:  # never let a traceback replace the JSON contract
        result, status = {"error": f"analysis failed: {type(exc).__name__}: {exc}"}, 1

    text = json.dumps(result, indent=2 if "--pretty" in argv else None, allow_nan=False)
    sys.stdout.write(text + "\n")
    sys.stdout.flush()
    return status


if __name__ == "__main__":
    sys.exit(main())
