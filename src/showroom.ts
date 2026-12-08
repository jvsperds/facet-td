import * as THREE from 'three';
import { GEM_TYPES, SPECIAL_TOWERS } from '../docs/art/model-study/models.js';
import { COMBINED_TOWERS } from '../docs/art/model-study/combined-towers.js';
import type { GameData } from './data';
import { displayName } from './hud/names';
import { readTowerAbilities, type TowerAbility } from './sim/abilities';
import { createAimer } from './world/aim';
import { animateCreep, creepLimbs, creepModel } from './world/creep-model';
import { attackOf, createEffects, shotStyle, type Tower as EffectTower } from './world/effects';
import { createMvpBanner } from './world/mvp-banner';
import { pedalHead } from './world/pedal-models';
import {
  createTowerEffects,
  TOWER_EFFECT_CATALOG,
  type TowerEffectKind,
  type TowerEffectTier,
} from './world/tower-effects';
import {
  creepStatusTint,
  STATUS_COLORS,
  towerColor,
  towerModel,
  towerMuzzleY,
  type CreepStatus,
} from './world/pieces';
import { buildShatterGeometry, createShatterMaterial } from './world/shatter';
import { cellKey, wallMesh, wallRaster, type Occupancy, type WallStyle } from './world/walls';

type Category = 'fauna' | 'walls' | 'pedals' | 'gems' | 'combined' | 'auras';
type DummyMode = 'ground' | 'flying' | 'pack';

const SECRET_TOWERS = [
  'gemtd_heiyaoshi',
  'gemtd_manao',
  'gemtd_xiameishi',
  'gemtd_ranshaozhishi',
  'gemtd_geluanshi',
] as const;

interface AssetEntry {
  id: string;
  label: string;
  sub: string;
  category: Category;
  isCreep?: boolean;
  flying?: boolean;
  towerId?: string;
  gemCode?: string;
  quality?: number;
  attackLabel?: string;
  auraEffect?: TowerEffectKind;
  build: (variant?: number) => THREE.Object3D;
}

const WALL_MAT = new THREE.MeshStandardMaterial({
  vertexColors: true,
  roughness: 0.92,
  flatShading: true,
});

function buildWallSnippet(
  stones: [number, number][],
  towers: [number, number][] = [],
  style: WallStyle = 'classic',
): THREE.Object3D {
  const occ: Occupancy = new Map();
  for (const [x, y] of stones) occ.set(cellKey({ x, y }), 'stone');
  for (const [x, y] of towers) occ.set(cellKey({ x, y }), 'tower');
  const r = wallRaster(occ);
  const group = new THREE.Group();
  const all = [...stones, ...towers];
  const cx = all.reduce((s, p) => s + p[0], 0) / all.length;
  const cy = all.reduce((s, p) => s + p[1], 0) / all.length;
  for (const [x, y] of all) {
    const m = wallMesh(r, { x, y }, WALL_MAT, style);
    if (m) {
      m.position.set(x - cx, 0, -(y - cy));
      group.add(m);
    }
  }
  return group;
}

function triangleCount(root: THREE.Object3D) {
  let tris = 0;
  root.traverse((o) => {
    if (!(o instanceof THREE.Mesh)) return;
    const g = o.geometry;
    tris += g.index ? g.index.count / 3 : g.attributes.position.count / 3;
  });
  return Math.round(tris);
}

function attackBadge(towerId: string, abilities: readonly TowerAbility[], canAttack: boolean) {
  if (!canAttack) return 'aura';
  const styled = attackOf(towerId);
  if (styled) return styled[0];
  return shotStyle(abilities);
}

