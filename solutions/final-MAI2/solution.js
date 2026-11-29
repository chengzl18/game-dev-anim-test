// Coding Agent 在这里实现台阶适配。长度单位为米，Y 轴向上。
export function createAdapter({ dancer, hips, steps, duration }) {
  const rootY = dancer.position.y;
  let previousOffset = 0;
  let baselineTerrain = null;

  const bones = [];
  dancer.traverse(node => {
    if (node.isBone) bones.push(node);
  });

  function stepAt(x, z) {
    let best = null;
    let bestDistance = Infinity;
    for (const step of steps) {
      const inRun = z >= Math.min(step.back, step.front) - 0.0005 &&
                    z <= Math.max(step.back, step.front) + 0.0005;
      const inWidth = x >= step.left - 0.0005 && x <= step.right + 0.0005;
      if (inRun && inWidth) return step;
      const centreZ = (step.back + step.front) * 0.5;
      const distance = Math.abs(z - centreZ);
      if (distance < bestDistance) {
        best = step;
        bestDistance = distance;
      }
    }
    return best;
  }

  function heightAt(x, z) {
    const step = stepAt(x, z);
    if (!step) return 0;
    const inRun = z >= Math.min(step.back, step.front) - 0.0005 &&
                  z <= Math.max(step.back, step.front) + 0.0005;
    const inWidth = x >= step.left - 0.0005 && x <= step.right + 0.0005;
    return inRun && inWidth ? step.height : 0;
  }

  function moveWorldY(node, targetY) {
    node.updateWorldMatrix(true, false);
    const world = node.getWorldPosition(node.position.clone());
    const delta = targetY - world.y;
    if (Math.abs(delta) < 0.000001) return;
    world.y = targetY;
    if (node.parent) {
      node.parent.worldToLocal(world);
      node.position.copy(world);
    } else {
      node.position.y = targetY;
    }
  }

  function moveWorldXZ(node, x, z) {
    node.updateWorldMatrix(true, false);
    const world = node.getWorldPosition(node.position.clone());
    world.x = x;
    world.z = z;
    if (node.parent) {
      node.parent.worldToLocal(world);
      node.position.copy(world);
    } else {
      node.position.x = x;
      node.position.z = z;
    }
  }

  const endEffectors = bones.filter(node =>
    /(?:left|right).*(?:hand|wrist|foot|toe)/i.test(node.name)
  );

  return function adapt({ time, dt }) {
    hips.updateWorldMatrix(true, false);
    const hipPosition = hips.getWorldPosition(hips.position.clone());
    const terrain = heightAt(hipPosition.x, hipPosition.z);
    if (baselineTerrain === null) baselineTerrain = terrain;

    let targetOffset = terrain - baselineTerrain;
    if (dt > 0) {
      const alpha = 1 - Math.exp(-20 * dt);
      targetOffset = previousOffset + (targetOffset - previousOffset) * alpha;
    }
    previousOffset = targetOffset;
    dancer.position.y = rootY + targetOffset;
    dancer.updateMatrixWorld(true);

    // Only load-bearing ends are corrected.  Movements below the tread are
    // removed, while the original bone rotations remain otherwise unchanged.
    for (const bone of endEffectors) {
      bone.updateWorldMatrix(true, false);
      const world = bone.getWorldPosition(bone.position.clone());
      const step = stepAt(world.x, world.z);
      if (!step) continue;
      const treadY = step.height;
      const isHand = /(?:hand|wrist)/i.test(bone.name);

      if (world.y < treadY - 0.001) {
        moveWorldY(bone, treadY + 0.001);
        bone.updateWorldMatrix(true, false);
      } else if (world.y >= treadY - 0.001 && world.y <= treadY + 0.001) {
        moveWorldY(bone, treadY + 0.001);
        bone.updateWorldMatrix(true, false);
      }

      if (isHand) {
        bone.updateWorldMatrix(true, false);
        const atSupport = bone.getWorldPosition(bone.position.clone());
        if (Math.abs(atSupport.y - treadY) < 0.025) {
          let x = atSupport.x;
          let z = atSupport.z;
          x = Math.max(step.left + 0.02, Math.min(step.right - 0.02, x));
          z = Math.max(Math.min(step.back, step.front) + 0.02,
                       Math.min(Math.max(step.back, step.front) - 0.02, z));
          moveWorldXZ(bone, x, z);
        }
      }
    }
  };
}
