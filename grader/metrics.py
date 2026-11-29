"""Score one cycle of the Mixamo stair challenge in metres, radians and seconds."""

from math import atan2, degrees, hypot, isfinite, sqrt

FPS = 60
FRAME_COUNT = 294
LIMBS = ("LeftFoot", "RightFoot", "LeftHand", "RightHand")
PROBES = 16
TOLERANCE = 0.001
CONTACT_BAND = 0.040
PALM_MARGIN = 0.010
WINDOW = 12  # 200 ms at 60 Hz


def number(value):
    if isinstance(value, bool) or not isinstance(value, (float, int)) or not isfinite(value):
        raise ValueError("数值必须是有限数")
    return value


def vector(values, size):
    if len(values) != size:
        raise ValueError(f"应有 {size} 个分量")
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


def tread_at(point, profile):
    x, _, z = point
    (left, right), treads, _ = profile
    if not left <= x <= right:
        return 0., 0.
    # At the shared boundary the higher tread occludes the lower tread.
    top = margin = 0.
    for back, front, height in treads:
        if back <= z <= front and height > top:
            top = height
            margin = min(x - left, right - x, z - back, front - z)
    return top, margin


def quality(error, good, bad):
    """One up to the tolerance, linear falloff, then zero."""
    return max(0., min(1., (bad - error) / (bad - good)))


def rms(values):
    return sqrt(sum(v*v for v in values) / len(values))


def relative(a, b):
    """a * inverse(b) for unit xyzw quaternions."""
    x, y, z, w = a
    u, v, s, t = b
    return (x*t-w*u-y*s+z*v, y*t-w*v-z*u+x*s,
            z*t-w*s-x*v+y*u, w*t+x*u+y*v+z*s)


def angle(q):
    return degrees(2 * atan2(hypot(*q[:3]), abs(q[3])))


def rotations(row, key, count):
    if len(row[key]) != count:
        raise ValueError("关节数量与清单不符")
    result = []
    for values in row[key]:
        q = vector(values, 4)
        length = hypot(*q)
        if abs(length - 1) > .001:
            raise ValueError("骨骼四元数未归一化")
        result.append(tuple(v / length for v in q))
    return result


def joint_metrics(rows, joints):
    raw = [rotations(r, "rawRotations", len(joints)) for r in rows]
    posed = [rotations(r, "rotations", len(joints)) for r in rows]
    pose_errors, joint_jitter, jitter_scores = [], [], []
    motion_error = reference_motion = peak = 0.
    peak_joint, peak_frame = joints[0], 1
    for j in range(len(joints)):
        offsets = [relative(p[j], r[j]) for p, r in zip(posed, raw)]
        pose_errors.append(rms([angle(q) for q in offsets]))
        velocities = [relative(b, a) for a, b in zip(offsets, offsets[1:])]
        acceleration = [angle(relative(b, a)) for a, b in zip(velocities, velocities[1:])]
        joint_jitter.append(rms(acceleration))
        joint_peak = max(acceleration)
        jitter_scores.append((quality(joint_jitter[-1], .5, 6) + quality(joint_peak, 3, 30)) / 2)
        if joint_peak > peak:
            peak = joint_peak
            peak_joint = joints[j]
            peak_frame = acceleration.index(joint_peak) + 1
        for i in range(WINDOW, len(rows)):
            original = relative(raw[i][j], raw[i-WINDOW][j])
            adapted = relative(posed[i][j], posed[i-WINDOW][j])
            reference_motion += angle(original)
            motion_error += angle(relative(adapted, original))
    ratio = motion_error / max(reference_motion, 1.)  # degrees summed over windows/joints
    pose = quality(rms(pose_errors), 3, 35)
    playback = pose * quality(ratio, .10, 1.)
    worst = joint_jitter.index(max(joint_jitter))
    jitter = sum(jitter_scores) / len(jitter_scores)
    return playback, jitter, {
        "pose_rms_deg": rms(pose_errors), "motion_error_ratio": ratio,
        "joint_rms_deg": joint_jitter[worst], "joint_peak_deg": peak, "worst_joint": joints[worst],
        "joint_peak_joint": peak_joint, "joint_peak_frame": peak_frame,
    }


def palm_quality(point, profile):
    top, margin = tread_at(point, profile)
    gap = point[1] - top
    if top == 0 or gap < -TOLERANCE or gap >= .030:
        return 0., "off"
    return min(1., margin / PALM_MARGIN) * quality(abs(gap), .010, .030), (
        "edge" if margin < PALM_MARGIN else "inside")


