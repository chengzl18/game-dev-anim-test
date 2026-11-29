#!/usr/bin/env python3
"""Grade the stair adapter submitted in /workspace using the original motion metrics."""
import hashlib
import json
import os
from pathlib import Path
import platform
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

from zipfile import ZipFile
from math import atan2, degrees, hypot, isfinite, sqrt

FPS = 60
FRAME_COUNT = 294
LIMBS = ("LeftFoot", "RightFoot", "LeftHand", "RightHand")
PROBES = 16
TOLERANCE = 0.001
CONTACT_BAND = 0.040
PALM_MARGIN = 0.020
WINDOW = 12  # 200 ms at 60 Hz
WEIGHTS = {"playback": .20, "penetration": .20, "support": .20,
           "hips": .15, "jitter": .15, "palm": .10}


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
    pose_errors, joint_jitter = [], []
    motion_error = reference_motion = peak = 0.
    for j in range(len(joints)):
        offsets = [relative(p[j], r[j]) for p, r in zip(posed, raw)]
        pose_errors.append(rms([angle(q) for q in offsets]))
        velocities = [relative(b, a) for a, b in zip(offsets, offsets[1:])]
        acceleration = [angle(relative(b, a)) for a, b in zip(velocities, velocities[1:])]
        joint_jitter.append(rms(acceleration))
        peak = max(peak, max(acceleration))
        for i in range(WINDOW, len(rows)):
            original = relative(raw[i][j], raw[i-WINDOW][j])
            adapted = relative(posed[i][j], posed[i-WINDOW][j])
            reference_motion += angle(original)
            motion_error += angle(relative(adapted, original))
    ratio = motion_error / max(reference_motion, 1.)  # degrees summed over windows/joints
    pose = quality(rms(pose_errors), 3, 35)
    playback = pose * quality(ratio, .10, 1.)
    worst = joint_jitter.index(max(joint_jitter))
    jitter = (quality(joint_jitter[worst], .5, 6) + quality(peak, 3, 30)) / 2
    return playback, jitter, {
        "pose_rms_deg": rms(pose_errors), "motion_error_ratio": ratio,
        "joint_rms_deg": joint_jitter[worst], "joint_peak_deg": peak, "worst_joint": joints[worst],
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
        "palm_frames": palm_frames, "palms": palms, **hip_stats,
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
    active = [k for k in WEIGHTS if scores[k] is not None]
    total = sum(scores[k]*WEIGHTS[k] for k in active) / sum(WEIGHTS[k] for k in active)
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
        f"全局峰值 {d['joint_peak_deg']:.2f}°/帧^2",
        f"掌心落点 {palm}　{d['palm_frames']} 个支撑手样本中，{d['palms']['off']} 次未贴面，"
        f"{d['palms']['edge']} 次贴面但距边缘不足 20 mm",
    ]
    return {"resolved": passed, "score": total, "reason": "\n".join(lines)}


