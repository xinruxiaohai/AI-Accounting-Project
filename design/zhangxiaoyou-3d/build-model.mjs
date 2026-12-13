import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

globalThis.FileReader = class FileReader {
  constructor() { this.result = null; this.onloadend = null; this.onerror = null; }
  readAsArrayBuffer(blob) {
    blob.arrayBuffer().then((buf) => { this.result = buf; if (this.onloadend) this.onloadend(); },
      (err) => { if (this.onerror) this.onerror(err); });
  }
  readAsDataURL(blob) {
    blob.arrayBuffer().then((buf) => {
      this.result = 'data:' + (blob.type || 'application/octet-stream') + ';base64,' + Buffer.from(buf).toString('base64');
      if (this.onloadend) this.onloadend();
    });
  }
};

const OUT = path.dirname(fileURLToPath(import.meta.url));
fs.mkdirSync(OUT, { recursive: true });

const SEG = 96;
const RINGS = 72;
const R = 1.56;
const BODY_TOP = 1.45;
const BODY_BOTTOM = -1.15;
const BODY_H = BODY_TOP - BODY_BOTTOM;
const WAVE_AMP = 0.18;
const WAVE_N = 6;

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

const PROFILE = [
  [0.24, 0.98],
  [0.40, 0.99],
  [0.55, 0.965],
  [0.72, 1.0],
  [0.86, 0.995],
  [1.00, 0.93],
];
function profile(u) {
  if (u < 0.24) return 0.98 * Math.sin((u / 0.24) * Math.PI / 2);
  for (let i = 0; i < PROFILE.length - 1; i++) {
    const [u0, r0] = PROFILE[i], [u1, r1] = PROFILE[i + 1];
    if (u <= u1) return lerp(r0, r1, smoothstep(u0, u1, u));
  }
  return 0.93;
}

const WHITE = new THREE.Color('#ffffff');
const MINT = new THREE.Color('#00e08a');
const TEAL = new THREE.Color('#0d6e8c');
const NAVY = new THREE.Color('#0b3a6b');
function bodyColor(u, theta) {
  const t = smoothstep(0.70, 1, u);
  const c = WHITE.clone().lerp(MINT, t * 0.72);
  const side = (Math.cos(theta) + 1) * 0.5;
  c.lerp(TEAL, t * 0.12 * (1 - side));
  return c;
}

const mascot = new THREE.Group();
mascot.name = 'ZhangXiaoyou_3D';
mascot.userData = {
  design: 'ZhangXiaoyou / 账小幽',
  version: '3D-01',
  heightMm: 360,
  widthMm: 312,
  frontAxis: '+Z',
  upAxis: '+Y',
  units: '1 scene unit = 1 m; geometry baked to real scale',
};

