import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Status } from '../sim/game';

// 3D faceted visual effects applied directly to towers: inherited auras, buffs, and debuffs.
// Each effect kind renders in a single InstancedMesh (hidden when count === 0) so dense boards
// stay within the phone draw-call budget with zero per-frame allocations.

export type TowerEffectKind =
  'speed' | 'damage' | 'range' | 'ward' | 'mvp-aura' | 'disarmed' | 'hold' | 'inherited';

export interface TowerEffectSpec {
  kind: TowerEffectKind;
  label: string;
  category: 'aura' | 'buff' | 'debuff';
  source: string;
  description: string;
  color: string;
}

export const TOWER_EFFECT_CATALOG: readonly TowerEffectSpec[] = [
  {
    kind: 'speed',
    label: 'Attack Speed Aura',
    category: 'aura',
    source: 'Opal · Star Sapphire · Red Coral · Carmen-Lucia',
    description: 'Spinning cyan-violet octagonal wind collar with 4 speed chevrons.',
    color: '#88e0ff',
  },
  {
    kind: 'damage',
    label: 'Damage / Rally Buff',
    category: 'aura',
    source: "Chrysoberyl Cat's Eye · Red Coral · Howl Pedal",
    description: 'Rising molten-gold faceted power spikes around the crystal head.',
    color: '#ff9c3b',
  },
  {
    kind: 'range',
    label: 'Range & Sight Aura',
    category: 'aura',
    source: 'Gray Jade · Monkey King Jade · Hero Aim',
    description: 'Hovering emerald-gold faceted targeting reticle brackets.',
    color: '#6ef2a8',
  },
  {
    kind: 'ward',
    label: 'Magic Immunity Ward',
    category: 'aura',
    source: 'DeepSea Pearl · Red Coral',
    description: 'Orbiting pearlescent crystal shield petals protecting the tower.',
    color: '#dff6ff',
  },
  {
    kind: 'mvp-aura',
    label: 'MVP-Max Ally Aura',
    category: 'buff',
    source: 'Nearby Level 10 (X) MVP Tower',
    description: 'Radiant golden double-chevron crown halo (+100% damage).',
    color: '#ffd84d',
  },
  {
    kind: 'inherited',
    label: 'Inherited Ability Link',
    category: 'buff',
    source: 'Natural Zumurud (3 stolen nearby abilities)',
    description: 'Three orbiting emerald collector prisms hovering around the crown.',
    color: '#4be88d',
  },
  {
    kind: 'disarmed',
    label: 'Disarmed / Silenced',
    category: 'debuff',
    source: 'Enemy Disarm / Boss Lock',
    description: 'Crossed crimson crystal shackles locked above the tower head.',
    color: '#ff3b4a',
  },
  {
    kind: 'hold',
    label: 'Hold Fire',
    category: 'debuff',
    source: 'Manual Hold Fire',
    description: 'Dimmed slate-amber twin pause bars hovering above the crystal.',
    color: '#9aa6ba',
  },
];

const MAX_TOWERS = 256;

function mergeFaceted(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const norm = parts.map((geo) => {
    const g = geo.index ? geo.toNonIndexed() : geo;
    g.deleteAttribute('uv');
    g.computeVertexNormals();
    return g;
  });
  return mergeGeometries(norm);
}

