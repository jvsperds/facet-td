import * as THREE from 'three';
import {
  createGemTower,
  createStone,
  GEM_TYPES,
  SPECIAL_TOWERS,
} from '../../docs/art/model-study/models.js';
import { COMBINED_TOWERS } from '../../docs/art/model-study/combined-towers.js';
import type { Cell } from '../sim/board';
import { isBasicGem, qualityOf, type Game } from '../sim/game';
import { toScene } from './view';
import { createAimer } from './aim';
import { animateCreep, creepLimbs, creepModel as createCreep } from './creep-model';
import { mergeStatic, mergedCopy } from './merge';
import { creepPartScale } from './clearance';
import { createEffects } from './effects';
import { createPedalEffects } from './pedals';
import { createTowerEffects, towerEffectKinds, type TowerEffectEntry } from './tower-effects';
import { createInstanceBatch, createTowerBatch } from './instances';
import { createShatterPool } from './shatter';
import { pedalHead } from './pedal-models';
import { secretTowerHead } from './secret-towers';
import {
  TURRET_TOP,
  filledAtPoint,
  neighbourhood,
  updateRaster,
  wallMesh,
  wallRaster,
  type Occupancy,
} from './walls';

// Everything on the board that the sim owns: stones, gem towers, creeps and combat effects.
// Rebuilt from sim state after each tick; creeps interpolate between the last two ticks.

// The art study's tower plinth has radius 0.31; the board grows towers to fill their cell. Every
// stone and tower cell is a block of the board wall (walls.ts) and towers stand on top of it.
const PLINTH = 0.5 / 0.31;
const PLINTH_HEIGHT = 0.12;
const BAR = { width: 0.5, height: 0.07, back: '#25282C', fill: '#7ED07A', low: '#FFB3AF' };

export type CreepStatus = 'frost' | 'poison' | 'burn' | 'shred' | 'stun';

export const STATUS_COLORS: Record<CreepStatus, THREE.Color> = {
  frost: new THREE.Color('#68d0ff'),
  poison: new THREE.Color('#5cf064'),
  burn: new THREE.Color('#ff7b3b'),
  shred: new THREE.Color('#c882ff'),
  stun: new THREE.Color('#ffd452'),
};

const TINT_WHITE = new THREE.Color(1, 1, 1);
const TINT_A = new THREE.Color();
const TINT_B = new THREE.Color();

/**
 * Compute a creep's body color multiplier from its active debuffs.
 * Single status tints toward its signature hue; multiple statuses smoothly shimmer between them.
 */
export function creepStatusTint(
  statuses: readonly CreepStatus[],
  clock: number,
  out: THREE.Color,
  reducedMotion = false,
) {
  if (!statuses.length) return out.copy(TINT_WHITE);
  if (statuses.length === 1 || reducedMotion) {
    return out.copy(TINT_WHITE).lerp(STATUS_COLORS[statuses[0]], 0.62);
  }
  const cycle = (clock * 0.75) % statuses.length;
  const i0 = Math.floor(cycle);
  const i1 = (i0 + 1) % statuses.length;
  const f = cycle - i0;
  const smooth = f * f * (3 - 2 * f);
  TINT_A.copy(STATUS_COLORS[statuses[i0]]);
  TINT_B.copy(STATUS_COLORS[statuses[i1]]);
  return out.copy(TINT_WHITE).lerp(TINT_A.lerp(TINT_B, smooth), 0.65);
}

type Piece = { sig: string | number; obj: THREE.Object3D };
type CreepView = {
  obj: THREE.Object3D;
  skin: number;
  /** True when the creep has permanent invisibility and is outside every True Sight tower's range. */
  stealth: boolean;
  /** Active visual debuffs on this creep (frost, poison, burn, shred, stun). */
  statuses: CreepStatus[];
  tint: THREE.Color;
  /** Health share for the bar. */
  ratio: number;
  prev: { x: number; y: number };
  cur: { x: number; y: number };
  height: number;
  /** Ground creeps step aside from wall bands; fliers pass over. */
  fly: boolean;
  limbs: THREE.Object3D[];
  /** Eased sideways offset from the sim's centre line, in cells. */
  off: { x: number; y: number };
};

/**
 * Presentation only: the sim walks creeps through cell centres, but diagonal wall bands and bevels
 * reach up to 0.33 cells into a free cell. Probe a ring round the creep and push away from wall.
 */
function wallPush(filled: (x: number, y: number) => boolean, x: number, y: number) {
  let [px, py] = [0, 0];
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4;
    const [dx, dy] = [Math.cos(a), Math.sin(a)];
    if (filled(x + dx * 0.4, y + dy * 0.4)) [px, py] = [px - dx, py - dy];
  }
  const l = Math.hypot(px, py);
  // shortcut: fixed 0.22-cell sidestep, not a true clearance solve; tune if wide bosses still clip.
  return l > 1e-6 ? { x: (px / l) * 0.22, y: (py / l) * 0.22 } : { x: 0, y: 0 };
}

const key = (c: Cell) => c.y * 64 + c.x;
/** Wall chunk size in cells: a maze change re-merges only the chunks it touches. */
const WALL_CHUNK = 20;
const chunkOf = (k: number) =>
  Math.floor((k % 64) / WALL_CHUNK) + 4 * Math.floor(k / 64 / WALL_CHUNK);
