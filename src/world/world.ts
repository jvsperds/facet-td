import * as THREE from 'three';
import type { Board, Cell } from '../sim/board';
import { TICK_HZ, type Game } from '../sim/game';
import { createEnvironment } from './environment';
import { createMvpBanner, type MvpBanner } from './mvp-banner';
import { createPieces } from './pieces';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { TURRET_TOP, WALL_TOP } from './walls';

const BOARD_CELLS = 37 * 37;
import { azimuth, elevation, frame, toCell, toScene, type Rect, type ViewState } from './view';

// Draws the board and owns the orthographic camera. Reads sim state, never changes it.

const PALETTE = {
  // Deep cool-slate cavern beyond the chamber so chunky walls and gems pop.
  backdrop: '#1A1F28',
  cellA: '#3B4350',
  cellB: '#343C48',
  noBuild: '#2B313C',
  waypoint: '#505866',
  slab: '#222732',
  selected: '#3C4A5C',
  selectedEdge: '#F5E4B8',
  focus: '#4F9EFF',
};
/** Critically damped spring angular frequencies (rad/s) for smooth, interruptible camera motion. */
const VIEW_SPRING_OMEGA = 8;
const ORBIT_SPRING_OMEGA = 10;

/** Analytical critically damped spring step (zero overshoot, C1 continuous on target changes). */
function springStep(x: number, v: number, to: number, omega: number, dt: number): [number, number] {
  const d = x - to;
  const e = Math.exp(-omega * dt);
  const b = v + omega * d;
  return [to + (d + b * dt) * e, (v - omega * b * dt) * e];
}
const CASTLE_MAX_HP = 100;
const LABELS = ['S', '1', '2', '3', '4', '5', 'E'];
const LABEL_MIN_PX = 22;

export type World = ReturnType<typeof createWorld>;

/** Render quality: `auto` picks from the device and measured frame times. */
export type Quality = 'auto' | 'high' | 'low';
const QUALITY_KEY = 'facet-td:quality';
const qualityListeners = new Set<() => void>();

/** The stored quality choice (`auto` if none). */
export function getQuality(): Quality {
  try {
    const q = localStorage.getItem(QUALITY_KEY);
    return q === 'high' || q === 'low' ? q : 'auto';
  } catch {
    return 'auto';
  }
}

/**
 * Choose the render quality (for the settings UI). Pixel ratio and shadows change at once;
 * antialiasing is fixed when the WebGL context is made, so it follows on the next load.
 */
export function setQuality(q: Quality) {
  try {
    localStorage.setItem(QUALITY_KEY, q);
  } catch {
    // Storage unavailable: the choice lasts for this session.
  }
  sessionQuality = q;
  qualityListeners.forEach((f) => f());
}
let sessionQuality: Quality | undefined;

/** A weak device by its traits: touch-first, a small screen, or little memory. */
export function weakDevice(
  env: { coarse: boolean; minSide: number; memory?: number } = {
    coarse: typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches,
    minSide: Math.min(screen.width, screen.height),
    memory: (navigator as { deviceMemory?: number }).deviceMemory,
  },
) {
  return env.coarse || env.minSide < 600 || (env.memory !== undefined && env.memory <= 4);
}

/** Settings per tier: pixel-ratio cap, shadow map size, MSAA. */
export const TIERS = {
  high: { maxPixelRatio: 2, shadow: 2048, antialias: true },
  low: { maxPixelRatio: 1.5, shadow: 1024, antialias: false },
} as const;

