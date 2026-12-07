import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// GPU-driven 3D polygon disassembly for dying creeps:
// A curated selection of the creep's actual surface triangles is extruded inward into solid 3D
// tetrahedral shards (4 closed faces per shard) once per template, preserving the game's chunky
// low-poly feel instead of flat 2D planes. Each shard carries its centroid, outward ballistic
// velocity, and 3D tumble axis; at runtime the CPU only updates a single `uAge` uniform (0 -> 1).

const hash = (n: number) => {
  let h = Math.imul(n | 0, 73856093) ^ 0x5bd1e995;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
};

/** Max 3D tetrahedral shards per creep (keeps GPU vertex count lean while looking rich & chunky). */
const MAX_SHARDS = 84;

/**
 * Bake `root` into one non-indexed, vertex-colored BufferGeometry of solid 3D tetrahedral shards
 * carrying `aCentroid`, `aVel`, and `aSpin` attributes for GPU vertex-shader disassembly.
 */
export function buildShatterGeometry(root: THREE.Object3D): THREE.BufferGeometry {
  root.updateWorldMatrix(true, true);
  const invRoot = root.matrixWorld.clone().invert();
  const toLocal = new THREE.Matrix4();
  const parts: THREE.BufferGeometry[] = [];

  root.traverse((o) => {
    if (!(o instanceof THREE.Mesh) || !o.visible || Array.isArray(o.material)) return;
    if (o.material.transparent && o.material.opacity < 0.5) return;
    const mat = o.material as THREE.MeshStandardMaterial;
    if (!mat.color) return;

    const g = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    for (const attr of Object.keys(g.attributes)) {
      if (attr !== 'position' && attr !== 'normal' && attr !== 'color') g.deleteAttribute(attr);
    }
    g.morphAttributes = {};
    g.clearGroups();
    toLocal.multiplyMatrices(invRoot, o.matrixWorld);
    g.applyMatrix4(toLocal);
    if (!g.getAttribute('normal')) g.computeVertexNormals();

    const count = g.getAttribute('position').count;
    const col = new Float32Array(count * 3);
    const base = mat.color;
    let er = 0;
    let eg = 0;
    let eb = 0;
    if (mat.emissive && (mat.emissive.r > 0 || mat.emissive.g > 0 || mat.emissive.b > 0)) {
      const k = (mat.emissiveIntensity ?? 1) * 0.55;
      er = mat.emissive.r * k;
      eg = mat.emissive.g * k;
      eb = mat.emissive.b * k;
    }
    const existing = g.getAttribute('color');
    for (let i = 0; i < count; i++) {
      col[i * 3] = (existing ? existing.getX(i) : 1) * base.r + er;
      col[i * 3 + 1] = (existing ? existing.getY(i) : 1) * base.g + eg;
      col[i * 3 + 2] = (existing ? existing.getZ(i) : 1) * base.b + eb;
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    parts.push(g);
  });

  const merged = parts.length ? mergeGeometries(parts, false) : new THREE.BufferGeometry();
  for (const g of parts) g.dispose();
  if (!merged || !merged.getAttribute('position')) return new THREE.BufferGeometry();

  merged.computeBoundingBox();
  const box = merged.boundingBox!;
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const scale = Math.max(0.25, Math.max(size.x, size.y, size.z));

  const srcPos = merged.getAttribute('position');
  const srcCol = merged.getAttribute('color');
  const totalTris = Math.floor(srcPos.count / 3);
  const stride = Math.max(1, Math.ceil(totalTris / MAX_SHARDS));

  const outPos: number[] = [];
  const outCol: number[] = [];
  const outCen: number[] = [];
  const outVel: number[] = [];
  const outSpin: number[] = [];

  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const d = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const centroid = new THREE.Vector3();
  const shardCen = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const axis = new THREE.Vector3();

  for (let tri = 0; tri < totalTris; tri += stride) {
    const i = tri * 3;
    a.fromBufferAttribute(srcPos, i);
    b.fromBufferAttribute(srcPos, i + 1);
    c.fromBufferAttribute(srcPos, i + 2);

    ab.subVectors(b, a);
    ac.subVectors(c, a);
    normal.crossVectors(ab, ac);
    const area2 = normal.length();
    if (area2 < 1e-8) continue;
    normal.divideScalar(area2);

    centroid.copy(a).add(b).add(c).multiplyScalar(1 / 3);
    // Extrude inward along -normal to form a chunky 3D tetrahedral shard
    const edge = Math.sqrt(area2);
    const thickness = Math.max(scale * 0.055, Math.min(scale * 0.16, edge * 0.65));
    d.copy(centroid).addScaledVector(normal, -thickness);
    shardCen.copy(a).add(b).add(c).add(d).multiplyScalar(0.25);

    // Outward ballistic velocity + deterministic 3D tumble spin
    dir.subVectors(shardCen, center);
    if (dir.lengthSq() > 1e-10) dir.normalize();
    else dir.copy(normal);
    dir.lerp(normal, 0.45);
    const r1 = hash(tri * 7 + 1);
    const r2 = hash(tri * 13 + 3);
    const r3 = hash(tri * 19 + 5);
    dir.x += (r1 - 0.5) * 0.5;
    dir.z += (r2 - 0.5) * 0.5;
    dir.normalize();

    const speed = scale * (1.1 + r3 * 1.75);
    const vx = dir.x * speed;
    const vy = scale * (1.35 + r1 * 1.75) + Math.max(0, dir.y) * speed * 0.45;
    const vz = dir.z * speed;

    axis.set(r1 - 0.5, r2 - 0.5, r3 - 0.5);
    if (axis.lengthSq() < 1e-6) axis.set(1, 0, 0);
    axis.normalize();
    const spinSpeed = (r2 > 0.5 ? 1 : -1) * (4.5 + r3 * 9.5);

    const cr = srcCol.getX(i);
    const cg = srcCol.getY(i);
    const cb = srcCol.getZ(i);

    // 4 solid outward-facing triangles of the tetrahedron (a, b, c, d)
    const faces: [THREE.Vector3, THREE.Vector3, THREE.Vector3, number][] = [
      [a, b, c, 1.0],
      [a, c, d, 0.84],
      [b, a, d, 0.76],
      [c, b, d, 0.9],
    ];
    for (const [p0, p1, p2, shade] of faces) {
      for (const p of [p0, p1, p2]) {
        outPos.push(p.x, p.y, p.z);
        outCol.push(cr * shade, cg * shade, cb * shade);
        outCen.push(shardCen.x, shardCen.y, shardCen.z);
        outVel.push(vx, vy, vz);
        outSpin.push(axis.x, axis.y, axis.z, spinSpeed);
      }
    }
  }
  merged.dispose();

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(outPos, 3));
  out.setAttribute('color', new THREE.Float32BufferAttribute(outCol, 3));
  out.setAttribute('aCentroid', new THREE.Float32BufferAttribute(outCen, 3));
  out.setAttribute('aVel', new THREE.Float32BufferAttribute(outVel, 3));
  out.setAttribute('aSpin', new THREE.Float32BufferAttribute(outSpin, 4));
  out.computeVertexNormals();
  return out;
}

