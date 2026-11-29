// 台阶适配器：让整段霹雳舞按原速在 11 级楼梯上完成。
// 长度单位：米，Y 轴向上。
//
// 做法：
// 1. 用骨骼蒙皮矩阵解算双脚（含脚趾）与双手（含手指）的全部网格顶点，逐帧得到真实
//    接触片：最低点、20 mm 贴面片及其水平范围、以及接触片脚下最高的踏面。
// 2. 骨盆竖直偏移 dy：取“已落地肢体”脚下平滑地形高度的加权平均。平滑地形在到达
//    台阶边缘前就开始下降（始终不高于真实踏面），因此骨盆只会提前、连续地升降，不会
//    因为“腿已伸直却还要向下够”而失去接触；再对时间做非对称低通（上升慢、下降快），
//    让骨盆轨迹平顺。
// 3. 每条肢体用两段式 IK 把接触点放到踏面之上 0.5 mm：接触点只做竖直移动，末端骨骼
//    （脚/手）恢复原世界朝向，因此手脚姿态与原动画一致，只有根节点高度与腿/臂角度做
//    必要修正；抬起的肢体只做防穿模抬升。踏面高度上升时立即跟随（防穿模），下降时做
//    极短平滑，避免跨过台阶边缘时手脚跳动。
// 4. 横向仅平移一个常量，让撑地手掌完整落在踏面中部（距边缘 >= 20 mm）；节奏、时长
//    与关节运动全部保留。

const RAMP = 0.09;              // 骨盆提前下降的过渡宽度（米）
const CLEARANCE = 0.0005;       // 接触点离踏面的余量（0.5 mm，防穿模）
const GROUND_EPS = 0.012;       // 判定“已落地”的抬升高度
const GROUND_BAND = 0.06;       // 落地权重过渡带
const HAND_Z_OFFSET = 0.18;     // 让撑地手掌落在踏面内的常量横移
const PELVIS_BIAS_GAIN = 0.25;  // 骨盆下压量随支撑面高差增大
const PELVIS_BIAS_MAX = 0.05;   // 骨盆最大下压量
const TAU_UP = 0.12;            // 骨盆向上跟随的时间常数（秒）
const TAU_DOWN = 0.05;          // 骨盆向下跟随的时间常数（秒）
const TAU_TOP = 0.025;          // 接触踏面高度下降时的平滑时间常数（秒）

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smoothstep01 = (x) => { x = clamp01(x); return x * x * (3 - 2 * x); };

