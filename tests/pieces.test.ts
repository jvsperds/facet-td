import * as THREE from 'three';
import { expect, test } from 'vitest';
import { loadData } from '../src/data';
import { Sim } from '../src/sim/sim';
import { createAimer } from '../src/world/aim';
import { createMvpBanner, romanNumeral } from '../src/world/mvp-banner';
import { createPieces, placedTower, towerModel } from '../src/world/pieces';
import { creepModel } from '../src/world/creep-model';

test('creep immunity skins are distinct and flying bosses animate their wings', () => {
  const colors = [0, 1, 2, 3].map((immunity) => {
    const model = creepModel({ name: 'test', immunity });
    const body = model.children.find((child) => child instanceof THREE.Group)!;
    return ((body.children[0] as THREE.Mesh).material as THREE.MeshStandardMaterial).color.getHex();
  });
  expect(new Set(colors).size).toBe(4);
  const boss = creepModel({ name: 'boss', boss: true, flying: true, immunity: 3 });
  for (const name of ['creep-limb-0', 'creep-limb-1']) {
    const wing = boss.getObjectByName(name)!;
    expect(wing.getObjectByName('wing-tip')).toBeDefined();
  }
});

test('resistance and boss models have distinct voxel features', () => {
  const normal = creepModel({ name: 'test' });
  const armored = creepModel({ name: 'test', immunity: 1 });
  const magicalBoss = creepModel({ name: 'boss', immunity: 2, boss: true });
  expect(normal.getObjectByName('creep-muzzle')).toBeDefined();
  expect(normal.getObjectByName('creep-armor')).toBeUndefined();
  expect(armored.getObjectByName('creep-armor')).toBeDefined();
  expect(magicalBoss.getObjectByName('creep-crystal')).toBeDefined();
  expect(magicalBoss.getObjectByName('creep-tusk')).toBeDefined();
});

test('dead creeps burst outward, fall, and disappear', () => {
  const game = new Sim(loadData('classic'), 1).game;
  game.creeps.push({
    id: 42,
    name: 'test',
    hp: 10,
    maxHp: 10,
    armor: 0,
    speed: 0,
    x: 20,
    y: 20,
    step: 1,
    fly: false,
    boss: false,
    damage: 1,
  });
  const scene = new THREE.Scene();
  const pieces = createPieces(scene, game);
  pieces.afterStep();
  game.creeps = [];
  game.events = [{ type: 'kill', id: 42, gold: 5 }];
  pieces.afterStep();
  const death = scene.getObjectByName('creep-death') as THREE.InstancedMesh;
  pieces.frame(1, 0.01);
  expect(death.count).toBe(12);
  const first = new THREE.Matrix4(),
    second = new THREE.Matrix4();
  death.getMatrixAt(0, first);
  death.getMatrixAt(1, second);
  expect(first.elements[12]).not.toBe(second.elements[12]);
  const initialX = first.elements[12],
    initialZ = first.elements[14];
  const initialHeight = first.elements[13];
  pieces.frame(1, 0.2);
  death.getMatrixAt(0, first);
  expect(Math.hypot(first.elements[12] - initialX, first.elements[14] - initialZ)).toBeGreaterThan(
    0.1,
  );
  expect(first.elements[13]).toBeGreaterThan(initialHeight);
  const peakHeight = first.elements[13];
  pieces.frame(1, 0.45);
  death.getMatrixAt(0, first);
  expect(first.elements[13]).toBeLessThan(peakHeight);
  expect(first.elements[13]).toBeGreaterThan(0);
  pieces.frame(1, 0.4);
  expect(death.count).toBe(0);
});

test('leaked creeps continue visually to the castle and disappear after striking', () => {
  const game = new Sim(loadData('classic'), 1).game;
  game.creeps.push({
    id: 42,
    name: 'test',
    hp: 10,
    maxHp: 10,
    armor: 0,
    speed: 0,
    x: 20,
    y: 20,
    step: 1,
    fly: false,
    boss: false,
    damage: 1,
  });
  const scene = new THREE.Scene();
  const pieces = createPieces(scene, game, undefined, { x: 5, z: 0 });
  pieces.afterStep();
  game.creeps = [];
  game.events = [{ type: 'leak', id: 42, damage: 1 }];
  pieces.afterStep();
  const attacker = scene.getObjectByName('castle-attacker')!;
  expect(attacker).toBeDefined();
  pieces.frame(1, 0.8);
  expect(attacker.position.x).toBeCloseTo(5);
  pieces.frame(1, 0.5);
  expect(scene.getObjectByName('castle-attacker')).toBeUndefined();
});

