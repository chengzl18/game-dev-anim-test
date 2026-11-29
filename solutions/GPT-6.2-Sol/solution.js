// Height of the original floor in the adapted pose, sampled every 0.1 s.
// The curve follows the foot contacts, then holds steady through the hand freeze.
const pelvisHeights = [
  .619, .634, .666, .693, .701, .695, .671, .617, .547, .482,
  .384, .276, .218, .184, .148, .125, .166, .271, .357, .386,
  .390, .390, .390, .390, .390, .390, .390, .390, .390, .390,
  .390, .390, .387, .377, .341, .299, .289, .316, .403, .505,
  .558, .544, .472, .399, .364, .331, .292, .264, .243, .236,
];

const clearance = .00025;
const palmMargin = .021;
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const smooth = value => {
  const t = clamp(value, 0, 1);
  return t * t * (3 - 2 * t);
};

function pelvisHeight(time) {
  const sample = clamp(time * 10, 0, pelvisHeights.length - 1);
  const i = Math.min(Math.floor(sample), pelvisHeights.length - 2);
  const t = sample - i;
  const a = pelvisHeights[i];
  const b = pelvisHeights[i + 1];
  const m = i ? (b - pelvisHeights[i - 1]) * .5 : 0;
  const n = i + 2 < pelvisHeights.length ? (pelvisHeights[i + 2] - a) * .5 : 0;
  return a + t * (m + t * (3 * (b - a) - 2 * m - n + t * (2 * (a - b) + m + n)));
}

function belongsTo(bone, root) {
  for (let node = bone; node; node = node.parent) {
    if (node === root) return true;
  }
  return false;
}

// Record skin weights so a final world-space correction can account for
// vertices shared by the wrist/forearm or foot/shin.
function bindContacts(mesh, limbs) {
  const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
  const owners = mesh.skeleton.bones.map(bone =>
    limbs.findIndex(limb => belongsTo(bone, limb.end)));
  const vertices = [];
  for (let i = 0; i < position.count; i++) {
    const weights = [0, 0, 0, 0];
    for (const component of ['getX', 'getY', 'getZ', 'getW']) {
      const owner = owners[skinIndex[component](i)];
      if (owner >= 0) weights[owner] += skinWeight[component](i);
    }
    const weight = Math.max(...weights);
    if (weight < .5) continue;
    const limb = limbs[weights.indexOf(weight)];
    const key = [position.getX(i), position.getY(i), position.getZ(i), weight].join(',');
    let vertex = limb.byPosition.get(key);
    if (!vertex) {
      vertex = { index: i, weight, point: limb.end.position.clone(), limb };
      limb.byPosition.set(key, vertex);
      limb.vertices.push(vertex);
    }
    vertices[i] = vertex;
  }

  // At a riser the deepest point on a face can be between two vertices.
  const indices = mesh.geometry.index;
  const count = indices ? indices.count : position.count;
  const seen = new Set();
  for (let i = 0; i < count; i += 3) {
    for (let k = 0; k < 3; k++) {
      const a = vertices[indices ? indices.getX(i + k) : i + k];
      const b = vertices[indices ? indices.getX(i + (k + 1) % 3) : i + (k + 1) % 3];
      if (!a || !b || a === b || a.limb !== b.limb) continue;
      const key = Math.min(a.index, b.index) + '/' + Math.max(a.index, b.index);
      if (seen.has(key)) continue;
      seen.add(key);
      a.limb.edges.push([a, b]);
    }
  }
}

function measure(mesh, limb) {
  let bottom = Infinity;
  for (const vertex of limb.vertices) {
    mesh.getVertexPosition(vertex.index, vertex.point).applyMatrix4(mesh.matrixWorld);
    bottom = Math.min(bottom, vertex.point.y);
  }
  return bottom;
}

