import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

globalThis.FileReader = class FileReader {
  constructor() { this.result = null; this.onloadend = null; this.onerror = null; }
  readAsArrayBuffer(blob) { blob.arrayBuffer().then((buf) => { this.result = buf; if (this.onloadend) this.onloadend(); }, (e) => { if (this.onerror) this.onerror(e); }); }
  readAsDataURL(blob) { blob.arrayBuffer().then((buf) => { this.result = 'data:' + (blob.type || 'application/octet-stream') + ';base64,' + Buffer.from(buf).toString('base64'); if (this.onloadend) this.onloadend(); }); }
};

const OUT = path.dirname(fileURLToPath(import.meta.url));
fs.mkdirSync(OUT, { recursive: true });

const SEG = 128, RINGS = 96;
const R = 1.56;
const TOP = 1.45, BOTTOM = -1.30;
const H = TOP - BOTTOM;
const WAVE_AMP = 0.17, WAVE_N = 6;

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

const PROFILE = [[0.22, 0.92], [0.40, 0.96], [0.55, 0.95], [0.72, 1.0], [0.86, 0.995], [1.0, 0.93]];
function profile(u) {
  if (u < 0.22) return 0.92 * Math.sin((u / 0.22) * Math.PI / 2);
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
  const t = smoothstep(0.82, 1, u);
  const c = WHITE.clone().lerp(MINT, t * 0.38);
  const side = (Math.cos(theta) + 1) * 0.5;
  c.lerp(TEAL, t * 0.05 * (1 - side));
  return c;
}

const mascot = new THREE.Group();
mascot.name = 'ZhangXiaoyou_3D_V2';
mascot.userData = {
  design: 'ZhangXiaoyou / 账小幽', version: '3D-02', heightMm: 356, widthMm: 312,
  frontAxis: '+Z', upAxis: '+Y', units: '1 scene unit = 1 m; geometry baked to real scale',
};

// body
const positions = [], colors = [], indices = [], bottomRing = [];
for (let i = 0; i <= RINGS; i++) {
  const u = i / RINGS;
  const yBase = TOP - u * H;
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
    const a = i * (SEG + 1) + j, b = a + 1, c = (i + 1) * (SEG + 1) + j, d = c + 1;
    indices.push(a, b, c, b, d, c);
  }
}
let bodyGeo = new THREE.BufferGeometry();
bodyGeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
bodyGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
bodyGeo.setIndex(indices);
bodyGeo = mergeVertices(bodyGeo, 1e-5);
const rawIndex = bodyGeo.index.array, bp = bodyGeo.attributes.position.array, kept = [];
for (let i = 0; i < rawIndex.length; i += 3) {
  const a = rawIndex[i] * 3, b = rawIndex[i + 1] * 3, c = rawIndex[i + 2] * 3;
  const abx = bp[b] - bp[a], aby = bp[b + 1] - bp[a + 1], abz = bp[b + 2] - bp[a + 2];
  const acx = bp[c] - bp[a], acy = bp[c + 1] - bp[a + 1], acz = bp[c + 2] - bp[a + 2];
  const cx = aby * acz - abz * acy, cy = abz * acx - abx * acz, cz = abx * acy - aby * acx;
  if (cx * cx + cy * cy + cz * cz > 1e-14) kept.push(rawIndex[i], rawIndex[i + 1], rawIndex[i + 2]);
}
bodyGeo.setIndex(kept);
bodyGeo.computeVertexNormals();

const bodyMat = new THREE.MeshPhysicalMaterial({
  vertexColors: true, roughness: 0.44, metalness: 0.0,
  clearcoat: 0.12, clearcoatRoughness: 0.55,
  sheen: 0.15, sheenColor: new THREE.Color('#eafff7'), sheenRoughness: 0.8,
});
const body = new THREE.Mesh(bodyGeo, bodyMat);
body.name = 'body';
body.castShadow = body.receiveShadow = true;
mascot.add(body);

// cap
const capPositions = [], capIndices = [];
const capCenter = new THREE.Vector3(0, BOTTOM + 0.07, 0);
for (let j = 0; j < SEG; j++) {
  const p1 = bottomRing[j], p2 = bottomRing[(j + 1) % SEG];
  const base = capPositions.length / 3;
  capPositions.push(capCenter.x, capCenter.y, capCenter.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
  capIndices.push(base, base + 1, base + 2);
}
const capGeo = new THREE.BufferGeometry();
capGeo.setAttribute('position', new THREE.Float32BufferAttribute(capPositions, 3));
capGeo.setIndex(capIndices);
capGeo.computeVertexNormals();
const cap = new THREE.Mesh(capGeo, new THREE.MeshStandardMaterial({ color: 0xd8f5eb, roughness: 0.62, side: THREE.DoubleSide }));
cap.name = 'hem_cap';
cap.receiveShadow = true;
mascot.add(cap);

// rolled hem tube
const hemPoints = bottomRing.slice(0, SEG).map((p) => p.clone());
const hemCurve = new THREE.CatmullRomCurve3(hemPoints, true, 'catmullrom', 0.5);
const hemGeo = new THREE.TubeGeometry(hemCurve, 256, 0.016, 8, true);
const hemPos = hemGeo.attributes.position;
const hemCol = [];
const hc = new THREE.Color();
for (let i = 0; i < hemPos.count; i++) {
  const x = hemPos.getX(i), z = hemPos.getZ(i);
  const front = clamp((z / R + 1) / 2, 0, 1);
  hc.copy(TEAL).lerp(MINT, 0.15 + front * 0.45);
  hemCol.push(hc.r, hc.g, hc.b);
}
hemGeo.setAttribute('color', new THREE.Float32BufferAttribute(hemCol, 3));
const hem = new THREE.Mesh(hemGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.01 }));
hem.name = 'hem_roll';
hem.castShadow = hem.receiveShadow = true;
mascot.add(hem);

