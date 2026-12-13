import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { OutlinePass } from 'three/addons/postprocessing/OutlinePass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

const stage = document.getElementById('stage');
const canvas = document.getElementById('scene');
const loading = document.getElementById('loading');
const autoBtn = document.getElementById('autoBtn');
const resetBtn = document.getElementById('resetBtn');
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
} catch (error) {
  loading.innerHTML = '<b>WebGL 不可用</b><em>换一个支持 WebGL 的浏览器</em>';
  loading.classList.add('is-error');
  throw error;
}

const width = Math.max(1, stage.clientWidth);
const height = Math.max(1, stage.clientHeight);
const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
renderer.setPixelRatio(pixelRatio);
renderer.setSize(width, height, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.98;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, width / height, 0.01, 10);
const HOME_POS = new THREE.Vector3(0.16, 0.105, 0.95);
const HOME_TARGET = new THREE.Vector3(0, 0.0125, 0);
camera.position.copy(HOME_POS);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.copy(HOME_TARGET);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.enablePan = false;
controls.minDistance = 0.62;
controls.maxDistance = 1.5;
controls.minPolarAngle = Math.PI * 0.16;
controls.maxPolarAngle = Math.PI * 0.49;
controls.rotateSpeed = 0.62;
controls.zoomSpeed = 0.8;
controls.autoRotateSpeed = 0.55;
let autoRotate = !reduceMotion;
controls.autoRotate = autoRotate;

// ── warm paper studio backdrop ─────────────────────────────────────────────
function makeBackdrop() {
  const c = document.createElement('canvas');
  c.width = 1024; c.height = 1024;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 1024);
  g.addColorStop(0, '#E8DCCD');
  g.addColorStop(0.55, '#D2C1AC');
  g.addColorStop(1, '#B7A18A');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 1024, 1024);
  const halo = ctx.createRadialGradient(512, 430, 40, 512, 430, 430);
  halo.addColorStop(0, 'rgba(255,248,238,0.42)');
  halo.addColorStop(0.55, 'rgba(255,246,234,0.18)');
  halo.addColorStop(1, 'rgba(255,248,238,0)');
  ctx.fillStyle = halo; ctx.fillRect(0, 0, 1024, 1024);
  const mint = ctx.createRadialGradient(512, 820, 30, 512, 820, 420);
  mint.addColorStop(0, 'rgba(53,240,176,0.16)');
  mint.addColorStop(1, 'rgba(53,240,176,0)');
  ctx.fillStyle = mint; ctx.fillRect(0, 0, 1024, 1024);
  const vignette = ctx.createRadialGradient(512, 470, 260, 512, 470, 700);
  vignette.addColorStop(0, 'rgba(10,20,32,0)');
  vignette.addColorStop(1, 'rgba(74,54,38,0.18)');
  ctx.fillStyle = vignette; ctx.fillRect(0, 0, 1024, 1024);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
scene.background = makeBackdrop();

const pmrem = new THREE.PMREMGenerator(renderer);
const envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
scene.environment = envRT.texture;
scene.environmentIntensity = 0.22;

// ── soft studio lights ─────────────────────────────────────────────────────
scene.add(new THREE.HemisphereLight(0xfff6e8, 0xcfc0ad, 0.95));
scene.add(new THREE.AmbientLight(0xffffff, 0.06));

const key = new THREE.DirectionalLight(0xfff2e2, 2.8);
key.position.set(0.62, 0.62, 0.52);
key.target.position.set(0, 0.012, 0);
key.castShadow = true;
key.shadow.mapSize.set(2048, 2048);
key.shadow.camera.near = 0.05;
key.shadow.camera.far = 3;
key.shadow.camera.left = -0.38;
key.shadow.camera.right = 0.38;
key.shadow.camera.top = 0.42;
key.shadow.camera.bottom = -0.24;
key.shadow.bias = -0.0002;
key.shadow.normalBias = 0.004;
key.shadow.radius = 5;
scene.add(key, key.target);

const fill = new THREE.DirectionalLight(0xa9e6ff, 0.45);
fill.position.set(-0.62, 0.34, 0.42);
scene.add(fill);

const rim = new THREE.DirectionalLight(0x9ef2d8, 1.35);
rim.position.set(-0.42, 0.46, -0.58);
scene.add(rim);

const rim2 = new THREE.DirectionalLight(0x35f0b0, 0.75);
rim2.position.set(0.52, 0.22, -0.42);
scene.add(rim2);

const under = new THREE.PointLight(0x35f0b0, 0.22, 1.2, 2);
under.position.set(0, -0.08, 0.30);
scene.add(under);

// ── platform / floor ───────────────────────────────────────────────────────
const platformMat = new THREE.MeshStandardMaterial({ color: 0xcbb9a5, roughness: 0.55, metalness: 0.04 });
const platform = new THREE.Mesh(new THREE.CylinderGeometry(0.23, 0.238, 0.012, 72), platformMat);
platform.position.y = -0.173;
platform.receiveShadow = true;
platform.castShadow = true;
scene.add(platform);

