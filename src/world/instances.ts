import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const STATIC_MATS = new Map<string, THREE.MeshStandardMaterial>();
function staticBucketMaterial(transparent: boolean, glossy: boolean) {
  const key = `${transparent ? 1 : 0}:${glossy ? 1 : 0}`;
  let mat = STATIC_MATS.get(key);
  if (!mat) {
    mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      flatShading: true,
      roughness: glossy ? 0.35 : 0.9,
      metalness: glossy ? 0.14 : 0.05,
      transparent,
      opacity: transparent ? 0.35 : 1,
      depthWrite: !transparent,
    });
    STATIC_MATS.set(key, mat);
  }
  return mat;
}

/** Bake one static mesh into world-space non-indexed geometry with vertex colors. */
function bakeColored(
  mesh: THREE.Mesh,
  mat: THREE.MeshStandardMaterial | THREE.MeshLambertMaterial | THREE.MeshBasicMaterial,
) {
  const g = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
  for (const attr of Object.keys(g.attributes)) {
    if (attr !== 'position' && attr !== 'normal' && attr !== 'color') g.deleteAttribute(attr);
  }
  g.morphAttributes = {};
  g.clearGroups();
  g.applyMatrix4(mesh.matrixWorld);
  if (!g.getAttribute('normal')) g.computeVertexNormals();

  const count = g.getAttribute('position').count;
  const col = new Float32Array(count * 3);
  const base = mat.color;
  let er = 0,
    eg = 0,
    eb = 0;
  if ('emissive' in mat && mat.emissive && 'emissiveIntensity' in mat) {
    const k = (mat.emissiveIntensity ?? 1) * 0.45;
    er = mat.emissive.r * k;
    eg = mat.emissive.g * k;
    eb = mat.emissive.b * k;
  }
  const existing = g.getAttribute('color');
  for (let i = 0; i < count; i++) {
    const r = (existing ? existing.getX(i) : 1) * base.r + er;
    const gr = (existing ? existing.getY(i) : 1) * base.g + eg;
    const b = (existing ? existing.getZ(i) : 1) * base.b + eb;
    col[i * 3] = r;
    col[i * 3 + 1] = gr;
    col[i * 3 + 2] = b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

/**
 * Hybrid tower batch: bakes all static non-textured tower meshes across every unique tower type
 * into a handful of vertex-colored world-space meshes (typically 2-3 draw calls even for 115+
 * unique towers), while keeping rotating/dynamic parts in lightweight dynamic instanced batches.
 */
export function createTowerBatch(roots: readonly THREE.Object3D[]) {
  const group = new THREE.Group();
  group.name = 'piece-instances';
  const staticBuckets = new Map<
    string,
    {
      transparent: boolean;
      glossy: boolean;
      castShadow: boolean;
      receiveShadow: boolean;
      geos: THREE.BufferGeometry[];
    }
  >();
  const dynamicMeshes: THREE.Mesh[] = [];
  const ownedGeos: THREE.BufferGeometry[] = [];

  for (const root of roots) {
    root.updateWorldMatrix(true, true);
    const visit = (obj: THREE.Object3D, isDynamic: boolean) => {
      if (!obj.visible) return;
      const dyn = isDynamic || !!obj.userData.dynamic;
      if (obj instanceof THREE.Mesh && !Array.isArray(obj.material)) {
        const mat = obj.material;
        const canBake =
          !dyn &&
          (mat instanceof THREE.MeshStandardMaterial ||
            mat instanceof THREE.MeshLambertMaterial ||
            mat instanceof THREE.MeshBasicMaterial) &&
          !mat.map;
        if (canBake) {
          const transparent = mat.transparent && mat.opacity < 0.99;
          const hasEmissive =
            'emissive' in mat &&
            !!mat.emissive &&
            (mat.emissive.r > 0 || mat.emissive.g > 0 || mat.emissive.b > 0) &&
            (mat.emissiveIntensity ?? 1) > 0.2;
          const glossy = ('roughness' in mat && mat.roughness < 0.65) || hasEmissive;
          const bKey = `${transparent ? 1 : 0}:${glossy ? 1 : 0}:${obj.castShadow ? 1 : 0}:${obj.receiveShadow ? 1 : 0}`;
          let bucket = staticBuckets.get(bKey);
          if (!bucket) {
            bucket = {
              transparent,
              glossy,
              castShadow: obj.castShadow,
              receiveShadow: obj.receiveShadow,
              geos: [],
            };
            staticBuckets.set(bKey, bucket);
          }
          bucket.geos.push(bakeColored(obj, mat));
        } else {
          dynamicMeshes.push(obj);
        }
      }
      for (const child of obj.children) visit(child, dyn);
    };
    visit(root, false);
  }

  let staticDraws = 0;
  for (const b of staticBuckets.values()) {
    const merged = mergeGeometries(b.geos, false);
    for (const g of b.geos) g.dispose();
    if (!merged) continue;
    ownedGeos.push(merged);
    const mesh = new THREE.Mesh(merged, staticBucketMaterial(b.transparent, b.glossy));
    mesh.name = 'tower-static-batch';
    mesh.castShadow = b.castShadow;
    mesh.receiveShadow = b.receiveShadow;
    group.add(mesh);
    staticDraws++;
  }

  const dynBatch = createInstanceBatch(dynamicMeshes);
  if (dynBatch.drawCalls > 0) group.add(dynBatch.group);

  return {
    group,
    update: () => {
      if (dynBatch.drawCalls > 0) dynBatch.update();
    },
    get drawCalls() {
      return staticDraws + dynBatch.drawCalls;
    },
    dispose() {
      for (const g of ownedGeos) g.dispose();
      ownedGeos.length = 0;
      dynBatch.dispose();
      group.removeFromParent();
      group.clear();
    },
  };
}

/**
 * Render repeated procedural models as instances while retaining their source objects for aiming,
 * interpolation and picking. Sources do not need to be attached to the scene; their shared
 * geometry and materials remain owned by the model-template cache.
 */
export function createInstanceBatch(roots: readonly THREE.Object3D[]) {
  const group = new THREE.Group();
  group.name = 'piece-instances';
  const batches = new Map<
    string,
    {
      source: THREE.Mesh;
      meshes: THREE.Mesh[];
      roots: THREE.Object3D[];
      object?: THREE.InstancedMesh;
    }
  >();

  for (const root of roots) {
    root.updateWorldMatrix(true, true);
    root.traverse((object) => {
      if (!(object instanceof THREE.Mesh) || !object.visible || Array.isArray(object.material))
        return;
      const key = [
        object.geometry.uuid,
        object.material.uuid,
        object.castShadow ? 1 : 0,
        object.receiveShadow ? 1 : 0,
        object.renderOrder,
      ].join(':');
      const batch = batches.get(key) ?? {
        source: object,
        meshes: [] as THREE.Mesh[],
        roots: [] as THREE.Object3D[],
      };
      batch.meshes.push(object);
      batch.roots.push(root);
      batches.set(key, batch);
    });
  }

  for (const batch of batches.values()) {
    const { source, meshes } = batch;
    const object = new THREE.InstancedMesh(source.geometry, source.material, meshes.length);
    object.name = 'piece-instances';
    object.castShadow = source.castShadow;
    object.receiveShadow = source.receiveShadow;
    object.renderOrder = source.renderOrder;
    object.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    object.frustumCulled = false;
    batch.object = object;
    group.add(object);
  }

  const WHITE = new THREE.Color(1, 1, 1);
  const update = () => {
    for (const batch of batches.values()) {
      const object = batch.object!;
      const arr = object.instanceMatrix.array as Float32Array;
      let dirty = false;
      let colorDirty = false;
      // Only tint opaque body meshes (skip translucent shadow discs).
      const mat = batch.source.material as THREE.Material;
      const tintable = !(
        mat.transparent &&
        mat.opacity < 0.5 &&
        mat.depthWrite === false &&
        !batch.source.userData.solid
      );
      for (let index = 0; index < batch.meshes.length; index++) {
        const mesh = batch.meshes[index];
        mesh.updateWorldMatrix(true, false);
        const e = mesh.matrixWorld.elements;
        const off = index * 16;
        let same = true;
        for (let k = 0; k < 16; k++) {
          if (arr[off + k] !== e[k]) {
            same = false;
            break;
          }
        }
        if (!same) {
          object.setMatrixAt(index, mesh.matrixWorld);
          dirty = true;
        }
        if (tintable) {
          const tint = (batch.roots[index].userData.tint as THREE.Color | undefined) ?? WHITE;
          if (object.instanceColor) {
            const cArr = object.instanceColor.array as Float32Array;
            const ci = index * 3;
            if (
              Math.abs(cArr[ci] - tint.r) > 1e-3 ||
              Math.abs(cArr[ci + 1] - tint.g) > 1e-3 ||
              Math.abs(cArr[ci + 2] - tint.b) > 1e-3
            ) {
              object.setColorAt(index, tint);
              colorDirty = true;
            }
          } else if (tint !== WHITE) {
            for (let j = 0; j < batch.meshes.length; j++) object.setColorAt(j, WHITE);
            object.setColorAt(index, tint);
            colorDirty = true;
          }
        }
      }
      if (dirty) object.instanceMatrix.needsUpdate = true;
      if (colorDirty && object.instanceColor) object.instanceColor.needsUpdate = true;
    }
  };
  update();

  return {
    group,
    update,
    get drawCalls() {
      return batches.size;
    },
    dispose() {
      group.removeFromParent();
      group.clear();
      batches.clear();
    },
  };
}
