import * as THREE from 'three';

// 11 级台阶适配器实现
export function createAdapter({ dancer, hips, steps, duration }) {
  // 查找关键骨骼节点
  let leftFoot, rightFoot, leftToeBase, rightToeBase, rightHand, leftHand;
  dancer.traverse(node => {
    if (node.isBone) {
      const name = node.name.toLowerCase();
      if (/leftfoot$/i.test(name)) leftFoot = node;
      else if (/rightfoot$/i.test(name)) rightFoot = node;
      else if (/lefttoebase$/i.test(name)) leftToeBase = node;
      else if (/righttoebase$/i.test(name)) rightToeBase = node;
      else if (/righthand$/i.test(name)) rightHand = node;
      else if (/lefthand$/i.test(name)) leftHand = node;
    }
  });

  // 骨盆高度插值关键控制点（时间, 相对基准世界 Y 偏移）
  // 原始动画基于 Y=0.60m 平坦地面录制
  // Step 0: h=0.10m (dy = -0.50m)
  // Step 1: h=0.20m (dy = -0.40m)
  // Step 2: h=0.30m (dy = -0.30m)
  // Step 3: h=0.40m (dy = -0.20m)
  // Step 4: h=0.50m (dy = -0.10m)
  // Step 5: h=0.60m (dy =  0.00m)
  // Step 6: h=0.70m (dy = +0.10m)
  const knots = [
    [0.00, -0.10],
    [0.15, -0.10],
    [0.35, +0.10],
    [0.70, +0.10],
    [0.85, -0.10],
    [1.02, -0.10],
    [1.20, -0.50],
    [1.60, -0.50],
    [1.85, -0.30],
    [3.35, -0.30],
    [3.55, -0.40],
    [3.65, -0.40],
    [3.90, -0.10],
    [4.18, -0.10],
    [4.35, -0.30],
    [4.55, -0.30],
    [4.75, -0.40],
    [4.90, -0.40]
  ];

  // PCHIP 单调三次埃尔米特插值（保证平滑无过冲、无额外抖动）
  const n = knots.length;
  const x = knots.map(k => k[0]);
  const y = knots.map(k => k[1]);
  const d = new Float64Array(n);
  const delta = new Float64Array(n - 1);
  for (let k = 0; k < n - 1; k++) {
    delta[k] = (y[k + 1] - y[k]) / (x[k + 1] - x[k]);
  }
  d[0] = delta[0];
  d[n - 1] = delta[n - 2];
  for (let k = 1; k < n - 1; k++) {
    if (delta[k - 1] * delta[k] <= 0) {
      d[k] = 0;
    } else {
      const w1 = 2 * (x[k + 1] - x[k]) + (x[k] - x[k - 1]);
      const w2 = (x[k + 1] - x[k]) + 2 * (x[k] - x[k - 1]);
      d[k] = (w1 + w2) / (w1 / delta[k - 1] + w2 / delta[k]);
    }
  }

  function getHipsDy(t) {
    if (t <= x[0]) return y[0];
    if (t >= x[n - 1]) return y[n - 1];
    let i = 0;
    while (i < n - 1 && x[i + 1] < t) i++;
    const h = x[i + 1] - x[i];
    const s = (t - x[i]) / h;
    const s2 = s * s;
    const s3 = s2 * s;
    return (2 * s3 - 3 * s2 + 1) * y[i] +
           (s3 - 2 * s2 + s) * h * d[i] +
           (-2 * s3 + 3 * s2) * y[i + 1] +
           (s3 - s2) * h * d[i + 1];
  }

  // 临时向量与四元数（避免垃圾回收开销）
  const _v = new THREE.Vector3();
  const _q = new THREE.Quaternion();
  const _s = new THREE.Vector3();
  const _pos = new THREE.Vector3();

  // 在世界坐标系沿 Y 轴平移指定骨骼
  function translateBoneWorldY(bone, dyWorld) {
    if (Math.abs(dyWorld) < 1e-6 || !bone || !bone.parent) return;
    bone.parent.getWorldQuaternion(_q);
    bone.parent.getWorldScale(_s);
    _v.set(0, dyWorld, 0).applyQuaternion(_q.invert()).divide(_s);
    bone.position.add(_v);
  }

  // 根据世界 Z 坐标查询所处的台阶踏面
  function getStepForZ(z) {
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      if (z >= st.back && z <= st.front) return st;
    }
    return null;
  }

  // 承重时段划分与目标台阶映射
  const supports = [
    { t0: 0.00, t1: 0.20, bone: leftFoot,     toe: leftToeBase,  stepIdx: 4, isHand: false },
    { t0: 0.35, t1: 0.70, bone: rightFoot,    toe: rightToeBase, stepIdx: 6, isHand: false },
    { t0: 0.85, t1: 1.02, bone: leftFoot,     toe: leftToeBase,  stepIdx: 4, isHand: false },
    { t0: 1.15, t1: 1.40, bone: rightFoot,    toe: rightToeBase, stepIdx: 0, isHand: false },
    { t0: 1.50, t1: 1.65, bone: leftFoot,     toe: leftToeBase,  stepIdx: 0, isHand: false },
    { t0: 1.85, t1: 3.35, bone: rightHand,    toe: null,         stepIdx: 2, isHand: true  },
    { t0: 3.55, t1: 3.65, bone: rightFoot,    toe: rightToeBase, stepIdx: 1, isHand: false },
    { t0: 3.90, t1: 4.18, bone: leftFoot,     toe: leftToeBase,  stepIdx: 4, isHand: false },
    { t0: 4.35, t1: 4.55, bone: rightFoot,    toe: rightToeBase, stepIdx: 2, isHand: false },
    { t0: 4.75, t1: 4.90, bone: leftFoot,     toe: leftToeBase,  stepIdx: 1, isHand: false }
  ];

  // 主要末端肢体与接触探针
  const limbs = [
    { bone: leftFoot,  toe: leftToeBase,  soleOffset: 0.110, toeOffset: 0.035 },
    { bone: rightFoot, toe: rightToeBase, soleOffset: 0.110, toeOffset: 0.035 },
    { bone: rightHand, toe: null,         soleOffset: 0.052, toeOffset: 0.000 },
    { bone: leftHand,  toe: null,         soleOffset: 0.052, toeOffset: 0.000 }
  ];

  return function adapt({ time, dt }) {
    // 1. 骨盆一级升降驱动：通过平滑 PCHIP 曲线驱动骨盆整体升降
    const dyHips = getHipsDy(time);
    translateBoneWorldY(hips, dyHips);
    dancer.updateMatrixWorld(true);

    // 2. 承重手/脚贴合踏面（对承重肢体施加微量贴合修正，穿入 ≤ 1mm，紧密贴实）
    let activeSupportBone = null;
    for (let i = 0; i < supports.length; i++) {
      const sup = supports[i];
      if (time >= sup.t0 && time <= sup.t1 && sup.bone) {
        activeSupportBone = sup.bone;
        const targetStep = steps[sup.stepIdx];
        if (targetStep) {
          sup.bone.getWorldPosition(_pos);
          const nominalContactOffset = sup.isHand ? 0.052 : (sup.toe ? 0.035 : 0.110);
          const probeNode = (!sup.isHand && sup.toe) ? sup.toe : sup.bone;
          probeNode.getWorldPosition(_v);
          const currContactY = _v.y - nominalContactOffset;
          const fitDy = targetStep.height - currContactY;
          translateBoneWorldY(sup.bone, fitDy);
        }
        break;
      }
    }
    dancer.updateMatrixWorld(true);

    // 3. 全局防穿透碰撞规避：检测所有末端肢体在各台阶处的最低接触高度
    for (let i = 0; i < limbs.length; i++) {
      const limb = limbs[i];
      if (!limb.bone || limb.bone === activeSupportBone) continue;

      let maxPen = 0;
      // 探查骨骼中心对应的接触面
      limb.bone.getWorldPosition(_pos);
      let st = getStepForZ(_pos.z);
      if (st) {
        const contactY = _pos.y - limb.soleOffset;
        const pen = st.height - contactY;
        if (pen > maxPen) maxPen = pen;
      }

      // 若有脚趾骨骼，同步探查脚趾部位接触面
      if (limb.toe) {
        limb.toe.getWorldPosition(_pos);
        st = getStepForZ(_pos.z);
        if (st) {
          const contactY = _pos.y - limb.toeOffset;
          const pen = st.height - contactY;
          if (pen > maxPen) maxPen = pen;
        }
      }

      // 若发生向下穿透台阶，立即向上微调抬起相应肢体以避开台阶阻挡
      if (maxPen > 0.0005) {
        translateBoneWorldY(limb.bone, maxPen);
      }
    }
    dancer.updateMatrixWorld(true);
  };
}