function buildCatalog(
  data: GameData,
  abilitiesByUnit: Record<string, TowerAbility[]>,
  units: Record<string, Record<string, string>>,
): AssetEntry[] {
  const entries: AssetEntry[] = [];
  const canAttack = (id: string) =>
    (units[id]?.AttackCapabilities ?? 'DOTA_UNIT_CAP_RANGED_ATTACK') !==
      'DOTA_UNIT_CAP_NO_ATTACK' && Number(units[id]?.AttackDamageMax ?? 0) > 0;

  // 1. Cave Fauna (all 6 archetypes + flying wyrm + armored/magic demo)
  const fauna: [string, string, string, boolean, boolean][] = [
    ['Burrower (Cave Mole)', 'Ground · Plain', 'gemtd_kuangbaoyezhu', false, false],
    ['Crawler (Geode Beetle)', 'Ground · Plain', 'gemtd_mengzhu', false, false],
    ['Golem (Granite Troll)', 'Ground · Plain', 'gemtd_cuihua', false, false],
    ['Cave Bat', 'Flying · Plain', 'gemtd_feihuxia_fly', true, false],
    ['Wisp (Glow-Jelly)', 'Flying · Plain', 'gemtd_ruxingshuimu_fly', true, false],
    ['Wyrm (Ground Boss)', 'Boss · Ground', 'gemtd_buquzhanquan_boss', false, true],
    ['Wyrm (Flying Boss)', 'Boss · Flying', 'gemtd_roushan_boss_fly', true, true],
  ];
  for (const [label, sub, unit, flying, boss] of fauna) {
    entries.push({
      id: `creep:${unit}`,
      label,
      sub,
      category: 'fauna',
      isCreep: true,
      flying,
      build: (immunity = 0) => {
        const m = creepModel({ name: unit, modelScale: 1, flying, boss, immunity });
        const body = m.children.find((c) => c instanceof THREE.Group) ?? m;
        body.position.set(0, 0, 0);
        return body;
      },
    });
  }

  // 2. Wall Variants across all 3 styles (Cavern Bastion, Chunky Castle, Classic)
  const wallShapes: [string, [number, number][], [number, number][]?][] = [
    ['Isolated', [[10, 10]]],
    [
      'Straight',
      [
        [9, 10],
        [10, 10],
        [11, 10],
      ],
    ],
    [
      'L-Corner',
      [
        [10, 10],
        [11, 10],
        [11, 11],
      ],
    ],
    [
      'Diagonal',
      [
        [9, 9],
        [10, 10],
        [11, 11],
      ],
    ],
    [
      'T-Junction',
      [
        [9, 10],
        [10, 10],
        [11, 10],
        [10, 11],
      ],
    ],
    [
      '2×2 Block',
      [
        [10, 10],
        [11, 10],
        [10, 11],
        [11, 11],
      ],
    ],
    [
      'Wall + Turret',
      [
        [9, 10],
        [11, 10],
      ],
      [[10, 10]],
    ],
  ];
  const wallStyles: [WallStyle, string][] = [
    ['bastion', 'Cavern Bastion'],
    ['chunky', 'Chunky Castle'],
    ['classic', 'Classic Wall'],
  ];
  for (const [style, styleName] of wallStyles) {
    for (const [shape, stones, towers] of wallShapes) {
      entries.push({
        id: `wall:${style}:${shape}`,
        label: `${styleName} · ${shape}`,
        sub:
          style === 'bastion'
            ? 'Flared rock + amber shards'
            : style === 'chunky'
              ? 'Bold wide battlements'
              : 'Standard bevelled wall',
        category: 'walls',
        build: () => buildWallSnippet(stones, towers ?? [], style),
      });
    }
  }

  // 3. Carved Runestone Pedals
  const pedals: [string, string, string][] = [
    ['Ensnare · Copper', 'Root runestone', 'gemtd_youbushiban_tong'],
    ['Ensnare · Gold', '4 gold studs', 'gemtd_youbushiban_jin'],
    ['Gale · Copper', 'Venomous gale', 'gemtd_zhangqishiban_tong'],
    ['Torrent · Silver', 'Water geyser', 'gemtd_hongliushiban_yin'],
    ['Howl · Gold', 'Tower rally', 'gemtd_haojiaoshiban_jin'],
    ['Acid · Silver', 'Armor melt pool', 'gemtd_suanwushiban_yin'],
    ['Cask · Copper', 'Bouncing stun', 'gemtd_mabishiban_tong'],
    ['Terror · Silver', 'Wave of terror', 'gemtd_kongheshiban_yin'],
    ['Decrepify · Gold', 'Ghostly mist', 'gemtd_xuwushiban_jin'],
  ];
  for (const [label, sub, id] of pedals) {
    entries.push({
      id: `pedal:${id}`,
      label,
      sub,
      category: 'pedals',
      build: () => pedalHead(id),
    });
  }

  // 4. Basic Gem Towers (Q1, Q4, Q6 cards; Q1..Q6 switchable in viewer)
  for (const g of GEM_TYPES as { id: string; name: string }[]) {
    const code = g.id.toLowerCase();
    for (const q of [1, 4, 6]) {
      const id = `gemtd_${code}${'1'.repeat(q)}`;
      const badge = attackBadge(id, abilitiesByUnit[id] ?? [], canAttack(id));
      entries.push({
        id: `gem:${id}`,
        label: `${g.name} · Q${q}`,
        sub: `Q${q} · ${badge}`,
        category: 'gems',
        towerId: id,
        gemCode: code,
        quality: q,
        attackLabel: badge,
        build: (qual = q) =>
          towerModel(`gemtd_${code}${'1'.repeat(Math.max(1, Math.min(6, qual || q)))}`),
      });
    }
  }

  // 5. Combined, Special & Secret Towers
  const specials = [
    ...(SPECIAL_TOWERS as { id: string; name?: string }[]),
    ...(COMBINED_TOWERS as { id: string; name?: string }[]),
    ...SECRET_TOWERS.map((id) => ({ id, name: undefined })),
  ];
  const seen = new Set<string>();
  for (const t of specials) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const badge = attackBadge(t.id, abilitiesByUnit[t.id] ?? [], canAttack(t.id));
    entries.push({
      id: `combined:${t.id}`,
      label: displayName(data, t.id) || t.name || t.id,
      sub: `${badge} · ${t.id.replace(/^gemtd_/, '')}`,
      category: 'combined',
      towerId: t.id,
      attackLabel: badge,
      build: () => towerModel(t.id),
    });
  }

  // 6. Tower Auras, Buffs & Debuffs Catalog (every effect a tower can inherit or suffer)
  for (const spec of TOWER_EFFECT_CATALOG) {
    entries.push({
      id: `aura:${spec.kind}`,
      label: spec.label,
      sub: `${spec.category.toUpperCase()} · ${spec.source}`,
      category: 'auras',
      towerId: 'gemtd_d1111',
      auraEffect: spec.kind,
      attackLabel: spec.category,
      build: () => {
        const root = new THREE.Group();
        const demo = towerModel('gemtd_d1111');
        root.add(demo);
        const fx = createTowerEffects(root);
        fx.setEntries([{ x: 0, z: 0, height: towerMuzzleY(demo), effects: [spec.kind], phase: 0 }]);
        return root;
      },
    });
  }

  return entries;
}

const ANGLES: Record<string, [number, number]> = {
  'Front 3/4': [0.72, 0.52],
  Side: [1.57, 0.25],
  'Back 3/4': [-2.35, 0.52],
  Top: [0.78, 1.48],
};

function setupLights(scene: THREE.Scene) {
  scene.add(new THREE.HemisphereLight('#f6f3e9', '#4a5568', 1.8));
  const sun = new THREE.DirectionalLight('#fff1da', 2.0);
  sun.position.set(10, 18, 12);
  scene.add(sun);
  const rim = new THREE.DirectionalLight('#9ecbff', 1.0);
  rim.position.set(-10, 6, -8);
  scene.add(rim);
}

function frameObject(
  cam: THREE.OrthographicCamera,
  obj: THREE.Object3D,
  az: number,
  el: number,
  aspect: number,
  zoom = 1,
) {
  obj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(obj);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const radius = Math.max(0.1, Math.hypot(size.x, size.y, size.z) * 0.42) / zoom;
  cam.left = -radius * aspect;
  cam.right = radius * aspect;
  cam.top = radius;
  cam.bottom = -radius;
  cam.near = 0.05;
  cam.far = 100;
  cam.updateProjectionMatrix();
  const dist = 14;
  cam.position.set(
    center.x + Math.cos(el) * Math.cos(az) * dist,
    center.y + Math.sin(el) * dist,
    center.z + Math.cos(el) * Math.sin(az) * dist,
  );
  cam.lookAt(center);
  return { center, box, radius };
}