const ring = new THREE.Mesh(
  new THREE.TorusGeometry(0.228, 0.0012, 8, 72),
  new THREE.MeshBasicMaterial({ color: 0x0d6e8c, transparent: true, opacity: 0.38, depthWrite: false })
);
ring.rotation.x = Math.PI / 2;
ring.position.y = -0.1665;
scene.add(ring);

const shadowCatcher = new THREE.Mesh(
  new THREE.CircleGeometry(0.43, 72),
  new THREE.ShadowMaterial({ color: 0x3a2a1c, opacity: 0.24 })
);
shadowCatcher.rotation.x = -Math.PI / 2;
shadowCatcher.position.y = -0.1668;
shadowCatcher.receiveShadow = true;
scene.add(shadowCatcher);

const glowMat = new THREE.ShaderMaterial({
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  uniforms: { uColor: { value: new THREE.Color(0x35f0b0) }, uOpacity: { value: 0.11 } },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: 'varying vec2 vUv; uniform vec3 uColor; uniform float uOpacity; void main(){ float d = length(vUv - 0.5) * 2.0; float a = smoothstep(1.0, 0.04, d); gl_FragColor = vec4(uColor, a * uOpacity); }',
});
const glow = new THREE.Mesh(new THREE.CircleGeometry(0.21, 64), glowMat);
glow.rotation.x = -Math.PI / 2;
glow.position.y = -0.1666;
scene.add(glow);

// ── outline composite ──────────────────────────────────────────────────────
let composer = null;
let outlinePass = null;
try {
  composer = new EffectComposer(renderer);
  composer.setPixelRatio(pixelRatio);
  composer.setSize(width, height);
  const renderPass = new RenderPass(scene, camera);
  outlinePass = new OutlinePass(new THREE.Vector2(width, height), scene, camera);
  outlinePass.edgeStrength = 2.8;
  outlinePass.edgeGlow = 0;
  outlinePass.edgeThickness = 1.2;
  outlinePass.visibleEdgeColor.set(0x0a1420);
  outlinePass.hiddenEdgeColor.set(0x0a1420);
  outlinePass.pulsePeriod = 0;
  composer.addPass(renderPass);
  composer.addPass(outlinePass);
  composer.addPass(new OutputPass());
} catch (error) {
  console.warn('[zxy-3d] outline composer unavailable', error);
  composer = null;
}

// ── model ──────────────────────────────────────────────────────────────────
let model = null;
const loader = new GLTFLoader();
loader.load('mascot-3d-v2.glb', (gltf) => {
  model = gltf.scene;
  model.name = 'ZhangXiaoyou_3D_V2';
  model.traverse((object) => {
    if (!object.isMesh) return;
    object.castShadow = true;
    object.receiveShadow = true;
    if (object.material) {
      object.material.envMapIntensity = 0.7;
      if (object.material.map) object.material.map.colorSpace = THREE.SRGBColorSpace;
    }
  });
  scene.add(model);
  if (outlinePass) outlinePass.selectedObjects = [model];
  const box = new THREE.Box3().setFromObject(model);
  const center = box.getCenter(new THREE.Vector3());
  controls.target.set(0, center.y, 0);
  controls.update();
  loading.classList.add('is-hidden');
}, (event) => {
  if (!event.total) return;
  const pct = Math.min(99, Math.round((event.loaded / event.total) * 100));
  const em = loading.querySelector('em');
  if (em) em.textContent = 'LOADING MESHES · ' + pct + '%';
}, (error) => {
  console.error('[zxy-3d] model load failed', error);
  loading.innerHTML = '<b>模型没载入</b><em>请刷新，或确认 mascot-3d-v2.glb 在同目录</em>';
  loading.classList.add('is-error');
});

// ── ui ──────────────────────────────────────────────────────────────────────
function setAuto(value) {
  autoRotate = value;
  controls.autoRotate = value;
  autoBtn.classList.toggle('is-active', value);
  autoBtn.setAttribute('aria-pressed', String(value));
  const label = autoBtn.querySelector('span');
  if (label) label.textContent = value ? '自动旋转' : '已暂停';
}
setAuto(autoRotate);
autoBtn.addEventListener('click', () => setAuto(!autoRotate));
resetBtn.addEventListener('click', () => {
  camera.position.copy(HOME_POS);
  controls.target.copy(HOME_TARGET);
  controls.update();
});

// ── resize + loop ───────────────────────────────────────────────────────────
const resize = () => {
  const w = stage.clientWidth, h = stage.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  if (composer) {
    composer.setSize(w, h);
    if (outlinePass) outlinePass.resolution.set(w, h);
  }
};
const observer = new ResizeObserver(resize);
observer.observe(stage);
resize();

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const time = clock.getElapsedTime();
  if (model && !reduceMotion) model.position.y = Math.sin((time * Math.PI * 2) / 2.8) * 0.0022;
  controls.update();
  if (composer) composer.render();
  else renderer.render(scene, camera);
});