export function createWorld(board: Board, game: Game) {
  // Quality tier: chosen, or picked from the device; `auto` also drops to low when frames stay
  // slow at the lowest pixel ratio.
  const choice = () => sessionQuality ?? getQuality();
  let tier: 'high' | 'low' =
    choice() === 'auto' ? (weakDevice() ? 'low' : 'high') : (choice() as 'high' | 'low');
  const renderer = new THREE.WebGLRenderer({ antialias: TIERS[tier].antialias });
  // Adaptive resolution: start sharp, and if frames run long (a weak GPU at a high pixel ratio),
  // step the pixel ratio down until 60 fps holds; step back up when there is headroom again.
  let sharpest = Math.min(devicePixelRatio, TIERS[tier].maxPixelRatio);
  let pixelRatio = sharpest;
  let slowAtFloor = 0;
  renderer.setPixelRatio(pixelRatio);
  let slowMs = 0;
  let fastMs = 0;
  let sampleMs = 0;
  const adapt = (frameMs: number) => {
    if (frameMs > 250) return; // a hidden tab or a stall, not the steady frame rate
    sampleMs += frameMs;
    if (frameMs > 19) slowMs += frameMs;
    else if (frameMs < 15) fastMs += frameMs;
    if (sampleMs < 1500) return;
    const next =
      slowMs > sampleMs * 0.4
        ? Math.max(0.75, pixelRatio - 0.25)
        : fastMs > sampleMs * 0.95
          ? Math.min(sharpest, pixelRatio + 0.25)
          : pixelRatio;
    if (next !== pixelRatio) {
      pixelRatio = next;
      renderer.setPixelRatio(pixelRatio);
    }
    // Still slow at the floor for three samples running: drop to the low tier (auto only).
    slowAtFloor =
      next === pixelRatio && pixelRatio === 0.75 && slowMs > sampleMs * 0.4 ? slowAtFloor + 1 : 0;
    if (slowAtFloor >= 3 && tier === 'high' && choice() === 'auto') applyTier('low');
    sampleMs = slowMs = fastMs = 0;
  };
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  // Everything that casts a shadow is static (walls, towers, the vault), so the shadow map is only
  // redrawn when the board changes, not every frame. Creeps paint their own shadow discs.
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = true;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  renderer.domElement.setAttribute('role', 'img');
  renderer.domElement.setAttribute(
    'aria-label',
    'Game board. Use the arrow keys to move the cell cursor.',
  );
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(PALETTE.backdrop);
  const camera = new THREE.OrthographicCamera();

  const hemi = new THREE.HemisphereLight('#f6f3e9', '#4a5568', 1.65);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight('#fff1da', 1.85);
  const sunHealthy = new THREE.Color('#fff1da');
  const sunCritical = new THREE.Color('#e0b8be');
  const bgHealthy = new THREE.Color(PALETTE.backdrop);
  const bgCritical = new THREE.Color('#191118');
  const applyMood = (hpRatio: number) => {
    const t = Math.max(0, Math.min(1, hpRatio));
    hemi.intensity = 0.95 + 0.7 * t;
    sun.intensity = 1.15 + 0.7 * t;
    sun.color.copy(sunCritical).lerp(sunHealthy, t);
    (scene.background as THREE.Color).copy(bgCritical).lerp(bgHealthy, t);
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.mood =
        t <= 0.25 ? 'critical' : t <= 0.6 ? 'warning' : 'healthy';
    }
  };
  applyMood(game.castleHp / CASTLE_MAX_HP);
  sun.position.set(-12, 30, 18);
  sun.castShadow = true;
  Object.assign(sun.shadow.camera, { left: -27, right: 27, top: 27, bottom: -27, far: 80 });
  sun.shadow.mapSize.set(TIERS[tier].shadow, TIERS[tier].shadow);
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.02;
  scene.add(sun);
  function applyTier(next: 'high' | 'low') {
    tier = next;
    sharpest = Math.min(devicePixelRatio, TIERS[tier].maxPixelRatio);
    pixelRatio = Math.min(pixelRatio, sharpest);
    renderer.setPixelRatio(pixelRatio);
    pieces.setQuality(tier);
    const size = TIERS[tier].shadow;
    if (sun.shadow.mapSize.x !== size) {
      sun.shadow.mapSize.set(size, size);
      sun.shadow.map?.dispose();
      sun.shadow.map = null;
      renderer.shadowMap.needsUpdate = true;
    }
  }
  qualityListeners.add(() => {
    const q = choice();
    applyTier(q === 'auto' ? (weakDevice() ? 'low' : 'high') : q);
  });

  // Ground: one mesh of per-cell quads coloured by cell kind.
  const n = board.size;
  const pos: number[] = [];
  const col: number[] = [];
  const c = new THREE.Color();
  for (let y = 1; y <= n; y++)
    for (let x = 1; x <= n; x++) {
      const kind = board.kind({ x, y });
      c.set(
        kind === 'no-build'
          ? PALETTE.noBuild
          : kind === 'waypoint'
            ? PALETTE.waypoint
            : (x + y) % 2
              ? PALETTE.cellB
              : PALETTE.cellA,
      );
      const { x: sx, z: sz } = toScene({ x, y });
      const [x0, x1, z0, z1] = [sx - 0.5, sx + 0.5, sz - 0.5, sz + 0.5];
      pos.push(x0, 0, z0, x0, 0, z1, x1, 0, z1, x0, 0, z0, x1, 0, z1, x1, 0, z0);
      for (let i = 0; i < 6; i++) col.push(c.r, c.g, c.b);
    }
  const groundGeometry = new THREE.BufferGeometry();
  groundGeometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  groundGeometry.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  groundGeometry.computeVertexNormals();
  const ground = new THREE.Mesh(
    groundGeometry,
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1 }),
  );
  ground.receiveShadow = true;
  const slab = new THREE.Mesh(
    new THREE.BoxGeometry(n + 0.6, 0.3, n + 0.6),
    new THREE.MeshStandardMaterial({ color: PALETTE.slab, roughness: 1 }),
  );
  slab.position.y = -0.17; // top 2 cm under the ground: closer z-fights
  slab.receiveShadow = true;
  scene.add(ground, slab);

  // The sunken voxel cave, its entrance above S and the crystal vault behind E (environment.ts).
  const cave = createEnvironment(scene, board.waypoints[0].cell, board.waypoints.at(-1)!.cell);

  // Stones, towers and creeps follow the sim (pieces.ts).
  const pieces = createPieces(scene, game, cave.tunnel, cave.castleGate);
  pieces.setQuality(tier);
  const route = new THREE.Line(
    new THREE.BufferGeometry(),
    new THREE.LineBasicMaterial({ color: '#164FAD', depthTest: false }),
  );
  const flyingRoute = new THREE.Line(
    new THREE.BufferGeometry(),
    new THREE.LineDashedMaterial({
      color: '#5A3421',
      depthTest: false,
      dashSize: 0.3,
      gapSize: 0.25,
    }),
  );
  const routes = new THREE.Group().add(route, flyingRoute);
  route.renderOrder = flyingRoute.renderOrder = 5;
  routes.visible = false;
  scene.add(routes);
  let lastRoute: Cell[] | undefined;
  function syncRoute() {
    if (game.route === lastRoute) return;
    lastRoute = game.route;
    for (const [line, cells] of [
      [route, game.route],
      [flyingRoute, game.flyRoute],
    ] as const) {
      line.geometry.dispose();
      line.geometry = new THREE.BufferGeometry().setFromPoints(
        cells.map((cell) => {
          const { x, z } = toScene(cell);
          return new THREE.Vector3(x, 0.05, z);
        }),
      );
      line.computeLineDistances();
    }
  }
  let lastStep = performance.now();

  // Waypoint labels stay upright and unoccluded through every rotation.
  const labels = board.waypoints.map((w, i) => {
    const sprite = label(LABELS[i]);
    const { x, z } = toScene(w.cell);
    sprite.position.set(x, 0.75, z);
    scene.add(sprite);
    return sprite;
  });

  // Selection (filled cell, pale rim) and keyboard cursor (dashed focus ring), drawn above terrain.
  const selectedFill = new THREE.Mesh(
    new THREE.PlaneGeometry(0.92, 0.92).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: PALETTE.selected }),
  );
  selectedFill.position.y = 0.005;
  const selectedRim = rim(0.96, new THREE.LineBasicMaterial({ color: PALETTE.selectedEdge }));
  const cursor = rim(
    1.04,
    new THREE.LineDashedMaterial({
      color: PALETTE.focus,
      dashSize: 0.12,
      gapSize: 0.08,
    }),
  );
  cursor.computeLineDistances();
  const selection = new THREE.Group().add(selectedFill, selectedRim);
  for (const o of [selection, cursor]) {
    o.visible = false;
    scene.add(o);
  }
  selectedRim.renderOrder = cursor.renderOrder = 10;

  // Row and column guides through the highlighted cell: faint white strips across the board that fade
  // over the five cells nearest each edge, so the axis reads without boxing the board in.
  const guideStrip = (alongX: boolean) => {
    const pos: number[] = [];
    const col: number[] = [];
    for (let i = 1; i <= n; i++) {
      const edge = Math.min(i - 1, n - i);
      const alpha = 0.1 * (edge >= 5 ? 1 : (edge + 1) / 6);
      // Along x: scene x = i - 19 on the row's line; along z: scene z = 19 - i on the column's.
      const [a, b] = alongX ? [i - 19.5, i - 18.5] : [18.5 - i, 19.5 - i];
      const quad = alongX
        ? [a, -0.5, a, 0.5, b, 0.5, a, -0.5, b, 0.5, b, -0.5]
        : [-0.5, a, -0.5, b, 0.5, b, -0.5, a, 0.5, b, 0.5, a];
      for (let k = 0; k < 12; k += 2) {
        pos.push(quad[k], 0, quad[k + 1]);
        col.push(1, 1, 1, alpha); // white
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
    const m = new THREE.Mesh(
      g,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    m.position.y = 0.012;
    m.visible = false;
    scene.add(m);
    return m;
  };
  const guideRow = guideStrip(true);
  const guideColumn = guideStrip(false);

  // Highlights: a pulsing ring under towers that can combine (gold) or that keep as a better gem
  // or belong to a pinned recipe (blue).
  const HIGHLIGHTS = 48;
  const glowRing = (color: string) => {
    const mesh = new THREE.InstancedMesh(
      new THREE.RingGeometry(0.42, 0.56, 8, 1, Math.PI / 8).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color, transparent: true, depthWrite: false }),
      HIGHLIGHTS,
    );
    mesh.count = 0;
    mesh.renderOrder = 9;
    scene.add(mesh);
    return mesh;
  };
  const combineRings = glowRing('#F2B84B');
  const betterRings = glowRing('#6FB7FF');
  const draftRings = glowRing('#6FE6A8');
  const ringPose = new THREE.Matrix4();
  // Persistent 3D flowing MVP war-banners: every tower with MVP stacks (>= 1) keeps its own flag
  // with Roman numeral I..IX, upgrading to the Royal Gold Grand Banner at full stack (X).
  const mvpGroup = new THREE.Group();
  mvpGroup.name = 'mvp-banners';
  scene.add(mvpGroup);
  const mvpBanners = new Map<number, MvpBanner>();
  function syncMvpBanners() {
    const active = new Set<number>();
    for (const g of game.gems) {
      const level = g.level ?? 0;
      if (level < 1) continue;
      active.add(g.id);
      let banner = mvpBanners.get(g.id);
      if (!banner) {
        banner = createMvpBanner(level);
        mvpBanners.set(g.id, banner);
        mvpGroup.add(banner.group);
      } else {
        banner.setLevel(level);
      }
      const { x, z } = toScene(g.cell);
      banner.group.position.set(x, TURRET_TOP, z);
    }
    for (const [id, banner] of mvpBanners) {
      if (!active.has(id)) {
        mvpGroup.remove(banner.group);
        mvpBanners.delete(id);
      }
    }
  }
  syncMvpBanners();
  // Maze guide (guides.ts): a flat gold tile on every cell the chosen guide wants filled.
  const mazeGuide = new THREE.InstancedMesh(
    new THREE.PlaneGeometry(0.9, 0.9).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({
      color: '#f2c52e',
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
    }),
    BOARD_CELLS,
  );
  mazeGuide.count = 0;
  mazeGuide.renderOrder = 1;
  mazeGuide.frustumCulled = false;
  scene.add(mazeGuide);
  // A built stone the guide wants open: a faint dark X on its top (GemTD's remove mark).
  const guideClear = new THREE.InstancedMesh(
    mergeGeometries(
      [Math.PI / 4, -Math.PI / 4].map((a) => new THREE.BoxGeometry(0.66, 0.012, 0.1).rotateY(a)),
    ),
    // Drawn over everything: wall walkways and tower plinths would otherwise hide a flat mark.
    new THREE.MeshBasicMaterial({
      color: '#c0281e',
      transparent: true,
      opacity: 0.8,
      depthTest: false,
      depthWrite: false,
    }),
    BOARD_CELLS,
  );
  guideClear.count = 0;
  guideClear.renderOrder = 4;
  guideClear.frustumCulled = false;
  scene.add(guideClear);

  // The selected creep: a gold ring that follows it.
  const creepRing = new THREE.Group().add(
    new THREE.Mesh(
      new THREE.RingGeometry(0.33, 0.47, 40).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: '#E8C86A', depthTest: false, transparent: true }),
    ),
    // A dark outline keeps it readable on the pale floor.
    new THREE.Mesh(
      new THREE.RingGeometry(0.47, 0.55, 40).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: '#202429', depthTest: false, transparent: true }),
    ),
  );
  creepRing.children.forEach((m) => (m.renderOrder = 11));
  creepRing.visible = false;
  scene.add(creepRing);
  let markedCreep: number | null = null;

  // Attack range of the selected tower: a pale ring with a faint fill, drawn on the ground.
  const range = new THREE.Group().add(
    new THREE.Mesh(
      new THREE.RingGeometry(0.985, 1, 96).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({
        color: '#F4F3EF',
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
      }),
    ),
    new THREE.Mesh(
      new THREE.CircleGeometry(1, 96).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({
        color: '#F4F3EF',
        transparent: true,
        opacity: 0.08,
        depthWrite: false,
      }),
    ),
  );
  range.position.y = 0.025;
  range.visible = false;
  range.renderOrder = 4;
  scene.add(range);

  // Camera state: the shown elevation/azimuth/zoom/pan follow the target with a critically damped
  // spring so 2D/iso switches and repeated board rotations stay smooth without stop-start stutters.
  let target: ViewState = { mode: 'iso', rotation: 0, zoom: 1, panX: 0, panZ: 0 };
  let shown = { e: elevation(target), a: azimuth(target), zoom: 1, panX: 0, panZ: 0 };
  let vel = { e: 0, a: 0, zoom: 0, panX: 0, panZ: 0 };
  let lastPlace = 0;
  /** False from an animated setView until the spring settles on the target. */
  let settled = true;
  let viewport: Rect = { x: 0, y: 0, w: 1, h: 1 };
  let panels: Rect[] = [];
  let current = frame(target, shown.e, shown.a, viewport, panels);
  let lastAngles = { e: shown.e, a: shown.a };
  let lastTurn = -Infinity;
  let focusCells: Cell[] = [];

  function setView(next: ViewState, animate: boolean) {
    target = next;
    const instant = !animate || reducedMotion.matches;
    if (instant) {
      shown = {
        e: elevation(target),
        a: azimuth(target),
        zoom: target.zoom,
        panX: target.panX,
        panZ: target.panZ,
      };
      vel = { e: 0, a: 0, zoom: 0, panX: 0, panZ: 0 };
      settled = true;
      // An instant change takes effect now, so picks never see the old projection.
      place(performance.now());
      return;
    }
    settled = false;
  }

  function place(now: number) {
    const dt = lastPlace ? Math.min(0.05, Math.max(0, (now - lastPlace) / 1000)) : 0;
    lastPlace = now;
    const to = {
      e: elevation(target),
      a: azimuth(target),
      zoom: target.zoom,
      panX: target.panX,
      panZ: target.panZ,
    };
    if (!settled && dt > 0) {
      [shown.e, vel.e] = springStep(shown.e, vel.e, to.e, VIEW_SPRING_OMEGA, dt);
      [shown.a, vel.a] = springStep(shown.a, vel.a, to.a, ORBIT_SPRING_OMEGA, dt);
      [shown.zoom, vel.zoom] = springStep(shown.zoom, vel.zoom, to.zoom, ORBIT_SPRING_OMEGA, dt);
      [shown.panX, vel.panX] = springStep(shown.panX, vel.panX, to.panX, ORBIT_SPRING_OMEGA, dt);
      [shown.panZ, vel.panZ] = springStep(shown.panZ, vel.panZ, to.panZ, ORBIT_SPRING_OMEGA, dt);
      const done =
        Math.abs(shown.e - to.e) < 0.005 &&
        Math.abs(shown.a - to.a) < 0.005 &&
        Math.abs(shown.zoom - to.zoom) < 0.0005 &&
        Math.abs(shown.panX - to.panX) < 0.002 &&
        Math.abs(shown.panZ - to.panZ) < 0.002 &&
        Math.abs(vel.e) < 0.02 &&
        Math.abs(vel.a) < 0.02;
      if (done) {
        shown = to;
        vel = { e: 0, a: 0, zoom: 0, panX: 0, panZ: 0 };
        settled = true;
      }
    }
    current = frame(
      { ...target, zoom: shown.zoom, panX: shown.panX, panZ: shown.panZ },
      shown.e,
      shown.a,
      viewport,
      panels,
    );
    const { d, right, up } = current.basis;
    const [r, u, dv] = [
      new THREE.Vector3(...right),
      new THREE.Vector3(...up),
      new THREE.Vector3(...d),
    ];
    camera.position
      .copy(r.multiplyScalar(current.camRight))
      .add(u.multiplyScalar(current.camUp))
      .addScaledVector(dv, 60);
    camera.quaternion.setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(new THREE.Vector3(...right), new THREE.Vector3(...up), dv),
    );
    const hw = viewport.w / 2 / current.scale;
    const hh = viewport.h / 2 / current.scale;
    Object.assign(camera, { left: -hw, right: hw, top: hh, bottom: -hh, near: 0.1, far: 160 });
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    for (const s of labels) s.scale.setScalar(Math.max(0.8, LABEL_MIN_PX / current.scale));
    // The camera counts as turning during a transition or a drag, and for a moment after.
    if (shown.e !== lastAngles.e || shown.a !== lastAngles.a) {
      lastAngles = { e: shown.e, a: shown.a };
      lastTurn = now;
    }
    cave.view(shown.e, shown.a, !settled || now - lastTurn < 150);
  }

  // Fade walls between the camera and the cursor or selection (IMPLEMENTATION.md occluder rule).
  const ray = new THREE.Raycaster();
  /** Highest point of anything on the board (tall towers), for bounding the occluder search. */
  const OCCLUDER_TOP = 4;
  function updateOccluders() {
    const hit = new Set<THREE.Object3D>();
    const d = new THREE.Vector3(...current.basis.d);
    // The ray toward the camera rises as it crosses the board: only cells along its ground track
    // (and their neighbours, for wall bands and wide heads) until it clears the tallest piece
    // can hold a blocker. Those few are tested exactly; the rest of the board is skipped.
    const flat = Math.hypot(d.x, d.z);
    const reach = flat > 1e-6 && d.y > 1e-6 ? (OCCLUDER_TOP / d.y) * flat : 0;
    for (const cell of focusCells) {
      const { x, z } = toScene(cell);
      const near = new Set<THREE.Object3D>();
      for (let t = 0; t <= reach + 0.5; t += 0.25) {
        const at = toCell(x + (d.x / flat) * t, z + (d.z / flat) * t);
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++)
            for (const o of pieces.objectsAt({ x: at.x + dx, y: at.y + dy })) near.add(o);
      }
      if (!near.size) continue;
      const blockers = [...near];
      ray.set(new THREE.Vector3(x, 0.15, z), d);
      for (const i of ray.intersectObjects(blockers, true)) {
        let o: THREE.Object3D = i.object;
        while (o.parent && !near.has(o)) o = o.parent;
        if (near.has(o) && !(o.position.x === x && o.position.z === z)) hit.add(o);
      }
    }
    pieces.fade(hit);
  }

  let lastKey = '';
  let shadowVersion = -1;
  let shadowFrames = 0;
  let lastFrame = performance.now();
  // Frame cost by stage (ms, smoothed) and the last frame's draw calls, for profiling.
  const perf = {
    place: 0,
    pieces: 0,
    cave: 0,
    occluders: 0,
    render: 0,
    calls: 0,
    triangles: 0,
    programs: 0,
  };
  /** Screen-shake trauma, 0..1; shake is trauma squared and decays in real time. */
  let trauma = 0;
  const smooth = (key: keyof typeof perf, since: number) =>
    (perf[key] += (performance.now() - since - perf[key]) * 0.1);
  renderer.setAnimationLoop((now) => {
    if (typeof document !== 'undefined' && document.hidden) {
      lastFrame = now;
      return;
    }
    let t = performance.now();
    place(now);
    smooth('place', t);
    const dt = Math.min(0.1, (now - lastFrame) / 1000);
    t = performance.now();
    pieces.frame(
      Math.min(1, (now - lastStep) * (TICK_HZ / 1000)),
      dt,
      reducedMotion.matches,
      camera,
    );
    smooth('pieces', t);
    t = performance.now();
    cave.frame(dt, reducedMotion.matches);
    smooth('cave', t);
    // Highlight rings breathe, so they read as "act on me" without hiding the towers.
    const breath = reducedMotion.matches ? 0.75 : 0.55 + 0.35 * Math.sin(now / 280);
    (combineRings.material as THREE.MeshBasicMaterial).opacity = breath;
    (betterRings.material as THREE.MeshBasicMaterial).opacity = breath * 0.8;
    (draftRings.material as THREE.MeshBasicMaterial).opacity = breath * 0.85;
    for (const banner of mvpBanners.values()) banner.frame(now / 1000, reducedMotion.matches);
    const marked =
      markedCreep === null ? undefined : pieces.creepPoints().find((p) => p.id === markedCreep);
    creepRing.visible = !!marked;
    if (marked) creepRing.position.set(marked.x, 0.04, marked.z);
    adapt(now - lastFrame);
    lastFrame = now;
    const key = `${shown.e},${shown.a},${focusCells.map((c) => `${c.x}:${c.y}`)},${pieces.version}`;
    t = performance.now();
    if (key !== lastKey) updateOccluders();
    smooth('occluders', t);
    lastKey = key;
    if (pieces.version !== shadowVersion || (cave.settling && ++shadowFrames % 8 === 0)) {
      shadowVersion = pieces.version;
      renderer.shadowMap.needsUpdate = true;
    }
    t = performance.now();
    // Visual-only shake: offset the camera for this draw and undo it, so picks see the true view.
    trauma = Math.max(0, trauma - 1.5 * dt);
    const shake = reducedMotion.matches ? 0 : trauma * trauma * 0.35;
    const sx = shake * Math.sin(now / 21);
    const sy = shake * Math.sin(now / 17 + 1);
    if (shake) camera.translateX(sx).translateY(sy);
    renderer.render(scene, camera);
    if (shake) camera.translateX(-sx).translateY(-sy);
    smooth('render', t);
    perf.calls = renderer.info.render.calls;
    perf.triangles = renderer.info.render.triangles;
    perf.programs = renderer.info.programs?.length ?? 0;
  });

  const ndc = new THREE.Vector2();
  const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hitPoint = new THREE.Vector3();

  return {
    canvas: renderer.domElement,
    setView,
    setRouteVisible(visible: boolean) {
      routes.visible = visible;
      if (visible) syncRoute();
    },
    /** Call after every sim tick so pieces follow the sim. */
    afterStep() {
      pieces.afterStep();
      syncMvpBanners();
      const leaked = game.events.reduce((sum, e) => sum + (e.type === 'leak' ? e.damage : 0), 0);
      const hpRatio = game.castleHp / CASTLE_MAX_HP;
      cave.castle(hpRatio, leaked);
      applyMood(hpRatio);
      // Castle hits shake the view; trauma adds up so a boss leak punches harder than a runt.
      if (leaked) trauma = Math.min(1, trauma + 0.3 + leaked * 0.04);
      if (routes.visible) syncRoute();
      lastStep = performance.now();
    },
    get scale() {
      return current.scale;
    },
    /**
     * True until a frame has drawn the end of the latest view change; picks are refused until the
     * shown projection settles. Measured by frames, not the clock, so slow frames cannot race it.
     */
    get moving() {
      return !settled;
    },
    resize(w: number, h: number) {
      if (viewport.w === w && viewport.h === h) return;
      viewport = { x: 0, y: 0, w, h };
      renderer.setSize(w, h);
    },
    setPanels(rects: Rect[]) {
      panels = rects;
    },
    /** Smoothed frame cost by stage (ms) and the last frame's draw calls and triangles. */
    perf,
    /** The quality tier in use. */
    get tier() {
      return tier;
    },
    /** The current pixel ratio, after adaptive resolution. */
    get pixelRatio() {
      return pixelRatio;
    },
    /** The scene, for profiling tools. */
    scene,
    /**
     * Board cell under a canvas-relative CSS pixel: the nearest tower or wall drawn there (so the
     * visible top of a tall piece picks its own cell), else the ground plane.
     */
    pick(px: number, py: number): Cell | null {
      ndc.set((px / viewport.w) * 2 - 1, -(py / viewport.h) * 2 + 1);
      ray.setFromCamera(ndc, camera);
      const blockers = pieces.objects();
      for (const i of ray.intersectObjects(blockers, true)) {
        let o: THREE.Object3D | null = i.object;
        while (o && !o.userData.cell) o = o.parent;
        const cell = o?.userData.cell as Cell | undefined;
        if (cell && board.inside(cell)) return { x: cell.x, y: cell.y };
      }
      if (!ray.ray.intersectPlane(plane, hitPoint)) return null;
      const cell = toCell(hitPoint.x, hitPoint.z);
      return board.inside(cell) ? cell : null;
    },
    /** The creep drawn under a canvas-relative CSS pixel (its body, generously), or null. */
    creepAt(px: number, py: number): number | null {
      let best: number | null = null;
      let bestD = Math.max(18, current.scale * 0.6) ** 2;
      const p = new THREE.Vector3();
      for (const c of pieces.creepPoints()) {
        // Test the body's middle, so tall creeps are picked where they are seen.
        p.set(c.x, c.height / 2, c.z).project(camera);
        const [sx, sy] = [((p.x + 1) / 2) * viewport.w, ((1 - p.y) / 2) * viewport.h];
        const d = (sx - px) ** 2 + (sy - py) ** 2;
        if (d < bestD) [bestD, best] = [d, c.id];
      }
      return best;
    },
    /** Towers to highlight: those that can combine, upgrade/pinned, or are ready to pick from the 5-gem draft. */
    setHighlights(combine: Cell[], better: Cell[], draft: Cell[] = []) {
      for (const [mesh, cells] of [
        [combineRings, combine],
        [betterRings, better],
        [draftRings, draft],
      ] as const) {
        mesh.count = Math.min(HIGHLIGHTS, cells.length);
        cells.slice(0, HIGHLIGHTS).forEach((c, i) => {
          const { x, z } = toScene(c);
          // On the turret's rim, where the tower rises out of the wall.
          mesh.setMatrixAt(i, ringPose.makeTranslation(x, TURRET_TOP + 0.015, z));
        });
        mesh.instanceMatrix.needsUpdate = true;
      }
    },
    /** Desaturate existing non-draft towers when all 5 draft gems are placed. */
    setDimmedTowers(cells: Cell[]) {
      pieces.setDimmed(cells);
    },
    /** Sync persistent MVP banners for every tower with MVP stacks. */
    setMvp(_cell: Cell | null, _level = 1) {
      void _cell;
      void _level;
      syncMvpBanners();
    },
    /** Mark a maze guide's cells, or clear it with an empty list. */
    setMazeGuide(cells: readonly Cell[], clear: readonly (Cell & { tower?: boolean })[] = []) {
      guideClear.count = Math.min(BOARD_CELLS, clear.length);
      clear.slice(0, BOARD_CELLS).forEach((c, i) => {
        const { x, z } = toScene(c);
        guideClear.setMatrixAt(
          i,
          ringPose.makeTranslation(x, (c.tower ? TURRET_TOP : WALL_TOP) + 0.02, z),
        );
      });
      guideClear.instanceMatrix.needsUpdate = true;
      mazeGuide.count = Math.min(BOARD_CELLS, cells.length);
      cells.slice(0, BOARD_CELLS).forEach((c, i) => {
        const { x, z } = toScene(c);
        // On the floor: a stone or tower built here covers it.
        mazeGuide.setMatrixAt(i, ringPose.makeTranslation(x, 0.006, z));
      });
      mazeGuide.instanceMatrix.needsUpdate = true;
    },
    /** Show or hide the towers' aura rings. */
    setAurasVisible(visible: boolean) {
      pieces.setAurasVisible(visible);
    },
    /** Row and column guides through `cell`, or none. */
    setGuides(cell: Cell | null) {
      guideRow.visible = guideColumn.visible = cell !== null;
      if (!cell) return;
      guideRow.position.z = 19 - cell.y;
      guideColumn.position.x = cell.x - 19;
    },
    /** Ring the selected creep, or nothing. */
    markCreep(id: number | null) {
      markedCreep = id;
    },
    /** Canvas-relative CSS pixel of a cell centre and the safe area, under the target (settled) view. */
    screenOf(cell: Cell, view: ViewState = target) {
      const f = frame(view, elevation(view), azimuth(view), viewport, panels);
      const { x, z } = toScene(cell);
      const sx = f.basis.right[0] * x + f.basis.right[2] * z - f.camRight;
      const sy = f.basis.up[0] * x + f.basis.up[2] * z - f.camUp;
      return { x: viewport.w / 2 + sx * f.scale, y: viewport.h / 2 - sy * f.scale, safe: f.safe };
    },
    /** Show a tower's attack range (cells) around `cell`, or hide it with null. */
    setRange(cell: Cell | null, radius = 0) {
      range.visible = cell !== null && radius > 0;
      if (!cell) return;
      const { x, z } = toScene(cell);
      range.position.set(x, 0.025, z);
      range.scale.set(radius, 1, radius);
    },
    setMarks(selected: Cell | null, cursorCell: Cell | null) {
      for (const [o, cell] of [
        [selection, selected],
        [cursor, cursorCell],
      ] as const) {
        o.visible = cell !== null;
        if (cell) {
          const { x, z } = toScene(cell);
          o.position.set(x, 0, z);
        }
      }
      focusCells = [selected, cursorCell].filter((c): c is Cell => c !== null);
    },
  };
}

function rim(size: number, material: THREE.LineBasicMaterial | THREE.LineDashedMaterial) {
  const h = size / 2;
  const pts = [
    [-h, -h],
    [h, -h],
    [h, h],
    [-h, h],
    [-h, -h],
  ].map(([x, z]) => new THREE.Vector3(x, 0.02, z));
  return new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), material);
}

function label(text: string) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#25282C';
  g.beginPath();
  g.arc(32, 32, 28, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = '#F4F3EF';
  g.lineWidth = 3;
  g.stroke();
  g.fillStyle = '#F4F3EF';
  g.font = 'bold 32px Segoe UI, Arial, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, 32, 34);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false }));
  sprite.scale.setScalar(0.8);
  sprite.renderOrder = 11;
  return sprite;
}
