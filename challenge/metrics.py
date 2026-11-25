"""Deterministic metrics for the 4.9-second Mixamo stair challenge (metres)."""

from math import hypot, isfinite, sqrt


FPS = 60
FRAME_COUNT = 294
FOOT_TOLERANCE = 0.001
JITTER_RMS_LIMIT = 0.0025
JITTER_PEAK_LIMIT = 0.012
CONTACT_BAND = 0.040
MIN_CONTACT_RATIO = 0.80


def number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not isfinite(value):
        raise ValueError("expected a finite number")
    return value


def vec3(values):
    if not isinstance(values, (list, tuple)) or len(values) != 3:
        raise ValueError("expected an xyz vector")
    return tuple(number(v) for v in values)


def stair_profile(steps):
    """Construct the exposed front/back faces, excluding internal box seams."""
    ordered = sorted(steps, key=lambda s: s["back"])
    treads = []
    risers = []
    for index, step in enumerate(ordered):
        left, right, back, front, height = (
            number(step[key]) for key in ("left", "right", "back", "front", "height")
        )
        if left >= right or back >= front or height <= 0:
            raise ValueError("invalid step dimensions")
        if index == 0:
            bounds = left, right
            risers.append((back, 0.0, height))
        else:
            prev_front, prev_height = treads[-1][1:]
            if (left, right) != bounds or abs(back - prev_front) > 1e-7:
                raise ValueError("expected a contiguous staircase of uniform width")
            back = prev_front
            risers.append((back, min(height, prev_height), max(height, prev_height)))
        treads.append((back, front, height))
    if not treads:
        raise ValueError("missing steps")
    risers.append((front, 0.0, height))
    return bounds, treads, risers


def depth_inside(point, profile):
    """Distance from an interior point to the exterior of the stair solid."""
    x, y, z = point
    (left, right), treads, risers = profile
    if y <= 0 or not left < x < right:
        return 0.0
    if not any(back <= z <= front and y <= h for back, front, h in treads):
        return 0.0
    depth = min(x - left, right - x, y)
    for back, front, h in treads:
        depth = min(depth, hypot(max(back - z, 0, z - front), y - h))
    for edge, bottom, top in risers:
        depth = min(depth, hypot(edge - z, max(bottom - y, 0, y - top)))
    return depth


def grade(rows, steps):
    try:
        return _grade(rows, steps)
    except (ValueError, KeyError, TypeError, OverflowError) as error:
        return False, f"FAIL invalid evaluation trace: {error}"


def _grade(rows, steps):
    if len(rows) not in (FRAME_COUNT, FRAME_COUNT + 1):
        raise ValueError(f"expected {FRAME_COUNT} samples at {FPS} Hz (optional last endpoint)")
    profile = stair_profile(steps)
    corrections = []
    worst_depth = 0.0
    worst_frame = worst_probe = 0
    bad_frames = bad_points = contact_frames = 0
    for i, row in enumerate(rows):
        if abs(number(row["time"]) - i / FPS) > 1e-5:
            raise ValueError(f"sample {i} did not use the fixed animation clock")
        hips, raw = vec3(row["hips"]), vec3(row["rawHips"])
        corrections.append(tuple(a - b for a, b in zip(hips, raw)))
        feet = row["feet"]
        if i == 0:
            probe_count = len(feet)
        if len(feet) != probe_count or probe_count < 2:
            raise ValueError(f"invalid foot-probe count at sample {i}")
        frame_hit = False
        for probe, foot in enumerate(feet):
            depth = depth_inside(vec3(foot), profile)
            if depth > FOOT_TOLERANCE:
                frame_hit = True
                bad_points += 1
            if depth > worst_depth:
                worst_depth, worst_frame, worst_probe = depth, i, probe
        bad_frames += frame_hit
        gap = number(row["supportGap"])
        contact_frames += row["supportOnStair"] is True and abs(gap) <= CONTACT_BAND

    # A linear correction produces zero second difference. The original clip's
    # authored hip accelerations cancel before this temporal derivative.
    jitter = [hypot(*(c - 2 * b + a for a, b, c in zip(prev, cur, nxt)))
              for prev, cur, nxt in zip(corrections, corrections[1:], corrections[2:])]
    rms = sqrt(sum(v * v for v in jitter) / len(jitter))
    peak = max(jitter)
    peak_time = (1 + jitter.index(peak)) / FPS
    smooth = rms <= JITTER_RMS_LIMIT and peak <= JITTER_PEAK_LIMIT
    contact_ratio = contact_frames / len(rows)
    grounded = contact_ratio >= MIN_CONTACT_RATIO

    def status(ok):
        return "PASS" if ok else "FAIL"

    lines = [
        f"Sampled {len(rows)} poses at {FPS} Hz; {probe_count} foot probes/pose.",
        f"{status(not bad_frames)} foot penetration: {bad_frames} offending frames, "
        f"{bad_points} offending samples; max {worst_depth * 1000:.3f} mm "
        f"(t={worst_frame / FPS:.3f}s probe={worst_probe}; tolerance {FOOT_TOLERANCE*1000:g} mm).",
        f"{status(smooth)} hips correction jitter: RMS {rms*1000:.3f}, peak {peak*1000:.3f} "
        f"mm/frame^2 (t={peak_time:.3f}s; limits {JITTER_RMS_LIMIT*1000:g}, "
        f"{JITTER_PEAK_LIMIT*1000:g}).",
        f"{status(grounded)} support guard: {contact_frames}/{len(rows)} poses "
        f"({contact_ratio:.1%}) within +/-{CONTACT_BAND*1000:g} mm, required {MIN_CONTACT_RATIO:.0%}.",
    ]
    return not bad_frames and smooth and grounded, "\n".join(lines)
