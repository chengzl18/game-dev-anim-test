// 台阶适配：把原本在平地上完成的霹雳舞“投影”到 11 级楼梯上。
// 长度单位：米；Y 轴向上。
//
// 流程
// 1. 刚性摆位：绕 Y 轴旋转 90° 后平移到楼梯上，使掌心轨迹只落在一个踏面里，
//    双脚也始终位于楼梯范围内；
// 2. 用“下包络台阶高度场”求骨盆抬升量（连续、不抖），保证骨盆随台阶平顺升降；
// 3. 对每只手脚做竖直 IK：不穿入台阶（<1 mm），且让承重肢体贴住踏面。
import * as THREE from 'three';

const UP = new THREE.Vector3(0, 1, 0);

// 骨骼命名与 GLTFLoader 的清洗结果一致（冒号被去掉）。
const LIMB_DEFS = [
  { key: 'LFoot', upper: 'LeftUpLeg', lower: 'LeftLeg', end: 'LeftFoot', match: /^Left(Foot|ToeBase|Toe_End)$/ },
  { key: 'RFoot', upper: 'RightUpLeg', lower: 'RightLeg', end: 'RightFoot', match: /^Right(Foot|ToeBase|Toe_End)$/ },
  { key: 'LHand', upper: 'LeftArm', lower: 'LeftForeArm', end: 'LeftHand', match: /^LeftHand/ },
  { key: 'RHand', upper: 'RightArm', lower: 'RightForeArm', end: 'RightHand', match: /^RightHand/ },
];

const YAW = Math.PI / 2;      // 侧向面对楼梯
const ENV = (typeof process !== 'undefined' && process.env) ? process.env : {};
const SMOOTH_WIDTH = ENV.ADAPT_W !== undefined ? Number(ENV.ADAPT_W) : 0.09; // 竖板过渡的水平宽度
const GROUND_TOL = 0.06;      // 判定“同一层支撑”的高度容差
const CONTACT_EPS = 0.0003;   // 贴面留白（< 1 mm）

const STRATEGY = ENV.ADAPT_STRATEGY || 'settle'; // settle | balanced | contact
const CAND_TOL = 0.12;
const SMOOTH_TAU = ENV.ADAPT_TAU !== undefined ? Number(ENV.ADAPT_TAU) : 0.07;