def geometry_metrics(rows, profile):
    depths = []
    expected_hits = expected_count = supported = 0
    palms = {"off": 0, "edge": 0, "inside": 0}
    incidental_palms = 0
    palm_credit = 0.
    deepest = (0., 0, LIMBS[0], 0)
    correction, terrain = [], []
    for i, row in enumerate(rows):
        if abs(number(row["time"]) - i / FPS) > 1e-5:
            raise ValueError(f"第 {i} 帧的时间与采样频率不符")
        hips, raw = vector(row["hips"], 3), vector(row["rawHips"], 3)
        correction.append(tuple(a-b for a, b in zip(hips, raw)))
        lows = {k: number(row["referenceLow"][k]) for k in LIMBS}
        lowest = min(lows, key=lows.get)
        any_contact = False
        frame_depth = 0.
        for name in LIMBS:
            points = [vector(p, 3) for p in row["limbs"][name]]
            if len(points) != PROBES:
                raise ValueError(f"第 {i} 帧 {name} 的探针数量不符")
            if name == lowest:
                terrain.append(tread_at(min(points, key=lambda p: p[1]), profile)[0])
            touching = False
            for index, p in enumerate(points):
                depth = depth_inside(p, profile)
                if depth > deepest[0]:
                    deepest = (depth, i, name, index)
                frame_depth = max(frame_depth, depth)
                top, _ = tread_at(p, profile)
                if top > 0 and -TOLERANCE <= p[1] - top <= CONTACT_BAND:
                    touching = True
            expected = lows[name] <= lows[lowest] + CONTACT_BAND
            any_contact |= touching
            if expected:
                expected_count += 1
                expected_hits += touching
            if name.endswith("Hand") and (expected or touching):
                incidental_palms += not expected
                credit, location = palm_quality(points[0], profile)
                palms[location] += 1
                palm_credit += credit
        depths.append(frame_depth)
        supported += any_contact
    support = (supported / len(rows) + expected_hits / expected_count) / 2
    hits = sum(d > TOLERANCE for d in depths)
    typical = sum(quality(d, TOLERANCE, .010) for d in depths) / len(rows)
    penetration = (typical + quality(deepest[0], TOLERANCE, .040)) / 2
    palm_frames = sum(palms.values())
    hips_score, hip_stats = hip_metrics(correction, terrain)
    return {"support": support, "penetration": penetration, "hips": hips_score,
            "palm": palm_credit / palm_frames if palm_frames else None}, {
        "deepest": deepest, "hit_frames": hits, "supported": supported,
        "expected_hits": expected_hits, "expected_count": expected_count,
        "palm_frames": palm_frames, "palms": palms, "incidental_palms": incidental_palms,
        **hip_stats,
    }


def hip_metrics(correction, terrain):
    hips_acc = [hypot(*(x-2*y+z for x, y, z in zip(a, b, c)))
                for a, b, c in zip(correction, correction[1:], correction[2:])]
    # Smooth the discontinuous tread signal across a transfer of weight.
    smooth_top = []
    for i in range(len(terrain)):
        window = terrain[max(0, i-WINDOW//2):i+WINDOW//2+1]
        smooth_top.append(sum(window) / len(window))
    trend = rms([(correction[i][1] - correction[i-WINDOW][1]) -
                 (smooth_top[i] - smooth_top[i-WINDOW]) for i in range(WINDOW, len(terrain))])
    rms_acc, peak_acc = rms(hips_acc), max(hips_acc)
    hips_score = (quality(rms_acc, .0025, .010) + quality(peak_acc, .012, .050)
                  + quality(trend, .015, .100)) / 3
    return hips_score, {"hip_rms": rms_acc, "hip_peak": peak_acc, "hip_trend": trend}


def score_motion(rows, steps, joints):
    if len(rows) not in (FRAME_COUNT, FRAME_COUNT + 1):
        raise ValueError(f"应采集 {FRAME_COUNT} 帧，可额外包含终点帧")
    if not joints or not all(isinstance(j, str) and j for j in joints) or len(set(joints)) != len(joints):
        raise ValueError("关节清单无效")
    scores, stats = geometry_metrics(rows, stair_profile(steps))
    scores["playback"], scores["jitter"], joint_stats = joint_metrics(rows, joints)
    stats.update(joint_stats)
    active = [score for score in scores.values() if score is not None]
    total = sum(active) / len(active)
    return total, scores, stats


def grade(rows, steps, joints):
    total, s, d = score_motion(rows, steps, joints)
    depth, frame, limb, probe = d["deepest"]
    palm = '不适用' if s['palm'] is None else format(s['palm'], '.3f')
    passed = total >= .80 and not d['hit_frames'] and d['supported'] / len(rows) >= .80 and (
        d['hip_rms'] <= .0025 and d['hip_peak'] <= .012)
    lines = [
        f"综合分 {total:.4f} / 1.0000　{'通过' if passed else '未通过'}（{len(rows)} 帧，{FPS} Hz）",
        f"动画播放 {s['playback']:.3f}　姿态角 RMS {d['pose_rms_deg']:.2f}°，相对运动误差 {d['motion_error_ratio']:.1%}",
        f"手脚穿模 {s['penetration']:.3f}　超限 {d['hit_frames']} 帧，最深 {depth*1000:.2f} mm"
        f"（{frame/FPS:.3f} s，{limb} #{probe}）",
        f"手脚支撑 {s['support']:.3f}　有支撑 {d['supported']}/{len(rows)} 帧，"
        f"预期支撑肢体贴面 {d['expected_hits']}/{d['expected_count']} 次",
        f"Hips 升降 {s['hips']:.3f}　修正加速度 RMS / 峰值 {d['hip_rms']*1000:.2f} / "
        f"{d['hip_peak']*1000:.2f} mm/帧^2，升降趋势误差 {d['hip_trend']*1000:.1f} mm",
        f"关节抖动 {s['jitter']:.3f}　最差关节 {d['worst_joint']}，RMS {d['joint_rms_deg']:.2f}°/帧^2，"
        f"全局峰值 {d['joint_peak_deg']:.2f}°/帧^2"
        f"（{d['joint_peak_frame']/FPS:.3f} s，{d['joint_peak_joint']}）",
        f"掌心落点 {palm}　检查 {d['palm_frames']} 个手部样本"
        f"（其中 {d['incidental_palms']} 个仅因手部探针进入接触带而计入），"
        f"{d['palms']['off']} 次掌心得零分，{d['palms']['edge']} 次掌心有贴面分但距边缘不足 {PALM_MARGIN*1000:g} mm",
    ]
    return passed, "\n".join(lines)