const effectGeometries: Record<TowerEffectKind, () => THREE.BufferGeometry> = {
  // Octagonal speed collar + 4 forward-swept angular wind chevrons
  speed: () =>
    mergeFaceted([
      new THREE.RingGeometry(0.46, 0.54, 8).rotateX(-Math.PI / 2),
      ...[0, 1, 2, 3].map((i) =>
        new THREE.ConeGeometry(0.06, 0.22, 3)
          .rotateZ(-Math.PI / 2)
          .rotateY(Math.PI / 2)
          .translate(0.54, 0.04, 0)
          .rotateY((i * Math.PI) / 2),
      ),
    ]),
  // 4 upward-pointing faceted power spikes framing the tower crown
  damage: () =>
    mergeFaceted(
      [0, 1, 2, 3].map((i) =>
        new THREE.ConeGeometry(0.075, 0.34, 4)
          .translate(0.44, 0.16, 0)
          .rotateY((i * Math.PI) / 2 + Math.PI / 4),
      ),
    ),
  // 4 angular L-shaped targeting reticle brackets hovering at the crown
  range: () =>
    mergeFaceted(
      [0, 1, 2, 3].flatMap((i) => {
        const a = (i * Math.PI) / 2 + Math.PI / 4;
        return [
          new THREE.BoxGeometry(0.22, 0.04, 0.04).translate(0.48, 0, -0.09).rotateY(a),
          new THREE.BoxGeometry(0.04, 0.04, 0.22).translate(0.57, 0, 0).rotateY(a),
        ];
      }),
    ),
  // 4 tall faceted pearlescent shield petals orbiting the tower
  ward: () =>
    mergeFaceted(
      [0, 1, 2, 3].map((i) =>
        new THREE.OctahedronGeometry(0.18, 0)
          .scale(0.22, 1.45, 0.85)
          .translate(0.52, 0.05, 0)
          .rotateY((i * Math.PI) / 2),
      ),
    ),
  // Radiant golden octagonal double-ring crown halo
  'mvp-aura': () =>
    mergeFaceted([
      new THREE.RingGeometry(0.54, 0.64, 8).rotateX(-Math.PI / 2),
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
        new THREE.ConeGeometry(0.055, 0.16, 3).translate(0.59, 0.09, 0).rotateY((i * Math.PI) / 4),
      ),
    ]),
  // 3 hovering emerald collector prisms in a triangle
  inherited: () =>
    mergeFaceted(
      [0, 1, 2].map((i) =>
        new THREE.OctahedronGeometry(0.095, 0)
          .scale(0.8, 1.5, 0.8)
          .translate(0.38, 0.08, 0)
          .rotateY((i * Math.PI * 2) / 3),
      ),
    ),
  // Crossed crimson crystal X-shackles floating above the tower
  disarmed: () =>
    mergeFaceted([
      new THREE.BoxGeometry(0.62, 0.075, 0.075).rotateY(Math.PI / 4),
      new THREE.BoxGeometry(0.62, 0.075, 0.075).rotateY(-Math.PI / 4),
      new THREE.RingGeometry(0.36, 0.44, 6).rotateX(-Math.PI / 2),
    ]),
  // Twin pause bars hovering over a held-fire tower
  hold: () =>
    mergeFaceted([
      new THREE.BoxGeometry(0.09, 0.28, 0.09).translate(-0.12, 0, 0),
      new THREE.BoxGeometry(0.09, 0.28, 0.09).translate(0.12, 0, 0),
    ]),
};

export type TowerEffectTier = 1 | 2 | 3;

export type ActiveTowerEffect = {
  kind: TowerEffectKind;
  tier: TowerEffectTier;
};

/**
 * Map `game.towerStatuses(g)` into active tiered visual effects on a tower.
 * Tier 1 = single/base aura, Tier 2 = empowered/stacked, Tier 3 = overcharged/max.
 */
