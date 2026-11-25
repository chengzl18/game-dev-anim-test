import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import { makeGrounding } from './grounding.js';

const canvas = document.querySelector('canvas');
const status = document.querySelector('#status');
const toggle = document.querySelector('#toggle');
const seek = document.querySelector('#seek');
const readout = document.querySelector('output');

async function start() {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xe5e4df);
  scene.fog = new THREE.FogExp2(0xe5e4df, 0.052);
  const camera = new THREE.PerspectiveCamera(37, 1, 0.05, 100);
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.enablePan = false;
  controls.minDistance = 2.5;
  controls.maxDistance = 13;
  controls.maxPolarAngle = Math.PI * 0.48;
  scene.add(new THREE.HemisphereLight(0xfff5db, 0xbac7c5, 2));
  const sun = new THREE.DirectionalLight(0xfff1d4, 2.8);
  sun.position.set(-3, 7, 4);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6 });
  sun.shadow.normalBias = 0.008;
  scene.add(sun);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(150, 150),
    new THREE.MeshStandardMaterial({ color: 0xc3c4bb }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  const rise = 0.10, depth = 0.32;
  const steps = [];
  const stone = new THREE.MeshStandardMaterial({ color: 0x858e89, roughness: 0.93 });

  let front = 5.5 * depth;
  for (let i = 1; i <= 11; i++) {
    const height = i * rise;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(4.6, height, depth), stone);
    mesh.position.set(0, height / 2, front - depth / 2);
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    steps.push({ left: -2.3, right: 2.3, back: front - depth, front, height });
    front -= depth;
  }

  const gltf = await new GLTFLoader().loadAsync('./Breakdance%20Freeze%20Var%202.glb');
  const dancer = gltf.scene;
  scene.add(dancer);
  dancer.traverse(mesh => {
    if (mesh.isMesh) {
      mesh.castShadow = true;
      mesh.frustumCulled = false;
    }
  });
  const mixer = new THREE.AnimationMixer(dancer);
  const action = mixer.clipAction(gltf.animations[0]).play();
  const duration = action.getClip().duration;
  mixer.update(0);
  const bounds = new THREE.Box3().setFromObject(dancer, true);
  const center = bounds.getCenter(new THREE.Vector3());
  dancer.position.set(-center.x, 0, -center.z);
  const ground = makeGrounding(dancer, steps);
  const marker = new THREE.Mesh(new THREE.RingGeometry(0.046, 0.064, 32),
    new THREE.MeshBasicMaterial({ color: 0xe6ff49, polygonOffset: true, polygonOffsetFactor: -2 }));
  marker.rotation.x = -Math.PI / 2;
  scene.add(marker);
  let lastPose = -1;
  controls.target.set(0, 6 * rise + 0.52, 0);
  function resize() {
    const { clientWidth: w, clientHeight: h } = canvas;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
  }
  resize();
  camera.position.copy(controls.target).add(new THREE.Vector3(3.2, 2.05, 4.1)
    .multiplyScalar(Math.max(1, 0.91 / camera.aspect)));
  window.addEventListener('resize', resize);
  toggle.disabled = seek.disabled = false;
  status.hidden = true;
  toggle.onclick = () => {
    action.paused = !action.paused;
    toggle.textContent = action.paused ? '播放' : '暂停';
  };
  seek.max = duration;
  seek.oninput = () => {
    action.time = Math.min(Number(seek.value), duration - 0.00001);
    mixer.update(0);
  };
  let previous = performance.now();
  renderer.setAnimationLoop(now => {
    mixer.update(Math.max(0, Math.min((now - previous) / 1000, 0.1)));
    previous = now;
    if (action.time !== lastPose) {
      marker.position.copy(ground());
      lastPose = action.time;
    }
    seek.value = action.time;
    readout.value = action.time.toFixed(1) + ' / ' + duration.toFixed(1) + ' s';
    controls.update();
    renderer.render(scene, camera);
  });
}

start().catch(error => {
  status.textContent = '场景加载失败：' + error.message;
  console.error(error);
});