// ── body surface ────────────────────────────────────────────────────────────
const positions = [], colors = [], indices = [], bottomRing = [];
for (let i = 0; i <= RINGS; i++) {
  const u = i / RINGS;
  const yBase = BODY_TOP - u * BODY_H;
  const rad = R * profile(u);
  const waveT = smoothstep(0.72, 1, u);
  for (let j = 0; j <= SEG; j++) {
    const theta = (j / SEG) * Math.PI * 2;
    const y = yBase + WAVE_AMP * Math.cos(WAVE_N * theta) * waveT;
    const x = Math.cos(theta) * rad;
    const z = Math.sin(theta) * rad;
    positions.push(x, y, z);
    const c = bodyColor(u, theta);
    colors.push(c.r, c.g, c.b);
    if (i === RINGS) bottomRing.push(new THREE.Vector3(x, y, z));
  }
}
for (let i = 0; i < RINGS; i++) {
  for (let j = 0; j < SEG; j++) {
    const a = i * (SEG + 1) + j;
    const b = a + 1;
    const c = (i + 1) * (SEG + 1) + j;
    const d = c + 1;
    indices.push(a, b, c, b, d, c);
  }
}
let bodyGeo = new THREE.BufferGeometry();
bodyGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
bodyGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
bodyGeo.setIndex(indices);
bodyGeo = mergeVertices(bodyGeo, 1e-5);
// drop the degenerate triangles at the top pole
const rawIndex = bodyGeo.index.array;
const bp = bodyGeo.attributes.position.array;
const kept = [];
for (let i = 0; i < rawIndex.length; i += 3) {
  const a = rawIndex[i] * 3, b = rawIndex[i + 1] * 3, c = rawIndex[i + 2] * 3;
  const abx = bp[b] - bp[a], aby = bp[b + 1] - bp[a + 1], abz = bp[b + 2] - bp[a + 2];
  const acx = bp[c] - bp[a], acy = bp[c + 1] - bp[a + 1], acz = bp[c + 2] - bp[a + 2];
  const cx = aby * acz - abz * acy;
  const cy = abz * acx - abx * acz;
  const cz = abx * acy - aby * acx;
  if (cx * cx + cy * cy + cz * cz > 1e-14) kept.push(rawIndex[i], rawIndex[i + 1], rawIndex[i + 2]);
}
bodyGeo.setIndex(kept);
bodyGeo.computeVertexNormals();
const bodyMat = new THREE.MeshStandardMaterial({
  vertexColors: true,
  roughness: 0.46,
  metalness: 0.0,
  side: THREE.FrontSide,
});
const body = new THREE.Mesh(bodyGeo, bodyMat);
body.name = 'body';
body.castShadow = true;
body.receiveShadow = true;
mascot.add(body);

// ── bottom cap (follows the wavy hem) ───────────────────────────────────────
const capPositions = [], capIndices = [];
const capCenter = new THREE.Vector3(0, -1.22, 0);
for (let j = 0; j < SEG; j++) {
  const p1 = bottomRing[j];
  const p2 = bottomRing[(j + 1) % SEG];
  const base = capPositions.length / 3;
  capPositions.push(capCenter.x, capCenter.y, capCenter.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
  capIndices.push(base, base + 1, base + 2);
}
const capGeo = new THREE.BufferGeometry();
capGeo.setAttribute('position', new THREE.Float32BufferAttribute(capPositions, 3));
capGeo.setIndex(capIndices);
capGeo.computeVertexNormals();
const capMat = new THREE.MeshStandardMaterial({ color: 0xd8f5eb, roughness: 0.62, side: THREE.DoubleSide });
const cap = new THREE.Mesh(capGeo, capMat);
cap.name = 'hem_cap';
cap.receiveShadow = true;
mascot.add(cap);

// ── ears ────────────────────────────────────────────────────────────────────
function earShape(sign) {
  const s = new THREE.Shape();
  const outer = 0.66 * sign;
  const inner = 0.26 * sign;
  const tip = 0.40 * sign;
  s.moveTo(outer, 1.24);
  s.lineTo(tip, 2.02);
  s.quadraticCurveTo(0.36 * sign, 2.10, 0.32 * sign, 2.02);
  s.lineTo(inner, 1.24);
  s.closePath();
  return s;
}
function innerEarShape(sign) {
  const s = new THREE.Shape();
  s.moveTo(0.59 * sign, 1.29);
  s.lineTo(0.40 * sign, 1.84);
  s.lineTo(0.31 * sign, 1.29);
  s.closePath();
  return s;
}
const earMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.46, metalness: 0.0 });
const innerMat = new THREE.MeshStandardMaterial({ color: 0xd6f8eb, roughness: 0.55, metalness: 0.0 });
for (const sign of [-1, 1]) {
  const eg = new THREE.ExtrudeGeometry(earShape(sign), {
    depth: 0.38, bevelEnabled: true, bevelThickness: 0.06, bevelSize: 0.06,
    bevelSegments: 5, steps: 1, curveSegments: 16,
  });
  eg.translate(0, 0, -0.19);
  eg.computeVertexNormals();
  const ear = new THREE.Mesh(eg, earMat);
  ear.name = sign < 0 ? 'ear_L' : 'ear_R';
  ear.castShadow = true;
  ear.receiveShadow = true;
  mascot.add(ear);

  const ig = new THREE.ShapeGeometry(innerEarShape(sign), 16);
  ig.translate(0, 0, 0.255);
  const inner = new THREE.Mesh(ig, innerMat);
  inner.name = sign < 0 ? 'ear_inner_L' : 'ear_inner_R';
  inner.castShadow = false;
  mascot.add(inner);
}

