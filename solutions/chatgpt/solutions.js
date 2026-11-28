import { Vector3 } from 'three';

// Clip a convex polygon against one vertical plane, keeping boundary points.
function clip(input, count, output, axis, boundary, sign) {
  let size = 0;
  let a = input[count - 1];
  for (let i = 0; i < count; i++) {
    const b = input[i];
    const da = sign * (a[axis] - boundary);
    const db = sign * (b[axis] - boundary);
    if ((da < 0) !== (db < 0)) {
      output[size++].lerpVectors(a, b, da / (da - db));
    }
    if (db >= 0) output[size++].copy(b);
    a = b;
  }
  return size;
}

export function createAdapter({ dancer, steps }) {
  const meshes = [];
  dancer.traverse(mesh => {
    if (!mesh.isMesh) return;
    const count = mesh.geometry.attributes.position.count;
    meshes.push({ mesh, vertices: Array.from({ length: count }, () => new Vector3()) });
  });
  const buffer = () => Array.from({ length: 9 }, () => new Vector3());
  const p = buffer(), q = buffer();
  const point = new Vector3();
  const highest = Math.max(...steps.map(s => s.height));

  return function groundPose() {
    dancer.position.y = 0;
    dancer.updateMatrixWorld(true);
    let lift = -Infinity;
    function support(v, height) {
      if (height - v.y > lift) {
        lift = height - v.y;
        point.set(v.x, height, v.z);
      }
    }
    for (const { mesh, vertices } of meshes) {
      for (let i = 0; i < vertices.length; i++) {
        const v = mesh.getVertexPosition(i, vertices[i]).applyMatrix4(mesh.matrixWorld);
        support(v, 0);
        for (const s of steps) {
          if (v.x >= s.left && v.x <= s.right && v.z >= s.back && v.z <= s.front)
            support(v, s.height);
        }
      }
      const indices = mesh.geometry.index?.array;
      const count = indices?.length ?? vertices.length;
      for (let i = 0; i < count; i += 3) {
        const a = vertices[indices ? indices[i] : i];
        const b = vertices[indices ? indices[i+1] : i+1];
        const c = vertices[indices ? indices[i+2] : i+2];
        const low = Math.min(a.y, b.y, c.y);
        if (highest - low <= lift) continue;
        const xmin = Math.min(a.x,b.x,c.x), xmax = Math.max(a.x,b.x,c.x);
        const zmin = Math.min(a.z,b.z,c.z), zmax = Math.max(a.z,b.z,c.z);
        for (const s of steps) {
          if (s.height - low <= lift || xmin > s.right || xmax < s.left ||
              zmin > s.front || zmax < s.back) continue;
          // The minimum over the overlapping triangle lies at a clipped vertex.
          p[0].copy(a); p[1].copy(b); p[2].copy(c);
          let n = clip(p, 3, q, 'z', s.back, 1);
          if (n) n = clip(q, n, p, 'z', s.front, -1);
          if (n) n = clip(p, n, q, 'x', s.left, 1);
          if (n) n = clip(q, n, p, 'x', s.right, -1);
          for (let j = 0; j < n; j++) support(p[j], s.height);
        }
      }
    }
    dancer.position.y = lift;
    return point;
  };
}