EVALUATE_HTML = r"""<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<title>楼梯动画 · 固定步长评测</title>
<script type="importmap">
{"imports":{"three":"./vendor/three/build/three.module.min.js","three/addons/":"./vendor/three/examples/jsm/"}}
</script>
<p id="status">正在采集动画轨迹…</p>
<script type="module">
import { Quaternion, Vector3 } from 'three';
import { createStage } from './stage.js';

const fps = 60;
const sampleCount = 16;

function chooseSamples(meshes, side, part) {
  const candidates = [];
  const bonePattern = new RegExp(side + (part === 'Hand' ? 'Hand' : '(Foot|Toe)'), 'i');
  for (const mesh of meshes) {
    const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
    const mask = mesh.skeleton.bones.map(b => bonePattern.test(b.name));
    for (let i = 0; i < position.count; i++) {
      let weight = 0;
      for (let k = 0; k < 4; k++) {
        if (mask[skinIndex.getComponent(i, k)]) weight += skinWeight.getComponent(i, k);
      }
      if (weight >= 0.5) {
        const bind = new Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.bindMatrix);
        candidates.push({mesh, index: i, bind, nearestSquared: Infinity});
      }
    }
  }
  if (!candidates.length) throw new Error('缺少蒙皮采样点 ' + side + part);

  // Include a palmar surface vertex in addition to the finger/hand coverage.
  // Locate the centre in hand-local bind coordinates. The thumb base is on
  // the palmar side of the wrist/knuckle plane on both hands of this asset.
  let next = candidates.reduce((a, b) => a.bind.y <= b.bind.y ? a : b);
  if (part === 'Hand') {
    const handName = new RegExp(side + 'Hand$', 'i');
    const skeleton = candidates[0].mesh.skeleton;
    const hand = skeleton.bones.find(b => handName.test(b.name));
    const base = finger => hand.children.find(b => b.name.endsWith(finger + '1')).position;
    const across = base('Pinky').clone().sub(base('Index'));
    const knuckles = new Vector3();
    for (const finger of ['Index', 'Middle', 'Ring', 'Pinky']) knuckles.add(base(finger));
    knuckles.multiplyScalar(0.25);
    const normal = across.clone().cross(knuckles).normalize();
    if (normal.dot(base('Thumb')) < 0) normal.negate();
    const target = knuckles.multiplyScalar(0.55).addScaledVector(normal, across.length() * 0.35);
    let nearest = Infinity;
    const local = new Vector3();
    for (const mesh of meshes) {
      const index = mesh.skeleton.bones.findIndex(b => handName.test(b.name));
      if (index < 0) continue;
      for (const v of candidates) {
        if (v.mesh !== mesh) continue;
        const d = local.copy(v.bind).applyMatrix4(mesh.skeleton.boneInverses[index]).distanceToSquared(target);
        if (d < nearest) {
          nearest = d;
          next = v;
        }
      }
    }
  }
  const probes = [];
  while (probes.length < sampleCount) {
    probes.push(next);
    const from = next.bind;
    let farthest = -1;
    for (const vertex of candidates) {
      vertex.nearestSquared = Math.min(vertex.nearestSquared, from.distanceToSquared(vertex.bind));
      if (vertex.nearestSquared > farthest) {
        farthest = vertex.nearestSquared;
        next = vertex;
      }
    }
    if (farthest <= 0 && probes.length < sampleCount) throw new Error('有效采样点不足 ' + side + part);
  }
  return probes;
}

async function evaluate() {
  const stage = await createStage();
  const meshes = [], bones = [];
  stage.dancer.traverse(object => {
    if (object.isSkinnedMesh) meshes.push(object);
    // Exclude fingers and end sites so they cannot swamp the primary joints.
    if (object.isBone && /(Hips|Spine\d*|Neck|Head|Shoulder|Arm|Hand|Leg|Foot|ToeBase)$/i.test(object.name))
      bones.push(object);
  });
  const limbs = {};
  for (const part of ['Foot', 'Hand']) {
    for (const side of ['Left', 'Right']) limbs[side + part] = chooseSamples(meshes, side, part);
  }
  const vertex = new Vector3(), rotation = new Quaternion();
  const surface = ({mesh, index}) => mesh.getVertexPosition(index, vertex).applyMatrix4(mesh.matrixWorld);
  const rotations = () => bones.map(bone => (bone === stage.hips
    ? bone.getWorldQuaternion(rotation) : bone.quaternion).toArray());
  const rows = [];
  for (let i = 0; i < 294; i++) {
    const time = i / fps;
    const row = {time, referenceLow: {}, limbs: {}};
    row.rawHips = stage.pose(time, i === 0 ? 0 : 1 / fps, () => {
      row.rawRotations = rotations();
      for (const [name, probes] of Object.entries(limbs)) {
        row.referenceLow[name] = Math.min(...probes.map(probe => surface(probe).y));
      }
    }).toArray();
    row.hips = stage.hips.getWorldPosition(vertex).toArray();
    row.rotations = rotations();
    for (const [name, probes] of Object.entries(limbs)) {
      row.limbs[name] = probes.map(probe => surface(probe).toArray());
    }
    rows.push(row);
  }
  return {rows, steps: stage.steps, joints: bones.map(b => b.name)};
}

  try {
    const result = await evaluate();
    const response = await fetch('./result', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(result)});
    if (!response.ok) throw new Error('评测服务返回 HTTP ' + response.status);
    document.querySelector('#status').textContent = '采集完成';
  } catch (error) {
    const message = error.stack || String(error);
    document.querySelector('#status').textContent = message;
    await fetch('./result', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({error: message})});
  }
</script>
</html>
"""


def bundled_browser(workspace):
    """Locate and verify the unpacked Chrome for Testing Headless Shell 158.0.8127.88."""
    machine = platform.machine().lower()
    if machine not in ("amd64", "x86_64") or sys.platform not in ("linux", "win32"):
        raise RuntimeError(f"内置浏览器支持 Windows x64 和 Linux x86_64，当前为 {sys.platform}/{machine}")
    windows = sys.platform == "win32"
    bundle = "chrome-headless-shell-win64" if windows else "chrome-headless-shell-linux64"
    directory = workspace / "challenge" / bundle
    if not directory.is_dir():
        directory = workspace / bundle  # challenge itself may be mounted as /workspace.
    if not directory.is_dir():
        raise FileNotFoundError(f"提交工作区缺少已解压的 {bundle} 目录")
    expected = ("a2aa88f8b4798f95aa6117b09f0f407aae13ac3803a7797ce16811663ee2e447" if windows else
                "cff5a25c6d1fb013807f098b602c0f66ce97d6bb05cda4c338c34a6ac4eb668d")
    digest = hashlib.sha256()
    for name in sorted(p.relative_to(directory).as_posix() for p in directory.rglob("*") if p.is_file()):
        file_digest = hashlib.sha256()
        with (directory / name).open("rb") as source:
            for block in iter(lambda: source.read(1024 * 1024), b""):
                file_digest.update(block)
        digest.update(name.encode() + b"\0" + file_digest.digest())
    if digest.hexdigest() != expected:
        raise ValueError(f"浏览器文件与固定版本不符：{directory}")
    executable = directory / ("chrome-headless-shell.exe" if windows else "chrome-headless-shell")
    if not windows and not os.access(executable, os.X_OK):
        executable.chmod(executable.stat().st_mode | 0o111)
    return executable