export function towerEffectLevels(
  statuses: readonly Status[],
  towerName?: string,
): ActiveTowerEffect[] {
  let speedTotal = 0;
  let speedCount = 0;
  let damageCount = 0;
  let rangeScore = 0;
  let wardCount = 0;
  let mvpCount = 0;
  let disarmed = false;
  let hold = false;

  for (const s of statuses) {
    if (s.key === 'disarmed') {
      disarmed = true;
      continue;
    }
    if (s.key === 'hold') {
      hold = true;
      continue;
    }
    if (s.key === 'mvp_aura') {
      mvpCount = Math.max(mvpCount, s.count ?? 1);
      continue;
    }
    if (s.key === 'mvp') continue; // handled by persistent 3D MVP banner
    const joined = s.effects.join(' ').toLowerCase();
    if (joined.includes('attack speed') || s.key.includes('speed')) {
      speedCount++;
      const m = /\+?(\d+)\s*attack speed/i.exec(joined);
      speedTotal += m ? Number(m[1]) : 30;
    }
    if (joined.includes('damage') || s.key.includes('howl') || s.key.includes('maoyan')) {
      damageCount++;
    }
    if (joined.includes('range') || joined.includes('true strike') || s.key.includes('miaozhun')) {
      rangeScore += joined.includes('true strike') ? 2 : 1;
    }
    if (joined.includes('magic immune') || s.key.includes('mianyi') || s.key.includes('zhenzhu')) {
      wardCount++;
    }
  }

  const clampTier = (n: number): TowerEffectTier => (n >= 3 ? 3 : n === 2 ? 2 : 1);
  const out: ActiveTowerEffect[] = [];
  if (speedCount > 0) {
    const tier: TowerEffectTier = speedTotal >= 150 ? 3 : speedTotal >= 60 ? 2 : 1;
    out.push({ kind: 'speed', tier });
  }
  if (damageCount > 0) out.push({ kind: 'damage', tier: clampTier(damageCount) });
  if (rangeScore > 0) out.push({ kind: 'range', tier: clampTier(rangeScore) });
  if (wardCount > 0) out.push({ kind: 'ward', tier: clampTier(wardCount) });
  if (mvpCount > 0) out.push({ kind: 'mvp-aura', tier: clampTier(mvpCount) });
  if (towerName === 'gemtd_tianranzumulv') out.push({ kind: 'inherited', tier: 2 });
  if (disarmed) out.push({ kind: 'disarmed', tier: 1 });
  if (hold) out.push({ kind: 'hold', tier: 1 });
  return out;
}

/** Backwards-compatible list of active effect kinds on a tower. */
export function towerEffectKinds(
  statuses: readonly Status[],
  towerName?: string,
): TowerEffectKind[] {
  return towerEffectLevels(statuses, towerName).map((e) => e.kind);
}

export type TowerEffectEntry = {
  x: number;
  z: number;
  height: number;
  effects: readonly (TowerEffectKind | ActiveTowerEffect)[];
  phase: number;
};

/** Elevated faceted crown halo + 4 vertical crystal spires shown on Tier 3 (Overcharged) auras. */
function overchargeCrownGeometry(): THREE.BufferGeometry {
  return mergeFaceted([
    new THREE.RingGeometry(0.42, 0.5, 8).rotateX(-Math.PI / 2),
    ...[0, 1, 2, 3].map((i) =>
      new THREE.ConeGeometry(0.055, 0.28, 4).translate(0.46, 0.14, 0).rotateY((i * Math.PI) / 2),
    ),
  ]);
}

const WHITE = new THREE.Color(1, 1, 1);
const TIER_COLOR = new THREE.Color();
const BASE_COLORS: Record<TowerEffectKind, THREE.Color> = Object.fromEntries(
  TOWER_EFFECT_CATALOG.map((s) => [s.kind, new THREE.Color(s.color)]),
) as Record<TowerEffectKind, THREE.Color>;

function tierColor(kind: TowerEffectKind, tier: TowerEffectTier): THREE.Color {
  const base = BASE_COLORS[kind];
  if (tier === 1) return TIER_COLOR.copy(base).multiplyScalar(0.85);
  if (tier === 2) return TIER_COLOR.copy(base).lerp(WHITE, 0.18);
  return TIER_COLOR.copy(base).lerp(WHITE, 0.48);
}

