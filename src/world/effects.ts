import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { TowerAbility } from '../sim/abilities';
import { BOARD_SIZE } from '../sim/board';
import { isBasicGem, qualityOf, type HitVia } from '../sim/game';
import { createParticlePool, type ParticlePreset } from './particles';
import { createStrokes } from './strokes';
import { toCell } from './view';

// Combat and aura effects (issue #10). Each tower's family comes from its VPK abilities, read the
// same way the sim reads them, so a tower looks like what it does (EFFECT-IDENTITIES.md):
// - attacks fly a family projectile and land with a family impact; lightning towers strike
//   instantly; splash towers also send a ground shockwave sized to their splash radius;
// - damage over time puffs on the creep; other ability damage flashes;
// - aura and field towers draw a ground ring at their radius, coloured by what the field does,
//   with a slow pulse. Reduced motion keeps rings static and skips projectile travel.
// - combined and special towers attack in GemTD's styles, each with its own colour: a thin line,
//   a glowing beam, a crackling zap, a writhing laguna bolt, a coiling finger, a tapering ray, or
//   a flying orb, arcing glob or cut shard with a trail that pops as a ring on the creep. Basic
//   gems keep their family projectile, now with a trail. Strokes are soft glow ribbons, all in
//   one draw call; one tower draws at most one attack per FX_GAP so fast volleys stay readable.
// Effects are presentation only: sim damage never waits for them.

export type ShotStyle = 'shard' | 'frost' | 'venom' | 'heavy' | 'arrow' | 'shred' | 'bolt';
type ImpactStyle = 'ring' | 'flake' | 'puff' | 'wave' | 'shards' | 'none';
export type AttackStyle =
  'line' | 'beam' | 'zap' | 'laguna' | 'finger' | 'orb' | 'glob' | 'shard' | 'ray';
export type AuraFamily = 'support' | 'burn' | 'frost' | 'shred';

const MAX_EFFECTS = 160;
const BOLT_SEGMENTS = 6;
/** Seconds between drawn attacks from one tower (GemTD's FX_GAP). */
const FX_GAP = 0.09;
/** Seconds on screen per attack style (GemTD's FX_LIFE at a mid tier). */
const FX_LIFE: Record<AttackStyle, number> = {
  line: 0.15,
  beam: 0.32,
  zap: 0.2,
  laguna: 0.42,
  finger: 0.47,
  orb: 0.25,
  glob: 0.28,
  shard: 0.18,
  ray: 0.3,
};
const PROJECTILE = new Set<AttackStyle>(['orb', 'glob', 'shard']);
// Every combined and special tower's attack (GemTD's ATTACK table, keyed by our tower ids).
const ATTACK: Record<string, [AttackStyle, string]> = {
  gemtd_baiyin: ['line', '#bfe4ff'], // Silver
  gemtd_baiyinqishi: ['beam', '#cfe6ff'], // Silver Knight
  gemtd_kongqueshi: ['shard', '#2f8f3a'], // Malachite
  gemtd_xianyandekongqueshi: ['shard', '#7dff7a'], // Vivid Malachite
  gemtd_xingcaihongbaoshi: ['orb', '#ff7a2a'], // Asteriated Ruby
  gemtd_yu: ['glob', '#7fe05a'], // Jade
  gemtd_furongshi: ['shard', '#ffe8d8'], // Quartz
  gemtd_heianfeicui: ['orb', '#39d98a'], // Dark Emerald
  gemtd_huangcailanbaoshi: ['line', '#ffe27a'], // Yellow Sapphire
  gemtd_palayibabixi: ['orb', '#4fe0d8'], // Paraiba Tourmaline
  gemtd_jingxindiaozhuodepalayibabixi: ['orb', '#ffb050'], // Elaborately Carved Tourmaline
  gemtd_heisemaoyanshi: ['line', '#d8e07a'], // Chrysoberyl Cat's Eye
  gemtd_jin: ['orb', '#ffd24a'], // Gold
  gemtd_aijijin: ['orb', '#ffe890'], // Egypt Gold
  gemtd_fenhongzuanshi: ['zap', '#ff9be6'], // Pink Diamond
  gemtd_juxingfenhongzuanshi: ['laguna', '#ff5fd2'], // Huge Pink Diamond
  gemtd_jixueshi: ['zap', '#ff5a4a'], // Bloodstone
  gemtd_gudaidejixueshi: ['zap', '#ff8a3a'], // Antique Bloodstone
  gemtd_you238: ['shard', '#b6ff3a'], // Uranium-238
  gemtd_you235: ['line', '#ffe23a'], // Uranium-235
  gemtd_shuaibiankaipayou: ['ray', '#4fd8ff'], // Depleted Kyparium
  gemtd_xuehonghuoshan: ['glob', '#ff5a1a'], // Volcano
  gemtd_shenhaizhenzhu: ['orb', '#f4f0d0'], // Deepsea Pearl
  gemtd_haiyangqingyu: ['glob', '#6fa8e0'], // Grey Jade
  gemtd_jixiangdezhongguoyu: ['glob', '#ffcf40'], // Lucky Chinese Jade
  gemtd_mirendeqingjinshi: ['shard', '#b07aff'], // Charming Lazurite
  gemtd_hongshanhu: ['orb', '#ff7a5a'], // Red Coral
  gemtd_feicuimoxiang: ['glob', '#9be0b0'], // Emerald Golem
  gemtd_huaguoshanxiandan: ['shard', '#ffb040'], // Monkey King Jade
  gemtd_tianranzumulv: ['shard', '#7a6aff'], // Natural Zumurud
  gemtd_haibao: ['zap', '#9fe8ff'], // Northern Saber's Eye
  gemtd_keyinuoerguangmingzhishan: ['laguna', '#6fb4ff'], // Koh-i-noor Diamond
  gemtd_heiwangzihuangguanhongbaoshi: ['finger', '#b05aff'], // The Crown Prince
  gemtd_xingguanglanbaoshi: ['beam', '#cfe0ff'], // Star Sapphire
  gemtd_yijiazhishi: ['finger', '#ff6a8a'], // Carmen-Lucia
  gemtd_huguoshenyishi: ['ray', '#ffb020'], // Golden Jubilee
  gemtd_jingangshikulinan: ['ray', '#fff2b0'], // Diamond Cullinan
  gemtd_sililankazhixing: ['beam', '#5aa8ff'], // Sapphire Star of Adam
  gemtd_heiyaoshi: ['beam', '#ff7a3a'], // Obsidian
  gemtd_manao: ['shard', '#e0a860'], // Agate
  gemtd_xiameishi: ['zap', '#ffd040'], // Fantastic Miss Shrimp
  gemtd_ranshaozhishi: ['orb', '#6fc0ff'], // The Burning Stone
  gemtd_geluanshi: ['ray', '#fff0c0'], // Geluanshi
  gemtd_zhenjiazhishi: ['orb', '#e3e7f0'], // Truth/Falsehood Stone
};
/** A combined or special tower's GemTD attack style and colour; basic gems have none. */
export const attackOf = (name: string) => ATTACK[name] ?? null;
const TRAVEL = {
  shard: 0.12,
  frost: 0.14,
  venom: 0.16,
  heavy: 0.2,
  arrow: 0.1,
  shred: 0.14,
  bolt: 0,
};
const IMPACT: Record<ImpactStyle, number> = {
  ring: 0.24,
  flake: 0.32,
  puff: 0.36,
  wave: 0.42,
  shards: 0.28,
  none: 0,
};
const IMPACT_OF: Record<ShotStyle, ImpactStyle> = {
  shard: 'ring',
  frost: 'flake',
  venom: 'puff',
  heavy: 'ring',
  arrow: 'ring',
  shred: 'shards',
  bolt: 'none',
};
const AURA_COLOR: Record<AuraFamily, string> = {
  // Opal-style attack speed auras are everywhere late on: grey and barely there.
  support: '#B3ACD1',
  burn: '#F0803C',
  frost: '#8FD3F4',
  shred: '#3CC8B4',
};
/** Ring, fill and pulse opacity by family. */
const AURA_OPACITY: Record<AuraFamily, [number, number, number]> = {
  support: [0.08, 0.01, 0.04],
  burn: [0.12, 0.015, 0.06],
  frost: [0.12, 0.015, 0.06],
  shred: [0.12, 0.015, 0.06],
};
const MAX_AURAS = 256;
const MAX_FIELD_TILES = 8192;
/** Field pulse: a ring sweeps out on create or merge, then again every FIELD_PULSE_EVERY seconds. */
const FIELD_PULSE_EVERY = 5;
const FIELD_PULSE_LIFE = 1.1;
const MAX_FIELD_MOTES = 6000;
/** Enemy fields drawn on the ground (tiles, glaze, motes) instead of as rings. */
export type GroundFamily = 'burn' | 'frost' | 'shred';
/** Tile and glaze tint by field level 1-3 (e.g. tower_huiyao, huiyao2, huiyao3): stronger as it grows. */
/** Burn's wall band is untextured, so it takes the full colour the burn texture bakes in. */
const BURN_BAND = ['#A77D64', '#B67D5D', '#C27855'].map((c) => new THREE.Color(c));
const FIELD_TINT: Record<GroundFamily, THREE.Color[]> = {
  burn: ['#FFE2C8', '#FFB08A', '#FF6A50'].map((c) => new THREE.Color(c)),
  frost: ['#CFEFFF', '#7FC8F8', '#2E8CF0'].map((c) => new THREE.Color(c)),
  shred: ['#9BE3D6', '#4FC4B0', '#23907E'].map((c) => new THREE.Color(c)),
};
/** Rising motes per family: ember, snow, corrosion. */
const MOTE_COLOR: Record<GroundFamily, THREE.Color> = {
  burn: new THREE.Color('#FF7A2A'),
  frost: new THREE.Color('#FFFFFF'),
  shred: new THREE.Color('#5FE0C8'),
};
/** Mote rise height (cells) and cycle length (seconds) per family. */
const MOTE_MOTION: Record<GroundFamily, [height: number, period: number]> = {
  burn: [0.9, 1.4],
  frost: [0.45, 3.2],
  shred: [0.6, 2.4],
};
/** A field's level, from its ability name's trailing digit (1 when there is none), at most 3. */
export const fieldLevel = (name: string) => Math.min(3, Number(/(\d+)$/.exec(name)?.[1] ?? 1));