const BAR_FILL = new THREE.Color(BAR.fill);
const BAR_LOW = new THREE.Color(BAR.low);
/** Most health bars drawn at once. */
const MAX_BARS = 512;
const TOWER_SPECS = [...SPECIAL_TOWERS, ...COMBINED_TOWERS];
const WALL_MATERIAL = new THREE.MeshStandardMaterial({
  vertexColors: true,
  roughness: 1,
  flatShading: true,
});
const EXTRA_COLORS: Record<string, string> = {
  gemtd_heiyaoshi: '#292c36',
  gemtd_manao: '#dfa57b',
  gemtd_xiameishi: '#eee0ab',
  gemtd_ranshaozhishi: '#e78440',
  gemtd_geluanshi: '#75aa95',
  gemtd_zhenjiazhishi: '#e3e7f0',
};
export const towerColor = (name: string) =>
  isBasicGem(name)
    ? GEM_TYPES.find((t) => t.id === name[6].toUpperCase())!.color
    : (TOWER_SPECS.find((t) => t.id === name)?.color ?? EXTRA_COLORS[name] ?? '#9f87c8');

/** Named secret stones and tablets not covered by the read-only art-study catalogue. */
function extraTower(name: string, options: Parameters<typeof createStone>[0]) {
  const base = createStone({ ...options, towerBase: true });
  const head = new THREE.Group();
  const tablet = name.includes('shiban');
  const secret = secretTowerHead(name);
  if (tablet) base.children[0].scale.y = 0.05;
  if (tablet) head.add(pedalHead(name));
  else if (secret) head.add(secret.head);
  else {
    const body = new THREE.Mesh(
      new THREE.BoxGeometry(0.62, 0.16, 0.62),
      new THREE.MeshStandardMaterial({ color: '#60646d', roughness: 1 }),
    );
    body.position.y = 0.2;
    head.add(body);
    const core = new THREE.Mesh(
      new THREE.OctahedronGeometry(0.26),
      new THREE.MeshStandardMaterial({ color: towerColor(name), roughness: 0.65 }),
    );
    core.position.y = 0.5;
    head.add(core);
  }
  if (!tablet && (name.endsWith('_yin') || name.endsWith('_jin'))) {
    const rim = new THREE.Mesh(
      new THREE.TorusGeometry(0.29, 0.025, 4, name.endsWith('_jin') ? 12 : 8),
      new THREE.MeshStandardMaterial({ color: name.endsWith('_jin') ? '#e8c86a' : '#d5e3eb' }),
    );
    rim.rotation.x = -Math.PI / 2;
    rim.position.y = 0.14;
    head.add(rim);
  }
  head.traverse((o) => {
    if (o instanceof THREE.Mesh) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });
  base.add(head);
  base.userData.aimAt = secret
    ? (x?: number, z?: number) => {
        secret.pivot.rotation.y = x === undefined || z === undefined ? 0 : Math.atan2(-z, x);
      }
    : () => {};
  base.userData.extraTower = true;
  return base;
}

/**
 * The art-study model for a gem, combined, special or named tower, standing on its stone footing
 * at the origin. The tower itself is the last child; the HUD renders it for its icons.
 */
export function towerModel(name: string) {
  const options = { x: 0, z: 0, neighbours: {}, seed: 1 };
  const basic = isBasicGem(name);
  return basic || TOWER_SPECS.some((t) => t.id === name)
    ? createGemTower(basic ? name[6].toUpperCase() : name, {
        ...options,
        ...(basic ? { quality: qualityOf(name) } : {}),
      } as typeof options)
    : extraTower(name, options);
}

/**
 * A copy of a cached model sharing its geometry and materials: building and merging a model
 * takes milliseconds, so each tower, pedal and creep model is built once and copied after.
 */
function shareCopy(template: THREE.Object3D) {
  const copy = template.clone();
  copy.userData = { shared: true };
  return copy;
}

/** Compute the launch Y height of a tower's crystal/emitter from its bounding box. */
export function towerMuzzleY(obj: THREE.Object3D): number {
  obj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(obj);
  if (!Number.isFinite(box.max.y) || box.max.y <= box.min.y) return 1.2;
  return Math.max(0.8, Math.min(1.9, box.max.y * 0.84));
}

/** Towers and pedals as placed on the board, seated and merged, by name and floor/turret. */
const towerTemplates = new Map<
  string,
  { model: THREE.Object3D; paths: number[][]; muzzleY: number }
>();

/** Child indices from `root` down to `node`. */
function pathTo(root: THREE.Object3D, node: THREE.Object3D) {
  const path: number[] = [];
  for (let o = node; o !== root; o = o.parent!) path.unshift(o.parent!.children.indexOf(o));
  return path;
}
const follow = (root: THREE.Object3D, path: number[]) => path.reduce((o, i) => o.children[i], root);

/**
 * A tower ready to place: the cached, seated and merged model, copied. The copy aims by posing
 * the cached model's head toward the same target, relative to itself, and taking its turn.
 */
export function placedTower(name: string, floor: boolean) {
  const id = `${name}:${floor}`;
  let entry = towerTemplates.get(id);
  if (!entry) {
    const model = towerModel(name);
    if (floor) layTablet(model);
    else seatTower(model);
    // One mesh per material, the turning head kept apart: a tower draws in a few calls.
    const moving = createAimer(model).moving;
    for (const node of moving) node.userData.dynamic = true;
    mergeStatic(model, moving);
    const muzzleY = towerMuzzleY(model);
    entry = { model, paths: moving.map((node) => pathTo(model, node)), muzzleY };
    towerTemplates.set(id, entry);
  }
  const { model, paths, muzzleY } = entry;
  const copy = shareCopy(model);
  copy.userData.muzzleY = muzzleY;
  const aimAt = model.userData.aimAt as ((x?: number, z?: number) => void) | undefined;
  if (aimAt && paths.length) {
    const pairs = paths.map((path) => [follow(model, path), follow(copy, path)] as const);
    copy.userData.aimAt = (x?: number, z?: number) => {
      if (x === undefined || z === undefined) aimAt();
      else aimAt(x - copy.position.x, z - copy.position.z);
      for (const [from, to] of pairs) {
        to.position.copy(from.position);
        to.rotation.copy(from.rotation);
      }
    };
  }
  return copy;
}

