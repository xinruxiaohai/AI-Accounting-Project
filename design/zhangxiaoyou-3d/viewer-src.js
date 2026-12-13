import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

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

const initialWidth = Math.max(1, stage.clientWidth);
const initialHeight = Math.max(1, stage.clientHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(initialWidth, initialHeight, false);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, initialWidth / initialHeight, 0.01, 10);
const HOME_POS = new THREE.Vector3(0, 0.11, 1.02);
const HOME_TARGET = new THREE.Vector3(0, 0.032, 0);
camera.position.copy(HOME_POS);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.copy(HOME_TARGET);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.enablePan = false;
controls.minDistance = 0.66;
controls.maxDistance = 1.55;
controls.minPolarAngle = Math.PI * 0.17;
controls.maxPolarAngle = Math.PI * 0.50;
controls.rotateSpeed = 0.62;
controls.zoomSpeed = 0.8;
controls.autoRotateSpeed = 0.72;
let autoRotate = !reduceMotion;
controls.autoRotate = autoRotate;

// ── lights ──────────────────────────────────────────────────────────────────
scene.add(new THREE.HemisphereLight(0xdff6ff, 0x061018, 1.0));
scene.add(new THREE.AmbientLight(0xffffff, 0.12));

const key = new THREE.DirectionalLight(0xfff2e4, 2.35);
key.position.set(0.50, 0.72, 0.55);
key.target.position.set(0, 0.03, 0);
key.castShadow = true;
key.shadow.mapSize.set(2048, 2048);
key.shadow.camera.near = 0.05;
key.shadow.camera.far = 3;
key.shadow.camera.left = -0.36;
key.shadow.camera.right = 0.36;
key.shadow.camera.top = 0.40;
key.shadow.camera.bottom = -0.22;
key.shadow.bias = -0.0002;
key.shadow.normalBias = 0.004;
key.shadow.radius = 4;
scene.add(key, key.target);

const fill = new THREE.DirectionalLight(0x9fe6ff, 0.82);
fill.position.set(-0.55, 0.30, 0.38);
scene.add(fill);

const rim = new THREE.DirectionalLight(0x35f0b0, 1.65);
rim.position.set(0.26, 0.38, -0.66);
scene.add(rim);

const under = new THREE.PointLight(0x35f0b0, 0.16, 1.2, 2);
under.position.set(0, -0.10, 0.30);
scene.add(under);

// ── stage floor ─────────────────────────────────────────────────────────────
const platformMat = new THREE.MeshStandardMaterial({ color: 0x0a2237, roughness: 0.55, metalness: 0.18 });
const platform = new THREE.Mesh(new THREE.CylinderGeometry(0.215, 0.228, 0.012, 64), platformMat);
platform.position.y = -0.154;
platform.receiveShadow = true;
platform.castShadow = true;
scene.add(platform);

const ring = new THREE.Mesh(
  new THREE.TorusGeometry(0.214, 0.0014, 8, 64),
  new THREE.MeshBasicMaterial({ color: 0x35f0b0, transparent: true, opacity: 0.42, depthWrite: false })
);
ring.rotation.x = Math.PI / 2;
ring.position.y = -0.1472;
scene.add(ring);

const shadowCatcher = new THREE.Mesh(
  new THREE.CircleGeometry(0.42, 64),
  new THREE.ShadowMaterial({ color: 0x000000, opacity: 0.34 })
);
shadowCatcher.rotation.x = -Math.PI / 2;
shadowCatcher.position.y = -0.1476;
shadowCatcher.receiveShadow = true;
scene.add(shadowCatcher);

const glowMat = new THREE.ShaderMaterial({
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
  side: THREE.DoubleSide,
  uniforms: {
    uColor: { value: new THREE.Color(0x35f0b0) },
    uOpacity: { value: 0.13 },
  },
  vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
  fragmentShader: 'varying vec2 vUv; uniform vec3 uColor; uniform float uOpacity; void main(){ float d = length(vUv - 0.5) * 2.0; float a = smoothstep(1.0, 0.04, d); gl_FragColor = vec4(uColor, a * uOpacity); }',
});
const glow = new THREE.Mesh(new THREE.CircleGeometry(0.20, 64), glowMat);
glow.rotation.x = -Math.PI / 2;
glow.position.y = -0.1473;
scene.add(glow);

// ── dust ────────────────────────────────────────────────────────────────────
const dustCount = 60;
const dustPositions = new Float32Array(dustCount * 3);
for (let i = 0; i < dustCount; i++) {
  dustPositions[i * 3] = (Math.random() - 0.5) * 0.92;
  dustPositions[i * 3 + 1] = -0.02 + Math.random() * 0.45;
  dustPositions[i * 3 + 2] = (Math.random() - 0.5) * 0.80;
}
const dustGeo = new THREE.BufferGeometry();
dustGeo.setAttribute('position', new THREE.BufferAttribute(dustPositions, 3));
const dustMat = new THREE.PointsMaterial({
  color: 0x8ef7cd, size: 0.0022, transparent: true, opacity: 0.36,
  depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true,
});
const dust = new THREE.Points(dustGeo, dustMat);
scene.add(dust);

// ── model ───────────────────────────────────────────────────────────────────
let model = null;
const loader = new GLTFLoader();
loader.load(
  'mascot-3d.glb',
  (gltf) => {
    model = gltf.scene;
    model.name = 'ZhangXiaoyou_3D';
    model.traverse((object) => {
      if (!object.isMesh) return;
      object.castShadow = true;
      object.receiveShadow = true;
      if (object.material) {
        object.material.envMapIntensity = 0.6;
        if (object.material.map) object.material.map.colorSpace = THREE.SRGBColorSpace;
      }
    });
    scene.add(model);
    const box = new THREE.Box3().setFromObject(model);
    const center = box.getCenter(new THREE.Vector3());
    controls.target.set(0, center.y, 0);
    controls.update();
    loading.classList.add('is-hidden');
  },
  (event) => {
    if (!event.total) return;
    const pct = Math.min(99, Math.round((event.loaded / event.total) * 100));
    const em = loading.querySelector('em');
    if (em) em.textContent = 'LOADING MESHES · ' + pct + '%';
  },
  (error) => {
    console.error('[zhangxiaoyou-3d] model load failed', error);
    loading.innerHTML = '<b>模型没载入</b><em>请刷新，或确认 mascot-3d.glb 在同目录</em>';
    loading.classList.add('is-error');
  }
);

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
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  if (!width || !height) return;
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
};
const observer = new ResizeObserver(resize);
observer.observe(stage);
resize();

const clock = new THREE.Clock();
renderer.setAnimationLoop(() => {
  const time = clock.getElapsedTime();
  if (model && !reduceMotion) {
    model.position.y = Math.sin((time * Math.PI * 2) / 2.6) * 0.003;
  }
  if (!reduceMotion) dust.rotation.y = time * 0.018;
  controls.update();
  renderer.render(scene, camera);
});