/** Height of the field glaze band on walls and tower bases, in cells. */
const GLAZE_HEIGHT = 0.36;

/**
 * An open octagonal band hugging a wall or turret footprint (a cell with its corners cut, the
 * shape walls.ts gives an isolated turret, and flush with a straight wall's faces), just outside
 * the stone so it shows. Opaque at the ground, fading to clear at the top; no caps.
 */
function sideBand(width: number, height: number, sides: 4 | 8) {
  const radius = width / 2 / Math.cos(Math.PI / sides); // flat-to-flat = width
  const band = new THREE.CylinderGeometry(radius, radius, height, sides, 1, true)
    .rotateY(Math.PI / sides)
    .translate(0, height / 2, 0);
  const position = band.attributes.position;
  const alpha = new Float32Array(position.count * 4);
  for (let i = 0; i < position.count; i++)
    alpha.set([1, 1, 1, position.getY(i) > height / 2 ? 0 : 1], i * 4);
  band.setAttribute('color', new THREE.BufferAttribute(alpha, 4));
  return band;
}

/**
 * Burn: charred obsidian rock split by glowing molten lava fissures. Edges wrap seamlessly.
 */
function burnPixels() {
  const N = 16;
  let seed = 7;
  const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const grid = (g: number) => Array.from({ length: g * g }, rand);
  const octaves = [
    { g: 4, w: 0.65, v: grid(4) },
    { g: 8, w: 0.35, v: grid(8) },
  ];
  const smooth = (t: number) => t * t * (3 - 2 * t);
  const noise = (x: number, y: number) =>
    octaves.reduce((sum, { g, w, v }) => {
      const fx = (x / N) * g;
      const fy = (y / N) * g;
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const at = (i: number, j: number) => v[((j + g) % g) * g + ((i + g) % g)];
      const tx = smooth(fx - x0);
      const ty = smooth(fy - y0);
      const top = at(x0, y0) + (at(x0 + 1, y0) - at(x0, y0)) * tx;
      const bottom = at(x0, y0 + 1) + (at(x0 + 1, y0 + 1) - at(x0, y0 + 1)) * tx;
      return sum + w * (top + (bottom - top) * ty);
    }, 0);
  const px = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const n = noise(x, y);
      // Narrow ridge bands around n ≈ 0.52 read as glowing magma fissures through charred stone.
      const crack = Math.abs(n - 0.52);
      const [r, g, b, a] =
        crack < 0.045
          ? [255, 195, 95, 0.2]
          : crack < 0.095
            ? [245, 115, 45, 0.16]
            : n > 0.68
              ? [180, 95, 65, 0.11]
              : [95, 55, 48, 0.08];
      px.set([r, g, b, Math.round(a * 255)], (y * N + x) * 4);
    }
  return px;
}

/**
 * A 16x16 pixel texture per field family, white so the instance colour tints it, with alpha
 * carrying the pattern: burn is warm ash, frost is rime with ice
 * crystals, shred is pitted, corroded stone. Nearest filtering keeps the pixels crisp.
 */
export function fieldTexturePixels(family: GroundFamily) {
  if (family === 'burn') return burnPixels();
  const N = 16;
  const px = new Uint8Array(N * N * 4);
  let seed = { burn: 7, frost: 11, shred: 13 }[family];
  const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const set = (x: number, y: number, value: number, alpha: number) => {
    const i = (((y + N) % N) * N + ((x + N) % N)) * 4;
    px[i] = px[i + 1] = px[i + 2] = Math.round(value * 255);
    px[i + 3] = Math.round(alpha * 255);
  };
  // Base: crystalline rime or etched stone wash across the cell.
  for (let y = 0; y < N; y++)
    for (let x = 0; x < N; x++) {
      const r = rand();
      if (family === 'frost')
        set(x, y, 0.88 + r * 0.12, 0.22 + r * 0.18); // glacial rime
      else set(x, y, 0.72 + r * 0.28, 0.2 + r * 0.16); // corroded stone
    }
  // Pattern: crisp branching ice veins (frost) or glowing acid fractures (shred).
  const walks = family === 'frost' ? 6 : 4;
  for (let w = 0; w < walks; w++) {
    let x = Math.floor(rand() * N);
    let y = Math.floor(rand() * N);
    for (let step = 0; step < 10; step++) {
      set(x, y, 1, family === 'frost' ? 0.65 : 0.55);
      const d = Math.floor(rand() * 4);
      x += [1, -1, 0, 0][d] + (family === 'frost' ? [0, 0, 1, -1][d] : 0);
      y += [0, 0, 1, -1][d];
    }
  }
  if (family === 'shred')
    for (let n = 0; n < 7; n++) {
      const cx = Math.floor(rand() * N);
      const cy = Math.floor(rand() * N);
      for (const [dx, dy] of [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
      ])
        set(cx + dx, cy + dy, 0.55, 0.52); // etched pit
      set(cx - 1, cy, 1, 0.55); // glowing rim
    }
  if (family === 'frost')
    for (let n = 0; n < 16; n++) set(Math.floor(rand() * N), Math.floor(rand() * N), 1, 0.78); // ice facet glint
  return px;
}
const AURA_PERIOD = { support: 2.6, burn: 1.4, frost: 3.2, shred: 2.2 };
const FROST_TINT = new THREE.Color('#E4F6FF');
// Saturated electric blue reads on the pale board; the tower colour tints it.
const BOLT_TINT = new THREE.Color('#3D5BFF');

const LIGHTNING = new Set(['Shock', 'jn_D3_00']);

/** Projectile family: what a tower's attack visibly does, strongest identity first. */
export function shotStyle(abilities: readonly TowerAbility[]): ShotStyle {
  const has = (kind: TowerAbility['kind']) => abilities.some((a) => a.kind === kind);
  if (abilities.some((a) => a.kind === 'script' && LIGHTNING.has(a.fn))) return 'bolt';
  if (has('poison')) return 'venom';
  if (has('slow')) return 'frost';
  if (
    has('armor') ||
    abilities.some(
      (a) => a.kind === 'hit-effect' && a.properties.MODIFIER_PROPERTY_PHYSICAL_ARMOR_BONUS < 0,
    )
  )
    return 'shred';
  if (has('splash') || has('critical')) return 'heavy';
  if (has('split')) return 'arrow';
  return 'shard';
}

/** What an enemy field does on the ground: burn (damage), shred (armor/resist) or frost (slow). */
export function groundFamily(a: TowerAbility): GroundFamily | null {
  if (a.kind !== 'field' || a.ally) return null;
  const p = a.properties;
  if (a.damage > 0) return 'burn';
  if (
    (p.MODIFIER_PROPERTY_PHYSICAL_ARMOR_BONUS ?? 0) < 0 ||
    (p.MODIFIER_PROPERTY_MAGICAL_RESISTANCE_BONUS ?? 0) < 0
  )
    return 'shred';
  return 'frost';
}

/**
 * Board cells inside towers' enemy fields: each family's highest level reaching each cell. With
 * `step` 0.5 it returns half-cell tiles whose centres lie inside the true circle, for drawing.
 */
export function fieldCells(
  towers: readonly { x: number; z: number; abilities: readonly TowerAbility[] }[],
  step = 1,
) {
  const shift = step < 1 ? 0.5 : 0;
  const level = new Map<string, number>();
  for (const t of towers)
    for (const a of t.abilities) {
      const family = groundFamily(a);
      if (!family || a.kind !== 'field') continue;
      // Same reach as the sim at step 1: cell centres within the radius (squared distance in cells).
      const r = Math.ceil(a.radius / step);
      for (let i = -r; i <= r; i++)
        for (let j = -r; j <= r; j++) {
          const [dx, dz] = [(i + shift) * step, (j + shift) * step];
          if (dx * dx + dz * dz > a.radius * a.radius) continue;
          const x = t.x + dx;
          const z = t.z + dz;
          const c = toCell(x, z);
          // Board cells run 1..BOARD_SIZE (Board.inside); the rim and cave stay clean.
          if (c.x < 1 || c.y < 1 || c.x > BOARD_SIZE || c.y > BOARD_SIZE) continue;
          const k = `${family},${x},${z}`;
          level.set(k, Math.max(level.get(k) ?? 0, fieldLevel(a.name)));
        }
    }
  // One effect per cell, never stacked: the highest level wins, then burn over frost over shred.
  const ORDER: GroundFamily[] = ['burn', 'frost', 'shred'];
  const cells = new Map<string, { family: GroundFamily; x: number; z: number; level: number }>();
  for (const [k, lvl] of level) {
    const [family, x, z] = k.split(',') as [GroundFamily, string, string];
    const at = `${x},${z}`;
    const held = cells.get(at);
    if (
      !held ||
      lvl > held.level ||
      (lvl === held.level && ORDER.indexOf(family) < ORDER.indexOf(held.family))
    )
      cells.set(at, { family, x: Number(x), z: Number(z), level: lvl });
  }
  return [...cells.values()];
}

/** Ground rings for a tower's auras and fields, one per distinct family and radius. */
export function auraRings(abilities: readonly TowerAbility[]) {
  const rings: { family: AuraFamily; radius: number }[] = [];
  const add = (family: AuraFamily, radius: number) => {
    if (!rings.some((r) => r.family === family && Math.abs(r.radius - radius) < 1e-6))
      rings.push({ family, radius });
  };
  for (const a of abilities) {
    if (a.kind === 'aura') add('support', a.radius);
    // Enemy fields are drawn on the ground instead (fieldCells).
    if (a.kind === 'field' && a.ally) add('support', a.radius);
  }
  return rings;
}

export function splashRadius(abilities: readonly TowerAbility[]) {
  return abilities.reduce((r, a) => (a.kind === 'splash' ? Math.max(r, a.radius) : r), 0);
}