/** Mount the lightweight interactive 3D Asset Tilesheet & Turntable (`?showroom`). */
export function mountShowroom(data: GameData) {
  document.title = 'Facet TD — 3D Asset Showroom';
  document.body.innerHTML = '';

  const style = document.createElement('style');
  style.textContent = `
    html, body { margin: 0; padding: 0; background: #141821; color: #f2f0ea; font-family: 'Segoe UI', system-ui, sans-serif; height: auto; overflow: auto; }
    .sr-bar { position: sticky; top: 0; z-index: 10; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 18px; background: #1a202c; border-bottom: 1px solid #2e3748; }
    .sr-title { font-size: 16px; font-weight: 800; letter-spacing: 0.04em; color: #f5d27b; }
    .sr-tabs, .sr-angles { display: flex; flex-wrap: wrap; gap: 6px; }
    .sr-btn { border: 1px solid #394459; background: #242c3b; color: #cdd6e6; padding: 6px 11px; border-radius: 7px; font-size: 12px; font-weight: 700; cursor: pointer; }
    .sr-btn:hover { border-color: #eab954; color: #fff; }
    .sr-btn.active { background: #eab954; color: #19140b; border-color: #f6dc8e; }
    .sr-search { background: #131720; border: 1px solid #394459; color: #f2f0ea; padding: 6px 10px; border-radius: 7px; font-size: 12px; width: 180px; }
    .sr-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 12px; padding: 16px 18px 40px; }
    .sr-card { background: #1c222e; border: 1px solid #2e3748; border-radius: 10px; overflow: hidden; cursor: pointer; transition: border-color 120ms, transform 120ms; display: flex; flex-direction: column; }
    .sr-card:hover { border-color: #eab954; transform: translateY(-2px); }
    .sr-thumb { width: 100%; aspect-ratio: 4/3; background: #222836; object-fit: contain; display: block; }
    .sr-meta { padding: 8px 10px; display: flex; flex-direction: column; gap: 2px; border-top: 1px solid #2a3242; }
    .sr-name { font-size: 12px; font-weight: 700; color: #f4f1ea; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .sr-sub { font-size: 11px; color: #8f9eb5; display: flex; justify-content: space-between; gap: 6px; }
    .sr-modal { position: fixed; inset: 0; background: rgba(10, 13, 19, 0.84); display: none; place-items: center; z-index: 50; padding: 16px; }
    .sr-modal.open { display: grid; }
    .sr-viewer { width: min(860px, 100%); background: #1a202c; border: 1px solid #3c475d; border-radius: 14px; overflow: hidden; display: flex; flex-direction: column; box-shadow: 0 20px 50px rgba(0,0,0,0.6); }
    .sr-vhead { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; border-bottom: 1px solid #2e3748; }
    .sr-vhead h2 { margin: 0; font-size: 16px; }
    .sr-vstage { position: relative; width: 100%; height: 420px; background: #202634; cursor: grab; touch-action: none; }
    .sr-vstage:active { cursor: grabbing; }
    .sr-vstage canvas { width: 100%; height: 100%; display: block; }
    .sr-vhint { position: absolute; bottom: 10px; left: 12px; font-size: 11px; color: #9aa8bf; pointer-events: none; background: rgba(16,20,28,0.75); padding: 4px 8px; border-radius: 6px; }
    .sr-vperf { position: absolute; top: 10px; right: 12px; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #cfe0ff; pointer-events: none; background: rgba(16,20,28,0.82); border: 1px solid #2e3748; padding: 4px 8px; border-radius: 6px; display: none; }
    .sr-vtools { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 16px; border-top: 1px solid #2e3748; }
    .sr-vattack { display: none; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 16px; border-top: 1px solid #2e3748; background: #161c27; }
    .sr-vattack.open { display: flex; }
    .sr-vgroup { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; }
    .sr-vlabel { font-size: 11px; color: #8f9eb5; margin-right: 2px; }
  `;
  document.head.append(style);

  const units = (
    data.files['npc/units.json'] as { DOTAUnits: Record<string, Record<string, string>> }
  ).DOTAUnits;
  const abilitiesByUnit = readTowerAbilities(data);
  const catalog = buildCatalog(data, abilitiesByUnit, units);
  let activeCat: 'all' | Category = 'all';
  let activeAngle = 'Front 3/4';
  let query = '';
  const thumbCache = new Map<string, { url: string; tris: number }>();

  // Top bar
  const bar = document.createElement('header');
  bar.className = 'sr-bar';
  const title = document.createElement('div');
  title.className = 'sr-title';
  title.textContent = `FACET TD · 3D ASSET SHOWROOM (${catalog.length})`;

  const tabs = document.createElement('div');
  tabs.className = 'sr-tabs';
  const catList: ['all' | Category, string][] = [
    ['all', 'All'],
    ['fauna', 'Cave Fauna'],
    ['walls', 'Walls'],
    ['pedals', 'Pedals'],
    ['gems', 'Basic Gems'],
    ['combined', 'Combined Towers'],
    ['auras', 'Tower Auras & Buffs'],
  ];
  for (const [key, label] of catList) {
    const b = document.createElement('button');
    b.className = `sr-btn ${key === activeCat ? 'active' : ''}`;
    b.textContent = label;
    b.onclick = () => {
      activeCat = key;
      tabs.querySelectorAll('button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      renderGrid();
    };
    tabs.append(b);
  }

  const angles = document.createElement('div');
  angles.className = 'sr-angles';
  for (const name of Object.keys(ANGLES)) {
    const b = document.createElement('button');
    b.className = `sr-btn ${name === activeAngle ? 'active' : ''}`;
    b.textContent = name;
    b.onclick = () => {
      activeAngle = name;
      angles.querySelectorAll('button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      renderGrid();
    };
    angles.append(b);
  }

  const search = document.createElement('input');
  search.className = 'sr-search';
  search.type = 'search';
  search.placeholder = 'Filter assets…';
  search.oninput = () => {
    query = search.value.trim().toLowerCase();
    renderGrid();
  };

  bar.append(title, tabs, angles, search);
  const grid = document.createElement('main');
  grid.className = 'sr-grid';
  document.body.append(bar, grid);

  // One shared offscreen studio renderer for crisp static thumbnails (0% idle CPU)
  const thumbRenderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  thumbRenderer.setSize(280, 210, false);
  const thumbCam = new THREE.OrthographicCamera();

  function snapThumb(entry: AssetEntry) {
    const key = `${entry.id}:${activeAngle}`;
    const hit = thumbCache.get(key);
    if (hit) return hit;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#222836');
    setupLights(scene);
    const obj = entry.build(0);
    scene.add(obj);
    const tris = triangleCount(obj);
    const [az, el] = ANGLES[activeAngle];
    const { center, box, radius } = frameObject(thumbCam, obj, az, el, 280 / 210);
    const disc = new THREE.Mesh(
      new THREE.CircleGeometry(radius * 0.85, 20),
      new THREE.MeshBasicMaterial({ color: '#1a202c' }),
    );
    disc.rotation.x = -Math.PI / 2;
    disc.position.set(center.x, box.min.y - 0.004, center.z);
    scene.add(disc);
    thumbRenderer.render(scene, thumbCam);
    const out = { url: thumbRenderer.domElement.toDataURL(), tris };
    thumbCache.set(key, out);
    return out;
  }

  // Interactive 3D Turntable Modal (renders ONLY on drag/zoom or when animation is toggled on)
  const modal = document.createElement('div');
  modal.className = 'sr-modal';
  modal.innerHTML = `
    <div class="sr-viewer">
      <div class="sr-vhead">
        <div><h2 id="sr-vtitle"></h2><small id="sr-vsub" style="color:#8f9eb5"></small></div>
        <div style="display:flex;gap:6px">
          <button class="sr-btn" id="sr-prev">← Prev</button>
          <button class="sr-btn" id="sr-next">Next →</button>
          <button class="sr-btn" id="sr-close">Close</button>
        </div>
      </div>
      <div class="sr-vstage" id="sr-vstage">
        <div class="sr-vperf" id="sr-vperf"></div>
        <div class="sr-vhint">Drag to orbit 360° · Scroll to zoom · ← / → to step · Space to fire</div>
      </div>
      <div class="sr-vattack" id="sr-vattack">
        <div class="sr-vgroup">
          <button class="sr-btn" id="sr-stage-toggle">Attack Stage</button>
          <button class="sr-btn" id="sr-fire">Fire</button>
          <button class="sr-btn" id="sr-autofire">Auto-Fire</button>
          <button class="sr-btn" id="sr-aura">Aura / Field</button>
          <button class="sr-btn" id="sr-mvp">MVP Banner</button>
        </div>
        <div class="sr-vgroup">
          <span class="sr-vlabel">Dummy</span>
          <button class="sr-btn active" data-dummy="ground">Ground</button>
          <button class="sr-btn" data-dummy="flying">Flying</button>
          <button class="sr-btn" data-dummy="pack">Pack ×3</button>
        </div>
        <div class="sr-vgroup">
          <span class="sr-vlabel">Speed</span>
          <button class="sr-btn active" data-speed="1">1×</button>
          <button class="sr-btn" data-speed="0.25">0.25×</button>
          <button class="sr-btn" data-speed="0.1">0.1×</button>
          <button class="sr-btn" data-speed="0">Pause</button>
          <button class="sr-btn" id="sr-lowq" title="Toggle low quality tier">Low Q</button>
          <button class="sr-btn" id="sr-reduced" title="Toggle reduced motion">Reduced</button>
        </div>
      </div>
      <div class="sr-vtools">
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center" id="sr-imm"></div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center">
          <button class="sr-btn" id="sr-anim">Walk / Flap</button>
          <button class="sr-btn" id="sr-shatter">Shatter (Death)</button>
          <input type="range" id="sr-scrub" min="0" max="100" value="0" title="Shatter progress" style="width:92px;accent-color:#eab954;display:none" />
          <button class="sr-btn" id="sr-wire">Wireframe</button>
          <button class="sr-btn" id="sr-reset">Reset</button>
        </div>
      </div>
    </div>`;
  document.body.append(modal);

  const stageEl = modal.querySelector('#sr-vstage') as HTMLDivElement;
  const perfEl = modal.querySelector('#sr-vperf') as HTMLDivElement;
  const attackBar = modal.querySelector('#sr-vattack') as HTMLDivElement;
  const stageToggleBtn = modal.querySelector('#sr-stage-toggle') as HTMLButtonElement;
  const fireBtn = modal.querySelector('#sr-fire') as HTMLButtonElement;
  const autoFireBtn = modal.querySelector('#sr-autofire') as HTMLButtonElement;
  const auraBtn = modal.querySelector('#sr-aura') as HTMLButtonElement;
  const mvpBtn = modal.querySelector('#sr-mvp') as HTMLButtonElement;
  const lowQBtn = modal.querySelector('#sr-lowq') as HTMLButtonElement;
  const reducedBtn = modal.querySelector('#sr-reduced') as HTMLButtonElement;
  const dummyBtns = [...modal.querySelectorAll<HTMLButtonElement>('[data-dummy]')];
  const speedBtns = [...modal.querySelectorAll<HTMLButtonElement>('[data-speed]')];
  const vTitle = modal.querySelector('#sr-vtitle') as HTMLElement;
  const vSub = modal.querySelector('#sr-vsub') as HTMLElement;
  const immBar = modal.querySelector('#sr-imm') as HTMLElement;
  const animBtn = modal.querySelector('#sr-anim') as HTMLButtonElement;
  const shatterBtn = modal.querySelector('#sr-shatter') as HTMLButtonElement;
  const scrubInput = modal.querySelector('#sr-scrub') as HTMLInputElement;
  const wireBtn = modal.querySelector('#sr-wire') as HTMLButtonElement;

  const vRenderer = new THREE.WebGLRenderer({ antialias: true });
  vRenderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  stageEl.prepend(vRenderer.domElement);
  const vScene = new THREE.Scene();
  vScene.background = new THREE.Color('#202634');
  setupLights(vScene);
  const vCam = new THREE.OrthographicCamera();
  const vEffects = createEffects(vScene);
  const vTowerEffects = createTowerEffects(vScene);
  const vMvpBanner = createMvpBanner();
  vMvpBanner.group.visible = false;
  vScene.add(vMvpBanner.group);

  // Studio floor pad + dummy target group for the tower Attack Stage.
  const attackStageGroup = new THREE.Group();
  attackStageGroup.visible = false;
  vScene.add(attackStageGroup);
  const padGeo = new THREE.PlaneGeometry(8, 6).rotateX(-Math.PI / 2);
  const padMat = new THREE.MeshStandardMaterial({ color: '#273040', roughness: 0.96 });
  const padMesh = new THREE.Mesh(padGeo, padMat);
  padMesh.position.set(1.5, -0.008, 0);
  attackStageGroup.add(padMesh);
  const padGrid = new THREE.GridHelper(8, 8, '#3f4b61', '#313b4f');
  padGrid.position.set(1.5, -0.004, 0);
  attackStageGroup.add(padGrid);

  const dummyGroup = new THREE.Group();
  attackStageGroup.add(dummyGroup);
  // Neighboring walls + allied tower shown when Aura / Field is toggled on, so terrain crust,
  // wall/tower glaze + 3D crystals, and support-aura resonance halos can be inspected directly.
  const auraPropsGroup = new THREE.Group();
  auraPropsGroup.visible = false;
  const wallPair = buildWallSnippet(
    [
      [10, 10],
      [11, 10],
    ],
    [],
    'bastion',
  );
  wallPair.position.set(-0.5, 0, -1);
  auraPropsGroup.add(wallPair);
  const allyTower = towerModel('gemtd_d111');
  allyTower.position.set(1, 0, 1);
  auraPropsGroup.add(allyTower);
  attackStageGroup.add(auraPropsGroup);
  let dummyTargets: { pos: THREE.Vector3; limbs: THREE.Object3D[]; flying: boolean }[] = [];

  let visibleList: AssetEntry[] = [];
  let currentIdx = -1;
  let currentObj: THREE.Object3D | null = null;
  let currentAimer: ReturnType<typeof createAimer> | null = null;
  let currentLimbs: THREE.Object3D[] = [];
  let currentDisc: THREE.Mesh | null = null;
  let shatterMesh: THREE.Mesh | null = null;
  let shatterUniforms: { uAge: { value: number }; uGravity: { value: number } } | null = null;
  let shatterRaf = 0;
  let vAz = 0.72;
  let vEl = 0.5;
  let vZoom = 1;
  let vImm = 0;
  let vCreepStatuses: CreepStatus[] = [];
  let vTowerFx = new Set<TowerEffectKind>();
  let vTowerFxTier: TowerEffectTier = 1;
  let statusPipGroup: THREE.Group | null = null;
  let vQuality = 1;
  let vWire = false;
  let vAnim = false;
  let animRaf = 0;
  let animTime = 0;

  // Attack Stage state
  let vAttackStage = false;
  let vAutoFire = false;
  let vShowAura = false;
  const MVP_PREVIEW_LEVELS = [0, 1, 5, 9, 10] as const;
  let vMvpIdx = 0;
  let vLowQ = false;
  let vReduced = false;
  let vDummyMode: DummyMode = 'ground';
  let vSpeed = 1;
  let attackRaf = 0;
  let attackClock = 0;
  let nextFireAt = 0;
  let pendingDots: { at: number; tower: EffectTower; target: THREE.Vector3 }[] = [];

  function activeTowerId(entry: AssetEntry | undefined): string | null {
    if (!entry?.towerId) return null;
    if (entry.gemCode) return `gemtd_${entry.gemCode}${'1'.repeat(vQuality)}`;
    return entry.towerId;
  }

  function activeEffectTower(entry: AssetEntry | undefined): EffectTower | null {
    const id = activeTowerId(entry);
    if (!id) return null;
    return {
      id: 1,
      x: 0,
      z: 0,
      color: towerColor(id),
      abilities: abilitiesByUnit[id] ?? [],
      name: id,
    };
  }

  function attackInterval(towerId: string): number {
    const raw = Number(units[towerId]?.AttackRate ?? 1);
    return Math.max(0.24, Math.min(1.4, Number.isFinite(raw) && raw > 0 ? raw : 1));
  }

  function rebuildDummies() {
    while (dummyGroup.children.length) dummyGroup.remove(dummyGroup.children[0]);
    dummyTargets = [];
    const specs: [string, boolean, number, number][] =
      vDummyMode === 'flying'
        ? [['gemtd_feihuxia_fly', true, 3.2, 0]]
        : vDummyMode === 'pack'
          ? [
              ['gemtd_cuihua', false, 3.2, 0],
              ['gemtd_kuangbaoyezhu', false, 2.95, -1.05],
              ['gemtd_mengzhu', false, 2.95, 1.05],
            ]
          : [['gemtd_cuihua', false, 3.2, 0]];
    for (const [unit, flying, x, z] of specs) {
      const m = creepModel({ name: unit, modelScale: 1, flying, boss: false, immunity: 0 });
      m.position.set(x, 0, z);
      m.rotation.y = Math.PI;
      dummyGroup.add(m);
      dummyTargets.push({
        pos: new THREE.Vector3(x, flying ? 1.15 : 0.55, z),
        limbs: creepLimbs(m),
        flying,
      });
    }
  }

  function syncAuraPreview() {
    const entry = visibleList[currentIdx];
    const spec = vAttackStage && vShowAura ? activeEffectTower(entry) : null;
    auraPropsGroup.visible = !!spec;
    if (spec) {
      const ally: EffectTower = {
        id: 2,
        x: 1,
        z: 1,
        color: towerColor('gemtd_d111'),
        abilities: [],
        name: 'gemtd_d111',
      };
      const blocked = [
        { x: -1, z: -1 },
        { x: 0, z: -1 },
        { x: 1, z: 1 },
        { x: 0, z: 0 },
      ];
      vEffects.setTowers([spec, ally], blocked);
    } else {
      vEffects.setTowers([]);
    }
    vEffects.setAurasVisible(!!spec);
  }

  const canTowerAttack = (id: string | null) =>
    !!id &&
    (units[id]?.AttackCapabilities ?? 'DOTA_UNIT_CAP_RANGED_ATTACK') !==
      'DOTA_UNIT_CAP_NO_ATTACK' &&
    Number(units[id]?.AttackDamageMax ?? 0) > 0;

  function fireShowroomShot() {
    const entry = visibleList[currentIdx];
    const spec = activeEffectTower(entry);
    if (!spec || !canTowerAttack(spec.name ?? null) || !dummyTargets.length) return;
    const muzzleY = currentObj ? towerMuzzleY(currentObj) : 1.2;
    const muzzle = new THREE.Vector3(0, muzzleY, 0);
    const primary = dummyTargets[0].pos;
    vEffects.hit('attack', spec, muzzle, primary.clone(), false);
    const hasSplash = spec.abilities.some((a) => a.kind === 'splash');
    if (hasSplash && dummyTargets.length > 1) {
      vEffects.hit('splash', spec, muzzle, dummyTargets[1].pos.clone(), false);
    }
    const hasSplit = spec.abilities.some((a) => a.kind === 'split');
    if (hasSplit && dummyTargets.length > 1) {
      for (let i = 1; i < dummyTargets.length; i++) {
        vEffects.hit('split', spec, muzzle, dummyTargets[i].pos.clone(), false);
      }
    }
    const hasChain = spec.abilities.some(
      (a) =>
        (a.kind === 'script' && (a.fn === 'Shock' || a.fn === 'jn_D3_00')) ||
        (a.kind === 'trait' && a.name === 'tower_chain_frost'),
    );
    if (hasChain && dummyTargets.length > 1) {
      for (let i = 1; i < dummyTargets.length; i++) {
        vEffects.hit('effect', spec, muzzle, dummyTargets[i].pos.clone(), false);
      }
    }
    if (spec.abilities.some((a) => a.kind === 'poison')) {
      pendingDots.push({ at: attackClock + 0.35, tower: spec, target: primary.clone() });
    }
  }

  function stopAttackLoop() {
    cancelAnimationFrame(attackRaf);
    attackRaf = 0;
  }

  function ensureAttackLoop() {
    if (attackRaf || !vAttackStage) return;
    let prev = performance.now();
    const tick = (now: number) => {
      if (!vAttackStage) {
        attackRaf = 0;
        return;
      }
      const rawDt = Math.min(0.05, (now - prev) / 1000);
      prev = now;
      const dt = rawDt * vSpeed;
      attackClock += dt;
      const entry = visibleList[currentIdx];
      const towerId = activeTowerId(entry);
      if (vAutoFire && vSpeed > 0 && towerId && attackClock >= nextFireAt) {
        fireShowroomShot();
        nextFireAt = attackClock + attackInterval(towerId);
      }
      for (let i = pendingDots.length - 1; i >= 0; i--) {
        if (attackClock >= pendingDots[i].at) {
          const d = pendingDots.splice(i, 1)[0];
          vEffects.hit('dot', d.tower, new THREE.Vector3(0, 1.2, 0), d.target, false);
        }
      }
      if (currentAimer && dummyTargets.length) {
        currentAimer.update(dummyTargets[0].pos.x, dummyTargets[0].pos.z, dt, vReduced);
      }
      for (const d of dummyTargets) {
        animateCreep(d.limbs, attackClock, d.flying, !vReduced && vSpeed > 0);
      }
      const t0 = performance.now();
      if (vMvpBanner.group.visible) vMvpBanner.frame(attackClock, vReduced);
      vTowerEffects.frame(dt, vReduced);
      vEffects.frame(dt, vReduced, vCam);
      drawViewer();
      const frameMs = performance.now() - t0;
      perfEl.textContent = `Calls: ${vRenderer.info.render.calls} · Quads: ${vEffects.strokeCount} · Pts: ${vEffects.particleCount} · ${frameMs.toFixed(1)} ms`;
      attackRaf = requestAnimationFrame(tick);
    };
    attackRaf = requestAnimationFrame(tick);
  }

  function setAttackStage(on: boolean) {
    vAttackStage = on;
    stageToggleBtn.classList.toggle('active', on);
    attackStageGroup.visible = on;
    perfEl.style.display = on ? 'block' : 'none';
    if (currentDisc) currentDisc.visible = !on;
    if (on) {
      rebuildDummies();
      syncAuraPreview();
      nextFireAt = attackClock + 0.1;
      ensureAttackLoop();
    } else {
      vAutoFire = false;
      autoFireBtn.classList.remove('active');
      pendingDots = [];
      stopAttackLoop();
      vEffects.clear();
      vEffects.setTowers([]);
      vEffects.setAurasVisible(false);
    }
    drawViewer();
  }

  function clearShatter() {
    cancelAnimationFrame(shatterRaf);
    shatterRaf = 0;
    if (shatterMesh) {
      vScene.remove(shatterMesh);
      shatterMesh.geometry.dispose();
      (shatterMesh.material as THREE.Material).dispose();
      shatterMesh = null;
      shatterUniforms = null;
    }
    if (currentObj) currentObj.visible = true;
    shatterBtn.classList.remove('active');
    scrubInput.value = '0';
  }

  function ensureShatter() {
    if (!currentObj) return;
    if (!shatterMesh) {
      const geo = buildShatterGeometry(currentObj);
      const { material, uniforms } = createShatterMaterial();
      material.wireframe = vWire;
      shatterMesh = new THREE.Mesh(geo, material);
      shatterMesh.frustumCulled = false;
      shatterUniforms = uniforms;
      vScene.add(shatterMesh);
    }
    currentObj.visible = false;
  }

  function frameAttackStage(aspect: number) {
    const center = new THREE.Vector3(1.55, 0.55, 0);
    const radius = 2.65 / vZoom;
    vCam.left = -radius * aspect;
    vCam.right = radius * aspect;
    vCam.top = radius;
    vCam.bottom = -radius;
    vCam.near = 0.05;
    vCam.far = 100;
    vCam.updateProjectionMatrix();
    const dist = 16;
    vCam.position.set(
      center.x + Math.cos(vEl) * Math.cos(vAz) * dist,
      center.y + Math.sin(vEl) * dist,
      center.z + Math.cos(vEl) * Math.sin(vAz) * dist,
    );
    vCam.lookAt(center);
  }

  function drawViewer() {
    if (!currentObj) return;
    const w = stageEl.clientWidth || 720;
    const h = stageEl.clientHeight || 420;
    vRenderer.setSize(w, h, false);
    if (vAttackStage) frameAttackStage(w / h);
    else frameObject(vCam, currentObj, vAz, vEl, w / h, vZoom);
    vRenderer.render(vScene, vCam);
  }

  function applyWire(obj: THREE.Object3D, wire: boolean) {
    obj.traverse((o) => {
      if (!(o instanceof THREE.Mesh)) return;
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of mats) if ('wireframe' in m) m.wireframe = wire;
    });
  }

  function loadViewer(idx: number) {
    if (!visibleList.length) return;
    clearShatter();
    const nextIdx = (idx + visibleList.length) % visibleList.length;
    const prevEntry = visibleList[currentIdx];
    currentIdx = nextIdx;
    const entry = visibleList[currentIdx];
    if (entry.gemCode && entry !== prevEntry) vQuality = entry.quality ?? 1;
    if (currentObj) {
      applyWire(currentObj, false);
      vScene.remove(currentObj);
    }
    if (statusPipGroup) {
      vScene.remove(statusPipGroup);
      statusPipGroup = null;
    }
    if (currentDisc) vScene.remove(currentDisc);
    currentObj = entry.auraEffect
      ? towerModel('gemtd_d1111')
      : entry.build(entry.isCreep ? vImm : entry.gemCode ? vQuality : 0);
    if (entry.auraEffect && entry !== prevEntry) {
      vTowerFx = new Set([entry.auraEffect]);
    } else if (!entry.towerId) {
      vTowerFx.clear();
    }
    currentLimbs = entry.isCreep ? creepLimbs(currentObj) : [];
    currentAimer = entry.towerId ? createAimer(currentObj) : null;
    if (entry.isCreep && vCreepStatuses.length) {
      const tint = creepStatusTint(vCreepStatuses, 0, new THREE.Color(), true);
      currentObj.traverse((o) => {
        if (!(o instanceof THREE.Mesh) || Array.isArray(o.material)) return;
        const mat = o.material as THREE.MeshStandardMaterial;
        if (mat.transparent && mat.opacity < 0.5) return;
        const cloned = mat.clone();
        cloned.color.multiply(tint);
        o.material = cloned;
      });
      const b = new THREE.Box3().setFromObject(currentObj);
      statusPipGroup = new THREE.Group();
      const n = vCreepStatuses.length;
      const r = n === 1 ? 0 : 0.24;
      vCreepStatuses.forEach((st, i) => {
        const ang = (i * Math.PI * 2) / n;
        const pip = new THREE.Mesh(
          new THREE.OctahedronGeometry(0.085, 0).scale(0.75, 1.55, 0.75),
          new THREE.MeshStandardMaterial({
            color: STATUS_COLORS[st],
            flatShading: true,
            roughness: 0.2,
            metalness: 0.15,
          }),
        );
        pip.position.set(Math.cos(ang) * r, b.max.y + 0.14, Math.sin(ang) * r);
        statusPipGroup!.add(pip);
      });
      vScene.add(statusPipGroup);
    }
    vScene.add(currentObj);
    applyWire(currentObj, vWire);

    const tris = triangleCount(currentObj);
    const towerId = activeTowerId(entry);
    vTitle.textContent = entry.gemCode
      ? `${entry.label.replace(/· Q\d+$/, `· Q${vQuality}`)}`
      : entry.label;
    vSub.textContent = `${towerId ? `${entry.attackLabel ?? 'attack'} · ${towerId.replace(/^gemtd_/, '')}` : entry.sub} · ${tris} triangles`;

    const { center, box, radius } = frameObject(vCam, currentObj, vAz, vEl, 720 / 420, vZoom);
    currentDisc = new THREE.Mesh(
      new THREE.CircleGeometry(radius * 0.9, 28),
      new THREE.MeshBasicMaterial({ color: '#171c27' }),
    );
    currentDisc.rotation.x = -Math.PI / 2;
    currentDisc.position.set(center.x, box.min.y - 0.004, center.z);
    currentDisc.visible = !vAttackStage;
    vScene.add(currentDisc);

    // Immunity toggles for creeps, or Q1..Q6 quality switcher for basic gems
    immBar.innerHTML = '';
    if (entry.isCreep) {
      const modes = ['Plain', 'Armored', 'Magic Immune', 'Both'];
      modes.forEach((m, i) => {
        const b = document.createElement('button');
        b.className = `sr-btn ${vImm === i ? 'active' : ''}`;
        b.textContent = m;
        b.onclick = () => {
          vImm = i;
          loadViewer(currentIdx);
        };
        immBar.append(b);
      });
      const statusPresets: [string, CreepStatus[]][] = [
        ['Frost', ['frost']],
        ['Poison', ['poison']],
        ['Burn', ['burn']],
        ['Shred', ['shred']],
        ['Stun', ['stun']],
        ['Frost+Poison', ['frost', 'poison']],
      ];
      for (const [label, list] of statusPresets) {
        const active =
          vCreepStatuses.length === list.length &&
          list.every((s, idx) => vCreepStatuses[idx] === s);
        const b = document.createElement('button');
        b.className = `sr-btn ${active ? 'active' : ''}`;
        b.textContent = label;
        b.onclick = () => {
          vCreepStatuses = active ? [] : [...list];
          loadViewer(currentIdx);
        };
        immBar.append(b);
      }
    } else if (entry.gemCode || entry.towerId) {
      if (entry.gemCode) {
        for (let q = 1; q <= 6; q++) {
          const b = document.createElement('button');
          b.className = `sr-btn ${vQuality === q ? 'active' : ''}`;
          b.textContent = `Q${q}`;
          b.onclick = () => {
            vQuality = q;
            loadViewer(currentIdx);
          };
          immBar.append(b);
        }
      }
      // Tier I / II / III switcher for evolving tower auras
      const tierLabels: [TowerEffectTier, string][] = [
        [1, 'Tier I'],
        [2, 'Tier II'],
        [3, 'Tier III'],
      ];
      for (const [tierVal, label] of tierLabels) {
        const b = document.createElement('button');
        b.className = `sr-btn ${vTowerFxTier === tierVal ? 'active' : ''}`;
        b.textContent = label;
        b.title = `Preview tower auras at ${label}`;
        b.onclick = () => {
          vTowerFxTier = tierVal;
          loadViewer(currentIdx);
        };
        immBar.append(b);
      }
      // Interactive multi-effect stacker: toggle any combination of tower buffs, auras & debuffs.
      for (const spec of TOWER_EFFECT_CATALOG) {
        const b = document.createElement('button');
        b.className = `sr-btn ${vTowerFx.has(spec.kind) ? 'active' : ''}`;
        b.textContent = spec.label.split(' ')[0];
        b.title = `${spec.label} (${spec.source}) — ${spec.description}`;
        b.onclick = () => {
          if (vTowerFx.has(spec.kind)) vTowerFx.delete(spec.kind);
          else vTowerFx.add(spec.kind);
          b.classList.toggle('active', vTowerFx.has(spec.kind));
          const h = currentObj ? towerMuzzleY(currentObj) : 1.2;
          vTowerEffects.setEntries(
            vTowerFx.size
              ? [
                  {
                    x: 0,
                    z: 0,
                    height: h,
                    effects: [...vTowerFx].map((kind) => ({ kind, tier: vTowerFxTier })),
                    phase: 0,
                  },
                ]
              : [],
          );
          if (vTowerFx.size && !vAttackStage) setAttackStage(true);
          drawViewer();
        };
        immBar.append(b);
      }
    }
    animBtn.style.display = entry.isCreep ? '' : 'none';
    shatterBtn.style.display = entry.isCreep ? '' : 'none';
    scrubInput.style.display = entry.isCreep ? '' : 'none';

    const isTower = !!entry.towerId;
    const hasAttack = canTowerAttack(towerId);
    attackBar.classList.toggle('open', isTower);
    fireBtn.style.display = hasAttack ? '' : 'none';
    autoFireBtn.style.display = hasAttack ? '' : 'none';
    if (!hasAttack && vAutoFire) {
      vAutoFire = false;
      autoFireBtn.classList.remove('active');
    }
    if (!isTower) {
      vMvpBanner.group.visible = false;
      vTowerEffects.clear();
      if (vAttackStage) setAttackStage(false);
    } else {
      const mvpLevel = MVP_PREVIEW_LEVELS[vMvpIdx];
      vMvpBanner.group.visible = mvpLevel > 0;
      if (mvpLevel > 0) vMvpBanner.setLevel(mvpLevel);
      const h = currentObj ? towerMuzzleY(currentObj) : 1.2;
      vTowerEffects.setEntries(
        vTowerFx.size
          ? [
              {
                x: 0,
                z: 0,
                height: h,
                effects: [...vTowerFx].map((kind) => ({ kind, tier: vTowerFxTier })),
                phase: 0,
              },
            ]
          : [],
      );
      if (entry.auraEffect && !vAttackStage) setAttackStage(true);
      if (vAttackStage) {
        vEffects.clear();
        pendingDots = [];
        syncAuraPreview();
        nextFireAt = attackClock + 0.08;
      }
    }
    drawViewer();
  }

  function stopAnim() {
    vAnim = false;
    animBtn.classList.remove('active');
    animBtn.textContent = 'Walk / Flap';
    cancelAnimationFrame(animRaf);
  }

  function openViewer(idx: number) {
    vAz = 0.72;
    vEl = 0.5;
    vZoom = 1;
    vImm = 0;
    stopAnim();
    modal.classList.add('open');
    loadViewer(idx);
  }

  function closeViewer() {
    stopAnim();
    clearShatter();
    if (vAttackStage) setAttackStage(false);
    if (currentObj) applyWire(currentObj, false);
    modal.classList.remove('open');
  }

  // Drag to spin 360°
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  stageEl.addEventListener('pointerdown', (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    stageEl.setPointerCapture(e.pointerId);
  });
  stageEl.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    vAz += (e.clientX - lastX) * 0.012;
    vEl = Math.max(-0.3, Math.min(1.5, vEl + (e.clientY - lastY) * 0.01));
    lastX = e.clientX;
    lastY = e.clientY;
    drawViewer();
  });
  stageEl.addEventListener('pointerup', () => (dragging = false));
  stageEl.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      vZoom = Math.max(0.45, Math.min(3, vZoom * (e.deltaY > 0 ? 0.9 : 1.1)));
      drawViewer();
    },
    { passive: false },
  );

  (modal.querySelector('#sr-close') as HTMLButtonElement).onclick = closeViewer;
  (modal.querySelector('#sr-prev') as HTMLButtonElement).onclick = () => loadViewer(currentIdx - 1);
  (modal.querySelector('#sr-next') as HTMLButtonElement).onclick = () => loadViewer(currentIdx + 1);
  (modal.querySelector('#sr-reset') as HTMLButtonElement).onclick = () => {
    vAz = 0.72;
    vEl = 0.5;
    vZoom = 1;
    drawViewer();
  };
  wireBtn.onclick = () => {
    vWire = !vWire;
    wireBtn.classList.toggle('active', vWire);
    if (currentObj) applyWire(currentObj, vWire);
    if (shatterMesh) (shatterMesh.material as THREE.MeshStandardMaterial).wireframe = vWire;
    drawViewer();
  };
  shatterBtn.onclick = () => {
    stopAnim();
    ensureShatter();
    if (!shatterUniforms) return;
    shatterBtn.classList.add('active');
    cancelAnimationFrame(shatterRaf);
    let age = 0;
    let prev = performance.now();
    const tick = (now: number) => {
      age += Math.min(0.05, (now - prev) / 1000);
      prev = now;
      const t = Math.min(1, age / 0.95);
      if (shatterUniforms) shatterUniforms.uAge.value = t;
      scrubInput.value = String(Math.round(t * 100));
      drawViewer();
      if (t < 1) {
        shatterRaf = requestAnimationFrame(tick);
      } else {
        shatterBtn.classList.remove('active');
        // Hold vanished briefly, then reset to intact so you can replay
        setTimeout(() => {
          if (shatterUniforms && shatterUniforms.uAge.value >= 0.99) {
            clearShatter();
            drawViewer();
          }
        }, 450);
      }
    };
    shatterRaf = requestAnimationFrame(tick);
  };
  scrubInput.oninput = () => {
    stopAnim();
    cancelAnimationFrame(shatterRaf);
    shatterBtn.classList.remove('active');
    const v = Number(scrubInput.value) / 100;
    if (v <= 0) {
      clearShatter();
    } else {
      ensureShatter();
      if (shatterUniforms) shatterUniforms.uAge.value = v;
    }
    drawViewer();
  };
  animBtn.onclick = () => {
    clearShatter();
    if (vAnim) {
      stopAnim();
      const entry = visibleList[currentIdx];
      animateCreep(currentLimbs, 0, !!entry?.flying, false);
      drawViewer();
      return;
    }
    vAnim = true;
    animBtn.classList.add('active');
    animBtn.textContent = 'Stop Anim';
    let prev = performance.now();
    const tick = (now: number) => {
      if (!vAnim) return;
      animTime += Math.min(0.05, (now - prev) / 1000);
      prev = now;
      const entry = visibleList[currentIdx];
      animateCreep(currentLimbs, animTime, !!entry?.flying, true);
      drawViewer();
      animRaf = requestAnimationFrame(tick);
    };
    animRaf = requestAnimationFrame(tick);
  };
  stageToggleBtn.onclick = () => setAttackStage(!vAttackStage);
  fireBtn.onclick = () => {
    if (!vAttackStage) setAttackStage(true);
    fireShowroomShot();
  };
  autoFireBtn.onclick = () => {
    vAutoFire = !vAutoFire;
    autoFireBtn.classList.toggle('active', vAutoFire);
    if (vAutoFire && !vAttackStage) setAttackStage(true);
    if (vAutoFire) {
      fireShowroomShot();
      const id = activeTowerId(visibleList[currentIdx]);
      nextFireAt = attackClock + (id ? attackInterval(id) : 0.8);
    }
  };
  auraBtn.onclick = () => {
    vShowAura = !vShowAura;
    auraBtn.classList.toggle('active', vShowAura);
    if (vShowAura && !vAttackStage) setAttackStage(true);
    syncAuraPreview();
    drawViewer();
  };
  mvpBtn.onclick = () => {
    vMvpIdx = (vMvpIdx + 1) % MVP_PREVIEW_LEVELS.length;
    const lvl = MVP_PREVIEW_LEVELS[vMvpIdx];
    const labels: Record<number, string> = {
      0: 'MVP Banner',
      1: 'MVP: I',
      5: 'MVP: V',
      9: 'MVP: IX',
      10: 'MVP: X (Royal)',
    };
    mvpBtn.classList.toggle('active', lvl > 0);
    mvpBtn.textContent = labels[lvl];
    vMvpBanner.group.visible = lvl > 0;
    if (lvl > 0) {
      vMvpBanner.setLevel(lvl);
      if (!vAttackStage) setAttackStage(true);
    }
    drawViewer();
  };
  lowQBtn.onclick = () => {
    vLowQ = !vLowQ;
    lowQBtn.classList.toggle('active', vLowQ);
    vEffects.setQuality(vLowQ ? 'low' : 'high');
  };
  reducedBtn.onclick = () => {
    vReduced = !vReduced;
    reducedBtn.classList.toggle('active', vReduced);
  };
  for (const b of dummyBtns) {
    b.onclick = () => {
      vDummyMode = b.dataset.dummy as DummyMode;
      dummyBtns.forEach((x) => x.classList.toggle('active', x === b));
      if (vAttackStage) {
        rebuildDummies();
        drawViewer();
      }
    };
  }
  for (const b of speedBtns) {
    b.onclick = () => {
      vSpeed = Number(b.dataset.speed);
      speedBtns.forEach((x) => x.classList.toggle('active', x === b));
    };
  }
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeViewer();
  });
  addEventListener('keydown', (e) => {
    if (!modal.classList.contains('open')) return;
    if (e.key === 'Escape') closeViewer();
    else if (e.key === 'ArrowLeft') loadViewer(currentIdx - 1);
    else if (e.key === 'ArrowRight') loadViewer(currentIdx + 1);
    else if (e.key === ' ' && visibleList[currentIdx]?.towerId) {
      e.preventDefault();
      if (!vAttackStage) setAttackStage(true);
      fireShowroomShot();
    }
  });

  // Render tiles progressively in tiny batches so the page stays snappy
  let renderToken = 0;
  function renderGrid() {
    const token = ++renderToken;
    visibleList = catalog.filter(
      (e) =>
        (activeCat === 'all' || e.category === activeCat) &&
        (!query || e.label.toLowerCase().includes(query) || e.sub.toLowerCase().includes(query)),
    );
    grid.innerHTML = '';
    const cards: { entry: AssetEntry; img: HTMLImageElement; trisEl: HTMLElement }[] = [];
    visibleList.forEach((entry, idx) => {
      const card = document.createElement('div');
      card.className = 'sr-card';
      card.onclick = () => openViewer(idx);
      const img = document.createElement('img');
      img.className = 'sr-thumb';
      img.alt = entry.label;
      const meta = document.createElement('div');
      meta.className = 'sr-meta';
      const name = document.createElement('div');
      name.className = 'sr-name';
      name.textContent = entry.label;
      const sub = document.createElement('div');
      sub.className = 'sr-sub';
      const subText = document.createElement('span');
      subText.textContent = entry.sub;
      const trisEl = document.createElement('span');
      trisEl.textContent = '…';
      sub.append(subText, trisEl);
      meta.append(name, sub);
      card.append(img, meta);
      grid.append(card);
      cards.push({ entry, img, trisEl });
    });

    let i = 0;
    const step = () => {
      if (token !== renderToken) return;
      const end = Math.min(cards.length, i + 6);
      for (; i < end; i++) {
        const { entry, img, trisEl } = cards[i];
        const snap = snapThumb(entry);
        img.src = snap.url;
        trisEl.textContent = `${snap.tris} tris`;
      }
      if (i < cards.length) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  renderGrid();
}
