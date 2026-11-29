import * as THREE from 'three';
import { GLTFLoader } from './GLTFLoader.js';
import fs from 'node:fs';
import path from 'node:path';

const glbPath = process.argv[2];
const buffer = fs.readFileSync(glbPath);
const ab = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
const loader = new GLTFLoader();
const gltf = await loader.parseAsync(ab, '');
const dancer = gltf.scene;
const animations = gltf.animations;

const steps = [];
for (let i = 0; i < 11; i++) {
  const height = (i + 1) * 0.10;
  const back = (4.5 - i) * 0.32, front = (5.5 - i) * 0.32;
  steps.push(Object.freeze({ left: -2.3, right: 2.3, back, front, height }));
}

const mixer = new THREE.AnimationMixer(dancer);
const action = mixer.clipAction(animations[0]).play();
const duration = action.getClip().duration;
mixer.update(0);
const center = new THREE.Box3().setFromObject(dancer, true).getCenter(new THREE.Vector3());
dancer.position.set(-center.x, 0.6, -center.z);
dancer.updateMatrixWorld(true);
let hips;
const nodes = [];
dancer.traverse(n => {
  if (n.isBone && /hips$/i.test(n.name)) hips = n;
});
dancer.traverse(node => {
  nodes.push({ node, position: node.position.clone(), rotation: node.quaternion.clone(), scale: node.scale.clone() });
});

console.log('duration', duration, 'frameRate', action.getClip().results, 'tracks', animations[0].tracks.length);
console.log('node count', nodes.length);
console.log('bones:');
for (const { node } of nodes) if (node.isBone) console.log('  ', node.name, node.parent ? node.parent.name : '-', 'children', node.children.map(c=>c.name).join(','));
console.log('meshes:');
for (const { node } of nodes) if (node.isMesh) console.log('  ', node.name, 'parent', node.parent.name, 'skinned', !!node.isSkinnedMesh, 'verts', node.geometry.attributes.position.count, 'hasSkinIndex', !!node.geometry.attributes.skinIndex);

// dump a pose per time
const times = [];
for (let t = 0; t <= duration + 1e-9; t += 1 / 60) times.push(Math.min(t, duration));

function pose(time) {
  for (const s of nodes) { s.node.position.copy(s.position); s.node.quaternion.copy(s.rotation); s.node.scale.copy(s.scale); }
  action.time = time; mixer.update(0);
  for (const s of nodes) { s.position.copy(s.node.position); s.rotation.copy(s.node.quaternion); s.scale.copy(s.node.scale); }
  dancer.updateMatrixWorld(true);
}

const out = [];
for (const t of times) {
  pose(t);
  const row = { t };
  for (const { node } of nodes) {
    if (!node.isBone) continue;
    node.getWorldPosition(new THREE.Vector3());
    const p = node.getWorldPosition(new THREE.Vector3());
    const q = node.getWorldQuaternion(new THREE.Quaternion());
    row[node.name] = { p: [p.x, p.y, p.z], q: [q.x, q.y, q.z, q.w] };
  }
  out.push(row);
}
fs.writeFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.slice(1)), 'poses.json'), JSON.stringify({ duration, steps, times, out }));
console.log('frames', out.length);