type Effect = {
  shot: ShotStyle | null;
  /** GemTD attack style, for combined and special towers. */
  style?: AttackStyle;
  /** Basic gem family code ('d'|'b'|'y'|'r'|'g'|'q'|'p'|'e') for silhouette/glint identity. */
  gemFamily?: string;
  /** Quality scale factor (Q1..Q6) for basic gems (1 for combined/special). */
  qScale: number;
  /** The bright inner colour of a styled attack. */
  core?: THREE.Color;
  impact: ImpactStyle;
  burst: ParticlePreset | null;
  burstDone: boolean;
  start: THREE.Vector3;
  end: THREE.Vector3;
  color: THREE.Color;
  age: number;
  travel: number;
  size: number;
  seed: number;
};
export type Tower = {
  id: number;
  x: number;
  z: number;
  color: string;
  abilities: readonly TowerAbility[];
  /** Tower id, for its GemTD attack style. */
  name?: string;
};

/** Merge mixed indexed/non-indexed parts into one flat-shaded non-indexed crystal geometry. */
function mergeFaceted(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const norm = parts.map((geo) => {
    const g = geo.index ? geo.toNonIndexed() : geo;
    g.deleteAttribute('uv');
    g.computeVertexNormals();
    return g;
  });
  return mergeGeometries(norm);
}

const shotGeometry: Record<Exclude<ShotStyle, 'bolt'>, () => THREE.BufferGeometry> = {
  // Cut 4-sided bipyramid crystal spearhead pointing along +Z.
  shard: () =>
    mergeFaceted([
      new THREE.ConeGeometry(0.14, 0.42, 4).rotateX(Math.PI / 2).translate(0, 0, 0.14),
      new THREE.ConeGeometry(0.14, 0.22, 4).rotateX(-Math.PI / 2).translate(0, 0, -0.18),
    ]),
  // 6-faceted icicle lance with swept crystal tail fins.
  frost: () =>
    mergeFaceted([
      new THREE.ConeGeometry(0.1, 0.56, 6).rotateX(Math.PI / 2).translate(0, 0, 0.08),
      new THREE.ConeGeometry(0.16, 0.24, 4).rotateX(-Math.PI / 2).translate(0, 0, -0.18),
    ]),
  // Clustered 3-crystal toxic geode (no smooth spheres).
  venom: () =>
    mergeFaceted([
      new THREE.OctahedronGeometry(0.16, 0).scale(0.9, 1.2, 0.9),
      new THREE.ConeGeometry(0.08, 0.26, 4).rotateZ(0.65).translate(0.1, 0.06, 0.04),
      new THREE.ConeGeometry(0.07, 0.22, 4)
        .rotateZ(-0.7)
        .rotateX(0.4)
        .translate(-0.09, -0.04, -0.05),
    ]),
  // Jagged faceted magma boulder with protruding crystal spikes.
  heavy: () =>
    mergeFaceted([
      new THREE.IcosahedronGeometry(0.22, 0),
      new THREE.ConeGeometry(0.09, 0.28, 4).rotateZ(0.6).translate(0.14, 0.12, 0),
      new THREE.ConeGeometry(0.08, 0.24, 4).rotateX(-0.7).translate(-0.1, 0.08, -0.12),
      new THREE.ConeGeometry(0.08, 0.22, 4).rotateZ(-0.9).translate(-0.08, -0.12, 0.1),
    ]),
  // Chiseled crystal bolt with pointed tip and angular tail fletching.
  arrow: () =>
    mergeFaceted([
      new THREE.ConeGeometry(0.065, 0.48, 4).rotateX(Math.PI / 2).translate(0, 0, 0.14),
      new THREE.ConeGeometry(0.13, 0.2, 4).rotateX(-Math.PI / 2).translate(0, 0, -0.18),
    ]),
  // Spinning 4-blade crystal chakram / faceted saw-star.
  shred: () =>
    mergeFaceted([
      new THREE.OctahedronGeometry(0.14, 0).scale(1, 0.35, 1),
      ...[0, 1, 2, 3].map((i) =>
        new THREE.ConeGeometry(0.07, 0.28, 4)
          .rotateZ(-Math.PI / 2)
          .translate(0.2, 0, 0)
          .rotateY((i * Math.PI) / 2),
      ),
    ]),
};
/**
 * A directional faceted cleave crescent lying flat in XZ, sweeping along +Z (away from the
 * attacker) so impacts read as a kinetic cleave wave rather than a symmetrical circle/hex bloom.
 */
function cleaveArcGeometry(
  innerR: number,
  outerR: number,
  halfAngle: number,
  segments: number,
  spikes = 0,
): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const positions: number[] = [];
  for (let i = 0; i < segments; i++) {
    const u0 = -1 + (2 * i) / segments;
    const u1 = -1 + (2 * (i + 1)) / segments;
    const a0 = u0 * halfAngle;
    const a1 = u1 * halfAngle;
    // Taper thickness smoothly to razor tips at both ends of the crescent.
    const t0 = Math.max(0.02, Math.cos((u0 * Math.PI) / 2));
    const t1 = Math.max(0.02, Math.cos((u1 * Math.PI) / 2));
    const rOut0 = outerR * (0.86 + 0.14 * t0);
    const rOut1 = outerR * (0.86 + 0.14 * t1);
    const rIn0 = rOut0 - (outerR - innerR) * t0;
    const rIn1 = rOut1 - (outerR - innerR) * t1;

    const ix0 = Math.sin(a0) * rIn0;
    const iz0 = Math.cos(a0) * rIn0;
    const ox0 = Math.sin(a0) * rOut0;
    const oz0 = Math.cos(a0) * rOut0;
    const ox1 = Math.sin(a1) * rOut1;
    const oz1 = Math.cos(a1) * rOut1;
    const ix1 = Math.sin(a1) * rIn1;
    const iz1 = Math.cos(a1) * rIn1;

    // Raised bevel ridge along the leading edge for 3D faceted feel.
    positions.push(
      ix0,
      0,
      iz0,
      ox0,
      0.04,
      oz0,
      ox1,
      0.04,
      oz1,
      ix0,
      0,
      iz0,
      ox1,
      0.04,
      oz1,
      ix1,
      0,
      iz1,
    );
  }
  const blade = new THREE.BufferGeometry();
  blade.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  blade.computeVertexNormals();
  parts.push(blade);

  for (let k = 0; k < spikes; k++) {
    const u = spikes === 1 ? 0 : -0.62 + (1.24 * k) / (spikes - 1);
    const a = u * halfAngle;
    const spikeLen = 0.28 * (1 - Math.abs(u) * 0.35);
    const cone = new THREE.ConeGeometry(0.09, spikeLen, 3)
      .rotateX(Math.PI / 2)
      .translate(0, 0.03, outerR + spikeLen * 0.45)
      .rotateY(a);
    parts.push(cone);
  }
  return mergeFaceted(parts);
}

const impactGeometry: Record<Exclude<ImpactStyle, 'none'>, () => THREE.BufferGeometry> = {
  // Subtle crisp 4-point faceted crystal flash at a single-target impact point (not a cleave sweep).
  ring: () =>
    mergeFaceted(
      [0, 1, 2, 3].map((i) =>
        new THREE.ConeGeometry(0.08, 0.34, 4)
          .rotateZ(-Math.PI / 2)
          .translate(0.18, 0, 0)
          .rotateY((i * Math.PI) / 2 + Math.PI / 4),
      ),
    ),
  // Six-spoke crystal snowflake lying flat with faceted center prism.
  flake: () =>
    mergeFaceted([
      ...[0, 1, 2].map((i) => new THREE.BoxGeometry(1.1, 0.05, 0.11).rotateY((i * Math.PI) / 3)),
      new THREE.OctahedronGeometry(0.22, 0).scale(1, 0.35, 1),
    ]),
  // Expanding cluster of 4 angled faceted venom crystal spores.
  puff: () =>
    mergeFaceted(
      [0, 1, 2, 3].map((i) =>
        new THREE.OctahedronGeometry(0.2, 0)
          .scale(0.8, 1.35, 0.8)
          .rotateZ(0.45)
          .translate(0.28, 0.08 * (i % 2), 0)
          .rotateY((i * Math.PI) / 2 + 0.35),
      ),
    ),
  // Wide directional cleave shockwave arc for splash attacks (sweeps forward past the target).
  wave: () =>
    mergeFaceted([
      cleaveArcGeometry(0.76, 1.0, Math.PI * 0.48, 8, 5),
      cleaveArcGeometry(0.54, 0.64, Math.PI * 0.36, 6, 0),
    ]),
  // Six sharp crystal splinters bursting outward from the hit.
  shards: () =>
    mergeFaceted(
      [0, 1, 2, 3, 4, 5].map((i) =>
        new THREE.ConeGeometry(0.11, 0.62, 4)
          .rotateZ(-Math.PI / 2)
          .translate(0.46, 0, 0)
          .rotateY((i * Math.PI) / 3 + Math.PI / 6),
      ),
    ),
};

function instanced(geometry: THREE.BufferGeometry, material: THREE.Material, name: string) {
  const mesh = new THREE.InstancedMesh(geometry, material, MAX_EFFECTS);
  mesh.name = name;
  mesh.count = 0;
  mesh.visible = false;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  mesh.frustumCulled = false; // instances move independently of the mesh origin
  return mesh;
}

const fieldMoteVertexShader = /* glsl */ `
attribute vec3 aColor;
attribute vec4 aMotion; // x: phase, y: height, z: period, w: sway
uniform float uTime;
uniform float uPixelRatio;
varying vec3 vColor;
varying float vAlpha;

void main() {
  float cycle = fract(uTime / (aMotion.z * 3.0) + aMotion.x);
  float t = cycle * 3.0;
  if (t > 1.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    vAlpha = 0.0;
    vColor = vec3(0.0);
    return;
  }
  float sway = sin((t + aMotion.x) * 6.2831853) * aMotion.w;
  vec3 pos = vec3(position.x + sway, position.y + t * aMotion.y, position.z);
  vColor = aColor;
  vAlpha = 0.35 * sin(t * 3.14159265);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
  gl_PointSize = max(2.2, 3.4 * uPixelRatio);
}`;

const fieldMoteFragmentShader = /* glsl */ `
varying vec3 vColor;
varying float vAlpha;

void main() {
  vec2 uv = abs(gl_PointCoord * 2.0 - 1.0);
  float d = 1.0 - (uv.x + uv.y);
  if (d <= 0.0 || vAlpha <= 0.005) discard;
  vec3 col = mix(vColor, vec3(1.0), d * 0.45);
  gl_FragColor = vec4(col, vAlpha * 1.45 * d);
  #include <colorspace_fragment>
}`;

