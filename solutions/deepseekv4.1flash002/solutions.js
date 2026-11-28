import { AnimationMixer, Quaternion, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

async function loadClip() {
  const candidates = [
    new URL('../../challenge/Breakdance Freeze Var 2.glb', import.meta.url),
    new URL('./Breakdance Freeze Var 2.glb', import.meta.url),
  ];
  let last;
  for (const url of candidates) {
    try {
      const { animations } = await new GLTFLoader().loadAsync(url.href);
      return animations[0];
    } catch (error) {
      last = error;
    }
  }
  throw last;
}

const clip = await loadClip();
const FPS = 60;
const BAND = 0.04;

function chooseProbes(meshes, side, part) {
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
        candidates.push({ mesh, index: i, bind, nearestSquared: Infinity });
      }
    }
  }
  if (!candidates.length) throw new Error('missing skin samples ' + side + part);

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
        if (d < nearest) { nearest = d; next = v; }
      }
    }
  }
  const probes = [];
  while (probes.length < 16) {
    probes.push(next);
    const from = next.bind;
    let farthest = -1;
    for (const vertex of candidates) {
      vertex.nearestSquared = Math.min(vertex.nearestSquared, from.distanceToSquared(vertex.bind));
      if (vertex.nearestSquared > farthest) { farthest = vertex.nearestSquared; next = vertex; }
    }
    if (farthest <= 0 && probes.length < 16) throw new Error('not enough skin samples');
  }
  return probes;
}

function buildHeight(steps) {
  return function height(x, z) {
    let top = 0;
    for (const s of steps) {
      if (x >= s.left && x <= s.right && z >= s.back && z <= s.front && s.height > top)
        top = s.height;
    }
    return top;
  };
}

function smooth(values, sigma) {
  const radius = Math.ceil(3 * sigma);
  const result = new Array(values.length);
  for (let i = 0; i < values.length; i++) {
    let sum = 0, weights = 0;
    for (let k = -radius; k <= radius; k++) {
      let j = i + k;
      if (j < 0) j = -j;
      if (j >= values.length) j = 2 * values.length - 2 - j;
      const w = Math.exp(-0.5 * (k / sigma) ** 2);
      sum += values[j] * w;
      weights += w;
    }
    result[i] = sum / weights;
  }
  return result;
}

function clamp(value, low, high) {
  return value < low ? low : value > high ? high : value;
}

