// 台阶适配：把原本在平地上完成的霹雳舞“投影”到 11 级楼梯上。
// 长度单位：米；Y 轴向上。
//
// 做法
// 1. 刚性摆位：绕 Y 轴旋转 90° 后平移到楼梯上。这个朝向下，双脚的横向间距
//    沿踏面展开（高度一致），而掌心轨迹只落在同一个踏面内（离边缘约 7 cm）。
// 2. 每个肢体用“下包络台阶高度场”求它需要的骨盆抬升量：包络场比真实踏面
//    略低且在竖板处平滑过渡，所以骨盆升降连续、不会抖动。
// 3. 取各肢体的最大值作为骨盆高度目标，再做临界阻尼时间平滑；
//    平滑若让骨盆偏高（悬空），用 FLOAT_MAX 夹住，保证承重肢体始终贴住踏面。
// 4. 对每只手脚做竖直方向的 2 骨 IK：凡是仍会穿入台阶的部分抬到踏面之上
//    （< 1 mm），并保持脚掌/手掌的世界朝向，使贴面稳定。
//    其余关节角完全不动，只有承重肢体在过渡处略微弯折。
import * as THREE from 'three';

const UP = new THREE.Vector3(0, 1, 0);

// 与 GLTFLoader 生成的骨骼命名一致（冒号会被去掉）。
const LIMB_DEFS = [
  { key: 'LFoot', upper: 'LeftUpLeg', lower: 'LeftLeg', end: 'LeftFoot', match: /^Left(Foot|ToeBase|Toe_End)$/ },
  { key: 'RFoot', upper: 'RightUpLeg', lower: 'RightLeg', end: 'RightFoot', match: /^Right(Foot|ToeBase|Toe_End)$/ },
  { key: 'LHand', upper: 'LeftArm', lower: 'LeftForeArm', end: 'LeftHand', match: /^LeftHand/ },
  { key: 'RHand', upper: 'RightArm', lower: 'RightForeArm', end: 'RightHand', match: /^RightHand/ },
];

const YAW = Math.PI / 2;       // 角色侧向面对楼梯
const SMOOTH_WIDTH = 0.28;     // 高度场竖板过渡的水平宽度（≈一级踏面）
const SMOOTH_TAU = 0.08;       // 骨盆竖直平滑的时间常数（秒）
const FLOAT_MAX = 0.006;       // 骨盆最多允许高出所需高度的量（避免悬空）
const CONTACT_EPS = 0.0003;    // 贴面留白（< 1 mm）

// 以下数值由本段动画测得（未摆位时的世界坐标）：
// 支撑手掌的掌心中心范围，以及全程接触点的中心。
const PALM_CENTER_X = 0.509;
const PALM_CENTER_Z = 0.812;
const CONTACT_CENTER_X = 0.504;
const CONTACT_CENTER_Z = 0.8615;

function smoothstep(t) {
  t = Math.min(1, Math.max(0, t));
  return t * t * (3 - 2 * t);
}

