import * as THREE from 'three';
import { expect, test } from 'vitest';
import { createInstanceBatch, createTowerBatch } from '../src/world/instances';

test('shared piece geometry renders as one dynamic instance batch', () => {
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const material = new THREE.MeshBasicMaterial();
  const a = new THREE.Mesh(geometry, material);
  const b = new THREE.Mesh(geometry, material);
  a.position.x = 2;
  b.position.x = 5;

  const batch = createInstanceBatch([a, b]);
  expect(batch.drawCalls).toBe(1);
  const mesh = batch.group.children[0] as THREE.InstancedMesh;
  expect(mesh.count).toBe(2);

  b.position.x = 9;
  batch.update();
  const matrix = new THREE.Matrix4();
  mesh.getMatrixAt(1, matrix);
  expect(new THREE.Vector3().setFromMatrixPosition(matrix).x).toBe(9);
});

test('different shadow flags stay in separate batches', () => {
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const material = new THREE.MeshBasicMaterial();
  const a = new THREE.Mesh(geometry, material);
  const b = new THREE.Mesh(geometry, material);
  b.castShadow = true;
  expect(createInstanceBatch([a, b]).drawCalls).toBe(2);
});

test('vertex-color static tower batch collapses many distinct tower colors into minimal draw calls', () => {
  const towers: THREE.Object3D[] = [];
  for (let i = 0; i < 60; i++) {
    const g = new THREE.Group();
    g.position.set(i * 2, 0, 0);
    const base = new THREE.Mesh(
      new THREE.BoxGeometry(0.5, 0.5, 0.5),
      new THREE.MeshStandardMaterial({ color: 0x555555 + i * 100, roughness: 0.95 }),
    );
    const gem = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.3, 0),
      new THREE.MeshStandardMaterial({ color: 0x112233 + i * 2000, roughness: 0.3 }),
    );
    gem.position.y = 0.6;
    g.add(base, gem);
    towers.push(g);
  }
  const batch = createTowerBatch(towers);
  // 60 unique stone colors + 60 unique gem colors -> 2 vertex-colored draw calls total!
  expect(batch.drawCalls).toBe(2);
  batch.dispose();
});