test('secret stones have distinct tower models with aiming heads', () => {
  const names = [
    'gemtd_manao',
    'gemtd_xiameishi',
    'gemtd_ranshaozhishi',
    'gemtd_geluanshi',
    'gemtd_heiyaoshi',
  ];
  const silhouettes = names.map((name) => {
    const model = towerModel(name);
    const aimer = createAimer(model);
    expect(aimer.parts).toBeGreaterThan(0);
    const head = model.children.at(-1)!;
    const meshes: THREE.Mesh[] = [];
    head.traverse((o) => {
      if (o instanceof THREE.Mesh) meshes.push(o);
    });
    expect(meshes.length).toBeGreaterThan(5);
    return meshes
      .map((m) => {
        const geometry = m.geometry.toJSON();
        geometry.uuid = '';
        return JSON.stringify(geometry);
      })
      .join(',');
  });
  expect(new Set(silhouettes).size).toBe(names.length);
});

test('every combined tower, secret stone and tablet has a finite board model', () => {
  const data = loadData('classic'),
    game = new Sim(data, 1).game;
  const lua = data.files['lua/addon_game_mode.json'] as Record<
    string,
    { value: Record<string, unknown> }
  >;
  const names = [
    ...new Set([
      ...Object.keys(lua.gemtd_merge.value),
      ...Object.keys(lua.gemtd_merge_secret.value),
      ...Object.keys(lua.shiban_ability_list.value),
      'gemtd_zhenjiazhishi',
    ]),
  ];
  game.stones.clear();
  game.gems = names.map((name, i) => ({
    id: i + 1,
    name,
    cell: { x: (i % 30) + 2, y: Math.floor(i / 30) + 12 },
    cooldown: 0,
    target: null,
  }));
  const scene = new THREE.Scene(),
    pieces = createPieces(scene, game);
  pieces.afterStep();
  pieces.frame(1, 0);
  // One model per tower, plus a wall block under every tower that is not a floor pedal.
  const walls = names.filter((n) => !n.includes('shiban')).length;
  expect(pieces.objects()).toHaveLength(names.length + walls);
  scene.updateMatrixWorld(true);
  for (const object of pieces.objects())
    object.traverse((child) => {
      expect(child.matrixWorld.elements.every(Number.isFinite)).toBe(true);
      if (child instanceof THREE.Mesh)
        expect(child.geometry.getAttribute('position').array.every(Number.isFinite)).toBe(true);
    });
});

test('lethal shots retain their endpoints, burst, expire and reuse fixed instance buffers', () => {
  const game = new Sim(loadData('classic'), 1).game;
  game.stones.clear();
  // A diamond has no ability, so it fires the default shard and ring.
  game.gems.push({ id: 1, name: 'gemtd_d1', cell: { x: 12, y: 12 }, cooldown: 0, target: null });
  game.creeps.push({
    id: 2,
    name: 'test',
    hp: 10,
    maxHp: 10,
    armor: 0,
    speed: 0,
    x: 13,
    y: 12,
    step: 0,
    fly: false,
    boss: false,
    damage: 1,
  });
  const scene = new THREE.Scene();
  const pieces = createPieces(scene, game);
  pieces.afterStep();
  const shots = scene.getObjectByName('combat-projectiles') as THREE.InstancedMesh;
  const rings = scene.getObjectByName('combat-impacts') as THREE.InstancedMesh;
  const buffer = shots.instanceMatrix;
  game.creeps = [];
  game.events = [
    { type: 'attack', from: 1, to: 2, damage: 10, x: 13, y: 12, via: 'attack' },
    { type: 'kill', id: 2, gold: 5 },
  ];
  pieces.afterStep();
  pieces.frame(1, 0.06);
  expect(shots.count).toBe(1);
  expect(rings.count).toBe(0);
  const matrix = new THREE.Matrix4();
  shots.getMatrixAt(0, matrix);
  expect(new THREE.Vector3().setFromMatrixPosition(matrix).x).toBeCloseTo(-6.5);
  pieces.frame(1, 0.1);
  expect(shots.count).toBe(0);
  expect(rings.count).toBe(1);
  pieces.frame(1, 0.3);
  expect(rings.count).toBe(0);
  expect(shots.instanceMatrix).toBe(buffer);

  game.events = [
    { type: 'attack', from: 1, to: 99, damage: 10, x: 14, y: 12, via: 'attack' },
    { type: 'kill', id: 99, gold: 5 },
  ];
  pieces.afterStep();
  pieces.frame(1, 0.01);
  expect(shots.count).toBe(1); // even a creep killed before its first rendered tick gets an effect
  pieces.frame(1, 0.12);
  rings.getMatrixAt(0, matrix);
  expect(new THREE.Vector3().setFromMatrixPosition(matrix).x).toBe(-5);
  pieces.frame(1, 1);

  // A busy tick cannot grow the effect buffers or retain an unbounded backlog.
  game.creeps.push({
    id: 3,
    name: 'test',
    hp: 10,
    maxHp: 10,
    armor: 0,
    speed: 0,
    x: 13,
    y: 12,
    step: 0,
    fly: false,
    boss: false,
    damage: 1,
  });
  game.events = Array.from({ length: 300 }, () => ({
    type: 'attack',
    from: 1,
    to: 3,
    damage: 1,
    x: 13,
    y: 12,
    via: 'attack' as const,
  }));
  pieces.afterStep();
  pieces.frame(1, 0.01);
  expect(shots.count).toBe(160);
  pieces.frame(1, 1);
  expect(shots.count + rings.count).toBe(0);
  pieces.afterStep();
  pieces.frame(1, 0.01, true);
  expect(shots.count).toBe(0);
  expect(rings.count).toBe(160);
  rings.getMatrixAt(0, matrix);
  const before = matrix.clone();
  pieces.frame(1, 0.1, true);
  rings.getMatrixAt(0, matrix);
  expect(matrix.equals(before)).toBe(true);
});

