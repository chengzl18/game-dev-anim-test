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

export async function evaluate() {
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
