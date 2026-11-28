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
        raise ValueError("数值必须是有限数")
    return value


def vec3(values):
    if not isinstance(values, (list, tuple)) or len(values) != 3:
        raise ValueError("坐标必须包含 x、y、z 三个分量")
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
            raise ValueError("台阶尺寸无效")
        if index == 0:
            bounds = left, right
            risers.append((back, 0.0, height))
        else:
            prev_front, prev_height = treads[-1][1:]
            if (left, right) != bounds or abs(back - prev_front) > 1e-7:
                raise ValueError("台阶必须连续且等宽")
            back = prev_front
            risers.append((back, min(height, prev_height), max(height, prev_height)))
        treads.append((back, front, height))
    if not treads:
        raise ValueError("缺少台阶数据")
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
        return False, f"【未通过】评测采样数据无效：{error}"


def _grade(rows, steps):
    if len(rows) not in (FRAME_COUNT, FRAME_COUNT + 1):
        raise ValueError(f"应以 {FPS} Hz 采样 {FRAME_COUNT} 帧，可额外包含终点帧")
    profile = stair_profile(steps)
    corrections = []
    worst_depth = 0.0
    worst_frame = worst_probe = 0
    bad_frames = bad_points = contact_frames = 0
    for i, row in enumerate(rows):
        if abs(number(row["time"]) - i / FPS) > 1e-5:
            raise ValueError(f"采样帧 {i} 的时间与固定采样时刻不符")
        hips, raw = vec3(row["hips"]), vec3(row["rawHips"])
        corrections.append(tuple(a - b for a, b in zip(hips, raw)))
        feet = row["feet"]
        if i == 0:
            probe_count = len(feet)
        if len(feet) != probe_count or probe_count < 2:
            raise ValueError(f"采样帧 {i} 的足部检测点数量无效")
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
        return "【通过】" if ok else "【未通过】"

    lines = [
        f"以 {FPS} Hz 采样，共 {len(rows)} 帧，每帧有 {probe_count} 个足部检测点。",
        f"{status(not bad_frames)}足部穿入台阶：{bad_frames} 帧超出 {FOOT_TOLERANCE*1000:g} 毫米的容差，"
        f"累计 {bad_points} 个采样点超限。最大穿入深度为 {worst_depth * 1000:.3f} 毫米"
        f"（{worst_frame / FPS:.3f} 秒，检测点编号 {worst_probe}）。",
        f"{status(smooth)}髋部修正抖动（毫米/帧的平方）：均方根为 {rms*1000:.3f}（上限 {JITTER_RMS_LIMIT*1000:g}），"
        f"峰值为 {peak*1000:.3f}（上限 {JITTER_PEAK_LIMIT*1000:g}，出现在 {peak_time:.3f} 秒）。",
        f"{status(grounded)}支撑脚接触台阶：{len(rows)} 帧中有 {contact_frames} 帧的支撑脚位于台阶上，"
        f"且与踏面的高度差在 ±{CONTACT_BAND*1000:g} 毫米以内，占 {contact_ratio:.1%}，要求至少 {MIN_CONTACT_RATIO:.0%}。",
    ]
    return not bad_frames and smooth and grounded, "\n".join(lines)