test('placed towers are copies of one cached model that still aim on their own', () => {
  const a = placedTower('gemtd_r111', false);
  const b = placedTower('gemtd_r111', false);
  const meshes = (o: THREE.Object3D) => {
    const list: THREE.Mesh[] = [];
    o.traverse((m) => m instanceof THREE.Mesh && list.push(m));
    return list;
  };
  // Shared geometry and materials: nothing is built twice.
  expect(meshes(a).map((m) => m.geometry)).toEqual(meshes(b).map((m) => m.geometry));
  a.position.set(5, 0, 0);
  b.position.set(-5, 0, 0);
  const aimA = createAimer(a);
  const aimB = createAimer(b);
  expect(aimA.parts).toBeGreaterThan(0);
  // Each aims at a point east of itself, then north of itself: the same turn for both.
  aimA.update(15, 0, 1, true);
  aimB.update(-5, -10, 1, true);
  const heads = (o: THREE.Object3D) =>
    meshes(o).map((m) => m.getWorldQuaternion(new THREE.Quaternion()).y);
  expect(heads(a)).not.toEqual(heads(b));
  aimB.update(-5 + 10, 0, 1, true);
  heads(a).forEach((y, i) => expect(y).toBeCloseTo(heads(b)[i], 5));
});

test('invisible creeps render translucent outside true sight and 100% opaque in opal range', () => {
  const sim = new Sim(loadData('classic'), 1);
  const { game } = sim;
  const scene = new THREE.Scene();
  const pieces = createPieces(scene, game);
  const creep = {
    id: 42,
    name: 'gemtd_mengzhu',
    hp: 50,
    maxHp: 50,
    armor: 0,
    speed: 3,
    x: 20,
    y: 20,
    step: 0,
    fly: false,
    boss: false,
    damage: 1,
    skills: ['riki_permanent_invisibility'],
  };
  game.creeps = [creep];
  pieces.afterStep();

  const creepMaterials = () => {
    const mats: THREE.Material[] = [];
    const group = scene.getObjectByName('creep-instances');
    group?.traverse((o) => {
      if (o instanceof THREE.InstancedMesh && !Array.isArray(o.material)) {
        mats.push(o.material);
      }
    });
    return mats;
  };

  // Outside any True Sight tower: every creep mesh material is translucent.
  const stealthed = creepMaterials();
  expect(stealthed.length).toBeGreaterThan(0);
  expect(stealthed.every((m) => m.transparent && m.opacity < 0.5)).toBe(true);

  // Place an Opal (tower_true_sight) within range: creep turns 100% opaque.
  game.gems = [{ id: 1, name: 'gemtd_e1', cell: { x: 20, y: 22 }, cooldown: 0, target: null }];
  pieces.afterStep();
  const revealed = creepMaterials();
  expect(revealed.some((m) => !m.transparent && m.opacity === 1)).toBe(true);

  // Move the creep out of Opal's True Sight range: translucent again.
  creep.x = 3;
  creep.y = 3;
  pieces.afterStep();
  const hiddenAgain = creepMaterials();
  expect(hiddenAgain.length).toBeGreaterThan(0);
  expect(hiddenAgain.every((m) => m.transparent && m.opacity < 0.5)).toBe(true);
});