const MAX_FIELD_CRYSTALS = 1024;

/** 3D faceted crystal formations that sprout on nearby walls, towers and terrain in a field. */
function fieldCrystalGeometry(family: GroundFamily): THREE.BufferGeometry {
  if (family === 'frost') {
    // Three angled hexagonal icicle spires jutting out like glacial rime.
    return mergeFaceted([
      new THREE.ConeGeometry(0.06, 0.34, 6).translate(0, 0.17, 0),
      new THREE.ConeGeometry(0.045, 0.24, 6).rotateZ(0.45).translate(0.07, 0.11, 0.03),
      new THREE.ConeGeometry(0.04, 0.2, 6)
        .rotateZ(-0.5)
        .rotateX(0.35)
        .translate(-0.06, 0.09, -0.04),
    ]);
  }
  if (family === 'burn') {
    // Jagged volcanic magma/ember spikes erupting from scorched fissures.
    return mergeFaceted([
      new THREE.ConeGeometry(0.075, 0.26, 4).rotateZ(0.18).translate(0, 0.13, 0),
      new THREE.ConeGeometry(0.055, 0.18, 4).rotateZ(-0.48).translate(-0.07, 0.08, 0.04),
      new THREE.OctahedronGeometry(0.065, 0).translate(0.06, 0.05, -0.04),
    ]);
  }
  // Shred: fractured angular acid-crystal wedges.
  return mergeFaceted([
    new THREE.ConeGeometry(0.06, 0.26, 3).rotateZ(0.35).translate(0.02, 0.12, 0),
    new THREE.ConeGeometry(0.05, 0.2, 3).rotateZ(-0.55).rotateY(1.1).translate(-0.06, 0.09, 0.02),
  ]);
}

/** Octagonal bevelled crystal resonance collar + 4 cardinal prism pips for buffed allied towers. */
function buffedHaloGeometry(): THREE.BufferGeometry {
  return mergeFaceted([
    new THREE.RingGeometry(0.52, 0.62, 8).rotateX(-Math.PI / 2),
    ...[0, 1, 2, 3].map((i) =>
      new THREE.OctahedronGeometry(0.075, 0)
        .scale(0.8, 1.5, 0.8)
        .translate(0.58, 0.09, 0)
        .rotateY((i * Math.PI) / 2 + Math.PI / 4),
    ),
  ]);
}

const colorCache = new Map<string, THREE.Color>();
function cachedColor(hex: string) {
  let c = colorCache.get(hex);
  if (!c) {
    c = new THREE.Color(hex);
    colorCache.set(hex, c);
  }
  return c;
}

function burstForShot(style: ShotStyle): ParticlePreset {
  switch (style) {
    case 'frost':
      return 'frost';
    case 'venom':
      return 'venom';
    case 'heavy':
      return 'ember';
    case 'shred':
      return 'splinter';
    case 'bolt':
      return 'spark';
    default:
      return 'splinter';
  }
}

function burstForAttack(kind: AttackStyle, abilities: readonly TowerAbility[]): ParticlePreset {
  if (abilities.some((a) => a.kind === 'trait' && a.name === 'tower_chain_frost')) return 'frost';
  if (abilities.some((a) => a.kind === 'field' && !a.ally && groundFamily(a) === 'frost'))
    return 'frost';
  if (abilities.some((a) => a.kind === 'slow')) return 'frost';
  if (abilities.some((a) => a.kind === 'poison')) return 'venom';
  if (abilities.some((a) => a.kind === 'field' && !a.ally && groundFamily(a) === 'burn'))
    return 'ember';
  if (
    abilities.some(
      (a) =>
        a.kind === 'armor' ||
        (a.kind === 'field' && !a.ally && groundFamily(a) === 'shred') ||
        (a.kind === 'hit-effect' && (a.properties.MODIFIER_PROPERTY_PHYSICAL_ARMOR_BONUS ?? 0) < 0),
    )
  )
    return 'splinter';
  switch (kind) {
    case 'glob':
      return 'venom';
    case 'orb':
      return 'ember';
    case 'shard':
      return 'splinter';
    default:
      return 'spark';
  }
}

function impactForAttack(kind: AttackStyle, abilities: readonly TowerAbility[]): ImpactStyle {
  if (!PROJECTILE.has(kind)) return 'none';
  if (
    abilities.some((a) => a.kind === 'slow') ||
    abilities.some((a) => a.kind === 'field' && !a.ally && groundFamily(a) === 'frost')
  )
    return 'flake';
  if (abilities.some((a) => a.kind === 'poison')) return 'puff';
  if (
    abilities.some(
      (a) =>
        a.kind === 'armor' ||
        (a.kind === 'field' && !a.ally && groundFamily(a) === 'shred') ||
        (a.kind === 'hit-effect' && (a.properties.MODIFIER_PROPERTY_PHYSICAL_ARMOR_BONUS ?? 0) < 0),
    )
  )
    return 'shards';
  return 'ring';
}

function isChainLightning(abilities: readonly TowerAbility[]) {
  return abilities.some((a) => a.kind === 'script' && LIGHTNING.has(a.fn));
}

function isChainFrost(abilities: readonly TowerAbility[]) {
  return abilities.some((a) => a.kind === 'trait' && a.name === 'tower_chain_frost');
}

function basicGemMeta(name?: string) {
  if (!name || !isBasicGem(name)) return null;
  const quality = qualityOf(name);
  return {
    family: name[6].toLowerCase(),
    quality,
    qScale: 0.78 + (quality - 1) * 0.11,
  };
}