def make_handler(results, site):
    class Handler(SimpleHTTPRequestHandler):
        extensions_map = {**SimpleHTTPRequestHandler.extensions_map,
                          ".js": "text/javascript", ".glb": "model/gltf-binary"}

        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(site), **kwargs)

        def log_message(self, format, *args):
            pass

        def handle(self):
            try:
                super().handle()
            except (BrokenPipeError, ConnectionResetError):
                # Chromium may close speculative connections during shutdown.
                pass

        def do_POST(self):
            if self.path != "/challenge/result":
                self.send_error(404)
                return
            try:
                length = int(self.headers.get("Content-Length", 0))
                if not 0 < length <= 32 * 1024 * 1024:
                    raise ValueError("结果数据大小无效")
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict):
                    raise ValueError("评测程序应返回 JSON 对象")
            except (ValueError, OSError) as exc:
                payload = {"error": f"评测程序返回的数据无效：{exc}"}
            self.send_response(204)
            self.end_headers()
            results.put(payload)

    return Handler


@contextmanager
def browser_directory():
    # Chromium helpers may release Windows file handles shortly after exit.
    path = Path(tempfile.mkdtemp(prefix="stairs-grade-"))
    try:
        yield path
    finally:
        for attempt in range(20):
            try:
                shutil.rmtree(path)
                break
            except FileNotFoundError:
                break
            except OSError:
                if attempt == 19:
                    print(f"警告：浏览器仍在使用临时配置目录 {path}", file=sys.stderr)
                else:
                    time.sleep(0.15)


def collect_from_site(browser, timeout, site):
    results = queue.Queue()
    with ThreadingHTTPServer(("127.0.0.1", 0), make_handler(results, site)) as server:
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with browser_directory() as temp:
                log_path = Path(temp) / "browser.log"
                args = [browser, "--no-first-run", "--disable-gpu", "--disable-dev-shm-usage",
                        "--disable-extensions", "--disable-background-networking",
                        "--disable-background-timer-throttling",
                        "--disable-renderer-backgrounding",
                        f"--user-data-dir={Path(temp) / 'profile'}",
                        f"http://127.0.0.1:{port}/challenge/evaluate.html"]
                if sys.platform.startswith("linux") and os.geteuid() == 0:
                    args.insert(1, "--no-sandbox")  # Running as root in the evaluation container.
                with log_path.open("wb") as log:
                    proc = subprocess.Popen(args, stdout=log, stderr=log,
                                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                    try:
                        deadline = time.monotonic() + timeout
                        while time.monotonic() < deadline:
                            try:
                                return results.get(timeout=0.25)
                            except queue.Empty:
                                if proc.poll() is not None:
                                    tail = log_path.read_bytes()[-1500:].decode("utf-8", "replace")
                                    raise RuntimeError(f"浏览器已退出（退出码 {proc.returncode}）。{tail}")
                        raise RuntimeError(f"评测超时（{timeout} 秒），请检查场景加载或动画循环是否卡住。")
                    finally:
                        if proc.poll() is None:
                            if os.name == "nt":
                                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                               creationflags=subprocess.CREATE_NO_WINDOW)
                            else:
                                proc.terminate()
                            try:
                                proc.wait(timeout=5)
                            except subprocess.TimeoutExpired:
                                proc.kill()
                                proc.wait()
        finally:
            server.shutdown()
            thread.join()


def check(workspace):
    candidates = (workspace / "challenge" / "solution.js", workspace / "solution.js")
    solution = next((path for path in candidates if path.is_file()), None)
    if solution is None:
        raise FileNotFoundError(f"找不到提交文件：{candidates[0]} 或 {candidates[1]}")

    archive_name = "stair-animation-challenge.zip"
    archive = Path(__file__).resolve().with_name(archive_name)
    if not archive.is_file():
        archive = Path("/test_files") / archive_name
    with tempfile.TemporaryDirectory(prefix="stairs-site-") as directory:
        site = Path(directory)
        with ZipFile(archive) as assets:
            assets.extractall(site)
        challenge = site / "challenge"
        shutil.copyfile(solution, challenge / "solution.js")
        (challenge / "evaluate.html").write_text(EVALUATE_HTML, encoding="utf-8")
        payload = collect_from_site(bundled_browser(workspace), 120, site)
    if "error" in payload:
        raise RuntimeError(str(payload["error"]))
    return grade(payload["rows"], payload["steps"], payload["joints"])


def main(workspace, output):
    try:
        result = check(workspace)
    except Exception as exc:
        result = {"resolved": False, "score": 0.0, "reason": f"评测出错：{exc}"}
    temp = output.with_suffix(".tmp")
    temp.write_text(json.dumps(result, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    temp.replace(output)


if __name__ == "__main__":
    main(Path("/workspace"), Path(__file__).resolve().with_name("code_result.json"))