test('zero-damage towers such as Asteriated Ruby do not render attack animations', () => {
  const sim = new Sim(loadData('classic'), 1);
  const { game } = sim;
  const scene = new THREE.Scene();
  const pieces = createPieces(scene, game);
  game.gems = [
    { id: 1, name: 'gemtd_xingcaihongbaoshi', cell: { x: 18, y: 18 }, cooldown: 0, target: 1 },
  ];
  game.creeps = [
    {
      id: 1,
      name: 'gemtd_mengzhu',
      hp: 50,
      maxHp: 50,
      armor: 0,
      speed: 3,
      x: 20,
      y: 18,
      step: 0,
      fly: false,
      boss: false,
      damage: 1,
    },
  ];
  game.events = [{ type: 'attack', from: 1, to: 1, damage: 0, x: 20, y: 18, via: 'attack' }];
  pieces.afterStep();
  pieces.frame(1, 0.05);
  const strokes = scene.getObjectByName('combat-strokes') as THREE.Mesh;
  const heavy = scene.getObjectByName('combat-projectiles-heavy') as THREE.InstancedMesh;
  expect(strokes.visible).toBe(false);
  expect(heavy.count).toBe(0);
});

test('debuffed creeps tint by status and show orbiting crystal pips for stacked debuffs', () => {
  const sim = new Sim(loadData('classic'), 1);
  const { game } = sim;
  const scene = new THREE.Scene();
  const pieces = createPieces(scene, game);
  game.creeps = [
    {
      id: 7,
      name: 'gemtd_mengzhu',
      hp: 80,
      maxHp: 80,
      armor: 2,
      speed: 3,
      x: 18,
      y: 18,
      step: 0,
      fly: false,
      boss: false,
      damage: 1,
      modifiers: {
        tower_slow1: { expires: 100, slow: -40, armor: 0 },
        tower_du1: {
          expires: 100,
          slow: 0,
          armor: 0,
          poison: { damage: 4, next: 30, interval: 30, source: 1 },
        },
      },
    },
  ];
  pieces.afterStep();
  pieces.frame(1, 0.05);
  const pips = scene.getObjectByName('creep-status-pips') as THREE.InstancedMesh;
  expect(pips.visible).toBe(true);
  expect(pips.count).toBe(2); // frost + poison
  // Instance tint color is applied on the creep batch.
  const group = scene.getObjectByName('creep-instances')!;
  let hasInstanceTint = false;
  group.traverse((o) => {
    if (o instanceof THREE.InstancedMesh && o.instanceColor) hasInstanceTint = true;
  });
  expect(hasInstanceTint).toBe(true);
});

test('3D MVP banner formats Roman numerals I..X and upgrades to Royal flag at full stack', () => {
  expect([1, 4, 5, 9, 10].map(romanNumeral)).toEqual(['I', 'IV', 'V', 'IX', 'X']);
  const banner = createMvpBanner(1);
  expect(banner.group.name).toBe('mvp-banner');
  expect(banner.level).toBe(1);
  expect(banner.maxed).toBe(false);
  banner.setLevel(5);
  expect(banner.level).toBe(5);
  expect(banner.maxed).toBe(false);
  banner.frame(1.5, false);
  banner.setLevel(10);
  expect(banner.level).toBe(10);
  expect(banner.maxed).toBe(true);
  banner.frame(2.0, true);
});

test('tower buffs, inherited auras, and debuffs render as instanced 3D effects on towers', () => {
  const sim = new Sim(loadData('classic'), 1);
  const { game } = sim;
  const scene = new THREE.Scene();
  const pieces = createPieces(scene, game);
  game.gems = [
    { id: 1, name: 'gemtd_e1', cell: { x: 18, y: 18 }, cooldown: 0, target: null },
    {
      id: 2,
      name: 'gemtd_d1',
      cell: { x: 20, y: 18 },
      cooldown: 0,
      target: null,
      holdFire: true,
      disabledUntil: 9999,
    },
  ];
  pieces.afterStep();
  pieces.frame(1, 0.05);
  const speedFx = scene.getObjectByName('tower-fx-speed') as THREE.InstancedMesh;
  const disarmedFx = scene.getObjectByName('tower-fx-disarmed') as THREE.InstancedMesh;
  const holdFx = scene.getObjectByName('tower-fx-hold') as THREE.InstancedMesh;
  expect(speedFx.count).toBeGreaterThanOrEqual(1);
  expect(speedFx.visible).toBe(true);
  expect(disarmedFx.count).toBe(1);
  expect(disarmedFx.visible).toBe(true);
  expect(holdFx.count).toBe(1);
  expect(holdFx.visible).toBe(true);

  // Extreme speed aura (Carmen-Lucia +160 AS) evolves to Tier 3 with an elevated overcharge crown.
  game.gems.push({
    id: 3,
    name: 'gemtd_yijiazhishi',
    cell: { x: 19, y: 18 },
    cooldown: 0,
    target: null,
  });
  pieces.afterStep();
  pieces.frame(1, 0.05);
  const overcharge = scene.getObjectByName('tower-fx-overcharge') as THREE.InstancedMesh;
  expect(overcharge.count).toBeGreaterThanOrEqual(1);
  expect(overcharge.visible).toBe(true);
});