export function createEffects(scene: THREE.Scene) {
  const effects: Effect[] = [];
  // Fixed instance buffers per style keep dense volleys bounded without per-frame allocations.
  // The default shard and ring keep their original names (tests and tools look them up).
  const shots = Object.fromEntries(
    Object.entries(shotGeometry).map(([style, make]) => [
      style,
      instanced(
        make(),
        new THREE.MeshStandardMaterial({
          flatShading: true,
          roughness: 0.24,
          metalness: 0.14,
        }),
        style === 'shard' ? 'combat-projectiles' : `combat-projectiles-${style}`,
      ),
    ]),
  ) as Record<Exclude<ShotStyle, 'bolt'>, THREE.InstancedMesh>;
  const impacts = Object.fromEntries(
    Object.entries(impactGeometry).map(([style, make]) => [
      style,
      instanced(
        make(),
        new THREE.MeshBasicMaterial({
          side: THREE.DoubleSide,
          transparent: true,
          opacity: style === 'wave' ? 0.18 : style === 'ring' ? 0.32 : 0.55,
          depthWrite: false,
        }),
        style === 'ring' ? 'combat-impacts' : `combat-impacts-${style}`,
      ),
    ]),
  ) as Record<Exclude<ImpactStyle, 'none'>, THREE.InstancedMesh>;
  impacts.wave.renderOrder = 2;
  const allInstanced = [...Object.values(shots), ...Object.values(impacts)];
  const meshIndex = new Map<THREE.InstancedMesh, number>(allInstanced.map((m, i) => [m, i]));
  const meshCounts = new Int32Array(allInstanced.length);
  const prevMeshCounts = new Int32Array(allInstanced.length);
  for (const mesh of allInstanced) scene.add(mesh);

  // Beams, bolts, trails and flares: glow ribbons in one indexed buffer.
  const strokes = createStrokes(scene);
  // GPU-animated impact, muzzle and DoT sparks in one draw call.
  const particles = createParticlePool(scene);
  let maxEffects = MAX_EFFECTS;
  let fingerSegments = 18;
  let lagunaSegments = 10;

  // Aura rings: an octagonal crystal rim, subtle fill and travelling pulse per ring, plus a
  // breathing resonance halo around every allied tower standing inside a support aura.
  const auraGroup = new THREE.Group();
  auraGroup.name = 'tower-auras';
  scene.add(auraGroup);
  const ringGeometry = new THREE.RingGeometry(0.982, 1, 8).rotateX(-Math.PI / 2);
  const discGeometry = new THREE.CircleGeometry(1, 8).rotateX(-Math.PI / 2);
  const pulseGeometry = new THREE.RingGeometry(0.986, 1, 8).rotateX(-Math.PI / 2);
  const buffedHalo = new THREE.InstancedMesh(
    buffedHaloGeometry(),
    new THREE.MeshBasicMaterial({
      color: AURA_COLOR.support,
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
    MAX_AURAS,
  );
  buffedHalo.name = 'aura-buffed-towers';
  buffedHalo.count = 0;
  buffedHalo.visible = false;
  buffedHalo.renderOrder = 3;
  buffedHalo.frustumCulled = false;
  auraGroup.add(buffedHalo);
  let buffedAllies: { x: number; z: number; phase: number }[] = [];
  const auraLayer = (geometry: THREE.BufferGeometry, family: AuraFamily, layer: number) => {
    const mesh = new THREE.InstancedMesh(
      geometry,
      new THREE.MeshBasicMaterial({
        color: AURA_COLOR[family],
        transparent: true,
        opacity: AURA_OPACITY[family][layer],
        depthWrite: false,
      }),
      MAX_AURAS,
    );
    mesh.count = 0;
    mesh.visible = false;
    mesh.renderOrder = 1;
    mesh.frustumCulled = false;
    auraGroup.add(mesh);
    return mesh;
  };
  const FAMILIES: AuraFamily[] = ['support', 'burn', 'frost', 'shred'];
  const layers = Object.fromEntries(
    FAMILIES.map((f) => [
      f,
      {
        ring: auraLayer(ringGeometry, f, 0),
        disc: auraLayer(discGeometry, f, 1),
        pulse: auraLayer(pulseGeometry, f, 2),
      },
    ]),
  ) as unknown as Record<
    AuraFamily,
    { ring: THREE.InstancedMesh; disc: THREE.InstancedMesh; pulse: THREE.InstancedMesh }
  >;
  // Enemy fields (burn, frost, shred) are drawn on the ground they reach instead of as rings:
  // a tinted quad per cell, a translucent glaze over the walls and tower bases standing in it,
  // and motes rising from each cell (embers, snow, corrosion). Stronger tint for a higher level;
  // overlapping fields of one family keep the strongest.
  // Field ground effects are part of the board, not the aura overlay: the auras toggle leaves them.
  const fieldGroup = new THREE.Group();
  fieldGroup.name = 'field-ground';
  scene.add(fieldGroup);
  const tileGeometry = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
  const edgeShape = new THREE.Shape();
  edgeShape.moveTo(-0.5, -0.25);
  for (const [x, y] of [
    [-0.25, -0.5],
    [0.25, -0.5],
    [0.5, -0.25],
    [0.5, 0.25],
    [0.25, 0.5],
    [-0.25, 0.5],
    [-0.5, 0.25],
  ])
    edgeShape.lineTo(x, y);
  edgeShape.closePath();
  const edgeGeometry = new THREE.ShapeGeometry(edgeShape);
  const uv = edgeGeometry.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) + 0.5, uv.getY(i) + 0.5);
  edgeGeometry.rotateX(-Math.PI / 2);
  // The glaze is a low band on the sides of walls and tower bases standing in a field, strongest
  // at the ground and fading out a short way up: no top face, nothing on the tower itself.
  // Square along connected walls (no gaps at the joins), octagonal round a lone turret.
  const glazeGeometry = sideBand(1.02, GLAZE_HEIGHT, 4);
  const turretGlazeGeometry = sideBand(1.02, GLAZE_HEIGHT, 8);
  const fieldMesh = (
    geometry: THREE.BufferGeometry,
    map: THREE.Texture | null,
    name: string,
    opacity: number,
  ) => {
    const mesh = new THREE.InstancedMesh(
      geometry,
      new THREE.MeshBasicMaterial({
        map,
        transparent: true,
        opacity,
        depthWrite: false,
        vertexColors: !!geometry.attributes.color,
        side: THREE.DoubleSide,
      }),
      MAX_FIELD_TILES,
    );
    mesh.name = name;
    mesh.count = 0;
    mesh.visible = false;
    mesh.renderOrder = 1;
    mesh.frustumCulled = false;
    fieldGroup.add(mesh);
    return mesh;
  };
  const GROUND: GroundFamily[] = ['burn', 'frost', 'shred'];
  const fieldCrystalMesh = (family: GroundFamily) => {
    const mesh = new THREE.InstancedMesh(
      fieldCrystalGeometry(family),
      new THREE.MeshStandardMaterial({
        flatShading: true,
        roughness: family === 'frost' ? 0.18 : 0.38,
        metalness: family === 'frost' ? 0.15 : 0.1,
        emissive: family === 'burn' ? '#ff5510' : family === 'shred' ? '#187a6b' : '#2a5f88',
        emissiveIntensity: family === 'burn' ? 0.5 : 0.25,
      }),
      MAX_FIELD_CRYSTALS,
    );
    mesh.name = `field-crystals-${family}`;
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    fieldGroup.add(mesh);
    return mesh;
  };
  const fieldLayers = Object.fromEntries(
    GROUND.map((f) => {
      const map = new THREE.DataTexture(fieldTexturePixels(f), 16, 16);
      map.magFilter = map.minFilter = THREE.NearestFilter;
      map.wrapS = map.wrapT = THREE.RepeatWrapping;
      map.colorSpace = THREE.SRGBColorSpace;
      map.needsUpdate = true;
      return [
        f,
        {
          tiles: fieldMesh(tileGeometry, map, `field-tiles-${f}`, f === 'burn' ? 0.85 : 0.48),
          edge: fieldMesh(edgeGeometry, map, `field-edge-${f}`, f === 'burn' ? 0.85 : 0.48),
          // Taller translucent glaze climbing nearby walls and tower bases.
          glaze: fieldMesh(glazeGeometry, null, `field-glaze-${f}`, 0.34),
          turret: fieldMesh(turretGlazeGeometry, null, `field-turret-${f}`, 0.34),
          crystals: fieldCrystalMesh(f),
        },
      ];
    }),
  ) as unknown as Record<
    GroundFamily,
    {
      tiles: THREE.InstancedMesh;
      edge: THREE.InstancedMesh;
      glaze: THREE.InstancedMesh;
      turret: THREE.InstancedMesh;
      crystals: THREE.InstancedMesh;
    }
  >;
  /** Overlapping families stack a hair apart instead of z-fighting. */
  const FIELD_LIFT: Record<GroundFamily, number> = { burn: 0.014, frost: 0.017, shred: 0.02 };
  const turn = new THREE.Quaternion();
  const motePositions = new Float32Array(MAX_FIELD_MOTES * 3);
  const moteColors = new Float32Array(MAX_FIELD_MOTES * 3);
  const moteMotion = new Float32Array(MAX_FIELD_MOTES * 4);
  const moteGeometry = new THREE.BufferGeometry();
  moteGeometry.setAttribute('position', new THREE.BufferAttribute(motePositions, 3));
  moteGeometry.setAttribute('aColor', new THREE.BufferAttribute(moteColors, 3));
  moteGeometry.setAttribute('aMotion', new THREE.BufferAttribute(moteMotion, 4));
  moteGeometry.setDrawRange(0, 0);
  const moteUniforms = {
    uTime: { value: 0 },
    uPixelRatio: {
      value: typeof devicePixelRatio === 'number' ? Math.min(devicePixelRatio, 2) : 1,
    },
  };
  const fieldMotes = new THREE.Points(
    moteGeometry,
    new THREE.ShaderMaterial({
      vertexShader: fieldMoteVertexShader,
      fragmentShader: fieldMoteFragmentShader,
      uniforms: moteUniforms,
      transparent: true,
      depthWrite: false,
    }),
  );
  fieldMotes.name = 'field-motes';
  fieldMotes.frustumCulled = false;
  fieldMotes.renderOrder = 2;
  fieldMotes.visible = false;
  fieldGroup.add(fieldMotes);
  let moteCount = 0;
  let fieldPulses: {
    id: string;
    x: number;
    z: number;
    radius: number;
    family: GroundFamily;
    born: number;
  }[] = [];
  // Additive octagonal pulse wave sweeping outward across enemy fields.
  const fieldPulse = new THREE.InstancedMesh(
    new THREE.RingGeometry(0.95, 1, 8).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({
      transparent: true,
      opacity: 0.22,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    }),
    MAX_AURAS,
  );
  fieldPulse.name = 'field-pulse';
  fieldPulse.count = 0;
  fieldPulse.visible = false;
  fieldPulse.renderOrder = 2;
  fieldPulse.frustumCulled = false;
  fieldGroup.add(fieldPulse);
  let prevFieldPulses = 0;
  const pulseColor = new THREE.Color();
  let auras: {
    x: number;
    z: number;
    family: AuraFamily;
    radius: number;
    phase: number;
    slot: number;
  }[] = [];
  let auraKey = '';
  const auraPose = new THREE.Matrix4();
  const auraAt = new THREE.Vector3();
  const auraScale = new THREE.Vector3();
  const flat = new THREE.Quaternion();
  let clock = 0;

  const pose = new THREE.Object3D();
  const look = new THREE.Vector3();
  const pairPts: THREE.Vector3[] = [new THREE.Vector3(), new THREE.Vector3()];
  const trailPts: THREE.Vector3[] = Array.from({ length: 5 }, () => new THREE.Vector3());
  const jaggedPts: THREE.Vector3[] = Array.from({ length: 12 }, () => new THREE.Vector3());
  const forkPts: THREE.Vector3[] = Array.from({ length: 6 }, () => new THREE.Vector3());
  const fingerPts: THREE.Vector3[] = Array.from({ length: 20 }, () => new THREE.Vector3());
  let seed = 0;
  /** When each tower last drew an attack (effect clock). */
  const lastDrawn = new Map<number, number>();
  /** When each tower last spawned a cleave wave (at most one per volley, only when cleaving). */
  const lastWave = new Map<number, number>();
  /** Last creep hit position per tower, for target-to-target chain lightning and chain frost bounces. */
  const lastTarget = new Map<number, { pos: THREE.Vector3; at: number }>();
  let overwriteIdx = 0;

  function push(e: Omit<Effect, 'age' | 'seed' | 'burstDone'>) {
    const entry: Effect = {
      ...e,
      start: e.start.clone(),
      end: e.end.clone(),
      age: 0,
      seed: seed++,
      burstDone: false,
    };
    if (effects.length >= maxEffects) {
      effects[overwriteIdx % maxEffects] = entry;
      overwriteIdx = (overwriteIdx + 1) % maxEffects;
    } else {
      effects.push(entry);
    }
  }

  return {
    /** One damage event: `start` is the tower head, `end` the creep's hit point. */
    hit(via: HitVia, tower: Tower, start: THREE.Vector3, end: THREE.Vector3, lethal: boolean) {
      const baseColor = cachedColor(tower.color);
      const style = shotStyle(tower.abilities);
      const basic = basicGemMeta(tower.name);
      const qScale = basic?.qScale ?? 1;
      if (via === 'attack' || via === 'split') {
        const prevTarget = lastTarget.get(tower.id);
        if (prevTarget) {
          prevTarget.pos.copy(end);
          prevTarget.at = clock;
        } else {
          lastTarget.set(tower.id, { pos: end.clone(), at: clock });
        }
        // A volley in the same tick counts as one attack.
        const last = lastDrawn.get(tower.id);
        const drawn = last === undefined || last === clock || clock - last >= FX_GAP;
        const attack = tower.name ? attackOf(tower.name) : null;
        if (drawn) lastDrawn.set(tower.id, clock);
        if (drawn && attack) {
          const [kind, hex] = attack;
          const tint = cachedColor(hex);
          const projectile = PROJECTILE.has(kind);
          const preset = burstForAttack(kind, tower.abilities);
          const impact = impactForAttack(kind, tower.abilities);
          particles.burst(start, tint, 'muzzle', 3, 0.85);
          if (!projectile) {
            particles.burst(
              end,
              tint,
              preset,
              kind === 'laguna' || kind === 'finger' ? 14 : 7,
              lethal ? 1.35 : 1,
            );
          }
          push({
            shot: null,
            style: kind,
            qScale: 1,
            core: tint.clone().lerp(WHITE, 0.55),
            impact,
            burst: projectile ? preset : null,
            start,
            end,
            color: tint,
            travel: FX_LIFE[kind] * (projectile ? 0.7 : 1),
            size: lethal ? 1.6 : 1,
          });
          if (kind === 'laguna' || kind === 'finger')
            push({
              shot: null,
              qScale: 1,
              impact: 'ring',
              burst: null,
              start,
              end,
              color: tint,
              travel: 0,
              size: 1.5,
            });
        } else if (drawn) {
          const color = baseColor.clone();
          if (style === 'frost') color.lerp(FROST_TINT, 0.35);
          if (style === 'bolt') color.lerp(BOLT_TINT, 0.7);
          const preset = basic?.family === 'd' ? 'spark' : burstForShot(style);
          if (basic && basic.quality >= 3) {
            particles.burst(start, color, 'muzzle', basic.quality >= 5 ? 4 : 2, qScale * 0.75);
          }
          if (style === 'bolt') particles.burst(end, color, 'spark', 8, lethal ? 1.3 : 1);
          push({
            shot: style,
            gemFamily: basic?.family,
            qScale,
            impact: IMPACT_OF[style],
            burst: style === 'bolt' ? null : preset,
            start,
            end,
            color,
            core: color.clone().lerp(WHITE, 0.6),
            travel: style === 'bolt' ? 0.12 : TRAVEL[style],
            size: (lethal ? 1.6 : 1) * (basic ? 0.85 + basic.quality * 0.06 : 1),
          });
        }
      } else if (via === 'splash') {
        // Render the cleave wave only when splash actually hits another creep (at most one per volley).
        const splash = splashRadius(tower.abilities);
        const prevWave = lastWave.get(tower.id);
        if (splash && (prevWave === undefined || clock - prevWave >= FX_GAP)) {
          lastWave.set(tower.id, clock);
          const primary = lastTarget.get(tower.id)?.pos ?? end;
          push({
            shot: null,
            qScale: 1,
            impact: 'wave',
            burst: null,
            start,
            end: new THREE.Vector3(primary.x, 0.04, primary.z),
            color: baseColor,
            travel: TRAVEL.heavy,
            size: splash,
          });
        }
      } else if (via === 'dot') {
        particles.burst(end, baseColor, 'venom', 4, 0.7);
        push({
          shot: null,
          qScale: 1,
          impact: 'puff',
          burst: null,
          start: end,
          end,
          color: baseColor,
          travel: 0,
          size: 0.45,
        });
      } else if (via === 'effect') {
        const prev = lastTarget.get(tower.id);
        const canBounce =
          !!prev && clock - prev.at <= 0.65 && prev.pos.distanceToSquared(end) > 0.04;
        const attack = tower.name ? attackOf(tower.name) : null;
        const tint = attack ? cachedColor(attack[1]) : baseColor;
        if (canBounce && isChainLightning(tower.abilities)) {
          particles.burst(end, tint, 'spark', 6, 0.9);
          push({
            shot: null,
            style: 'zap',
            qScale: 1,
            core: tint.clone().lerp(WHITE, 0.65),
            impact: 'none',
            burst: null,
            start: prev.pos,
            end,
            color: tint,
            travel: 0.16,
            size: lethal ? 1.3 : 0.9,
          });
          prev.pos.copy(end);
          prev.at = clock;
        } else if (canBounce && isChainFrost(tower.abilities)) {
          push({
            shot: null,
            style: 'orb',
            qScale: 0.9,
            core: WHITE,
            impact: 'flake',
            burst: 'frost',
            start: prev.pos,
            end,
            color: tint,
            travel: 0.18,
            size: lethal ? 1.4 : 1,
          });
          prev.pos.copy(end);
          prev.at = clock;
        } else {
          particles.burst(end, tint, 'spark', 5, 0.8);
          push({
            shot: null,
            qScale: 1,
            impact: 'ring',
            burst: null,
            start: end,
            end,
            color: tint,
            travel: 0,
            size: 0.6,
          });
        }
      }
      // Splash victims are covered by the shockwave.
    },

    /** Rebuild aura rings when the set of towers changes. */
    setTowers(towers: Tower[], blocked: readonly { x: number; z: number }[] = []) {
      const key =
        towers.map((t) => `${t.id}:${t.x}:${t.z}:${t.color}:${t.name}`).join() +
        `|${blocked.map((c) => `${c.x}:${c.z}`).join()}`;
      if (key === auraKey) return;
      auraKey = key;
      auras = [];
      const used: Record<AuraFamily, number> = { support: 0, burn: 0, frost: 0, shred: 0 };
      for (const t of towers)
        for (const { family, radius } of auraRings(t.abilities)) {
          const slot = used[family]++;
          if (slot >= MAX_AURAS) continue;
          auras.push({ x: t.x, z: t.z, family, radius, phase: (t.id * 0.37) % 1, slot });
          const { ring, disc } = layers[family];
          ring.setMatrixAt(
            slot,
            auraPose.compose(auraAt.set(t.x, 0.016, t.z), flat, auraScale.setScalar(radius)),
          );
          disc.setMatrixAt(
            slot,
            auraPose.compose(auraAt.set(t.x, 0.012, t.z), flat, auraScale.setScalar(radius)),
          );
        }
      // Identify allied towers standing within any support aura's radius for a resonance halo.
      buffedAllies = [];
      const supportAuras = auras.filter((a) => a.family === 'support');
      if (supportAuras.length) {
        for (const t of towers) {
          if (buffedAllies.length >= MAX_AURAS) break;
          const covered = supportAuras.some((a) => {
            const dx = t.x - a.x;
            const dz = t.z - a.z;
            const d2 = dx * dx + dz * dz;
            return d2 > 0.01 && d2 <= a.radius * a.radius;
          });
          if (covered) buffedAllies.push({ x: t.x, z: t.z, phase: (t.id * 0.43) % 1 });
        }
      }
      buffedHalo.count = buffedAllies.length;
      buffedHalo.visible = buffedAllies.length > 0;
      for (let i = 0; i < buffedAllies.length; i++) {
        const b = buffedAllies[i];
        buffedHalo.setMatrixAt(
          i,
          auraPose.compose(auraAt.set(b.x, 0.24, b.z), flat, auraScale.setScalar(1)),
        );
      }
      if (buffedAllies.length > 0) buffedHalo.instanceMatrix.needsUpdate = true;
      // One pulse ring per field tower; a new or merged tower (new id or name) pulses at once.
      const born = new Map(fieldPulses.map((p) => [p.id, p.born]));
      fieldPulses = [];
      for (const t of towers)
        for (const a of t.abilities) {
          const family = groundFamily(a);
          if (!family || a.kind !== 'field' || fieldPulses.length >= MAX_AURAS) continue;
          const id = `${t.id}:${t.name ?? t.color}:${a.name}`;
          fieldPulses.push({
            id,
            x: t.x,
            z: t.z,
            radius: a.radius,
            family,
            born: born.get(id) ?? clock,
          });
        }
      const tiles = fieldCells(towers).slice(0, MAX_FIELD_TILES);
      const subTiles = fieldCells(towers, 0.5).slice(0, MAX_FIELD_TILES);
      const fieldAt = new Set(subTiles.map((tile) => `${tile.family},${tile.x},${tile.z}`));
      const solid = new Set(blocked.map((c) => `${c.x},${c.z}`));
      const placed = {
        burn: { tiles: 0, edge: 0, glaze: 0, turret: 0, crystals: 0 },
        frost: { tiles: 0, edge: 0, glaze: 0, turret: 0, crystals: 0 },
        shred: { tiles: 0, edge: 0, glaze: 0, turret: 0, crystals: 0 },
      };
      moteCount = 0;
      let rnd = 1;
      const random = () => ((rnd = (rnd * 16807) % 2147483647) - 1) / 2147483646;
      // Ground tint: half-cell tiles inside the circle, so the field's edge reads round.
      for (const tile of subTiles) {
        const n = placed[tile.family];
        const [hx, hz] = [Math.floor(tile.x * 2), Math.floor(tile.z * 2)];
        // A quarter turn per tile (fixed by position) so the 16x16 texture does not visibly repeat.
        turn.setFromAxisAngle(UP, ((((hx * 7 + hz * 13) % 4) + 4) % 4) * (Math.PI / 2));
        auraPose.compose(
          auraAt.set(tile.x, FIELD_LIFT[tile.family], tile.z),
          turn,
          auraScale.setScalar(0.5),
        );
        const edge = [
          [0.5, 0],
          [-0.5, 0],
          [0, 0.5],
          [0, -0.5],
        ].some(([dx, dz]) => !fieldAt.has(`${tile.family},${tile.x + dx},${tile.z + dz}`));
        const part = edge ? 'edge' : 'tiles';
        fieldLayers[tile.family][part].setMatrixAt(n[part], auraPose);
        fieldLayers[tile.family][part].setColorAt(
          n[part]++,
          FIELD_TINT[tile.family][tile.level - 1],
        );
      }
      for (const tile of tiles) {
        const tint = FIELD_TINT[tile.family][tile.level - 1];
        const layer = fieldLayers[tile.family];
        const n = placed[tile.family];
        turn.setFromAxisAngle(UP, ((((tile.x * 7 + tile.z * 13) % 4) + 4) % 4) * (Math.PI / 2));
        if (solid.has(`${tile.x},${tile.z}`)) {
          auraPose.compose(auraAt.set(tile.x, 0, tile.z), turn, auraScale.setScalar(1));
          const lone = ![
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ].some(([dx, dz]) => solid.has(`${tile.x + dx},${tile.z + dz}`));
          const part = lone ? 'turret' : 'glaze';
          layer[part].setMatrixAt(n[part], auraPose);
          layer[part].setColorAt(
            n[part]++,
            tile.family === 'burn' ? BURN_BAND[tile.level - 1] : tint,
          );
          // Sprout 3D faceted frost icicles / molten crust spikes / corrosive wedges on nearby walls & towers.
          const clusters = tile.level >= 2 ? 2 : 1;
          for (let c = 0; c < clusters && n.crystals < MAX_FIELD_CRYSTALS; c++) {
            const side = Math.floor(random() * 4);
            const ang = (side * Math.PI) / 2 + (random() - 0.5) * 0.5;
            const ox = Math.cos(ang) * 0.48;
            const oz = Math.sin(ang) * 0.48;
            turn.setFromAxisAngle(UP, random() * Math.PI * 2);
            const sc = (0.75 + tile.level * 0.16) * (0.85 + random() * 0.35);
            auraPose.compose(
              auraAt.set(tile.x + ox, 0.02 + random() * 0.12, tile.z + oz),
              turn,
              auraScale.setScalar(sc),
            );
            layer.crystals.setMatrixAt(n.crystals, auraPose);
            layer.crystals.setColorAt(n.crystals++, tint);
          }
        } else if (random() < 0.08 * tile.level && n.crystals < MAX_FIELD_CRYSTALS) {
          // Sparse 3D terrain crystal crust shards on scorched/frozen/corroded floor tiles.
          turn.setFromAxisAngle(UP, random() * Math.PI * 2);
          const sc = (0.55 + tile.level * 0.12) * (0.8 + random() * 0.35);
          auraPose.compose(
            auraAt.set(tile.x + (random() - 0.5) * 0.72, 0.01, tile.z + (random() - 0.5) * 0.72),
            turn,
            auraScale.setScalar(sc),
          );
          layer.crystals.setMatrixAt(n.crystals, auraPose);
          layer.crystals.setColorAt(n.crystals++, tint);
        }
        // Ambient motes rising from the field (animated on GPU).
        if (
          random() < (tile.family === 'burn' ? 0.09 : 0.14) * tile.level &&
          moteCount < MAX_FIELD_MOTES
        ) {
          const i = moteCount++;
          const [height, period] = MOTE_MOTION[tile.family];
          motePositions[i * 3] = tile.x + (random() - 0.5) * 0.8;
          motePositions[i * 3 + 1] = 0.05;
          motePositions[i * 3 + 2] = tile.z + (random() - 0.5) * 0.8;
          MOTE_COLOR[tile.family].toArray(moteColors, i * 3);
          moteMotion[i * 4] = random();
          moteMotion[i * 4 + 1] = height;
          moteMotion[i * 4 + 2] = period;
          moteMotion[i * 4 + 3] = tile.family === 'frost' ? 0.08 : 0;
        }
      }
      for (const f of GROUND)
        for (const part of ['tiles', 'edge', 'glaze', 'turret', 'crystals'] as const) {
          const mesh = fieldLayers[f][part];
          mesh.count = placed[f][part];
          mesh.visible = mesh.count > 0;
          if (mesh.count > 0) {
            mesh.instanceMatrix.needsUpdate = true;
            if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
          }
        }
      if (moteCount > 0) {
        moteGeometry.attributes.position.needsUpdate = true;
        moteGeometry.attributes.aColor.needsUpdate = true;
        moteGeometry.attributes.aMotion.needsUpdate = true;
      }
      moteGeometry.setDrawRange(0, moteCount);
      for (const f of FAMILIES)
        for (const mesh of Object.values(layers[f])) {
          mesh.count = Math.min(MAX_AURAS, used[f]);
          mesh.visible = mesh.count > 0;
          if (mesh.count > 0) mesh.instanceMatrix.needsUpdate = true;
        }
    },

    /** Show or hide every aura ring. */
    setAurasVisible(visible: boolean) {
      auraGroup.visible = visible;
    },

    get auraCount() {
      return auras.length;
    },

    /** Scale effect caps and particle density to match the renderer quality tier. */
    setQuality(tier: 'high' | 'low') {
      maxEffects = tier === 'low' ? 96 : MAX_EFFECTS;
      fingerSegments = tier === 'low' ? 10 : 18;
      lagunaSegments = tier === 'low' ? 6 : 10;
      particles.setQuality(tier);
    },

    frame(dt: number, reducedMotion: boolean, camera?: THREE.Camera) {
      clock += dt;
      // Pulses: support and burn radiate outward; frost and shred draw inward toward the tower.
      if (auraGroup.visible && auras.length > 0) {
        for (const a of auras) {
          const pulse = layers[a.family].pulse;
          const t = reducedMotion ? 0 : (clock / AURA_PERIOD[a.family] + a.phase) % 1;
          const k = a.family === 'frost' || a.family === 'shred' ? 1 - t : t;
          const size = reducedMotion
            ? 0
            : a.radius * (0.15 + 0.85 * k) * Math.min(1, Math.sin(Math.PI * t) * 3);
          pulse.setMatrixAt(
            a.slot,
            auraPose.compose(auraAt.set(a.x, 0.02, a.z), flat, auraScale.setScalar(size)),
          );
        }
        for (const f of FAMILIES) {
          if (layers[f].pulse.count > 0) layers[f].pulse.instanceMatrix.needsUpdate = true;
        }
        if (buffedAllies.length > 0 && !reducedMotion) {
          for (let i = 0; i < buffedAllies.length; i++) {
            const b = buffedAllies[i];
            const breath = 0.96 + 0.08 * Math.sin(clock * 2.6 + b.phase * Math.PI * 2);
            turn.setFromAxisAngle(UP, clock * 0.45 + b.phase * Math.PI * 2);
            buffedHalo.setMatrixAt(
              i,
              auraPose.compose(auraAt.set(b.x, 0.24, b.z), turn, auraScale.setScalar(breath)),
            );
          }
          buffedHalo.instanceMatrix.needsUpdate = true;
        }
      }
      // Field pulses: a ring sweeps from the tower to the field's edge, fading as it goes.
      let pulses = 0;
      if (!reducedMotion)
        for (const p of fieldPulses) {
          const t = ((clock - p.born) % FIELD_PULSE_EVERY) / FIELD_PULSE_LIFE;
          if (t >= 1) continue;
          fieldPulse.setMatrixAt(
            pulses,
            auraPose.compose(
              auraAt.set(p.x, 0.03, p.z),
              flat,
              auraScale.setScalar(p.radius * (0.1 + 0.9 * t)),
            ),
          );
          fieldPulse.setColorAt(
            pulses++,
            pulseColor.copy(MOTE_COLOR[p.family]).multiplyScalar(1 - t),
          );
        }
      fieldPulse.count = pulses;
      fieldPulse.visible = pulses > 0;
      if (pulses > 0 || prevFieldPulses > 0) {
        fieldPulse.instanceMatrix.needsUpdate = true;
        if (fieldPulse.instanceColor) fieldPulse.instanceColor.needsUpdate = true;
      }
      prevFieldPulses = pulses;
      // Field motes rise and loop on the GPU; reduced motion hides them.
      fieldMotes.visible = !reducedMotion && moteCount > 0;
      if (fieldMotes.visible) moteUniforms.uTime.value = clock;

      meshCounts.fill(0);
      const put = (mesh: THREE.InstancedMesh, color: THREE.Color) => {
        const idx = meshIndex.get(mesh);
        if (idx === undefined) return;
        const n = meshCounts[idx];
        if (n >= MAX_EFFECTS) return;
        pose.updateMatrix();
        mesh.setMatrixAt(n, pose.matrix);
        mesh.setColorAt(n, color);
        meshCounts[idx] = n + 1;
      };
      strokes.begin(camera);
      spare = 0;
      for (let i = effects.length - 1; i >= 0; i--) {
        const f = effects[i];
        f.age += dt;
        const life = f.travel + IMPACT[f.impact];
        if (f.age >= life) {
          const lastIdx = effects.length - 1;
          if (i !== lastIdx) effects[i] = effects[lastIdx];
          effects.pop();
          continue;
        }
        pose.rotation.set(0, 0, 0);
        pose.scale.setScalar(1);
        if (f.age < f.travel) {
          // Strokes flash in place (static under reduced motion). Projectiles fly, and ground
          // waves wait for the shell to land, unless motion is reduced: then only impacts show.
          if (f.shot === 'bolt' || (f.style && !PROJECTILE.has(f.style))) {
            stroke(f, reducedMotion);
            continue;
          }
          if (!reducedMotion) {
            if (f.shot || f.style) fly(f, put);
            continue;
          }
        }
        if (f.burst && !f.burstDone) {
          f.burstDone = true;
          particles.burst(f.end, f.color, f.burst, f.size > 1 ? 10 : 6, f.size > 1 ? 1.25 : 1);
        }
        if (f.impact === 'none') continue;
        const t = reducedMotion ? 0.4 : Math.max(0, (f.age - f.travel) / IMPACT[f.impact]);
        pose.position.copy(f.end);
        const fade = 1 - t;
        const dx = f.end.x - f.start.x;
        const dz = f.end.z - f.start.z;
        const dist = Math.hypot(dx, dz);
        const yaw = dist > 1e-4 ? Math.atan2(dx, dz) : (f.seed % 6) * 1.047;
        switch (f.impact) {
          case 'ring':
            pose.rotation.set(0, yaw, 0);
            pose.scale.setScalar(reducedMotion ? 0.22 : (0.28 + t * 0.72 * f.size) * fade);
            break;
          case 'flake':
            pose.rotation.set(0, t * 1.2, 0);
            pose.scale.setScalar((0.45 + t * 0.4) * f.size * fade);
            break;
          case 'puff':
            pose.position.y += reducedMotion ? 0 : t * 0.3;
            pose.scale.setScalar((0.3 + t * 0.55) * f.size * fade);
            break;
          case 'wave':
            pose.rotation.set(0, yaw, 0);
            pose.scale.setScalar(f.size * (reducedMotion ? 1 : 0.2 + 0.8 * t));
            break;
          case 'shards':
            pose.rotation.set(0, yaw, 0);
            pose.scale.setScalar((0.45 + t * 0.7) * f.size * fade);
            break;
        }
        put(impacts[f.impact], f.color);
      }
      for (let i = 0; i < allInstanced.length; i++) {
        const mesh = allInstanced[i];
        const count = meshCounts[i];
        mesh.count = count;
        mesh.visible = count > 0;
        if (count > 0 || prevMeshCounts[i] > 0) {
          mesh.instanceMatrix.needsUpdate = true;
          if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
        }
        prevMeshCounts[i] = count;
      }
      strokes.end();
      particles.frame(dt, reducedMotion);
    },

    /** Clear all active projectiles, impacts, strokes, particles and cooldowns (e.g. showroom switch). */
    clear() {
      effects.length = 0;
      lastDrawn.clear();
      lastWave.clear();
      lastTarget.clear();
      for (let i = 0; i < allInstanced.length; i++) {
        const mesh = allInstanced[i];
        mesh.count = 0;
        mesh.visible = false;
        prevMeshCounts[i] = 0;
      }
      strokes.begin();
      strokes.end();
      particles.clear();
    },

    /** Glow quads drawn this frame (tests and the perf overlay). */
    get strokeCount() {
      return strokes.count;
    },

    /** Active GPU combat particles (tests and the showroom perf badge). */
    get particleCount() {
      return particles.activeCount;
    },
  };

  /** Where a flying shot is at `t` (0 to 1 of its travel): globs and shells arc. */
  function along(f: Effect, t: number, out: THREE.Vector3) {
    out.lerpVectors(f.start, f.end, t);
    if (f.style === 'glob') out.y += Math.sin(Math.PI * t) * 0.8;
    else if (f.shot === 'heavy') out.y += Math.sin(Math.PI * t) * 0.5;
    return out;
  }

  /** A projectile in flight: its mesh or glow, with a fading trail behind it. */
  function fly(f: Effect, put: (mesh: THREE.InstancedMesh, color: THREE.Color) => void) {
    const t = f.age / f.travel;
    const qs = f.qScale;
    along(f, t, pose.position);
    for (let k = 0; k < 5; k++) {
      along(f, Math.max(0, t - (0.32 * (4 - k)) / 4), trailPts[k]);
    }
    const baseTail =
      f.style === 'orb' ? 0.2 : f.style === 'glob' ? 0.22 : f.gemFamily === 'e' ? 0.09 : 0.12;
    const tail = baseTail * qs;
    strokes.line(
      trailPts,
      (s) => tail * s,
      f.color,
      (s) => (f.gemFamily === 'e' ? 0.35 : 0.55) * s,
      5,
    );
    switch (f.style ?? f.shot) {
      case 'orb':
        // Spinning 3D faceted crystal core + sharp diamond star glint (never a flat blurry circle).
        pose.rotation.set(f.age * 7, f.age * 11, f.age * 5);
        pose.scale.setScalar(1.05 * qs);
        put(shots.heavy, f.color);
        strokes.dot(pose.position, 0.34 * qs, f.color, 0.6);
        strokes.dot(pose.position, 0.16 * qs, WHITE, 0.9);
        return;
      case 'glob':
        pose.rotation.set(f.age * 6, f.age * 9, 0);
        pose.scale.setScalar(1.2 * qs);
        put(shots.venom, f.color);
        strokes.dot(pose.position, 0.26 * qs, f.color, 0.45);
        return;
      case 'frost':
        pose.lookAt(look.copy(f.end));
        pose.scale.setScalar(qs);
        strokes.dot(pose.position, 0.16 * qs, FROST_TINT, 0.55);
        break;
      case 'arrow':
        pose.lookAt(look.copy(f.end));
        pose.scale.setScalar(qs);
        strokes.dot(pose.position, 0.14 * qs, WHITE, 0.7);
        break;
      case 'heavy':
        pose.rotation.set(f.age * 8, f.age * 12, 0);
        pose.scale.setScalar(qs);
        strokes.dot(pose.position, 0.3 * qs, f.color, 0.6);
        strokes.dot(pose.position, 0.14 * qs, WHITE, 0.85);
        break;
      case 'venom':
        pose.rotation.set(f.age * 5, f.age * 8, 0);
        pose.scale.setScalar(qs);
        strokes.dot(pose.position, 0.22 * qs, f.color, 0.45);
        break;
      default:
        if (f.style === 'shard' || f.gemFamily === 'q') {
          // Cut crystal spearhead flies point first along +Z, with a diamond glint.
          pose.lookAt(look.copy(f.end));
          pose.scale.set(0.95 * qs, 0.95 * qs, 1.35 * qs);
          strokes.dot(pose.position, (0.14 + 0.05 * Math.sin(f.age * 60)) * qs, WHITE, 0.9);
        } else if (f.gemFamily === 'd') {
          // Diamond: crisp high-contrast crystal spearhead with bright 4-point star flare.
          pose.lookAt(look.copy(f.end));
          pose.scale.set(1.1 * qs, 1.1 * qs, 1.3 * qs);
          strokes.dot(pose.position, 0.24 * qs, f.core ?? WHITE, 0.85);
          strokes.dot(pose.position, 0.14 * qs, WHITE, 1);
        } else {
          pose.rotation.set(0, f.age * (f.shot === 'shred' ? 36 : 12), 0);
          pose.scale.setScalar(qs);
          if (f.shot === 'shred') strokes.dot(pose.position, 0.2 * qs, f.color, 0.5);
        }
    }
    put(f.style ? shots.shard : shots[f.shot as Exclude<ShotStyle, 'bolt'>], f.color);
  }

  /** Beams, bolts, lagunas, fingers and rays, from the tower head to the creep. */
  function stroke(f: Effect, reduced: boolean) {
    const t = Math.min(1, f.age / f.travel);
    const fade = 1 - t * t; // hold, then fall away
    const a = f.start;
    const b = f.end;
    pairPts[0].copy(a);
    pairPts[1].copy(b);
    const core = f.core ?? WHITE;
    const big = f.size > 1 ? 1.25 : 1;
    switch (f.style ?? 'zap') {
      case 'line':
        strokes.line(pairPts, 0.22, f.color, 0.45 * fade, 2);
        strokes.line(pairPts, 0.06, core, fade, 2);
        break;
      case 'beam':
        strokes.line(pairPts, 0.6 * big, f.color, 0.38 * fade, 2);
        strokes.line(pairPts, 0.16, f.color, 0.65 * fade, 2);
        strokes.line(pairPts, 0.05, WHITE, fade, 2);
        strokes.dot(a, 0.3 * big, f.color, 0.45 * fade);
        strokes.dot(b, 0.3 * big, core, fade);
        break;
      case 'zap': {
        const len = jagged(f, a, b, BOLT_SEGMENTS, 0.34, reduced, 0, jaggedPts);
        strokes.line(jaggedPts, 0.24, f.color, 0.55 * fade, len);
        strokes.line(jaggedPts, 0.06, core, fade, len);
        strokes.dot(b, 0.2 * big, core, 0.8 * fade);
        break;
      }
      case 'laguna': {
        const segs = lagunaSegments;
        const len = jagged(f, a, b, segs, 0.55, reduced, 0, jaggedPts);
        strokes.line(jaggedPts, (s) => 0.7 * (0.55 + 0.45 * s), f.color, 0.45 * fade, len);
        strokes.line(jaggedPts, 0.18, core, fade, len);
        // A fork splits off halfway and lands beside the creep.
        const off = vec().set(rand(f, 90) - 0.5, rand(f, 91) * 0.4, rand(f, 92) - 0.5);
        const forkLen = jagged(
          f,
          jaggedPts[segs >> 1],
          vec().addVectors(b, off),
          4,
          0.3,
          reduced,
          50,
          forkPts,
        );
        strokes.line(forkPts, 0.12, f.color, 0.7 * fade, forkLen);
        strokes.line(forkPts, 0.04, core, fade, forkLen);
        strokes.dot(b, 0.65 * big, f.color, 0.55 * fade);
        for (let k = 0; k < 3; k++) {
          const flare = vec().set(
            rand(f, 60 + k) - 0.5,
            rand(f, 70 + k) - 0.3,
            rand(f, 80 + k) - 0.5,
          );
          strokes.dot(flare.multiplyScalar(0.8).add(b), 0.22, core, 0.8 * fade);
        }
        break;
      }
      case 'finger': {
        strokes.line(pairPts, 0.28, f.color, 0.45 * fade, 2);
        strokes.line(pairPts, 0.07, core, fade, 2);
        // Two strands coil round the core, widest mid-way.
        const dir = vec().subVectors(b, a).normalize();
        const u = vec().crossVectors(dir, UP);
        if (u.lengthSq() < 1e-6) u.set(1, 0, 0);
        u.normalize();
        const v = vec().crossVectors(dir, u);
        const spin = reduced ? 0 : f.age * 22;
        const segs = fingerSegments;
        for (let strand = 0; strand < 2; strand++) {
          for (let k = 0; k <= segs; k++) {
            const s = k / segs;
            const angle = s * 11 + spin + strand * Math.PI;
            const r = 0.3 * Math.sin(Math.PI * s);
            fingerPts[k]
              .lerpVectors(a, b, s)
              .addScaledVector(u, Math.cos(angle) * r)
              .addScaledVector(v, Math.sin(angle) * r);
          }
          strokes.line(fingerPts, 0.08, core, 0.9 * fade, segs + 1);
        }
        strokes.dot(b, 0.75 * big, f.color, 0.5 * fade);
        strokes.dot(b, 0.24, WHITE, fade);
        break;
      }
      case 'ray':
        // A lance: broad at the tower, pointed at the creep.
        strokes.quad(a, b, 0.62 * big, 0.02, f.color, 0.35 * fade, 0.55 * fade);
        strokes.quad(a, b, 0.22, 0.0, core, fade, fade);
        strokes.dot(a, 0.32, core, 0.7 * fade);
        strokes.dot(b, 0.16, WHITE, fade);
        break;
    }
  }

  /** A jagged line from `a` to `b`: re-rolled every frame so it crackles, or fixed per strike. */
  function jagged(
    f: Effect,
    a: THREE.Vector3,
    b: THREE.Vector3,
    segments: number,
    jitter: number,
    fixed: boolean,
    salt: number,
    out: THREE.Vector3[],
  ) {
    for (let s = 0; s <= segments; s++) {
      const p = out[s].lerpVectors(a, b, s / segments);
      if (s > 0 && s < segments) {
        const r = (k: number) => (fixed ? rand(f, salt + s * 3 + k) : Math.random()) - 0.5;
        p.x += r(0) * jitter;
        p.y += r(1) * jitter;
        p.z += r(2) * jitter;
      }
    }
    return segments + 1;
  }

  /** Scratch vectors, reused every frame. */
  function vec() {
    if (spare === scratch.length) scratch.push(new THREE.Vector3());
    return scratch[spare++];
  }
}

const WHITE = new THREE.Color(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);
const scratch: THREE.Vector3[] = [];
let spare = 0;

/** A stable pseudo-random number in [0, 1) for one effect, so fixed strikes keep their shape. */
function rand(f: Effect, k: number) {
  const x = Math.sin((f.seed + 1) * 12.9898 + k * 78.233) * 43758.5453;
  return x - Math.floor(x);
}