// ears
function earShape(sign) {
  const s = new THREE.Shape();
  s.moveTo(0.64 * sign, 1.26);
  s.lineTo(0.45 * sign, 1.80);
  s.quadraticCurveTo(0.40 * sign, 1.88, 0.35 * sign, 1.80);
  s.lineTo(0.20 * sign, 1.26);
  s.closePath();
  return s;
}
function innerEarShape(sign) {
  const s = new THREE.Shape();
  s.moveTo(0.54 * sign, 1.31);
  s.lineTo(0.44 * sign, 1.66);
  s.quadraticCurveTo(0.42 * sign, 1.71, 0.39 * sign, 1.66);
  s.lineTo(0.29 * sign, 1.31);
  s.closePath();
  return s;
}
const earMat = new THREE.MeshPhysicalMaterial({
  color: 0xffffff, roughness: 0.46, clearcoat: 0.12, clearcoatRoughness: 0.55,
  sheen: 0.12, sheenColor: new THREE.Color('#eafff7'), sheenRoughness: 0.8,
});
const innerEarMat = new THREE.MeshStandardMaterial({ color: 0xcff7e8, roughness: 0.6 });
for (const sign of [-1, 1]) {
  const eg = new THREE.ExtrudeGeometry(earShape(sign), {
    depth: 0.42, bevelEnabled: true, bevelThickness: 0.08, bevelSize: 0.08,
    bevelSegments: 7, steps: 1, curveSegments: 24,
  });
  eg.translate(0, 0, -0.21);
  eg.computeVertexNormals();
  const ear = new THREE.Mesh(eg, earMat);
  ear.name = sign < 0 ? 'ear_L' : 'ear_R';
  ear.castShadow = ear.receiveShadow = true;
  mascot.add(ear);

  const ig = new THREE.ExtrudeGeometry(innerEarShape(sign), {
    depth: 0.012, bevelEnabled: true, bevelThickness: 0.01, bevelSize: 0.01,
    bevelSegments: 2, steps: 1, curveSegments: 12,
  });
  ig.translate(0, 0, 0.285);
  const inner = new THREE.Mesh(ig, innerEarMat);
  inner.name = sign < 0 ? 'ear_inner_L' : 'ear_inner_R';
  mascot.add(inner);
}

// feet
const footMat = new THREE.MeshStandardMaterial({ color: 0x0a1420, roughness: 0.45, metalness: 0.0 });
for (const sign of [-1, 1]) {
  const fg = new THREE.CapsuleGeometry(0.18, 0.20, 8, 20);
  fg.scale(1, 1, 1.18);
  fg.computeVertexNormals();
  const foot = new THREE.Mesh(fg, footMat);
  foot.name = sign < 0 ? 'foot_L' : 'foot_R';
  foot.position.set(0.55 * sign, -1.39, 1.45);
  foot.castShadow = foot.receiveShadow = true;
  mascot.add(foot);
}

// eyes + catchlights
const eyeMat = new THREE.MeshPhysicalMaterial({ color: 0x0a1420, roughness: 0.18, clearcoat: 1.0, clearcoatRoughness: 0.08 });
const catchMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
for (const sign of [-1, 1]) {
  const eg = new THREE.SphereGeometry(0.105, 40, 24);
  eg.scale(1, 1.04, 0.45);
  eg.computeVertexNormals();
  const eye = new THREE.Mesh(eg, eyeMat);
  eye.name = sign < 0 ? 'eye_L' : 'eye_R';
  eye.position.set(0.24 * sign, 0.58, 1.445);
  mascot.add(eye);

  const cg = new THREE.SphereGeometry(0.017, 16, 12);
  const catchlight = new THREE.Mesh(cg, catchMat);
  catchlight.name = sign < 0 ? 'eye_glint_L' : 'eye_glint_R';
  catchlight.position.set(0.24 * sign - 0.028, 0.615, 1.482);
  mascot.add(catchlight);
}

// smile
const smileCurve = new THREE.CatmullRomCurve3([
  new THREE.Vector3(-0.18, 0.36, 1.555),
  new THREE.Vector3(0, 0.29, 1.59),
  new THREE.Vector3(0.18, 0.36, 1.555),
], false, 'catmullrom', 0.5);
const smileGeo = new THREE.TubeGeometry(smileCurve, 32, 0.014, 8, false);
const smile = new THREE.Mesh(smileGeo, new THREE.MeshStandardMaterial({ color: 0x0a1420, roughness: 0.42 }));
smile.name = 'smile';
mascot.add(smile);