// ── feet ────────────────────────────────────────────────────────────────────
const footMat = new THREE.MeshStandardMaterial({ color: 0x0a1420, roughness: 0.32, metalness: 0.02 });
for (const sign of [-1, 1]) {
  const fg = new THREE.CapsuleGeometry(0.18, 0.22, 8, 18);
  fg.scale(1, 1, 1.12);
  fg.computeVertexNormals();
  const foot = new THREE.Mesh(fg, footMat);
  foot.name = sign < 0 ? 'foot_L' : 'foot_R';
  foot.position.set(0.55 * sign, -1.19, 1.05);
  foot.castShadow = true;
  foot.receiveShadow = true;
  mascot.add(foot);
}

// ── eyes ────────────────────────────────────────────────────────────────────
const eyeMat = new THREE.MeshStandardMaterial({ color: 0x0a1420, roughness: 0.48, metalness: 0.0 });
for (const sign of [-1, 1]) {
  const eg = new THREE.SphereGeometry(0.14, 32, 20);
  eg.scale(1, 1.05, 0.55);
  eg.computeVertexNormals();
  const eye = new THREE.Mesh(eg, eyeMat);
  eye.name = sign < 0 ? 'eye_L' : 'eye_R';
  eye.position.set(0.30 * sign, 0.58, 1.50);
  eye.castShadow = false;
  mascot.add(eye);
}

// ── smile ───────────────────────────────────────────────────────────────────
const smileCurve = new THREE.CatmullRomCurve3([
  new THREE.Vector3(-0.19, 0.34, 1.555),
  new THREE.Vector3(0, 0.29, 1.585),
  new THREE.Vector3(0.19, 0.34, 1.555),
], false, 'catmullrom', 0.5);
const smileGeo = new THREE.TubeGeometry(smileCurve, 28, 0.016, 8, false);
const smileMat = new THREE.MeshStandardMaterial({ color: 0x0a1420, roughness: 0.40, metalness: 0.0 });
const smile = new THREE.Mesh(smileGeo, smileMat);
smile.name = 'smile';
smile.castShadow = false;
mascot.add(smile);

// ── chest Z with navy → mint vertex gradient ────────────────────────────────
const zShape = new THREE.Shape();
const zp = [
  [-0.185, 0.155], [0.175, 0.155], [0.005, -0.085], [0.185, -0.085],
  [0.185, -0.155], [-0.175, -0.155], [-0.005, 0.085], [-0.185, 0.085],
];
zShape.moveTo(zp[0][0], zp[0][1]);
for (let i = 1; i < zp.length; i++) zShape.lineTo(zp[i][0], zp[i][1]);
zShape.closePath();
const zGeo = new THREE.ExtrudeGeometry(zShape, {
  depth: 0.025, bevelEnabled: true, bevelThickness: 0.006, bevelSize: 0.006,
  bevelSegments: 2, steps: 1, curveSegments: 8,
});
zGeo.translate(0, 0, 1.555);
zGeo.computeVertexNormals();
const zPos = zGeo.attributes.position;
const zCol = new Float32Array(zPos.count * 3);
const zc = new THREE.Color();
for (let i = 0; i < zPos.count; i++) {
  const x = zPos.getX(i), y = zPos.getY(i);
  const t = clamp(((x + 0.185) / 0.37) * 0.55 + ((0.155 - y) / 0.31) * 0.45, 0, 1);
  if (t < 0.5) zc.copy(NAVY).lerp(TEAL, t * 2);
  else zc.copy(TEAL).lerp(MINT, (t - 0.5) * 2);
  zCol[i * 3] = zc.r; zCol[i * 3 + 1] = zc.g; zCol[i * 3 + 2] = zc.b;
}
zGeo.setAttribute('color', new THREE.BufferAttribute(zCol, 3));
const zMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.32, metalness: 0.04, side: THREE.DoubleSide });
const zMesh = new THREE.Mesh(zGeo, zMat);
zMesh.name = 'brand_z';
zMesh.castShadow = true;
mascot.add(zMesh);

