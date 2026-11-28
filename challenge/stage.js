import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const ADAPTER_FILES = ['solutions.js', 'solution.js'];

async function loadSolution(solution) {
  if (solution === 'default') return import('./solution.js');
  const folder = new URL(`../solutions/${solution}/`, import.meta.url);
  for (const file of ADAPTER_FILES) {
    const url = new URL(file, folder);
    const response = await fetch(url, {method: 'HEAD'});
    if (response.ok) return import(url.href);
  }
  throw new Error(`找不到 solutions/${solution}/solutions.js 或 solution.js`);
}

export async function createStage() {
  const solution = new URLSearchParams(window.location.search).get('solution') || 'default';
  if (!/^(?!\.)[a-zA-Z0-9_.-]+$/.test(solution)) throw new Error('无效的解答名称');
  const { createAdapter } = await loadSolution(solution);
  if (typeof createAdapter !== 'function')
    throw new Error(`解答 ${solution} 没有导出 createAdapter`);
  const scene = new THREE.Scene();
  const stone = new THREE.MeshStandardMaterial({ color: 0x858e89, roughness: 0.93 });
  const steps = [];
  for (let i = 0; i < 11; i++) {
    const height = (i + 1) * 0.10;
    const back = (4.5 - i) * 0.32, front = (5.5 - i) * 0.32;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(4.6, height, front - back), stone);
    mesh.position.set(0, height / 2, (back + front) / 2);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    steps.push(Object.freeze({ left: -2.3, right: 2.3, back, front, height }));
  }
  Object.freeze(steps);
  const url = new URL('./Breakdance Freeze Var 2.glb', import.meta.url);
  const { scene: dancer, animations } = await new GLTFLoader().loadAsync(url.href);
  scene.add(dancer);
  const mixer = new THREE.AnimationMixer(dancer);
  const action = mixer.clipAction(animations[0]).play();
  const duration = action.getClip().duration;
  mixer.update(0);
  const center = new THREE.Box3().setFromObject(dancer, true).getCenter(new THREE.Vector3());
  dancer.position.set(-center.x, 0.6, -center.z);
  dancer.updateMatrixWorld(true);
  const nodes = [];
  let hips;
  dancer.traverse(node => {
    if (node.isMesh) {
      node.castShadow = true;
      node.frustumCulled = false;
    }
    if (node.isBone && /hips$/i.test(node.name)) hips = node;
    nodes.push({ node, position: node.position.clone(),
      rotation: node.quaternion.clone(), scale: node.scale.clone() });
  });
  if (!hips) throw new Error('模型缺少 Hips 骨骼');
  const adapt = createAdapter({ dancer, hips, steps, duration });
  function pose(time, dt, sampleOriginal) {
    // Restore the previous unmodified pose so procedural offsets never accumulate.
    for (const state of nodes) {
      state.node.position.copy(state.position);
      state.node.quaternion.copy(state.rotation);
      state.node.scale.copy(state.scale);
    }
    action.time = time;
    mixer.update(0);
    for (const state of nodes) {
      state.position.copy(state.node.position);
      state.rotation.copy(state.node.quaternion);
      state.scale.copy(state.node.scale);
    }
    dancer.updateMatrixWorld(true);
    const rawHips = hips.getWorldPosition(new THREE.Vector3());
    if (sampleOriginal) sampleOriginal();
    adapt({ time, dt });
    dancer.updateMatrixWorld(true);
    return rawHips;
  }
  return { scene, dancer, hips, steps, duration, pose };
}