// chest Z — 46 × 38 mm, raised, with a thin dark backing edge
const zp = [
  [-0.23, 0.19], [0.22, 0.19], [0.01, -0.10], [0.23, -0.10],
  [0.23, -0.19], [-0.22, -0.19], [-0.01, 0.10], [-0.23, 0.10],
];
function zShapeFrom(points, scale) {
  const s = new THREE.Shape();
  s.moveTo(points[0][0] * scale, points[0][1] * scale);
  for (let i = 1; i < points.length; i++) s.lineTo(points[i][0] * scale, points[i][1] * scale);
  s.closePath();
  return s;
}
const zGeo = new THREE.ExtrudeGeometry(zShapeFrom(zp, 1), {
  depth: 0.024, bevelEnabled: true, bevelThickness: 0.005, bevelSize: 0.005,
  bevelSegments: 2, steps: 1, curveSegments: 8,
});
zGeo.translate(0, 0, 1.60);
zGeo.computeVertexNormals();
const zPos = zGeo.attributes.position;
const zCol = new Float32Array(zPos.count * 3);
const zc = new THREE.Color();
for (let i = 0; i < zPos.count; i++) {
  const x = zPos.getX(i), y = zPos.getY(i);
  const t = clamp(((x + 0.23) / 0.46) * 0.55 + ((0.19 - y) / 0.38) * 0.45, 0, 1);
  if (t < 0.5) zc.copy(NAVY).lerp(TEAL, t * 2);
  else zc.copy(TEAL).lerp(MINT, (t - 0.5) * 2);
  zCol[i * 3] = zc.r; zCol[i * 3 + 1] = zc.g; zCol[i * 3 + 2] = zc.b;
}
zGeo.setAttribute('color', new THREE.BufferAttribute(zCol, 3));

const zMesh = new THREE.Mesh(zGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.30, metalness: 0.04, side: THREE.DoubleSide }));
zMesh.name = 'brand_z';
zMesh.castShadow = true;
mascot.add(zMesh);

// bake 0.1 scale
mascot.scale.setScalar(0.1);
mascot.updateMatrixWorld(true);
const baked = [];
mascot.traverse((o) => { if (o.isMesh) baked.push(o); });
for (const m of baked) {
  const world = m.matrixWorld.clone();
  m.geometry.applyMatrix4(world);
  m.position.set(0, 0, 0); m.rotation.set(0, 0, 0); m.scale.set(1, 1, 1);
  m.geometry.deleteAttribute('uv'); m.geometry.deleteAttribute('uv1');
}
mascot.scale.set(1, 1, 1);
mascot.position.set(0, 0, 0);
mascot.updateMatrixWorld(true);
const box = new THREE.Box3().setFromObject(mascot);
const size = box.getSize(new THREE.Vector3());

let verts = 0, tris = 0, meshCount = 0;
mascot.traverse((o) => {
  if (!o.isMesh) return;
  meshCount++;
  const g = o.geometry;
  verts += g.attributes.position ? g.attributes.position.count : 0;
  tris += g.index ? g.index.count / 3 : (g.attributes.position ? g.attributes.position.count / 3 : 0);
});
const stats = {
  name: 'ZhangXiaoyou 3D V2', version: '3D-02',
  heightMm: Math.round(size.y * 1000), widthMm: Math.round(size.x * 1000), depthMm: Math.round(size.z * 1000),
  bboxMin: [box.min.x, box.min.y, box.min.z].map((n) => +n.toFixed(4)),
  bboxMax: [box.max.x, box.max.y, box.max.z].map((n) => +n.toFixed(4)),
  meshes: meshCount, vertices: verts, triangles: tris,
  front: '+Z', up: '+Y', unit: 'meters',
};

const exporter = new GLTFExporter();
const glb = await new Promise((resolve, reject) => exporter.parse(mascot, resolve, reject, { binary: true, onlyVisible: true, truncateDrawRange: false }));
fs.writeFileSync(path.join(OUT, 'mascot-3d-v2.glb'), Buffer.from(glb));
let gltfBytes = 0;
try {
  const gltf = await new Promise((resolve, reject) => exporter.parse(mascot, resolve, reject, { binary: false, onlyVisible: true, truncateDrawRange: false, embedImages: true }));
  const json = JSON.stringify(gltf);
  fs.writeFileSync(path.join(OUT, 'mascot-3d-v2.gltf'), json);
  gltfBytes = Buffer.byteLength(json);
} catch (e) { console.warn('gltf skipped', e.message); }
stats.glbBytes = fs.statSync(path.join(OUT, 'mascot-3d-v2.glb')).size;
stats.gltfBytes = gltfBytes;
fs.writeFileSync(path.join(OUT, 'model-stats.json'), JSON.stringify(stats, null, 2));
console.log(JSON.stringify(stats, null, 2));
