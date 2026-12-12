#!/usr/bin/env python3
"""Score an Analysis JSON against a ground-truth melody.

Used to tune ``analyze.py`` on songs whose melody is known exactly, such as the
synthesised demo song (``scripts/compose_lantern_run.py`` writes
``public/samples/lantern-run.truth.json``).

Usage::

    python3 analysis/evaluate.py <truth.json> <analysis.json | audio-file> [--tolerance 0.05]

If the second argument is not a ``.json`` file it is analysed first. Prints
onset precision / recall / F1 and the share of matched notes whose pitch is
within half a semitone of the truth.
"""

import argparse
import json
import os
import sys


def match_onsets(truth_times, est_times, tolerance=0.05):
    """Pair estimated onsets with true onsets one-to-one.

    Candidate pairs within ``tolerance`` seconds are taken greedily, closest
    first, so each true and each estimated onset is used at most once.

    Parameters
    ----------
    truth_times : list of float
        Ground-truth onset times (seconds).
    est_times : list of float
        Estimated onset times (seconds).
    tolerance : float
        Maximum allowed time difference (seconds).

    Returns
    -------
    list of tuple
        ``(truth_index, estimate_index)`` pairs.
    """
    pairs = []
    for i, t in enumerate(truth_times):
        for j, e in enumerate(est_times):
            if abs(e - t) <= tolerance:
                pairs.append((abs(e - t), i, j))
    pairs.sort()
    used_t, used_e, matches = set(), set(), []
    for _, i, j in pairs:
        if i not in used_t and j not in used_e:
            used_t.add(i)
            used_e.add(j)
            matches.append((i, j))
    return sorted(matches)


def score(truth, notes, tolerance=0.05, pitch_tolerance=0.5):
    """Compute onset and pitch accuracy of estimated notes.

    Parameters
    ----------
    truth : list of dict
        Ground truth, each with ``time`` and ``midi``.
    notes : list of dict
        Estimated notes, each with ``time`` and ``midi``.
    tolerance : float
        Onset tolerance in seconds.
    pitch_tolerance : float
        Pitch tolerance in semitones.

    Returns
    -------
    dict
        ``precision``, ``recall``, ``f1``, ``pitch_accuracy`` (share of matched
        notes within ``pitch_tolerance``), ``matched``, ``n_truth``, ``n_est``,
        ``mean_abs_offset_ms`` and the lists ``missed`` / ``spurious`` /
        ``wrong_pitch`` for inspection.
    """
    t_times = [n["time"] for n in truth]
    e_times = [n["time"] for n in notes]
    matches = match_onsets(t_times, e_times, tolerance)
    n_match = len(matches)
    precision = n_match / len(notes) if notes else 0.0
    recall = n_match / len(truth) if truth else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    good_pitch = [abs(notes[j]["midi"] - truth[i]["midi"]) <= pitch_tolerance for i, j in matches]
    matched_t = {i for i, _ in matches}
    matched_e = {j for _, j in matches}
    offsets = [abs(notes[j]["time"] - truth[i]["time"]) * 1000 for i, j in matches]
    return {
        "precision": precision,
        "recall": recall,
        "f1": f1,
        "pitch_accuracy": sum(good_pitch) / n_match if n_match else 0.0,
        "matched": n_match,
        "n_truth": len(truth),
        "n_est": len(notes),
        "mean_abs_offset_ms": sum(offsets) / len(offsets) if offsets else 0.0,
        "missed": [truth[i] for i in range(len(truth)) if i not in matched_t],
        "spurious": [notes[j] for j in range(len(notes)) if j not in matched_e],
        "wrong_pitch": [
            {"time": truth[i]["time"], "truth": truth[i]["midi"], "est": notes[j]["midi"]}
            for (i, j), ok in zip(matches, good_pitch)
            if not ok
        ],
    }


def main(argv=None):
    """Command-line entry point: print a score summary.

    Parameters
    ----------
    argv : list of str, optional
        Arguments (defaults to ``sys.argv[1:]``).

    Returns
    -------
    int
        Exit status.
    """
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("truth")
    parser.add_argument("estimate", help="Analysis JSON, or an audio file to analyse")
    parser.add_argument("--tolerance", type=float, default=0.05)
    parser.add_argument("--verbose", "-v", action="store_true", help="list misses and errors")
    args = parser.parse_args(argv)

    with open(args.truth) as f:
        truth = json.load(f)
    if args.estimate.endswith(".json"):
        with open(args.estimate) as f:
            analysis = json.load(f)
    else:
        sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
        from analyze import analyze

        analysis = analyze(args.estimate)
    result = score(truth, analysis["notes"], args.tolerance)
    print(
        f"onsets (+-{args.tolerance * 1000:.0f} ms): precision {result['precision']:.1%}  "
        f"recall {result['recall']:.1%}  F1 {result['f1']:.1%}  "
        f"({result['matched']} matched / {result['n_truth']} true / {result['n_est']} estimated, "
        f"mean |offset| {result['mean_abs_offset_ms']:.1f} ms)"
    )
    print(f"pitch within 0.5 st: {result['pitch_accuracy']:.1%} of matched notes")
    if args.verbose:
        for key in ("missed", "spurious", "wrong_pitch"):
            print(f"{key}:")
            for item in result[key]:
                print("   ", item)
    return 0


if __name__ == "__main__":
    sys.exit(main())