/** Build and cache tower models ahead of placement, one per idle period. */
export function prewarmTowers(names: Iterable<string>) {
  const queue = [...names].filter((n) => !towerTemplates.has(`${n}:${n.includes('shiban')}`));
  const next = (idle: { timeRemaining(): number }) => {
    while (queue.length && idle.timeRemaining() > 4) {
      const name = queue.shift()!;
      placedTower(name, name.includes('shiban'));
    }
    if (queue.length) whenIdle(next);
  };
  whenIdle(next);
}
const whenIdle = (run: (idle: { timeRemaining(): number }) => void) =>
  typeof requestIdleCallback === 'function'
    ? requestIdleCallback(run)
    : setTimeout(() => run({ timeRemaining: () => 8 }), 60);

function dispose(o: THREE.Object3D) {
  o.removeFromParent();
  if (o.userData.shared) return; // a copy of a cached model: geometry and materials stay cached
  o.traverse((m) => {
    if (!(m instanceof THREE.Mesh)) return;
    m.geometry.dispose();
    if (!m.userData.sharedMaterial)
      (Array.isArray(m.material) ? m.material : [m.material]).forEach((x) => x.dispose());
  });
}

/** Stretch a tower's stone base to fill its cell and keep the tower itself evenly scaled. */
/**
 * Build a tower into its cell's turret: drop the art-study footing (the board wall replaces it),
 * scale the tower evenly, and sink its octagonal plinth into the turret so only the shaft rises
 * from the brickwork.
 */
function seatTower(obj: THREE.Object3D) {
  // Children: footing core, one group per joining arm, then the tower itself.
  obj.children.slice(0, -1).forEach(dispose);
  const t = obj.children.at(-1)!;
  // Quality still sets the size, compressed so even a chipped tower fills most of its cell.
  const scale = PLINTH * (0.7 + 0.3 * t.scale.y);
  t.scale.setScalar(scale);
  t.position.y = 0;
  obj.updateMatrixWorld(true);
  const bottom = new THREE.Box3().setFromObject(t).min.y - obj.position.y;
  // The art-study plinth is 0.12 tall at the bottom of the tower; named stones have none.
  const plinth = obj.userData.extraTower ? 0 : PLINTH_HEIGHT * scale;
  t.position.y = TURRET_TOP - bottom - plinth;
}

/** A pedal lies on the floor: its flat slab stretched to fill the cell. */
function layTablet(obj: THREE.Object3D) {
  const stretch = 0.5 / 0.22; // the art-study footing core is 0.44 wide
  obj.scale.setScalar(stretch);
  obj.children.at(-1)!.scale.setScalar(PLINTH / stretch); // the slab's head grows evenly
}

/**
 * Board pieces. `tunnel`, a point inside the cave mouth, is where the creeps still to spawn walk
 * from (presentation only): each leaves it in time to reach S just as the sim spawns it there.
 */