/** Material whose vertex shader disassembles every 3D shard along `aVel` & `aSpin` as `uAge` goes 0 -> 1. */
export function createShatterMaterial() {
  const uniforms = { uAge: { value: 0 }, uGravity: { value: 4.4 } };
  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    flatShading: true,
    roughness: 0.82,
    metalness: 0.08,
  });
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uAge = uniforms.uAge;
    shader.uniforms.uGravity = uniforms.uGravity;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec3 aCentroid;
attribute vec3 aVel;
attribute vec4 aSpin;
uniform float uAge;
uniform float uGravity;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
float st = clamp(uAge, 0.0, 1.0);
if (st > 0.0) {
  float shrink = 1.0 - smoothstep(0.62, 1.0, st);
  vec3 loc = (transformed - aCentroid) * shrink;
  float ang = aSpin.w * st;
  float cs = cos(ang);
  float sn = sin(ang);
  vec3 ax = aSpin.xyz;
  loc = loc * cs + cross(ax, loc) * sn + ax * dot(ax, loc) * (1.0 - cs);
  vec3 disp = aVel * st + vec3(0.0, -uGravity * st * st, 0.0);
  vec3 p = aCentroid + disp + loc;
  p.y = max(0.015 * shrink, p.y);
  transformed = p;
}`,
      );
  };
  material.customProgramCacheKey = () => 'facet-shatter-3d-v2';
  return { material, uniforms };
}

const MAX_SHATTERS = 10;

/** Pool of active GPU-shattering creeps on the board (zero per-shard CPU math). */
export function createShatterPool(scene: THREE.Scene) {
  const geoCache = new Map<string, THREE.BufferGeometry>();
  const active: {
    mesh: THREE.Mesh;
    material: THREE.MeshStandardMaterial;
    uniforms: { uAge: { value: number }; uGravity: { value: number } };
    age: number;
  }[] = [];

  return {
    spawn(key: string, source: THREE.Object3D, at: { x: number; z: number }, rotationY: number) {
      let geo = geoCache.get(key);
      if (!geo) {
        geo = buildShatterGeometry(source);
        geoCache.set(key, geo);
      }
      if (!geo.getAttribute('position')?.count) return;
      if (active.length >= MAX_SHATTERS) {
        const oldest = active.shift()!;
        oldest.mesh.removeFromParent();
        oldest.material.dispose();
      }
      const { material, uniforms } = createShatterMaterial();
      const mesh = new THREE.Mesh(geo, material);
      mesh.name = 'creep-shatter';
      mesh.position.set(at.x, 0, at.z);
      mesh.rotation.y = rotationY;
      mesh.frustumCulled = false;
      scene.add(mesh);
      active.push({ mesh, material, uniforms, age: 0 });
    },
    frame(dt: number, reducedMotion: boolean) {
      const life = reducedMotion ? 0.18 : 0.85;
      for (let i = active.length - 1; i >= 0; i--) {
        const item = active[i];
        item.age += dt;
        const t = item.age / life;
        if (t >= 1) {
          item.mesh.removeFromParent();
          item.material.dispose();
          active.splice(i, 1);
          continue;
        }
        item.uniforms.uAge.value = t;
      }
    },
    get count() {
      return active.length;
    },
  };
}