export function createAdapter({ dancer, hips, steps, duration }) {
  // ---------- 楼梯几何 ----------
  const treads = steps.map(s => ({ back: s.back, front: s.front, height: s.height, left: s.left, right: s.right }));
  const zMin = Math.min(...treads.map(t => t.back));
  const zMax = Math.max(...treads.map(t => t.front));
  const xLeft = Math.min(...treads.map(t => t.left));
  const xRight = Math.max(...treads.map(t => t.right));

  function treadHeight(z) {
    for (const t of treads) if (z >= t.back && z <= t.front) return t.height;
    return 0;
  }

  // 竖板列表：z 较小的一侧更高
  const edges = [];
  const sorted = [...treads].sort((a, b) => a.back - b.back);
  for (let i = 0; i < sorted.length - 1; i++) {
    edges.push({ z: sorted[i].front, rise: sorted[i].height - sorted[i + 1].height });
  }
  edges.push({ z: sorted[sorted.length - 1].front, rise: sorted[sorted.length - 1].height });

  // 下包络高度场：在竖板之后才开始抬升，始终 <= 真实踏面高度
  function smoothHeight(x, z) {
    if (x < xLeft || x > xRight || z < zMin || z > zMax) return 0;
    let h = 0;
    for (const e of edges) if (e.z > z - SMOOTH_WIDTH) h += e.rise * smoothstep((e.z - z) / SMOOTH_WIDTH);
    return h;
  }

  // ---------- 骨骼与接触标记 ----------
  const bones = {};
  const meshes = [];
  dancer.traverse(n => {
    if (n.isBone) bones[n.name.replace(/^mixamorig:?/i, '')] = n;
    if (n.isMesh) meshes.push(n);
  });
  const limbs = LIMB_DEFS.map(def => {
    const b = { ...def, upper: bones[def.upper], lower: bones[def.lower], end: bones[def.end] };
    if (!b.upper || !b.lower || !b.end) throw new Error('缺少骨骼：' + def.key);
    b.markers = []; // { bone, local: Float32Array }
    return b;
  });

  // 蒙皮是刚性的（每个顶点只属于一根骨骼），因此直接取远端骨骼支配的全部顶点，
  // 用骨骼局部坐标逐点变换即可精确得到手脚的接触包络。
  const inv = new THREE.Matrix4();
  const wp = new THREE.Vector3();
  const collected = new Map();
  for (const m of meshes) {
    if (!m.isSkinnedMesh || !m.skeleton) continue;
    const pos = m.geometry.attributes.position;
    const skinIndex = m.geometry.attributes.skinIndex;
    const skinWeight = m.geometry.attributes.skinWeight;
    const skelBones = m.skeleton.bones;
    m.updateWorldMatrix(true, false);
    for (let i = 0; i < pos.count; i++) {
      let best = -1, bi = 0;
      for (let c = 0; c < 4; c++) {
        const w = skinWeight.getComponent(i, c);
        if (w > best) { best = w; bi = c; }
      }
      if (best <= 0) continue;
      const bone = skelBones[skinIndex.getComponent(i, bi)];
      if (!bone) continue;
      const short = bone.name.replace(/^mixamorig:?/i, '');
      if (!limbs.some(b => b.match.test(short))) continue;
      wp.fromBufferAttribute(pos, i);
      m.applyBoneTransform(i, wp);
      wp.applyMatrix4(m.matrixWorld);
      inv.copy(bone.matrixWorld).invert();
      wp.applyMatrix4(inv);
      let arr = collected.get(bone);
      if (!arr) { arr = []; collected.set(bone, arr); }
      arr.push(wp.x, wp.y, wp.z);
    }
  }
  for (const b of limbs) {
    for (const [bone, arr] of collected) {
      if (b.match.test(bone.name.replace(/^mixamorig:?/i, ''))) {
        b.markers.push({ bone, local: new Float32Array(arr) });
      }
    }
  }

  // ---------- 根节点摆位 ----------
  const basePos = dancer.position.clone();
  const floorY = basePos.y;
  const yawQuat = new THREE.Quaternion().setFromAxisAngle(UP, YAW);
  const rotBase = basePos.clone().applyQuaternion(yawQuat);
  const stepCenter = treads.reduce((best, t) => {
    const c = (t.back + t.front) / 2;
    return Math.abs(c) < Math.abs(best) ? c : best;
  }, Infinity);

  // 世界坐标 = R_y(YAW) * p + (tx, 0, tz)
  const cosY = Math.cos(YAW), sinY = Math.sin(YAW);
  const tz = stepCenter - (-sinY * PALM_CENTER_X + cosY * PALM_CENTER_Z);
  const tx = -(cosY * CONTACT_CENTER_X + sinY * CONTACT_CENTER_Z);
  const baseX = rotBase.x + tx;
  const baseZ = rotBase.z + tz;

  // ---------- 每帧 ----------
  const filtState = { value: null, velocity: 0, lastTime: -1 };

  return function adapt({ time, dt }) {
    // 1) 摆位（水平固定，竖直待定）
    dancer.quaternion.copy(yawQuat);
    dancer.position.set(baseX, floorY, baseZ);
    dancer.updateMatrixWorld(true);

    // 2) 测量每个肢体：下包络需求 env、真实穿入量 r（骨盆抬升前）
    let target = -Infinity;
    for (const b of limbs) {
      measure(b);
      if (b._env > target) target = b._env;
    }
    if (!Number.isFinite(target)) target = 0;

    // 3) 时间平滑（首帧或跳转时直接吸附）
    let D = target;
    if (dt > 0 && dt < 0.25 && filtState.lastTime >= 0 && filtState.value !== null) {
      const k = 1 / SMOOTH_TAU;
      filtState.velocity += ((target - filtState.value) * k * k - 2 * k * filtState.velocity) * dt;
      filtState.value += filtState.velocity * dt;
      D = Math.min(filtState.value, target + FLOAT_MAX);
    }
    filtState.value = D;
    filtState.lastTime = time;

    // 4) 抬升骨盆
    dancer.position.y = floorY + D;
    dancer.updateMatrixWorld(true);

    // 5) 逐肢体竖直 IK：消除穿模；承重肢体自然贴住踏面
    for (const b of limbs) {
      const pen = b._r - D;
      if (pen > CONTACT_EPS) liftLimb(b, pen + CONTACT_EPS);
    }
    // 校正后的复核（IK 可能因骨长限制未完全到位）
    for (const b of limbs) {
      measure(b);
      if (b._r > CONTACT_EPS * 2) liftLimb(b, b._r + CONTACT_EPS);
    }
    dancer.updateMatrixWorld(true);
  };

  // 计算单个肢体的接触指标：env 为相对下包络高度场的抬升需求，r 为相对真实踏面的穿入量
  function measure(b) {
    let env = -Infinity, r = -Infinity;
    for (const mk of b.markers) {
      const e = mk.bone.matrixWorld.elements;
      const local = mk.local;
      for (let i = 0; i < local.length; i += 3) {
        const x = e[0] * local[i] + e[4] * local[i + 1] + e[8] * local[i + 2] + e[12];
        const y = e[1] * local[i] + e[5] * local[i + 1] + e[9] * local[i + 2] + e[13];
        const z = e[2] * local[i] + e[6] * local[i + 1] + e[10] * local[i + 2] + e[14];
        const eH = smoothHeight(x, z) - y;
        if (eH > env) env = eH;
        if (x > xLeft && x < xRight) {
          const hv = treadHeight(z);
          if (hv > 0) {
            const rr = hv - y;
            if (rr > r) r = rr;
          }
        }
      }
    }
    b._env = env; b._r = r;
  }

  // 竖直 2 骨 IK：把整只脚/手刚性平移 dy，并保持其世界朝向
  function liftLimb(b, dy) {
    const upper = b.upper, lower = b.lower, end = b.end;
    const hip = upper.getWorldPosition(new THREE.Vector3());
    const knee0 = lower.getWorldPosition(new THREE.Vector3());
    const ank0 = end.getWorldPosition(new THREE.Vector3());
    const endQ = end.getWorldQuaternion(new THREE.Quaternion());
    const L1 = hip.distanceTo(knee0);
    const L2 = knee0.distanceTo(ank0);
    if (L1 < 1e-5 || L2 < 1e-5) return;

    const target = ank0.clone();
    target.y += dy;
    let d = target.distanceTo(hip);
    const dmax = (L1 + L2) * 0.9995;
    const dmin = Math.abs(L1 - L2) + 1e-4;
    if (d > dmax || d < dmin) {
      const dir = target.clone().sub(hip).normalize();
      d = Math.min(dmax, Math.max(dmin, d));
      target.copy(hip).addScaledVector(dir, d);
    }

    // 保留原来的弯折平面
    const axis0 = ank0.clone().sub(hip).normalize();
    const kv = knee0.clone().sub(hip);
    const pole = kv.clone().addScaledVector(axis0, -kv.dot(axis0));
    if (pole.lengthSq() < 1e-10) pole.set(0, 0, 1);
    pole.normalize();

    const axis1 = target.clone().sub(hip).normalize();
    const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d);
    const hh = Math.sqrt(Math.max(0, L1 * L1 - a * a));
    let pole1 = pole.clone().addScaledVector(axis1, -pole.dot(axis1));
    if (pole1.lengthSq() < 1e-10) {
      pole1 = (Math.abs(axis1.y) < 0.9 ? UP.clone().cross(axis1) : new THREE.Vector3(1, 0, 0).cross(axis1));
    }
    pole1.normalize();
    const knee1 = hip.clone().addScaledVector(axis1, a).addScaledVector(pole1, hh);

    rotateBoneTowards(upper, knee0.clone().sub(hip), knee1.clone().sub(hip));
    const kneeNow = lower.getWorldPosition(new THREE.Vector3());
    const ankNow = end.getWorldPosition(new THREE.Vector3());
    rotateBoneTowards(lower, ankNow.clone().sub(kneeNow), target.clone().sub(kneeNow));

    // 恢复末端（脚掌/手掌）的世界朝向，使贴面稳定
    const parentQ = end.parent.getWorldQuaternion(new THREE.Quaternion());
    end.quaternion.copy(parentQ.invert().multiply(endQ));
    end.updateWorldMatrix(false, true);
  }

  // 用世界空间的最短弧旋转把骨骼转到目标方向
  function rotateBoneTowards(bone, fromDir, toDir) {
    if (fromDir.lengthSq() < 1e-12 || toDir.lengthSq() < 1e-12) return;
    fromDir.normalize();
    toDir.normalize();
    const qd = new THREE.Quaternion().setFromUnitVectors(fromDir, toDir);
    const parentQ = bone.parent.getWorldQuaternion(new THREE.Quaternion());
    const worldQ = bone.getWorldQuaternion(new THREE.Quaternion());
    const newWorld = qd.multiply(worldQ);
    bone.quaternion.copy(parentQ.invert().multiply(newWorld));
    bone.updateWorldMatrix(false, true);
  }
}
