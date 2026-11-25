import { Vector3 } from 'three';
import { createStage } from './stage.js';

const fps = 60;
const footSampleCount = 16;

// Choose once on the supplied asset. Each frame subsequently tracks exactly
// these surface vertices, including points away from the ankle and toe pivots.
function chooseFootSamples(meshes, side) {
  const candidates = [];
  const footBone = new RegExp(side + '(Foot|Toe)', 'i');
  for (const mesh of meshes) {
    if (!mesh.isSkinnedMesh) continue;
    const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
    const footMask = mesh.skeleton.bones.map(b => footBone.test(b.name));
    for (let i = 0; i < position.count; i++) {
      let weight = 0;
      for (let k = 0; k < 4; k++) {
        if (footMask[skinIndex.getComponent(i, k)]) weight += skinWeight.getComponent(i, k);
      }
      if (weight >= 0.5) {
        const bind = new Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.bindMatrix);
        candidates.push({mesh, index: i, bind, nearestSquared: Infinity});
      }
    }
  }
  if (candidates.length < footSampleCount) throw new Error('缺少足部采样顶点：' + side);
  let next = candidates.reduce((a, b) => a.bind.y <= b.bind.y ? a : b);
  const selected = [];
  while (selected.length < footSampleCount) {
    selected.push(next);
    const from = next.bind;
    let farthest = -1;
    for (const vertex of candidates) {
      vertex.nearestSquared = Math.min(vertex.nearestSquared, from.distanceToSquared(vertex.bind));
      if (vertex.nearestSquared > farthest) {
        farthest = vertex.nearestSquared;
        next = vertex;
      }
    }
    if (farthest <= 0 && selected.length < footSampleCount) throw new Error('足部有效点不足：' + side);
  }
  return selected;
}

export async function evaluate() {
  const stage = await createStage();
  const meshes = [];
  stage.dancer.traverse(object => {
    if (object.isMesh) meshes.push(object);
  });
  const probes = [...chooseFootSamples(meshes, 'Left'), ...chooseFootSamples(meshes, 'Right')];
  const steps = stage.steps.map(({left, right, back, front, height}) => ({left, right, back, front, height}));
  const rows = [];
  const vertex = new Vector3();
  const hips = new Vector3();
  for (let i = 0; i < 294; i++) {
    const time = i / fps;
    const rawHips = stage.pose(time, i === 0 ? 0 : 1 / fps).toArray();
    stage.hips.getWorldPosition(hips);
    const feet = probes.map(({mesh, index}) =>
      mesh.getVertexPosition(index, vertex).applyMatrix4(mesh.matrixWorld).toArray());

    // Any body part can support a freeze. Measure every surface vertex against
    // the highest tread directly underneath it (or the floor outside the stairs).
    let supportGap = Infinity;
    let supportOnStair = false;
    for (const mesh of meshes) {
      const count = mesh.geometry.attributes.position.count;
      for (let index = 0; index < count; index++) {
        mesh.getVertexPosition(index, vertex).applyMatrix4(mesh.matrixWorld);
        let top = 0;
        for (const step of steps) {
          if (vertex.x >= step.left && vertex.x <= step.right &&
              vertex.z >= step.back && vertex.z <= step.front)
            top = Math.max(top, step.height);
        }
        const gap = vertex.y - top;
        if (gap < supportGap || (gap === supportGap && top > 0)) {
          supportGap = gap;
          supportOnStair = top > 0;
        }
      }
    }
    rows.push({time, rawHips, hips: hips.toArray(), feet, supportGap, supportOnStair});
  }
  return {rows, steps};
}