export function createAdapter({ dancer, hips, steps, duration }) {
  const V3 = hips.position.constructor;
  const QT = hips.quaternion.constructor;
  const norm = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  const boneByName = new Map();
  dancer.traverse((node) => { if (node.isBone && node.name) boneByName.set(norm(node.name), node); });
  const bone = (name) => {
    const b = boneByName.get(norm(name));
    if (!b) throw new Error('缺少骨骼 ' + name);
    return b;
  };

  const base = dancer.position.clone();
  const ground = base.y;

  // ---------------- 台阶地形 ----------------
  const ordered = steps.slice().sort((a, b) => a.back - b.back); // 高 -> 低（z 由小到大）
  const highest = ordered[0], lowest = ordered[ordered.length - 1];
  const stepIndexAt = (z) => {
    if (z <= highest.back) return 0;
    if (z >= lowest.front) return ordered.length - 1;
    for (let i = 0; i < ordered.length; i++) if (z >= ordered[i].back && z <= ordered[i].front) return i;
    return 0;
  };
  // 平滑地形（下包络）：到达与更低一级的交界前提前下降，且始终不高于真实踏面
  const smoothHeight = (z) => {
    const i = stepIndexAt(z);
    const h = ordered[i].height;
    const below = i + 1 < ordered.length ? ordered[i + 1] : null; // 更低一级（z 更大）
    if (!below) return h;
    const edge = ordered[i].front;
    const t = (z - (edge - RAMP)) / RAMP;
    return h + (below.height - h) * smoothstep01(t);
  };
  // 接触片水平范围内最高的踏面（保证任何一点都不会穿入）
  const maxTopUnder = (z0, z1) => {
    let top = -Infinity;
    for (const s of ordered) if (s.back < z1 && s.front > z0) top = Math.max(top, s.height);
    return top === -Infinity ? (z1 > lowest.front ? 0 : highest.height) : top;
  };

  // ---------------- 收集手脚接触顶点 ----------------
  const limbs = [];
  const boneSlot = new Map();
  const boneMatrices = [];
  const slotOf = (b, ibm) => {
    let s = boneSlot.get(b);
    if (s === undefined) {
      s = boneMatrices.length;
      boneSlot.set(b, s);
      boneMatrices.push({ bone: b, ibm });
    }
    return s;
  };

  function makeLimb(key, rootName, midName, endName, bendAxis) {
    const root = bone(rootName), mid = bone(midName), end = bone(endName);
    const names = new Set();
    names.add(norm(end.name));
    end.traverse((o) => { if (o.isBone) names.add(norm(o.name)); });
    return {
      key, root, mid, end, names, bendAxis,
      count: 0,
      px: [], py: [], pz: [], slots: [], weights: [], world: null,
      minY: 0, x0: 0, x1: 0, z0: 0, z1: 0,
      pcx: 0, pcz: 0, px0: 0, px1: 0, pz0: 0, pz1: 0,
      lift: 0, g: 0, smoothTop: null,
    };
  }

  // 每根肢体的自然弯曲轴（骨骼局部坐标）：腿为 +X，左臂为 -Z，右臂为 +Z
  limbs.push(makeLimb('leftFoot', 'mixamorigLeftUpLeg', 'mixamorigLeftLeg', 'mixamorigLeftFoot', new V3(1, 0, 0)));
  limbs.push(makeLimb('rightFoot', 'mixamorigRightUpLeg', 'mixamorigRightLeg', 'mixamorigRightFoot', new V3(1, 0, 0)));
  limbs.push(makeLimb('leftHand', 'mixamorigLeftArm', 'mixamorigLeftForeArm', 'mixamorigLeftHand', new V3(0, 0, -1)));
  limbs.push(makeLimb('rightHand', 'mixamorigRightArm', 'mixamorigRightForeArm', 'mixamorigRightHand', new V3(0, 0, 1)));
  const limbByBoneName = new Map();
  for (const limb of limbs) for (const n of limb.names) limbByBoneName.set(n, limb);

  dancer.traverse((mesh) => {
    if (!mesh.isSkinnedMesh || !mesh.geometry || !mesh.skeleton) return;
    const pos = mesh.geometry.attributes.position;
    const skinIndex = mesh.geometry.attributes.skinIndex;
    const skinWeight = mesh.geometry.attributes.skinWeight;
    if (!pos || !skinIndex || !skinWeight) return;
    const bones = mesh.skeleton.bones;
    const ibms = mesh.skeleton.boneInverses;
    for (let v = 0; v < pos.count; v++) {
      let best = 0, bw = -1;
      for (let k = 0; k < 4; k++) {
        const w = skinWeight.getComponent(v, k);
        if (w > bw) { bw = w; best = k; }
      }
      const b = bones[skinIndex.getComponent(v, best)];
      if (!b) continue;
      const limb = limbByBoneName.get(norm(b.name));
      if (!limb) continue;
      limb.px.push(pos.getX(v)); limb.py.push(pos.getY(v)); limb.pz.push(pos.getZ(v));
      for (let k = 0; k < 4; k++) {
        const bi = skinIndex.getComponent(v, k);
        const w = skinWeight.getComponent(v, k);
        limb.slots.push(w > 0 ? slotOf(bones[bi], ibms[bi]) : -1);
        limb.weights.push(w);
      }
      limb.count++;
    }
  });

  for (const limb of limbs) {
    limb.px = Float64Array.from(limb.px);
    limb.py = Float64Array.from(limb.py);
    limb.pz = Float64Array.from(limb.pz);
    limb.slots = Int32Array.from(limb.slots);
    limb.weights = Float64Array.from(limb.weights);
    limb.world = new Float64Array(limb.count * 3);
    if (!limb.count) throw new Error('肢体没有可用的蒙皮顶点：' + limb.key);
  }

  const jointMat = new Float64Array(boneMatrices.length * 16);

  function updateJointMatrices() {
    for (let i = 0; i < boneMatrices.length; i++) {
      const { bone: b, ibm } = boneMatrices[i];
      const o = i * 16;
      const m = b.matrixWorld.elements;
      const n = ibm.elements;
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          jointMat[o + c * 4 + r] =
            m[r] * n[c * 4] + m[4 + r] * n[c * 4 + 1] + m[8 + r] * n[c * 4 + 2] + m[12 + r] * n[c * 4 + 3];
        }
      }
    }
  }

  function updateContact(limb) {
    const { px, py, pz, slots, weights, world, count } = limb;
    let minY = Infinity;
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let v = 0; v < count; v++) {
      const o = v * 4;
      let x = 0, y = 0, z = 0;
      for (let k = 0; k < 4; k++) {
        const s = slots[o + k];
        if (s < 0) continue;
        const w = weights[o + k];
        const m = s * 16;
        x += w * (jointMat[m] * px[v] + jointMat[m + 4] * py[v] + jointMat[m + 8] * pz[v] + jointMat[m + 12]);
        y += w * (jointMat[m + 1] * px[v] + jointMat[m + 5] * py[v] + jointMat[m + 9] * pz[v] + jointMat[m + 13]);
        z += w * (jointMat[m + 2] * px[v] + jointMat[m + 6] * py[v] + jointMat[m + 10] * pz[v] + jointMat[m + 14]);
      }
      world[v * 3] = x; world[v * 3 + 1] = y; world[v * 3 + 2] = z;
      if (y < minY) minY = y;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (z < z0) z0 = z; if (z > z1) z1 = z;
    }
    limb.minY = minY;
    limb.x0 = x0; limb.x1 = x1; limb.z0 = z0; limb.z1 = z1;
    // 20 mm 贴面片（用于判断手掌是否落在踏面内）
    const thr = minY + 0.02;
    let px0 = Infinity, px1 = -Infinity, pz0 = Infinity, pz1 = -Infinity, sx = 0, sz = 0, n = 0;
    for (let v = 0; v < count; v++) {
      if (world[v * 3 + 1] > thr) continue;
      const x = world[v * 3], z = world[v * 3 + 2];
      if (x < px0) px0 = x; if (x > px1) px1 = x;
      if (z < pz0) pz0 = z; if (z > pz1) pz1 = z;
      sx += x; sz += z; n++;
    }
    limb.pcx = sx / n; limb.pcz = sz / n;
    limb.px0 = px0; limb.px1 = px1; limb.pz0 = pz0; limb.pz1 = pz1;
    limb.lift = Math.max(0, minY - ground);
    limb.g = 1 - smoothstep01((limb.lift - GROUND_EPS) / GROUND_BAND);
  }

  // ---------------- 两段式 IK ----------------
  const v1 = new V3(), v2 = new V3(), v3 = new V3(), v4 = new V3(), v5 = new V3(), v6 = new V3();
  const q1 = new QT(), q2 = new QT(), q3 = new QT();

  function aim(boneObj, fromDir, toDir) {
    if (fromDir.lengthSq() < 1e-12 || toDir.lengthSq() < 1e-12) return;
    q1.setFromUnitVectors(fromDir.normalize(), toDir.normalize());
    boneObj.getWorldQuaternion(q2);
    q2.premultiply(q1);
    boneObj.parent.getWorldQuaternion(q3);
    q3.invert().multiply(q2);
    boneObj.quaternion.copy(q3);
    boneObj.updateMatrixWorld(true);
  }

  function solveLimb(limb, deltaY) {
    if (!isFinite(deltaY) || Math.abs(deltaY) < 1e-5) return;
    const { root, mid, end } = limb;
    const r = root.getWorldPosition(v1);
    const m = mid.getWorldPosition(v2);
    const e = end.getWorldPosition(v3);
    const qEnd = end.getWorldQuaternion(new QT());
    const L1 = r.distanceTo(m), L2 = m.distanceTo(e);
    // 只允许竖直移动：保持末端水平位置，避免够不到时腿/臂摆动造成接触点横向偏移
    const dx = e.x - r.x, dz = e.z - r.z;
    const horiz2 = dx * dx + dz * dz;
    const dMax = L1 + L2 - 1e-4;
    const maxVert = Math.sqrt(Math.max(0, dMax * dMax - horiz2));
    let targetY = e.y + deltaY;
    if (targetY > r.y + maxVert) targetY = r.y + maxVert;
    if (targetY < r.y - maxVert) targetY = r.y - maxVert;
    const dyTarget = targetY - e.y;
    if (Math.abs(dyTarget) < 1e-6) return;
    const target = v4.set(e.x, targetY, e.z);
    const dir = v5.subVectors(target, r);
    const d = dir.length();
    const u = v6.copy(dir).normalize();
    // 弯曲平面：用中间骨骼固定的局部弯曲轴叉乘肢体方向，避免腿接近伸直时膝盖翻面
    const bendAxis = new V3().copy(limb.bendAxis)
      .applyQuaternion(mid.getWorldQuaternion(new QT()));
    const n = new V3().crossVectors(bendAxis, u);
    if (n.lengthSq() < 1e-10) {
      n.crossVectors(new V3(0, 0, 1), u);
      if (n.lengthSq() < 1e-10) n.crossVectors(new V3(1, 0, 0), u);
    }
    n.normalize();
    const a = (L1 * L1 - L2 * L2 + d * d) / (2 * d);
    const h = Math.sqrt(Math.max(0, L1 * L1 - a * a));
    const joint = new V3().copy(r).addScaledVector(u, a).addScaledVector(n, h);
    aim(root, new V3().subVectors(m, r), new V3().subVectors(joint, r));
    const m2 = mid.getWorldPosition(new V3());
    const e2 = end.getWorldPosition(new V3());
    aim(mid, new V3().subVectors(e2, m2), new V3().subVectors(target, m2));
    // 恢复末端骨骼的世界朝向：接触片只做平移，不引入额外旋转
    const qp = end.parent.getWorldQuaternion(new QT());
    qp.invert().multiply(qEnd);
    end.quaternion.copy(qp);
    end.updateMatrixWorld(true);
  }

  let lastTime = null;
  let smoothDy = null;

  return function adapt({ time }) {
    // 1. 骨骼蒙皮矩阵（stage.js 已恢复到原始姿势并更新过 world 矩阵）
    updateJointMatrices();
    let sumG = 0, sumH = 0, minH = Infinity, maxH = -Infinity;
    for (const limb of limbs) {
      updateContact(limb);
      const H = smoothHeight(limb.pcz + HAND_Z_OFFSET);
      sumG += limb.g;
      sumH += limb.g * (H - ground);
      if (limb.g > 0.3) { if (H < minH) minH = H; if (H > maxH) maxH = H; }
    }
    const hipZ = hips.getWorldPosition(v1).z;
    const hipH = smoothHeight(hipZ + HAND_Z_OFFSET) - ground;
    const w = clamp01(sumG / 0.4);
    const spread = isFinite(minH) ? maxH - minH : 0;
    const bias = Math.min(PELVIS_BIAS_MAX, PELVIS_BIAS_GAIN * spread);
    const target = w * (sumH / Math.max(sumG, 1e-6)) + (1 - w) * hipH - bias;

    // 骨盆轨迹：上升慢、下降快；时间跳变（拖拽进度条/循环）时直接对齐目标
    const prevTime = lastTime;
    const stepDt = prevTime === null ? null : time - prevTime;
    let dy;
    if (smoothDy === null) dy = target;
    else if (stepDt === 0) dy = smoothDy;
    else if (stepDt < 0 || stepDt > 0.25) dy = target;
    else {
      const tau = target > smoothDy ? TAU_UP : TAU_DOWN;
      dy = smoothDy + (target - smoothDy) * (1 - Math.exp(-stepDt / tau));
    }
    lastTime = time;
    smoothDy = dy;

    // 2. 平移根节点（stage.js 每帧都会恢复，故这里用绝对赋值）
    dancer.position.set(base.x, base.y + dy, base.z + HAND_Z_OFFSET);
    dancer.updateMatrixWorld(true);

    // 3. 逐肢体修正
    for (const limb of limbs) {
      const exactTop = maxTopUnder(limb.z0 + HAND_Z_OFFSET, limb.z1 + HAND_Z_OFFSET);
      // 踏面高度上升时立即跟随（防穿模），下降时做极短平滑，避免跨过台阶边缘时手脚跳动
      if (limb.smoothTop === null) limb.smoothTop = exactTop;
      else if (stepDt === 0) { /* 同一时刻重复求值，保持不变 */ }
      else if (stepDt !== null && stepDt > 0 && stepDt <= 0.25 && exactTop <= limb.smoothTop) {
        limb.smoothTop += (exactTop - limb.smoothTop) * (1 - Math.exp(-stepDt / TAU_TOP));
      } else limb.smoothTop = exactTop;

      const top = limb.smoothTop;
      const current = limb.minY + dy;
      const want = top + CLEARANCE + (1 - limb.g) * limb.lift;
      let delta = limb.g * (want - current);
      const safe = exactTop + CLEARANCE - current;
      if (delta < safe) delta = safe;
      solveLimb(limb, delta);
    }
  };
}