export function createPieces(
  scene: THREE.Scene,
  game: Game,
  tunnel?: { x: number; z: number },
  castleGate?: { x: number; z: number },
) {
  // Light-pillar beacon: a translucent column the ground route bends through.
  const beacon = new THREE.Mesh(
    new THREE.CylinderGeometry(0.3, 0.3, 2.4, 12, 1, true),
    new THREE.MeshBasicMaterial({
      color: '#fff1a8',
      transparent: true,
      opacity: 0.45,
      depthWrite: false,
    }),
  );
  beacon.position.y = 1.2;
  beacon.visible = false;
  scene.add(beacon);
  /** Tower models by cell key. */
  const cells = new Map<number, Piece>();
  /** Wall blocks by cell key, for every stone and tower cell. */
  const walls = new Map<number, Piece>();
  const creeps = new Map<number, CreepView>();
  const attackers: { obj: THREE.Object3D; from: THREE.Vector3; age: number }[] = [];
  const dying: {
    x: number;
    z: number;
    height: number;
    id: number;
    age: number;
    bodyColor: THREE.Color;
    gemColor: THREE.Color;
  }[] = [];
  const deathVoxels = new THREE.InstancedMesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.85, flatShading: true }),
    32 * 12,
  );
  deathVoxels.name = 'creep-death';
  deathVoxels.count = 0;
  deathVoxels.frustumCulled = false;
  deathVoxels.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const deathColor = new THREE.Color('#c9bfb1');
  deathVoxels.setColorAt(0, deathColor);
  scene.add(deathVoxels);
  const deathPose = new THREE.Object3D();
  const shatters = createShatterPool(scene);
  let creepClock = 0;
  let towerBatch = createTowerBatch([]);
  let creepBatch = createInstanceBatch([]);
  scene.add(towerBatch.group, creepBatch.group);
  const rebuildTowers = () => {
    towerBatch.dispose();
    towerBatch = createTowerBatch([...cells.values()].map((piece) => piece.obj));
    scene.add(towerBatch.group);
  };
  const rebuildCreeps = () => {
    creepBatch.dispose();
    creepBatch = createInstanceBatch([...creeps.values()].map((creep) => creep.obj));
    creepBatch.group.name = 'creep-instances';
    scene.add(creepBatch.group);
  };
  const effects = createEffects(scene);
  const towerEffects = createTowerEffects(scene);
  const pedals = createPedalEffects(scene);
  let version = 0;

  // Walls draw as one merged mesh per board chunk (WALL_CHUNK cells square), so a maze change
  // re-merges only the chunks it touches. Each cell keeps its own block, hidden, for picking and
  // for fading: a faded block is shown on its own, see-through, and left out of its chunk's mesh.
  const wallChunks = new Map<number, THREE.Mesh>();
  const dirtyChunks = new Set<number>();
  const markWall = (k: number) => dirtyChunks.add(chunkOf(k));
  const faded = new Set<THREE.Object3D>();
  const fadedMaterials = new Map<THREE.Material, THREE.Material>();
  const fadedOf = (m: THREE.Material) => {
    let f = fadedMaterials.get(m);
    if (!f)
      fadedMaterials.set(
        m,
        (f = Object.assign(m.clone(), { transparent: true, opacity: 0.3, depthWrite: false })),
      );
    return f;
  };
  const dimmed = new Set<number>();
  const grayMaterials = new Map<THREE.Material, THREE.Material>();
  const grayscaleOf = (m: THREE.Material) => {
    let g = grayMaterials.get(m);
    if (!g) {
      g = m.clone();
      if ('color' in g && g.color instanceof THREE.Color) {
        const lum = g.color.r * 0.299 + g.color.g * 0.587 + g.color.b * 0.114;
        g.color.setRGB(lum * 0.65, lum * 0.65, lum * 0.65);
      }
      if ('emissive' in g && g.emissive instanceof THREE.Color) g.emissive.multiplyScalar(0.15);
      grayMaterials.set(m, g);
    }
    return g;
  };
  const applyCreepStealth = (obj: THREE.Object3D, stealth: boolean) => {
    obj.traverse((o) => {
      if (!(o instanceof THREE.Mesh) || Array.isArray(o.material)) return;
      o.userData.solid ??= o.material;
      const solid = o.userData.solid as THREE.Material;
      o.material = stealth ? fadedOf(solid) : solid;
    });
  };
  const applyTowerMaterials = () => {
    for (const [k, { obj }] of cells)
      obj.traverse((o) => {
        if (!(o instanceof THREE.Mesh)) return;
        o.userData.solid ??= o.material;
        o.material = faded.has(obj)
          ? fadedOf(o.userData.solid)
          : dimmed.has(k)
            ? grayscaleOf(o.userData.solid)
            : o.userData.solid;
      });
  };
  function rebuildWalls() {
    for (const id of dirtyChunks) {
      const old = wallChunks.get(id);
      if (old) {
        old.removeFromParent();
        old.geometry.dispose();
        wallChunks.delete(id);
      }
      const blocks: THREE.Mesh[] = [];
      for (const [k, { obj }] of walls) {
        if (chunkOf(k) !== id) continue;
        const show = faded.has(obj);
        obj.traverse((o) => {
          if (!(o instanceof THREE.Mesh)) return;
          o.visible = show;
          o.material = show ? fadedOf(WALL_MATERIAL) : WALL_MATERIAL;
          if (!show) blocks.push(o);
        });
      }
      if (!blocks.length) continue;
      const batch = mergedCopy(blocks, WALL_MATERIAL);
      batch.name = 'walls';
      batch.castShadow = batch.receiveShadow = true;
      scene.add(batch);
      wallChunks.set(id, batch);
    }
    dirtyChunks.clear();
  }

  // Walls are rebuilt from one shared footprint whenever any cell's occupant changes.
  let occupancy: Occupancy = new Map();
  let raster = wallRaster(occupancy);
  /** The maze as last synced (see mazeStamp); NaN before the first sync. */
  let lastMaze = NaN;
  /** The sim's maze version: changes whenever stones, gems or the beacon change. */
  const mazeStamp = () => game.mazeVersion;

  /** Sync towers and walls with the sim; false if the maze has not changed since the last call. */
  function syncCells() {
    const stamp = mazeStamp();
    if (stamp === lastMaze) return false;
    lastMaze = stamp;
    const occupied = new Map<number, { cell: Cell; name: string | null }>();
    for (const c of game.stones.values()) occupied.set(key(c), { cell: c, name: null });
    for (const g of game.gems) occupied.set(key(g.cell), { cell: g.cell, name: g.name });
    // Pedals (tablets) are floor tiles creeps walk over: no wall under or around them.
    const floor = new Set(
      [...occupied].filter(([, o]) => o.name?.includes('shiban')).map(([k]) => k),
    );
    const next: Occupancy = new Map(
      [...occupied].filter(([k]) => !floor.has(k)).map(([k, o]) => [k, o.name ? 'tower' : 'stone']),
    );
    // Cells whose occupant changed; only wall blocks within two cells of one can change shape.
    const changed: number[] = [];
    for (const [k, o] of next) if (occupancy.get(k) !== o) changed.push(k);
    for (const k of occupancy.keys()) if (!next.has(k)) changed.push(k);
    if (changed.length) {
      occupancy = next;
      raster = updateRaster(raster, occupancy, changed);
    }
    const near = new Set<number>();
    for (const k of changed)
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) near.add(k + dy * 64 + dx);
    for (const map of [cells, walls])
      for (const [k, p] of map)
        if (
          !occupied.has(k) ||
          (map === cells && !occupied.get(k)!.name) ||
          (map === walls && floor.has(k))
        ) {
          // A stone removed (not just a joint rebuild): the block crumbles.
          if (map === walls && !occupied.has(k)) pedals.crumble(p.obj.position);
          dispose(p.obj);
          map.delete(k);
          version++;
          if (map === walls) markWall(k);
        }
    for (const [k, { cell, name }] of occupied) {
      const { x: sx, z: sz } = toScene(cell);
      // Wall block: rebuilt when anything in its 5×5 neighbourhood changes.
      const wallSig = near.has(k) || !walls.has(k) ? neighbourhood(occupancy, cell) : -1;
      if (!floor.has(k) && wallSig >= 0 && walls.get(k)?.sig !== wallSig) {
        if (walls.has(k)) dispose(walls.get(k)!.obj);
        const obj = new THREE.Group().add(
          ...[wallMesh(raster, cell, WALL_MATERIAL)].filter((m) => !!m),
        );
        obj.position.set(sx, 0, sz);
        obj.userData.cell = cell;
        obj.userData.wall = true;
        scene.add(obj);
        walls.set(k, { sig: wallSig, obj });
        version++;
        markWall(k);
      }
      // Tower: rebuilt only when the gem changes; the wall handles every join.
      if (!name || cells.get(k)?.sig === name) continue;
      if (cells.has(k)) dispose(cells.get(k)!.obj);
      const obj = placedTower(name, floor.has(k));
      obj.position.set(sx, 0, sz);
      obj.userData.aimer = createAimer(obj);
      obj.userData.cell = cell;
      cells.set(k, { sig: name, obj });
      version++;
    }
    rebuildTowers();
    return true;
  }

  /** Creeps of a model: the factory's body grown to its board size. */
  function creepModel(name: string, flying: boolean, boss: boolean, elite = false, immunity = 0) {
    const id = `${name}:${flying}:${boss}:${elite}:${immunity}`;
    let template = creepTemplates.get(id);
    if (!template) {
      template = buildCreep(name, flying, boss, elite, immunity);
      creepTemplates.set(id, template);
    }
    return shareCopy(template);
  }
  function buildCreep(
    name: string,
    flying: boolean,
    boss: boolean,
    elite: boolean,
    immunity: number,
  ) {
    const scale = Number(game.unit(name)?.ModelScale ?? 1) * (elite ? 2 : 1);
    const obj = createCreep({ name, modelScale: scale, flying, boss, immunity });
    // Grow body and shadow in place; the body's flying altitude stays as the factory set it.
    const partScale = creepPartScale(scale, flying);
    for (const part of obj.children) part.scale.setScalar(partScale);
    // Creeps carry a painted shadow disc, so they need not cast real ones; one mesh per material.
    obj.traverse((o) => (o.castShadow = false));
    const limbs: THREE.Object3D[] = [];
    obj.traverse((part) => {
      if (part.name.startsWith('creep-limb-')) limbs.push(part);
    });
    mergeStatic(obj, limbs);
    return obj;
  }

  const creepTemplates = new Map<string, THREE.Object3D>();

  // The approach: creeps still to spawn, walking from the tunnel to S. Their models are reused
  // front to back, so as the leader becomes the sim's creep at S the rest simply walk on.
  const approach: THREE.Object3D[] = [];
  let approachName = '';
  function syncApproach(alpha: number, reducedMotion: boolean) {
    const next = tunnel && game.spawning;
    if (next && next.name !== approachName) {
      approach.splice(0).forEach(dispose);
      approachName = next.name;
    }
    let shown = 0;
    if (next && tunnel) {
      const s = toScene(game.flyRoute[0]);
      const [gx, gz] = [s.x - tunnel.x, s.z - tunnel.z];
      const length = Math.hypot(gx, gz);
      for (let k = 0; k < next.count; k++) {
        // Ticks until this creep spawns; it walks the lane at the speed it will spawn with.
        const ticks = next.next - alpha + k * next.every;
        const walk = Math.max(0, ticks) * next.speed;
        if (walk > length) break;
        let obj = approach[k];
        if (!obj) {
          obj = creepModel(next.name, next.name.includes('fly'), next.name.includes('boss'));
          scene.add(obj);
          approach.push(obj);
        }
        obj.visible = true;
        obj.position.set(s.x - (gx / length) * walk, 0, s.z - (gz / length) * walk);
        obj.rotation.y = Math.atan2(-gz, gx);
        const limbs = creepLimbs(obj);
        animateCreep(limbs, creepClock + k, next.name.includes('fly'), !reducedMotion);
        shown++;
      }
    }
    for (let k = shown; k < approach.length; k++) approach[k].visible = false;
  }

  // Health bars: every creep's backing and fill in two instanced, camera-facing quads.
  const barMesh = (color: string, order: number) => {
    const mesh = new THREE.InstancedMesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true }),
      MAX_BARS,
    );
    mesh.count = 0;
    mesh.renderOrder = order;
    mesh.frustumCulled = false;
    scene.add(mesh);
    return mesh;
  };
  const barBack = barMesh(BAR.back, 12);
  const barFill = barMesh('#ffffff', 13);
  barFill.setColorAt(0, BAR_FILL);
  // Orbiting 3D faceted crystal pips above debuffed creeps (one shard per active status, 1 draw call).
  const pipGeo = new THREE.OctahedronGeometry(0.085, 0).scale(0.75, 1.55, 0.75);
  pipGeo.computeVertexNormals();
  const statusPips = new THREE.InstancedMesh(
    pipGeo,
    new THREE.MeshStandardMaterial({
      flatShading: true,
      roughness: 0.2,
      metalness: 0.15,
    }),
    MAX_BARS * 3,
  );
  statusPips.name = 'creep-status-pips';
  statusPips.count = 0;
  statusPips.visible = false;
  statusPips.frustumCulled = false;
  statusPips.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  scene.add(statusPips);
  let prevPips = 0;
  const pipPose = new THREE.Object3D();
  const barPose = new THREE.Matrix4();
  const barAt = new THREE.Vector3();
  const barSize = new THREE.Vector3();
  const barRight = new THREE.Vector3();
  const hitStart = new THREE.Vector3();
  const hitEnd = new THREE.Vector3();

  function syncCreeps() {
    let changed = false;
    const alive = new Set(game.creeps.map((c) => c.id));
    for (const [id, v] of creeps)
      if (!alive.has(id)) {
        dispose(v.obj);
        creeps.delete(id);
        changed = true;
      }
    for (const c of game.creeps) {
      let v = creeps.get(c.id);
      const skills =
        c.skills ??
        Object.entries(game.unit(c.name) ?? {})
          .filter(([key]) => /^Ability\d+$/.test(key))
          .map(([, value]) => value);
      const skin =
        (skills.includes('enemy_wumian') ? 1 : 0) |
        (skills.includes('enemy_momian') || game.enraged ? 2 : 0);
      if (v && v.skin !== skin) {
        dispose(v.obj);
        creeps.delete(c.id);
        v = undefined;
        changed = true;
      }
      const stealth = !game.isCreepVisible(c);
      const statuses: CreepStatus[] = [];
      let hasFrost = false;
      let hasPoison = false;
      let hasBurn = false;
      let hasShred = false;
      let hasStun = false;
      for (const [modName, m] of Object.entries(c.modifiers ?? {})) {
        if (
          (m.states ?? []).some(
            (st) => st === 'MODIFIER_STATE_STUNNED' || st === 'MODIFIER_STATE_ROOTED',
          )
        )
          hasStun = true;
        if (m.slow < 0 || (m.properties?.MODIFIER_PROPERTY_MOVESPEED_BONUS_PERCENTAGE ?? 0) < 0)
          hasFrost = true;
        if (m.poison) {
          if (/huiyao|burn|fire|ranshao/i.test(modName)) hasBurn = true;
          else hasPoison = true;
        } else if (/huiyao|burn|fire|ranshao/i.test(modName)) {
          hasBurn = true;
        }
        if (m.armor < 0 || (m.properties?.MODIFIER_PROPERTY_MAGICAL_RESISTANCE_BONUS ?? 0) < 0)
          hasShred = true;
      }
      if (hasStun) statuses.push('stun');
      if (hasFrost) statuses.push('frost');
      if (hasPoison) statuses.push('poison');
      if (hasBurn) statuses.push('burn');
      if (hasShred) statuses.push('shred');
      if (!v) {
        const obj = creepModel(c.name, c.fly, c.boss, c.elite, skin);
        if (stealth) applyCreepStealth(obj, true);
        const tint = new THREE.Color(1, 1, 1);
        obj.userData.tint = tint;
        v = {
          obj,
          skin,
          stealth,
          statuses,
          tint,
          ratio: 1,
          prev: { x: c.x, y: c.y },
          cur: { x: c.x, y: c.y },
          height: new THREE.Box3().setFromObject(obj).max.y + 0.15,
          fly: c.fly,
          limbs: creepLimbs(obj),
          off: { x: 0, y: 0 },
        };
        creeps.set(c.id, v);
        changed = true;
      } else {
        v.statuses = statuses;
        if (v.stealth !== stealth) {
          v.stealth = stealth;
          applyCreepStealth(v.obj, stealth);
          changed = true;
        }
      }
      v.prev = v.cur;
      v.cur = { x: c.x, y: c.y };
      v.ratio = Math.max(0, c.hp / c.maxHp);
    }
    if (changed) rebuildCreeps();
  }

  return {
    get version() {
      return version;
    },
    /** Where each creep is drawn now (scene units) and how tall it stands, for picking. */
    creepPoints: () =>
      [...creeps].map(([id, v]) => ({
        id,
        x: v.obj.position.x,
        z: v.obj.position.z,
        height: v.height,
      })),
    /** Stones and towers, for occluder fading. */
    objects: () => [...cells.values(), ...walls.values()].map((p) => p.obj),
    /** The tower and wall block on a board cell, if any: a cell grid for occluder tests. */
    objectsAt(cell: Cell) {
      const k = key(cell);
      return [cells.get(k)?.obj, walls.get(k)?.obj].filter((o): o is THREE.Object3D => !!o);
    },
    /** Show or hide the towers' aura rings. */
    setAurasVisible(visible: boolean) {
      effects.setAurasVisible(visible);
    },
    setQuality(tier: 'high' | 'low') {
      effects.setQuality(tier);
    },
    /** Fade these towers and wall blocks (they stand between the camera and the focus). */
    fade(hit: Set<THREE.Object3D>) {
      const towerFadeChanged = [...cells.values()].some(
        ({ obj }) => faded.has(obj) !== hit.has(obj),
      );
      // Only chunks whose blocks change state are re-merged.
      for (const o of [...faded, ...hit])
        if (faded.has(o) !== hit.has(o) && o.userData.wall) markWall(key(o.userData.cell));
      faded.clear();
      for (const o of hit) faded.add(o);
      applyTowerMaterials();
      if (towerFadeChanged) rebuildTowers();
      if (dirtyChunks.size) rebuildWalls();
    },
    /** Desaturate existing non-draft towers while the player is choosing among 5 placed gems. */
    setDimmed(dimCells: Cell[]) {
      const next = new Set(dimCells.map(key));
      if (next.size === dimmed.size && [...next].every((k) => dimmed.has(k))) return;
      dimmed.clear();
      for (const k of next) dimmed.add(k);
      applyTowerMaterials();
      rebuildTowers();
    },
    /** Call after every sim tick. */
    afterStep() {
      const tower = (g: (typeof game.gems)[number]) => {
        const { x, z } = toScene(g.cell);
        return {
          id: g.id,
          x,
          z,
          color: towerColor(g.name),
          abilities: game.abilities(g.name),
          name: g.name,
        };
      };
      beacon.visible = !!game.beacon;
      if (game.beacon) {
        const b = toScene(game.beacon);
        beacon.position.set(b.x, 1.2, b.z);
      }
      if (syncCells()) {
        if (dirtyChunks.size) rebuildWalls();
        // Walls and tower bases standing in a field get its glaze.
        effects.setTowers(game.gems.map(tower), [
          ...[...game.stones.values()].map(toScene),
          ...game.gems.map((g) => toScene(g.cell)),
        ]);
      }
      const towerFxEntries: TowerEffectEntry[] = [];
      for (const g of game.gems) {
        if (g.name.includes('shiban')) continue;
        const kinds = towerEffectKinds(game.towerStatuses(g), g.name);
        if (!kinds.length) continue;
        const at = toScene(g.cell);
        const h = (cells.get(key(g.cell))?.obj.userData.muzzleY as number | undefined) ?? 1.2;
        towerFxEntries.push({
          x: at.x,
          z: at.z,
          height: h,
          effects: kinds,
          phase: (g.id * 0.31) % 1,
        });
      }
      towerEffects.setEntries(towerFxEntries);
      // Capture endpoints before removing dead creeps, so lethal shots still arrive and burst.
      const killed = new Set(game.events.filter((e) => e.type === 'kill').map((e) => e.id));
      for (const id of killed) {
        const creep = creeps.get(id);
        if (!creep) continue;
        if (dying.length >= 32) dying.shift();
        const at = toScene(creep.cur);
        // Sample the killed creep's actual body hide and crystal colors for dynamic death cubes.
        const bodyColor = new THREE.Color('#9c7f62');
        const gemColor = new THREE.Color('#cf9ae9');
        let gotBody = false;
        let gotGem = false;
        creep.obj.traverse((o) => {
          if (!(o instanceof THREE.Mesh) || Array.isArray(o.material)) return;
          const m = o.material as THREE.MeshStandardMaterial;
          if (!m.color || (m.transparent && m.opacity < 0.5)) return;
          if (!gotBody) {
            bodyColor.copy(m.color);
            gotBody = true;
          } else if (
            !gotGem &&
            m.emissive &&
            (m.emissive.r > 0 || m.emissive.g > 0 || m.emissive.b > 0)
          ) {
            gemColor.copy(m.color);
            gotGem = true;
          }
        });
        if (!gotGem) gemColor.copy(bodyColor).offsetHSL(0, 0.1, 0.15);
        dying.push({ ...at, height: creep.height, id, age: 0, bodyColor, gemColor });
        shatters.spawn(
          `${creep.obj.userData.kind ?? 'creep'}:${creep.fly ? 1 : 0}:${creep.skin}:${creep.height.toFixed(2)}`,
          creep.obj,
          at,
          creep.obj.rotation.y,
        );
      }
      // Track each tower's primary attack target this tick so splash cleave waves only fire when
      // at least one *other* creep takes cleave damage.
      const primaryTarget = new Map<number, number>();
      for (const e of game.events) {
        if (e.type === 'attack' && e.via === 'attack') primaryTarget.set(e.from, e.to);
      }
      for (const e of game.events)
        if (e.type === 'leak' && castleGate) {
          const creep = creeps.get(e.id);
          if (creep) {
            const obj = shareCopy(creep.obj);
            const from = toScene(creep.cur);
            obj.position.set(from.x, 0, from.z);
            obj.name = 'castle-attacker';
            scene.add(obj);
            attackers.push({ obj, from: obj.position.clone(), age: 0 });
          }
        } else if (e.type === 'attack') {
          if ((e.via === 'attack' || e.via === 'split' || e.via === 'splash') && e.damage <= 0)
            continue;
          if (e.via === 'splash' && primaryTarget.get(e.from) === e.to) continue;
          const gem = game.gems.find((g) => g.id === e.from);
          const previous = creeps.get(e.to);
          if (!gem) continue;
          const start = toScene(gem.cell);
          const end = toScene(e);
          const muzzleY =
            (cells.get(key(gem.cell))?.obj.userData.muzzleY as number | undefined) ?? 1.2;
          effects.hit(
            e.via,
            tower(gem),
            hitStart.set(start.x, muzzleY, start.z),
            hitEnd.set(end.x, (previous?.height ?? 0.8) - 0.25, end.z),
            killed.has(e.to),
          );
        } else if (e.type === 'tablet') {
          const gem = game.gems.find((g) => g.id === e.from);
          if (!gem) continue;
          const at = toScene(gem.cell);
          pedals.trigger(
            { x: at.x, z: at.z },
            e.operations,
            (x, y) => toScene({ x, y }),
            game.creeps,
            e.target,
            e.allies.flatMap((id) => {
              const ally = game.gems.find((a) => a.id === id);
              return ally ? [toScene(ally.cell)] : [];
            }),
          );
        }
      syncCreeps();
    },
    /** Call every frame; `alpha` is the fraction of the current tick that has elapsed. */
    frame(alpha: number, dt: number, reducedMotion = false, camera?: THREE.Camera) {
      creepClock += dt;
      let voxelCount = 0;
      for (let i = dying.length - 1; i >= 0; i--) {
        const death = dying[i];
        death.age += dt;
        const t = Math.min(1, death.age / (reducedMotion ? 0.15 : 1));
        if (t >= 1) {
          dying.splice(i, 1);
          continue;
        }
        for (let k = 0; k < 12; k++) {
          const angle = (k * 2.399 + death.id) % (Math.PI * 2);
          const radius =
            0.08 + (k % 3) * 0.08 + (reducedMotion ? 0 : death.age * (0.8 + (k % 4) * 0.12));
          const size = Math.min(0.2, death.height * 0.18) * (1 - Math.max(0, (t - 0.75) / 0.25));
          const startHeight = death.height * (0.2 + (k % 4) * 0.17);
          const velocity = reducedMotion ? 0 : 1.6 + (k % 4) * 0.15;
          const gravity = 9;
          const impact =
            (velocity + Math.sqrt(velocity ** 2 + 2 * gravity * startHeight)) / gravity;
          const bounceTime = Math.max(0, death.age - impact);
          // shortcut: cubes bounce off the ground only; use rigid bodies if object collisions are needed.
          const height =
            death.age < impact
              ? startHeight + velocity * death.age - (gravity * death.age ** 2) / 2
              : Math.max(
                  0,
                  (gravity * impact - velocity) * 0.3 * bounceTime -
                    (gravity * bounceTime ** 2) / 2,
                );
          deathPose.position.set(
            death.x + Math.cos(angle) * radius,
            size / 2 + height,
            death.z + Math.sin(angle) * radius,
          );
          deathPose.rotation.set(t * (k % 2 ? 2 : -2), angle, t * ((k % 3) - 1));
          deathPose.scale.setScalar(size);
          deathPose.updateMatrix();
          deathVoxels.setMatrixAt(voxelCount, deathPose.matrix);
          // 1 in 3 cubes flashes the creep's crystal color; the rest match its species/immunity hide.
          deathColor.copy(k % 3 === 0 ? death.gemColor : death.bodyColor);
          if (k % 2 === 1) deathColor.multiplyScalar(0.86);
          deathVoxels.setColorAt(voxelCount, deathColor);
          voxelCount++;
        }
      }
      deathVoxels.count = voxelCount;
      deathVoxels.instanceMatrix.needsUpdate = true;
      if (deathVoxels.instanceColor) deathVoxels.instanceColor.needsUpdate = true;
      shatters.frame(dt, reducedMotion);
      syncApproach(alpha, reducedMotion);
      for (let i = attackers.length - 1; i >= 0; i--) {
        const attacker = attackers[i];
        attacker.age += dt;
        if (attacker.age >= 1.2 || !castleGate) {
          dispose(attacker.obj);
          attackers.splice(i, 1);
          continue;
        }
        const progress = Math.min(1, attacker.age / 0.8);
        attacker.obj.position.set(
          attacker.from.x + (castleGate.x - attacker.from.x) * progress,
          0,
          attacker.from.z + (castleGate.z - attacker.from.z) * progress,
        );
        attacker.obj.rotation.y = Math.atan2(
          -(castleGate.z - attacker.from.z),
          castleGate.x - attacker.from.x,
        );
        if (!reducedMotion && progress === 1)
          attacker.obj.rotation.z = -0.3 * Math.sin(((attacker.age - 0.8) * Math.PI) / 0.4);
      }
      const facing = camera?.quaternion ?? new THREE.Quaternion();
      barRight.set(1, 0, 0).applyQuaternion(facing);
      let bars = 0;
      let pips = 0;
      for (const v of creeps.values()) {
        const x = v.prev.x + (v.cur.x - v.prev.x) * alpha;
        const y = v.prev.y + (v.cur.y - v.prev.y) * alpha;
        if (!v.fly) {
          const goal = wallPush((px, py) => filledAtPoint(raster, px, py), x, y);
          const k = 1 - Math.exp(-10 * dt);
          v.off.x += (goal.x - v.off.x) * k;
          v.off.y += (goal.y - v.off.y) * k;
        }
        const s = toScene({ x: x + v.off.x, y: y + v.off.y });
        // The creep factory already lifts flying bodies; the group stays on the ground with the shadow.
        v.obj.position.set(s.x, 0, s.z);
        const [dx, dy] = [v.cur.x - v.prev.x, v.cur.y - v.prev.y];
        if (dx || dy) v.obj.rotation.y = Math.atan2(dy, dx);
        const stunned = v.statuses.includes('stun');
        animateCreep(
          v.limbs,
          creepClock + v.obj.id * 0.1,
          v.fly,
          !reducedMotion && !stunned && (v.fly || !!(dx || dy)),
        );
        creepStatusTint(v.statuses, creepClock, v.tint, reducedMotion);
        if (v.statuses.length && pips < MAX_BARS * 3) {
          const n = v.statuses.length;
          const orbitR = n === 1 ? 0 : 0.24;
          const baseY = v.height - 0.12;
          for (let k = 0; k < n && pips < MAX_BARS * 3; k++) {
            const ang = (reducedMotion ? 0 : creepClock * 2.4) + (k * Math.PI * 2) / n;
            pipPose.position.set(
              s.x + Math.cos(ang) * orbitR,
              baseY + (reducedMotion ? 0 : Math.sin(creepClock * 4 + k) * 0.03),
              s.z + Math.sin(ang) * orbitR,
            );
            pipPose.rotation.set(0, ang * 1.5, 0);
            pipPose.scale.setScalar(1);
            pipPose.updateMatrix();
            statusPips.setMatrixAt(pips, pipPose.matrix);
            statusPips.setColorAt(pips, STATUS_COLORS[v.statuses[k]]);
            pips++;
          }
        }
        if (v.ratio > 0 && bars < MAX_BARS) {
          // The fill is left-aligned on its backing in screen space.
          barAt.set(s.x, v.height, s.z);
          barBack.setMatrixAt(
            bars,
            barPose.compose(barAt, facing, barSize.set(BAR.width, BAR.height, 1)),
          );
          const w = BAR.width * v.ratio;
          barAt.addScaledVector(barRight, -(BAR.width - w) / 2);
          barFill.setMatrixAt(bars, barPose.compose(barAt, facing, barSize.set(w, BAR.height, 1)));
          barFill.setColorAt(bars, v.ratio < 0.3 ? BAR_LOW : BAR_FILL);
          bars++;
        }
      }
      towerBatch.update();
      creepBatch.update();
      statusPips.count = pips;
      statusPips.visible = pips > 0;
      if (pips > 0 || prevPips > 0) {
        statusPips.instanceMatrix.needsUpdate = true;
        if (statusPips.instanceColor) statusPips.instanceColor.needsUpdate = true;
      }
      prevPips = pips;
      barBack.count = barFill.count = bars;
      barBack.instanceMatrix.needsUpdate = barFill.instanceMatrix.needsUpdate = true;
      if (barFill.instanceColor) barFill.instanceColor.needsUpdate = true;
      // Towers face their current target; visual travel never delays sim damage.
      for (const g of game.gems) {
        const obj = cells.get(key(g.cell))?.obj;
        const t = g.target !== null ? creeps.get(g.target) : undefined;
        // Aura-only and zero-damage towers keep a static model.
        const maxDamage = Number(game.unit(g.name)?.AttackDamageMax ?? 0);
        if (!obj || !game.attacks(g.name) || maxDamage <= 0) continue;
        // Heads ease toward the target and turn smoothly onto the next one (issue #14).
        const aimer = obj.userData.aimer as ReturnType<typeof createAimer>;
        aimer.update(t?.obj.position.x, t?.obj.position.z, dt, reducedMotion);
      }
      effects.frame(dt, reducedMotion, camera);
      towerEffects.frame(dt, reducedMotion);
      pedals.frame(dt, reducedMotion);
    },
  };
}
