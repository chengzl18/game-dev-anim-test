import * as THREE from 'three';
import { createStage } from './stage.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';



const canvas = document.querySelector('canvas');
const status = document.querySelector('#status');
const toggle = document.querySelector('#toggle');
const seek = document.querySelector('#seek');
const readout = document.querySelector('output');

async function start() {
  const embedded = document.documentElement.classList.contains('embedded');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, embedded ? 1 : 2));
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const { scene, duration, pose } = await createStage();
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
  sun.shadow.mapSize.setScalar(embedded ? 1024 : 2048);
  Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6 });
  sun.shadow.normalBias = 0.008;
  scene.add(sun);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(150, 150),
    new THREE.MeshStandardMaterial({ color: 0xc3c4bb }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  scene.add(floor);

  let paused = false;
  let time = 0;
  let dirty = true;
  controls.target.set(0, 1.12, 0);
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
    paused = !paused;
    toggle.textContent = paused ? '播放' : '暂停';
  };
  seek.max = duration;
  seek.oninput = () => {
    time = Math.min(Number(seek.value), duration - 0.00001);
    dirty = true;
  };
  let previous = performance.now();
  renderer.setAnimationLoop(now => {
    const dt = Math.max(0, (now - previous) / 1000);
    previous = now;
    if (!paused && !dirty) {
      time += dt;
      if (time >= duration) {
        time %= duration;
        dirty = true;
      }
    }
    if (!paused || dirty) pose(time, dirty ? 0 : dt);
    dirty = false;
    seek.value = time;
    readout.value = time.toFixed(1) + ' / ' + duration.toFixed(1) + ' s';
    controls.update();
    renderer.render(scene, camera);
  });
}

start().catch(error => {
  status.textContent = '场景加载失败：' + error.message;
  console.error(error);
});