// ── scale to a 35.6 cm desk figure and bake into geometry ──────────────────
mascot.scale.setScalar(0.1);
mascot.updateMatrixWorld(true);
const bakedMeshes = [];
mascot.traverse((o) => { if (o.isMesh) bakedMeshes.push(o); });
for (const m of bakedMeshes) {
  const world = m.matrixWorld.clone();
  m.geometry.applyMatrix4(world);
  m.position.set(0, 0, 0);
  m.rotation.set(0, 0, 0);
  m.scale.set(1, 1, 1);
  m.geometry.deleteAttribute('uv');
  m.geometry.deleteAttribute('uv1');
}
mascot.scale.set(1, 1, 1);
mascot.position.set(0, 0, 0);
mascot.updateMatrixWorld(true);
const box = new THREE.Box3().setFromObject(mascot);
const size = box.getSize(new THREE.Vector3());
const center = box.getCenter(new THREE.Vector3());

// stats
let verts = 0, tris = 0, meshes = 0;
mascot.traverse((o) => {
  if (!o.isMesh) return;
  meshes++;
  const g = o.geometry;
  verts += g.attributes.position ? g.attributes.position.count : 0;
  tris += g.index ? g.index.count / 3 : (g.attributes.position ? g.attributes.position.count / 3 : 0);
});
const stats = {
  name: 'ZhangXiaoyou 3D',
  version: '3D-01',
  heightMm: Math.round(size.y * 1000),
  widthMm: Math.round(size.x * 1000),
  depthMm: Math.round(size.z * 1000),
  bboxMin: [box.min.x, box.min.y, box.min.z].map((n) => +n.toFixed(4)),
  bboxMax: [box.max.x, box.max.y, box.max.z].map((n) => +n.toFixed(4)),
  meshes, vertices: verts, triangles: tris,
  front: '+Z', up: '+Y', unit: 'meters',
};

// ── export ──────────────────────────────────────────────────────────────────
const exporter = new GLTFExporter();
const glb = await new Promise((resolve, reject) => {
  exporter.parse(mascot, resolve, reject, { binary: true, onlyVisible: true, truncateDrawRange: false });
});
fs.writeFileSync(path.join(OUT, 'mascot-3d.glb'), Buffer.from(glb));

let gltfBytes = 0;
try {
  const gltf = await new Promise((resolve, reject) => {
    exporter.parse(mascot, resolve, reject, { binary: false, onlyVisible: true, truncateDrawRange: false, embedImages: true });
  });
  const json = JSON.stringify(gltf);
  fs.writeFileSync(path.join(OUT, 'mascot-3d.gltf'), json);
  gltfBytes = Buffer.byteLength(json);
} catch (e) {
  console.warn('GLTF JSON export skipped:', e.message);
}

stats.glbBytes = fs.statSync(path.join(OUT, 'mascot-3d.glb')).size;
stats.gltfBytes = gltfBytes;
fs.writeFileSync(path.join(OUT, 'model-stats.json'), JSON.stringify(stats, null, 2));
console.log(JSON.stringify(stats, null, 2));