// 由本段动画测得（未摆位时的世界坐标）
const PALM_CENTER_X = 0.498;
const PALM_CENTER_Z = 0.8125;
const CONTACT_CENTER_Z = 0.8615;
const FLOOR_Y = 0.6;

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

  const edges = [];
  const sorted = [...treads].sort((a, b) => a.back - b.back);
  for (let i = 0; i < sorted.length - 1; i++) {
    const high = sorted[i], low = sorted[i + 1];
    edges.push({ z: high.front, rise: high.height - low.height });
  }
  edges.push({ z: sorted[sorted.length - 1].front, rise: sorted[sorted.length - 1].height });

  // 下包络高度场：过渡发生在竖板之后，始终 <= 真实踏面高度
  function smoothHeight(x, z) {
    if (x < xLeft || x > xRight || z < zMin || z > zMax) return 0;
    let h = 0;
    for (const e of edges) if (e.z > z - SMOOTH_WIDTH) h += e.rise * smoothstep((e.z - z) / SMOOTH_WIDTH);
    return h;
  }

  // ---------- 骨骼 ----------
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

  // 提取每根远端骨骼所支配的全部顶点（局部坐标）。刚性蒙皮，逐点变换即可精确求接触。
  const inv = new THREE.Matrix4();
  const wp = new THREE.Vector3();
  const collected = new Map(); // bone -> number[]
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
      let limb = null;
      for (const b of limbs) if (b.match.test(short)) { limb = b; break; }
      if (!limb) continue;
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
      if (!b.match.test(bone.name.replace(/^mixamorig:?/i, ''))) continue;
      b.markers.push({ bone, local: new Float32Array(arr) });
    }
  }

  // ---------- 摆位 ----------
  const basePos = dancer.position.clone();
  const yawQuat = new THREE.Quaternion().setFromAxisAngle(UP, YAW);
  const rotBase = basePos.clone().applyQuaternion(yawQuat);
  const stepCenter = treads.reduce((best, t) => {
    const c = (t.back + t.front) / 2;
    return Math.abs(c) < Math.abs(best) ? c : best;
  }, Infinity);
  const tz = stepCenter - (-Math.sin(YAW) * PALM_CENTER_X + Math.cos(YAW) * PALM_CENTER_Z);
  const tx = -CONTACT_CENTER_Z * Math.sign(Math.cos(YAW) || 1);
  const baseX = rotBase.x + tx;
  const baseZ = rotBase.z + tz;

  // ---------- 每帧 ----------
  const qa = new THREE.Quaternion();
  const qb = new THREE.Quaternion();
  let filt = null, filtV = 0, lastT = -1;

  return function adapt({ time, dt }) {
    dancer.quaternion.copy(yawQuat);
    dancer.position.set(baseX, FLOOR_Y, baseZ);
    dancer.updateMatrixWorld(true);

    // 单遍扫描：每个肢体的 (a) 下包络需求 env，(b) 真实穿入量 r
    for (const b of limbs) measure(b);
    let maxEnv = -Infinity, minLowY = Infinity;
    for (const b of limbs) {
      if (b._env > maxEnv) maxEnv = b._env;
      if (b._minY < minLowY) minLowY = b._minY;
    }
    let D = maxEnv;
    if (STRATEGY === 'contact') {
      // 以“原始姿势里贴近地面的肢体”为接触肢（与根节点竖直平移无关）
      D = Infinity;
      for (const b of limbs) {
        if (b._minY <= minLowY + GROUND_TOL && b._env < D) D = b._env;
      }
    } else if (STRATEGY === 'balanced') {
      let sw = 0, sacc = 0;
      for (const b of limbs) {
        const w = smoothstep((b._env - (maxEnv - CAND_TOL)) / CAND_TOL);
        sw += w; sacc += w * b._env;
      }
      D = sw > 0 ? sacc / sw : maxEnv;
    }
    if (!Number.isFinite(D)) D = 0;
    // 时间平滑（首帧/跳转时直接吸附）
    if (SMOOTH_TAU > 0 && dt > 0 && dt < 0.25 && lastT >= 0 && filt !== null) {
      const k = 1 / SMOOTH_TAU;
      filtV += ((D - filt) * k * k - 2 * k * filtV) * dt;
      filt += filtV * dt;
    } else {
      filt = D; filtV = 0;
    }
    lastT = time;
    D = filt;

    dancer.position.y = FLOOR_Y + D;
    dancer.updateMatrixWorld(true);

    // 逐肢体竖直 IK：把仍会穿入的部分抬到踏面之上
    const lifts = {};
    for (let pass = 0; pass < 3; pass++) {
      let changed = false;
      for (const b of limbs) {
        measure(b);
        if (b._r > CONTACT_EPS) {
          liftLimb(b, b._r + CONTACT_EPS);
          lifts[b.key] = (lifts[b.key] || 0) + b._r + CONTACT_EPS;
          changed = true;
        }
      }
      if (!changed) break;
    }
    adapt.debug = {
      time, D, lifts,
      info: Object.fromEntries(limbs.map(b => [b.key, {
        env: b._env, r: b._r, minY: b._minY, x: b._minX, z: b._minZ,
      }])),
    };
    dancer.updateMatrixWorld(true);
  };

  // 计算肢体的接触指标（使用当前 world 矩阵）
  function measure(b) {
    let env = -Infinity, r = -Infinity, minY = Infinity, minX = 0, minZ = 0;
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
        if (y < minY) { minY = y; minX = x; minZ = z; }
      }
    }
    b._env = env; b._r = r; b._minY = minY; b._minX = minX; b._minZ = minZ;
  }

  function liftLimb(b, dy) {
    const upper = b.upper, lower = b.lower, end = b.end;
    const hip = upper.getWorldPosition(new THREE.Vector3());
    const knee0 = lower.getWorldPosition(new THREE.Vector3());
    const ank0 = end.getWorldPosition(new THREE.Vector3());
    const endQ = end.getWorldQuaternion(qa.clone());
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
      pole1 = Math.abs(axis1.y) < 0.9 ? UP.clone().cross(axis1) : new THREE.Vector3(1, 0, 0).cross(axis1);
    }
    pole1.normalize();
    const knee1 = hip.clone().addScaledVector(axis1, a).addScaledVector(pole1, hh);

    rotateBoneTowards(upper, knee0.clone().sub(hip), knee1.clone().sub(hip));
    const kneeNow = lower.getWorldPosition(new THREE.Vector3());
    const ankNow = end.getWorldPosition(new THREE.Vector3());
    rotateBoneTowards(lower, ankNow.clone().sub(kneeNow), target.clone().sub(kneeNow));

    // 保持脚掌/手掌在世界空间的朝向
    const parentQ = end.parent.getWorldQuaternion(qb.clone());
    end.quaternion.copy(parentQ.invert().multiply(endQ));
    end.updateWorldMatrix(false, true);
  }

  function rotateBoneTowards(bone, fromDir, toDir) {
    if (fromDir.lengthSq() < 1e-12 || toDir.lengthSq() < 1e-12) return;
    fromDir.normalize();
    toDir.normalize();
    const qd = new THREE.Quaternion().setFromUnitVectors(fromDir, toDir);
    const parentQ = bone.parent.getWorldQuaternion(qa.clone());
    const worldQ = bone.getWorldQuaternion(qb.clone());
    const newWorld = qd.multiply(worldQ);
    bone.quaternion.copy(parentQ.invert().multiply(newWorld));
    bone.updateWorldMatrix(false, true);
  }
}