export function createTowerEffects(parent: THREE.Object3D) {
  const group = new THREE.Group();
  group.name = 'tower-effects';
  parent.add(group);

  const meshes = Object.fromEntries(
    TOWER_EFFECT_CATALOG.map((spec) => {
      const translucent = spec.kind === 'ward' || spec.kind === 'speed' || spec.kind === 'mvp-aura';
      const mesh = new THREE.InstancedMesh(
        effectGeometries[spec.kind](),
        new THREE.MeshStandardMaterial({
          color: '#ffffff',
          emissive: spec.color,
          emissiveIntensity: spec.category === 'debuff' ? 0.5 : 0.32,
          flatShading: true,
          roughness: 0.24,
          metalness: 0.18,
          transparent: translucent,
          opacity: spec.kind === 'ward' ? 0.52 : translucent ? 0.75 : 0.92,
          depthWrite: !translucent,
          side: THREE.DoubleSide,
        }),
        MAX_TOWERS,
      );
      mesh.name = `tower-fx-${spec.kind}`;
      mesh.count = 0;
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      group.add(mesh);
      return [spec.kind, mesh];
    }),
  ) as unknown as Record<TowerEffectKind, THREE.InstancedMesh>;

  const overchargeCrown = new THREE.InstancedMesh(
    overchargeCrownGeometry(),
    new THREE.MeshStandardMaterial({
      color: '#ffffff',
      emissive: '#ffe9a8',
      emissiveIntensity: 0.55,
      flatShading: true,
      roughness: 0.18,
      metalness: 0.25,
      transparent: true,
      opacity: 0.84,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
    MAX_TOWERS,
  );
  overchargeCrown.name = 'tower-fx-overcharge';
  overchargeCrown.count = 0;
  overchargeCrown.visible = false;
  overchargeCrown.frustumCulled = false;
  overchargeCrown.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  group.add(overchargeCrown);
  let prevOvercharge = 0;

  let activeEntries: TowerEffectEntry[] = [];
  const counts: Record<TowerEffectKind, number> = {
    speed: 0,
    damage: 0,
    range: 0,
    ward: 0,
    'mvp-aura': 0,
    inherited: 0,
    disarmed: 0,
    hold: 0,
  };
  const prevCounts: Record<TowerEffectKind, number> = { ...counts };
  const pose = new THREE.Object3D();
  let clock = 0;

  function apply(reducedMotion: boolean) {
    for (const k of Object.keys(counts) as TowerEffectKind[]) counts[k] = 0;
    let overchargeCount = 0;
    for (const e of activeEntries) {
      const p = e.phase * Math.PI * 2;
      for (const item of e.effects) {
        const kind = typeof item === 'string' ? item : item.kind;
        const tier: TowerEffectTier = typeof item === 'string' ? 1 : item.tier;
        const idx = counts[kind];
        if (idx >= MAX_TOWERS) continue;
        const tierScale = tier === 3 ? 1.2 : tier === 2 ? 1.06 : 0.92;
        const tierRate = tier === 3 ? 1.65 : tier === 2 ? 1.25 : 1.0;
        pose.rotation.set(0, 0, 0);
        pose.scale.setScalar(tierScale);
        switch (kind) {
          case 'speed':
            pose.position.set(e.x, 0.52, e.z);
            pose.rotation.y = reducedMotion ? 0 : clock * 2.6 * tierRate + p;
            break;
          case 'damage': {
            const bob = reducedMotion ? 0 : Math.sin(clock * 3.2 * tierRate + p) * 0.06;
            pose.position.set(e.x, 0.55 + bob, e.z);
            pose.rotation.y = reducedMotion ? 0 : -clock * 0.8 * tierRate + p;
            break;
          }
          case 'range': {
            const pulse = reducedMotion ? 1 : 0.96 + 0.06 * Math.sin(clock * 2.2 * tierRate + p);
            pose.position.set(e.x, Math.max(0.95, e.height * 0.82), e.z);
            pose.rotation.y = reducedMotion ? 0 : clock * 0.45 * tierRate + p;
            pose.scale.setScalar(tierScale * pulse);
            break;
          }
          case 'ward':
            pose.position.set(e.x, Math.max(0.75, e.height * 0.6), e.z);
            pose.rotation.y = reducedMotion ? 0 : clock * 0.9 * tierRate + p;
            break;
          case 'mvp-aura': {
            const breath = reducedMotion ? 1 : 0.95 + 0.07 * Math.sin(clock * 2.6 * tierRate + p);
            pose.position.set(e.x, 0.28, e.z);
            pose.rotation.y = reducedMotion ? 0 : clock * 0.6 * tierRate + p;
            pose.scale.setScalar(tierScale * breath);
            break;
          }
          case 'inherited':
            pose.position.set(
              e.x,
              Math.max(1.05, e.height + 0.05) +
                (reducedMotion ? 0 : Math.sin(clock * 2.8 * tierRate + p) * 0.05),
              e.z,
            );
            pose.rotation.y = reducedMotion ? 0 : clock * 1.3 * tierRate + p;
            break;
          case 'disarmed': {
            const throb = reducedMotion ? 1 : 0.92 + 0.12 * Math.abs(Math.sin(clock * 4.5 + p));
            pose.position.set(e.x, Math.max(1.2, e.height + 0.18), e.z);
            pose.rotation.y = reducedMotion ? 0 : Math.sin(clock * 2.5 + p) * 0.15;
            pose.scale.setScalar(tierScale * throb);
            break;
          }
          case 'hold':
            pose.position.set(
              e.x,
              Math.max(1.18, e.height + 0.16) +
                (reducedMotion ? 0 : Math.sin(clock * 1.8 + p) * 0.03),
              e.z,
            );
            break;
        }
        pose.updateMatrix();
        meshes[kind].setMatrixAt(idx, pose.matrix);
        meshes[kind].setColorAt(idx, tierColor(kind, tier));
        counts[kind] = idx + 1;

        // Tier 3 (Overcharged): add an elevated counter-rotating crystal crown halo.
        if (tier === 3 && overchargeCount < MAX_TOWERS && kind !== 'disarmed' && kind !== 'hold') {
          pose.position.set(
            e.x,
            Math.max(1.05, e.height + 0.06) +
              (reducedMotion ? 0 : Math.sin(clock * 3.2 + p) * 0.04),
            e.z,
          );
          pose.rotation.set(0, reducedMotion ? 0 : -clock * 1.8 + p, 0);
          pose.scale.setScalar(1.0 + (reducedMotion ? 0 : 0.05 * Math.sin(clock * 4 + p)));
          pose.updateMatrix();
          overchargeCrown.setMatrixAt(overchargeCount, pose.matrix);
          overchargeCrown.setColorAt(overchargeCount, tierColor(kind, 3));
          overchargeCount++;
        }
      }
    }
    for (const kind of Object.keys(counts) as TowerEffectKind[]) {
      const n = counts[kind];
      const mesh = meshes[kind];
      mesh.count = n;
      mesh.visible = n > 0;
      if (n > 0 || prevCounts[kind] > 0) {
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      }
      prevCounts[kind] = n;
    }
    overchargeCrown.count = overchargeCount;
    overchargeCrown.visible = overchargeCount > 0;
    if (overchargeCount > 0 || prevOvercharge > 0) {
      overchargeCrown.instanceMatrix.needsUpdate = true;
      if (overchargeCrown.instanceColor) overchargeCrown.instanceColor.needsUpdate = true;
    }
    prevOvercharge = overchargeCount;
  }

  return {
    group,
    setEntries(entries: TowerEffectEntry[]) {
      activeEntries = entries;
      apply(false);
    },
    frame(dt: number, reducedMotion: boolean) {
      clock += dt;
      if (!activeEntries.length) return;
      apply(reducedMotion);
    },
    clear() {
      activeEntries = [];
      apply(false);
    },
  };
}