function verticalShift(limb, steps, useWeights, approach = 0) {
  let shift = -Infinity;
  for (const { point, weight } of limb.vertices) {
    let height = 0;
    for (const step of steps) {
      if (point.x < step.left || point.x > step.right || point.z < step.back) continue;
      if (point.z <= step.front) height = Math.max(height, step.height);
      else if (approach && point.z < step.front + approach) {
        // Ease in clearance on the downhill side of each riser.
        height = Math.max(height, step.height -
          step.rise * smooth((point.z - step.front) / approach));
      }
    }
    shift = Math.max(shift, (height + clearance - point.y) / (useWeights ? weight : 1));
  }

  for (const [a, b] of limb.edges) {
    const dz = b.point.z - a.point.z;
    if (Math.abs(dz) < 1e-8) continue;
    const low = Math.min(a.point.y, b.point.y);
    for (const step of steps) {
      const minShift = useWeights && shift > 0 ? shift * Math.min(a.weight, b.weight) : shift;
      if (low + minShift >= step.height + clearance) continue;
      for (const edge of step.edges) {
        const t = (edge - a.point.z) / dz;
        if (t <= 0 || t >= 1) continue;
        const x = a.point.x + t * (b.point.x - a.point.x);
        if (x < step.left || x > step.right) continue;
        const y = a.point.y + t * (b.point.y - a.point.y);
        const weight = useWeights ? a.weight + t * (b.weight - a.weight) : 1;
        shift = Math.max(shift, (step.height + clearance - y) / weight);
      }
    }
  }
  return shift;
}