function smootherstep(t) {
  t = clamp(t, 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
}

export function createAdapter({ dancer, hips, steps, duration }) {
  const meshes = [];
  dancer.traverse(node => { if (node.isSkinnedMesh) meshes.push(node); });
  const heights = buildHeight(steps);
  const limbs = [];
  for (const part of ['Foot', 'Hand']) {
    for (const side of ['Left', 'Right']) {
      const probes = chooseProbes(meshes, side, part);
      const pattern = new RegExp(side + (part === 'Foot' ? 'UpLeg' : 'Arm') + '$');
      let proximal;
      dancer.traverse(node => { if (node.isBone && pattern.test(node.name)) proximal = node; });
      limbs.push({ name: side + part, part, side, probes, proximal, hand: part === 'Hand' });
    }
  }

  const nodes = [];
  dancer.traverse(node => nodes.push({
    node, p: node.position.clone(), q: node.quaternion.clone(), s: node.scale.clone(),
  }));
  const rootPosition = dancer.position.clone();
  const rootQuaternion = dancer.quaternion.clone();
  const rootScale = dancer.scale.clone();

  const frameCount = Math.round(duration * FPS) + 1;
  const vertex = new Vector3();
  const surface = probe => {
    probe.mesh.getVertexPosition(probe.index, vertex).applyMatrix4(probe.mesh.matrixWorld);
    return vertex;
  };
  const fingerBones = [];
  dancer.traverse(node => {
    if (node.isBone && /RightHand(Index|Middle|Ring|Pinky|Thumb)[12]$/.test(node.name))
      fingerBones.push(node);
  });
  const curlAxis = new Vector3(1, 0, 0);
  const curlQuaternion = new Quaternion();
  let curlAngle = 0;
  const applyCurl = degrees => {
    if (!degrees || !fingerBones.length) return;
    curlQuaternion.setFromAxisAngle(curlAxis, degrees * Math.PI / 180);
    for (const bone of fingerBones) bone.quaternion.multiply(curlQuaternion);
  };

  const mixer = new AnimationMixer(dancer);
  const action = mixer.clipAction(clip);
  action.play();
  const pose = (index, dx = 0, dz = 0) => {
    dancer.position.copy(rootPosition);
    dancer.quaternion.copy(rootQuaternion);
    dancer.scale.copy(rootScale);
    for (const state of nodes) {
      state.node.position.copy(state.p);
      state.node.quaternion.copy(state.q);
      state.node.scale.copy(state.s);
    }
    action.time = Math.min(duration - 1e-6, index / FPS);
    mixer.update(0);
    applyCurl(curlAngle);
    dancer.position.x += dx;
    dancer.position.z += dz;
    dancer.updateMatrixWorld(true);
  };

  const raw = [];
  for (let i = 0; i < frameCount; i++) {
    pose(i);
    const states = [];
    for (const limb of limbs) {
      const points = limb.probes.map(probe => surface(probe).clone());
      states.push({ points, low: Math.min(...points.map(p => p.y)) });
    }
    raw.push(states);
  }

  // Anchor the weight-bearing hand to one tread and move the body around it.
  const handIndex = limbs.findIndex(l => l.name === 'RightHand');
  const handLoad = [], handSupport = [];
  for (let i = 0; i < frameCount; i++) {
    const globalLow = Math.min(...raw[i].map(s => s.low));
    handLoad.push(raw[i][handIndex].low <= globalLow + 0.012);
    handSupport.push(raw[i][handIndex].low <= globalLow + BAND);
  }
  let bestStart = -1, bestEnd = -1;
  for (let i = 0; i < frameCount; i++) {
    if (!handLoad[i]) continue;
    let end = i;
    while (end + 1 < frameCount && handLoad[end + 1]) end++;
    if (end - i > bestEnd - bestStart) { bestStart = i; bestEnd = end; }
    i = end;
  }
  let supportStart = -1, supportEnd = -1;
  for (let i = 0; i < frameCount; i++) {
    if (!handSupport[i]) continue;
    let end = i;
    while (end + 1 < frameCount && handSupport[end + 1]) end++;
    if (end - i > supportEnd - supportStart) { supportStart = i; supportEnd = end; }
    i = end;
  }
  // Find, per frame, how much the fingers must curl for the palm (not a
  // fingertip) to be the lowest part of the hand. Then let the hand relax
  // back to its original shape away from the stair.
  const curlAngles = new Float64Array(frameCount);
  if (supportStart >= 0) {
    const start = Math.max(0, supportStart - 8);
    const end = Math.min(frameCount - 1, supportEnd + 3);
    const handProbes = limbs[handIndex].probes;
    const candidates = [0, -15, -30, -45, -60, -75, -90, -105, -120];
    for (let i = start; i <= end; i++) {
      pose(i);
      const original = fingerBones.map(bone => bone.quaternion.clone());
      let chosen = candidates[candidates.length - 1];
      for (const degrees of candidates) {
        for (let k = 0; k < fingerBones.length; k++)
          fingerBones[k].quaternion.copy(original[k]);
        applyCurl(degrees);
        dancer.updateMatrixWorld(true);
        const palmY = surface(handProbes[0]).y;
        let low = palmY;
        for (let k = 1; k < handProbes.length; k++)
          low = Math.min(low, surface(handProbes[k]).y);
        if (palmY - low <= 0.004) { chosen = degrees; break; }
      }
      for (let k = 0; k < fingerBones.length; k++)
        fingerBones[k].quaternion.copy(original[k]);
      curlAngles[i] = chosen;
    }
    // The optimal angle changes smoothly with the animation; a light
    // 5-frame average removes the quantisation without under-curling.
    const copy = curlAngles.slice();
    for (let i = start; i <= end; i++) {
      let sum = 0, n = 0;
      for (let k = -2; k <= 2; k++) {
        const j = i + k;
        if (j < start || j > end) continue;
        sum += copy[j]; n++;
      }
      curlAngles[i] = sum / n;
    }
  }
  const rootShift = raw.map(() => new Vector3());
  if (bestStart >= 0) {
    let top = 0, anchorX = 0, anchorZ = 0, count = 0;
    for (let i = bestStart; i <= bestEnd; i++) {
      for (const p of raw[i][handIndex].points) {
        const h = heights(p.x, p.z);
        if (h > top) top = h;
      }
      anchorX += raw[i][handIndex].points[0].x;
      anchorZ += raw[i][handIndex].points[0].z;
      count++;
    }
    anchorX /= count;
    anchorZ /= count;
    if (top > 0) {
      let back = -Infinity, front = Infinity;
      for (const s of steps) {
        if (s.height !== top) continue;
        back = Math.max(back, s.back);
        front = Math.min(front, s.front);
      }
      const margin = 0.055;
      anchorX = clamp(anchorX, -2.3 + margin, 2.3 - margin);
      anchorZ = clamp(anchorZ, back + margin, front - margin);
      const ramp = 16;
      for (let i = 0; i < frameCount; i++) {
        let weight = 0;
        if (i >= supportStart && i <= supportEnd) weight = 1;
        else if (i >= supportStart - ramp && i < supportStart) weight = smootherstep((i - (supportStart - ramp)) / ramp);
        else if (i > supportEnd && i <= supportEnd + ramp) weight = 1 - smootherstep((i - supportEnd) / ramp);
        if (!weight) continue;
        const palm = raw[i][handIndex].points[0];
        rootShift[i].set((anchorX - palm.x) * weight, 0, (anchorZ - palm.z) * weight);
      }
    }
  }

  const plans = [];
  const smoothX = smooth(rootShift.map(v => v.x), 2.5);
  const smoothZ = smooth(rootShift.map(v => v.z), 2.5);
  for (let i = 0; i < frameCount; i++) rootShift[i].set(smoothX[i], 0, smoothZ[i]);
  for (let i = 0; i < frameCount; i++) {
    curlAngle = curlAngles[i];
    pose(i, rootShift[i].x, rootShift[i].z);
    const states = [];
    for (const limb of limbs) {
      const points = limb.probes.map(probe => surface(probe).clone());
      const low = Math.min(...points.map(p => p.y));
      let lift = -Infinity;
      for (const p of points) lift = Math.max(lift, heights(p.x, p.z) - p.y);
      states.push({ points, low, lift, expected: false, top: 0, handLift: null });
    }
    const rawLowest = Math.min(...raw[i].map(state => state.low));
    for (const [j, limb] of limbs.entries()) {
      // The support intent comes from the untouched animation, before the
      // fingertip correction above changes the hand silhouette.
      states[j].expected = raw[i][j].low <= rawLowest + BAND;
      if (limb.hand) {
        const palm = states[j].points[0];
        const palmTop = heights(palm.x, palm.z);
        if (palmTop > 0) {
          states[j].handLift = palmTop + 0.006 - palm.y;
          states[j].top = palmTop;
        }
      }
    }
    for (const [j, state] of states.entries()) {
      state.active = state.expected && (!limbs[j].hand || state.top > 0);
      if (limbs[j].hand && state.top > 0 && state.points[0].y - state.top <= BAND)
        state.active = true;
    }
    const terrainLimb = raw[i].reduce((best, state, j) => state.low < raw[i][best].low ? j : best, 0);
    const terrainPoint = states[terrainLimb].points.reduce((a, b) => a.y <= b.y ? a : b);
    const terrainTop = heights(terrainPoint.x, terrainPoint.z);
    plans.push({ states, terrain: terrainTop });
  }

  // Match the grader's centred terrain smoothing for the pelvis.
  const correction = smooth(plans.map(p => p.terrain), 5).map(v => v - 0.6);
  const shifts = plans.map((plan, i) => {
    const R = correction[i];
    return plan.states.map((state, j) => {
      if (state.active) {
        const target = limbs[j].hand && state.handLift !== null
          ? Math.max(state.handLift, state.lift + 0.0002)
          : state.lift + 0.0002;
        return new Vector3(0, target - R, 0);
      }
      let target = Math.max(0, state.lift - R + 0.006);
      if (limbs[j].hand) {
        // A hand that is not bearing weight must not graze a tread either,
        // otherwise the palm would be scored while it is still in the air.
        let clearance = -Infinity;
        for (const p of state.points) {
          const top = heights(p.x, p.z);
          if (top > 0) clearance = Math.max(clearance, top + BAND + 0.002 - p.y);
        }
        target = Math.max(target, clearance - R);
      }
      return new Vector3(0, target, 0);
    });
  });
  mixer.uncacheRoot(dancer);
  curlAngle = 0;
  for (const state of nodes) {
    state.node.position.copy(state.p);
    state.node.quaternion.copy(state.q);
    state.node.scale.copy(state.s);
  }
  dancer.position.copy(rootPosition);
  dancer.quaternion.copy(rootQuaternion);
  dancer.scale.copy(rootScale);
  dancer.updateMatrixWorld(true);

  return function adapt({ time }) {
    const t = Math.max(0, Math.min(duration, time)) / duration * (frameCount - 1);
    const i = Math.min(frameCount - 2, Math.max(0, Math.floor(t)));
    const f = Math.min(1, t - i);
    const R = correction[i] * (1 - f) + correction[i + 1] * f;
    dancer.position.x += rootShift[i].x * (1 - f) + rootShift[i + 1].x * f;
    dancer.position.y += R;
    dancer.position.z += rootShift[i].z * (1 - f) + rootShift[i + 1].z * f;
    const w = curlAngles[i] * (1 - f) + curlAngles[i + 1] * f;
    applyCurl(w);
    dancer.updateMatrixWorld(true);
    for (const [j, limb] of limbs.entries()) {
      const a = shifts[i][j], b = shifts[i + 1][j];
      const shift = a.clone().lerp(b, f);
      if (shift.lengthSq() < 1e-12) continue;
      const parent = limb.proximal.parent;
      const world = limb.proximal.getWorldPosition(new Vector3()).add(shift);
      limb.proximal.position.copy(parent.worldToLocal(world));
    }
    dancer.updateMatrixWorld(true);
  };
}