export function createAdapter({ dancer, hips, steps }) {
  const bones = new Map();
  let mesh;
  dancer.traverse(node => {
    if (node.isBone) bones.set(node.name.split(/[:_]/).pop().replace(/^mixamorig/, ''), node);
    if (node.isSkinnedMesh && node.name === 'Alpha_Surface') mesh = node;
  });
  const limbs = [];
  for (const side of ['Left', 'Right']) {
    for (const [upper, lower, end] of [['UpLeg', 'Leg', 'Foot'], ['Arm', 'ForeArm', 'Hand']]) {
      const limb = {
        upper: bones.get(side + upper), lower: bones.get(side + lower),
        end: bones.get(side + end), finger: bones.get(side + 'HandMiddle1'),
        hand: end === 'Hand', right: side === 'Right',
        vertices: [], edges: [], byPosition: new Map(),
      };
      if (limb.upper && limb.lower && limb.end) limbs.push(limb);
    }
  }
  if (!mesh || !steps.length) return () => {};
  bindContacts(mesh, limbs);
  const treads = steps.map(step => ({
    ...step, edges: [step.back, step.front], rise: step.height - Math.max(0, ...steps
      .filter(next => Math.abs(next.back - step.front) < 1e-6).map(next => next.height)),
  }));
  const handTread = treads.find(step => step.back < .75 && step.front > .75);

  const v = () => hips.position.clone().set(0, 0, 0);
  const q = () => hips.quaternion.clone().identity();
  const a = v(), b = v(), c = v(), axis = v(), pole = v(), knee = v();
  const target = v(), from = v(), to = v(), world = v(), palm = v();
  const endRotation = q(), swing = q(), local = q(), parentRotation = q();

  function aim(bone, child, destination) {
    bone.getWorldPosition(world);
    child.getWorldPosition(from).sub(world).normalize();
    to.copy(destination).sub(world).normalize();
    swing.setFromUnitVectors(from, to);
    bone.getWorldQuaternion(local).premultiply(swing);
    bone.parent.getWorldQuaternion(parentRotation).invert();
    bone.quaternion.copy(parentRotation.multiply(local)).normalize();
    bone.updateWorldMatrix(false, true);
  }

  function move(limb, dx, dy, dz) {
    const { upper, lower, end } = limb;
    upper.getWorldPosition(a);
    lower.getWorldPosition(b);
    end.getWorldPosition(c);
    end.getWorldQuaternion(endRotation);
    const l1 = a.distanceTo(b);
    const l2 = b.distanceTo(c);
    target.copy(c);
    target.x += dx;
    target.y += dy;
    target.z += dz;
    axis.copy(target).sub(a).normalize();
    pole.copy(b).sub(a);
    pole.addScaledVector(axis, -pole.dot(axis));
    if (pole.lengthSq() < 1e-9) {
      pole.set(Math.abs(axis.x) < .8 ? 1 : 0, 1, 0);
      pole.addScaledVector(axis, -pole.dot(axis));
    }
    pole.normalize();
    const length = clamp(a.distanceTo(target), Math.abs(l1 - l2) + 1e-5, l1 + l2 - 1e-5);
    const along = (l1 * l1 - l2 * l2 + length * length) / (2 * length);
    knee.copy(a).addScaledVector(axis, along)
      .addScaledVector(pole, Math.sqrt(Math.max(0, l1 * l1 - along * along)));
    target.copy(a).addScaledVector(axis, length);
    aim(upper, lower, knee);
    aim(lower, end, target);
    end.parent.getWorldQuaternion(parentRotation).invert();
    end.quaternion.copy(parentRotation.multiply(endRotation)).normalize();
    end.updateWorldMatrix(false, true);
  }

  function translateEnd(end, dx, dy, dz) {
    end.getWorldPosition(world);
    world.x += dx;
    world.y += dy;
    world.z += dz;
    end.position.copy(end.parent.worldToLocal(world));
    end.updateWorldMatrix(false, true);
  }

  function palmCenter(limb) {
    limb.end.getWorldPosition(palm);
    if (limb.finger) palm.lerp(limb.finger.getWorldPosition(world), .55);
    return palm;
  }

  return function adapt({ time }) {
    dancer.position.y = pelvisHeight(time);
    dancer.updateMatrixWorld(true);

    let lowestFoot = Infinity;
    for (const limb of limbs) {
      limb.rawBottom = measure(mesh, limb) - dancer.position.y;
      if (!limb.hand) lowestFoot = Math.min(lowestFoot, limb.rawBottom);
    }
    const handLoad = smooth((time - 1.54) / .16) * smooth((3.61 - time) / .16);

    const footRelease = handLoad * smooth((2 - time) / .2);

    for (const limb of limbs) {
      if (!limb.vertices.length) continue;
      const onHand = limb.hand && limb.right && handTread && handLoad > 0;
      const load = limb.hand ? (onHand ? handLoad : 0) :
        (1 - smooth((limb.rawBottom - lowestFoot - .018) / .035)) *
        (1 - smooth((limb.rawBottom - .036) / .05)) * (1 - footRelease);
      let dx = 0, dz = 0;
      if (onHand) {
        const center = palmCenter(limb);
        dx = (clamp(center.x, handTread.left + palmMargin, handTread.right - palmMargin) - center.x) * load;
        dz = (clamp(center.z, handTread.back + palmMargin, handTread.front - palmMargin) - center.z) * load;
        for (const { point, weight } of limb.vertices) {
          point.x += dx * weight;
          point.z += dz * weight;
        }
      }

      const exact = verticalShift(limb, treads, false);
      const guarded = load < 1 ? verticalShift(limb, treads, false, .025) : exact;
      let dy = Math.max(0, guarded) * (1 - load) + exact * load;
      if (onHand) {
        const floorContact = handTread.height + clearance - (limb.rawBottom + dancer.position.y);
        dy += (Math.max(exact, floorContact) - exact) * load;
      }
      if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) > 1e-5) move(limb, dx, dy, dz);

      // Fully extended limbs can run out of IK reach. Resolve any remaining
      // clearance in skin space, where partial influences still matter.
      if (onHand && load > .99) {
        const center = palmCenter(limb);
        dx = clamp(center.x, handTread.left + palmMargin, handTread.right - palmMargin) - center.x;
        dz = clamp(center.z, handTread.back + palmMargin, handTread.front - palmMargin) - center.z;
        if (Math.abs(dx) + Math.abs(dz) > 1e-6) translateEnd(limb.end, dx, 0, dz);
      }
      measure(mesh, limb);
      const residual = verticalShift(limb, treads, true);
      const correction = residual >= 0 ? residual : residual * load;
      if (Math.abs(correction) > 1e-6) translateEnd(limb.end, 0, correction, 0);
    }
  };
}




