import * as THREE from 'three';
import { FLY_ALTITUDE, creepSize } from '../../docs/art/model-study/models.js';
import { creepTheme, type CreepKind } from '../creep-theme';

// Six stylized low-poly cave animals (creep-theme.ts picks one per unit):
// - burrower (cave mole), crawler (geode beetle), golem (granite troll) walk;
// - bat (cave bat) and wisp (bioluminescent glow-jelly) fly;
// - every boss is a horned volcanic-slate wyrm.
// Torsos and heads use flat-bottomed chunky prisms/blocks so limbs, necks and eyes seat solidly
// with zero floating gaps, while crystal ridges, snouts, ears and horns stay crisp and faceted.
// Contract with pieces.ts: body.children[0] is a skin mesh, moving parts are `creep-limb-N` pivots,
// and every material is shared (one draw call per material once static parts are merged).

const flat = (color: string, extra: THREE.MeshStandardMaterialParameters = {}) =>
  new THREE.MeshStandardMaterial({ color, roughness: 0.88, flatShading: true, ...extra });

/** Distinct cave-fauna base hides when immunity === 0, so each animal reads as its own species. */
const KIND_SKINS: Record<CreepKind, THREE.Material> = {
  burrower: flat('#9c7f62'), // warm cave-earth mole
  crawler: flat('#4c5868'), // dark slate beetle carapace
  golem: flat('#6a7674'), // mossy cavern granite
  bat: flat('#5a506b'), // twilight cave-bat fur
  wisp: flat('#6fa6a8'), // pale bioluminescent mist cap
  wyrm: flat('#4b4754'), // volcanic-slate boss scales
};

/** Immunity override hides: 1 = armoured (steel), 2 = magic-immune (violet), 3 = both. */
const IMMUNITY_SKINS: Record<number, THREE.Material> = {
  1: flat('#7c90a2', { roughness: 0.58, metalness: 0.48 }),
  2: flat('#8866b2', { roughness: 0.7, emissive: '#2c1446' }),
  3: flat('#9f7295', { roughness: 0.6, metalness: 0.34, emissive: '#281236' }),
};

const dark = flat('#28252e', { roughness: 0.94 });
const snout = flat('#e2caa4', { roughness: 0.82 });
const belly = flat('#6d5a4c', { roughness: 0.92 });
const metal = flat('#c6d4dc', { metalness: 0.58, roughness: 0.45 });
const violet = flat('#d7a6f5', { emissive: '#723f92', emissiveIntensity: 0.55, roughness: 0.4 });
const membrane = flat('#3d354c', { side: THREE.DoubleSide, roughness: 0.88 });
const shadowMaterial = new THREE.MeshBasicMaterial({
  color: '#12161e',
  transparent: true,
  opacity: 0.36,
  depthWrite: false,
});

/** One crystal material per gem colour, shared by every creep of that colour. */
const crystals = new Map<string, THREE.Material>();
const crystalOf = (color: string) => {
  let m = crystals.get(color);
  if (!m) {
    m = flat(color, { emissive: color, emissiveIntensity: 0.52, roughness: 0.28, metalness: 0.12 });
    crystals.set(color, m);
  }
  return m;
};

type V3 = [number, number, number];
interface Kit {
  add(
    name: string,
    geometry: THREE.BufferGeometry,
    m: THREE.Material,
    at: V3,
    scale?: V3,
    parent?: THREE.Object3D,
  ): THREE.Mesh;
  /** Chunky flat-sided block (seats legs/eyes cleanly without pinching). */
  box(name: string, m: THREE.Material, size: V3, at: V3, parent?: THREE.Object3D): THREE.Mesh;
  /** Faceted pointed cone (ears, snout, horns, crystal shards, claws). */
  cone(
    name: string,
    m: THREE.Material,
    radius: number,
    height: number,
    sides: number,
    at: V3,
    parent?: THREE.Object3D,
  ): THREE.Mesh;
  /** Faceted flat-bottomed prism (shells, caps, torsos, limbs). */
  prism(
    name: string,
    m: THREE.Material,
    rTop: number,
    rBot: number,
    height: number,
    sides: number,
    at: V3,
    parent?: THREE.Object3D,
  ): THREE.Mesh;
  /** Moving limb pivot at `at`, animated by animateCreep. */
  limb(at: V3): THREE.Group;
  skin: THREE.Material;
  gem: THREE.Material;
  body: THREE.Group;
  length: number;
}

/** Solidly seated leg: top overlaps up into the torso so it never detaches while swinging. */
function leg(k: Kit, at: V3, size: V3, foot?: THREE.Material) {
  const pivot = k.limb(at);
  const overlap = 0.05;
  k.box('creep-leg', k.skin, [size[0], size[1] + overlap, size[2]], [0, (-size[1] + overlap) / 2, 0], pivot);
  if (foot) {
    k.box(
      'creep-claw',
      foot,
      [size[0] * 1.25, 0.045, size[2] * 1.05],
      [size[0] * 0.22, -size[1] + 0.022, 0],
      pivot,
    );
  }
}

/** A row of faceted crystal shards embedded into the creature's back. */
function ridge(k: Kit, from: number, to: number, y: number, count: number, tall: number) {
  for (let i = 0; i < count; i++) {
    const t = count === 1 ? 0.5 : i / (count - 1);
    const h = 0.12 + tall * (1 - Math.abs(t - 0.5));
    const side = (i % 2) * 2 - 1;
    const s = k.cone(
      'creep-shard',
      k.gem,
      0.06,
      h,
      4,
      [from + (to - from) * t, y + h * 0.36, side * 0.04],
    );
    s.rotation.set(side * 0.24, i * 0.7, (0.5 - t) * 0.38);
  }
}

/** Flush/recessed glowing eyes seated directly into the face (never floating). */
function eyes(k: Kit, x: number, y: number, z: number, size = 0.055) {
  for (const side of [-1, 1]) {
    k.box('creep-eye', k.gem, [size * 0.7, size, size * 0.9], [x, y, side * z]);
  }
}

/** Cave Mole (Burrower): stout flat-bottomed body, tapered back, pale snout, digging claws & crystal ridge. */
function burrower(k: Kit, variant: number) {
  const hip = 0.17;
  // Solid torso + bevelled upper back (body.children[0])
  k.box('creep-hide', k.skin, [0.58, 0.24, 0.44], [-0.04, hip + 0.12, 0]);
  k.prism('creep-back', k.skin, 0.16, 0.25, 0.12, 6, [-0.04, hip + 0.28, 0]);
  k.box('creep-belly', belly, [0.52, 0.06, 0.38], [-0.04, hip + 0.01, 0]);
  // Head seated firmly into front of torso
  k.box('creep-head', k.skin, [0.24, 0.22, 0.32], [0.32, hip + 0.14, 0]);
  const muzzle = k.cone('creep-muzzle', snout, 0.095, 0.2, 4, [0.5, hip + 0.11, 0]);
  muzzle.rotation.z = -Math.PI / 2;
  k.box('creep-nose', dark, [0.05, 0.05, 0.06], [0.6, hip + 0.11, 0]);
  // Eyes flush on the front cheeks of the head (head spans z ±0.16, x 0.20..0.44)
  eyes(k, 0.42, hip + 0.19, 0.12, 0.05);
  for (const side of [-1, 1]) {
    const ear = k.cone(
      'creep-ear',
      k.skin,
      0.045,
      0.11 + (variant % 3) * 0.025,
      4,
      [0.27, hip + 0.29, side * 0.11],
    );
    ear.rotation.x = side * 0.22;
  }
  ridge(k, -0.24, 0.12, hip + 0.31, 3 + (variant % 2), 0.15);
  const tail = k.cone('creep-tail', k.skin, 0.05, 0.16, 4, [-0.39, hip + 0.14, 0]);
  tail.rotation.z = 1.15;
  // 4 stout legs anchored inside the torso width (z ±0.16)
  for (const x of [0.15, -0.22])
    for (const side of [-1, 1]) leg(k, [x, hip + 0.02, side * 0.16], [0.11, hip + 0.02, 0.11], snout);
}

/** Geode Beetle (Crawler): dark faceted shell cracked open to glowing crystals, flush eyes & 6 seated legs. */
function crawler(k: Kit, variant: number) {
  const hip = 0.14;
  // Wide heptagonal/pentagonal faceted shell (body.children[0])
  k.prism('creep-shell', k.skin, 0.26, 0.31, 0.2, 5, [-0.04, hip + 0.1, 0]);
  k.prism('creep-rim', dark, 0.21, 0.23, 0.05, 5, [-0.04, hip + 0.21, 0]);
  k.add('creep-geode', new THREE.OctahedronGeometry(0.13 * k.length, 0), k.gem, [-0.04, hip + 0.24, 0], [1.1, 0.65, 0.9]);
  ridge(k, -0.17, 0.08, hip + 0.22, 3, 0.13 + (variant % 3) * 0.025);
  // Head block solidly tucked into front of shell
  k.box('creep-muzzle', k.skin, [0.22, 0.15, 0.26], [0.27, hip + 0.08, 0]);
  // Eyes seated flush on head front corners (head spans z ±0.13, y hip+0.005..hip+0.155)
  eyes(k, 0.36, hip + 0.12, 0.095, 0.048);
  for (const side of [-1, 1]) {
    const pincer = k.cone('creep-pincer', snout, 0.04, 0.18, 4, [0.43, hip + 0.05, side * 0.1]);
    pincer.rotation.set(0, -side * 0.32, -Math.PI / 2);
  }
  // 6 beetle legs anchored firmly into the underside of the shell
  for (const x of [0.14, -0.04, -0.22])
    for (const side of [-1, 1]) {
      const pivot = k.limb([x, hip + 0.05, side * 0.2]);
      const legMesh = k.box('creep-leg', dark, [0.055, hip + 0.07, 0.055], [0, -(hip + 0.03) / 2, side * 0.04], pivot);
      legMesh.rotation.x = side * -0.25;
    }
}

/** Granite Troll (Golem): wide faceted boulder chest, proud head with brow, heavy articulated arms & legs. */
function golem(k: Kit, variant: number) {
  const hip = 0.24;
  // Tapered granite torso (body.children[0])
  k.box('creep-torso', k.skin, [0.32, 0.34, 0.42], [0, hip + 0.18, 0]);
  k.add('creep-core', new THREE.OctahedronGeometry(0.1 * k.length, 0), k.gem, [0.15, hip + 0.2, 0], [0.5, 1.1, 0.9]);
  // Head clearly perched ABOVE torso (torso top = hip + 0.35)
  k.box('creep-head', k.skin, [0.22, 0.19, 0.24], [0.04, hip + 0.43, 0]);
  // Heavy stone brow seated directly on the forehead
  k.box('creep-brow', dark, [0.07, 0.045, 0.25], [0.14, hip + 0.49, 0]);
  eyes(k, 0.15, hip + 0.43, 0.065, 0.045);
  // Chunky boulder shoulders + heavy arms + fists
  for (const side of [-1, 1]) {
    k.box('creep-shoulder', k.skin, [0.2, 0.15, 0.14], [0, hip + 0.3, side * 0.25]);
    k.box('creep-arm', dark, [0.11, 0.22, 0.1], [0.04, hip + 0.15, side * 0.27]);
    k.box('creep-fist', k.skin, [0.15, 0.12, 0.13], [0.07, hip + 0.02, side * 0.26]);
  }
  ridge(k, -0.1, 0.06, hip + 0.35, 2 + (variant % 2), 0.13);
  for (const side of [-1, 1]) leg(k, [0, hip + 0.02, side * 0.11], [0.14, hip + 0.02, 0.14]);
}

/** Cave Bat (Flyer): plump dark body, tall pointed ears, flush eyes & swept bat wings with crystal tips. */
function bat(k: Kit, variant: number) {
  k.box('creep-body', k.skin, [0.34, 0.22, 0.24], [-0.04, 0.11, 0]);
  k.box('creep-head', k.skin, [0.2, 0.19, 0.2], [0.2, 0.15, 0]);
  const muzzle = k.cone('creep-muzzle', dark, 0.05, 0.09, 4, [0.33, 0.12, 0]);
  muzzle.rotation.z = -Math.PI / 2;
  // Eyes flush on the front face of the head (head spans x 0.10..0.30, z ±0.10)
  eyes(k, 0.29, 0.18, 0.065, 0.045);
  for (const side of [-1, 1]) {
    const ear = k.cone('creep-ear', k.skin, 0.042, 0.18 + (variant % 3) * 0.025, 4, [0.18, 0.31, side * 0.065]);
    ear.rotation.x = side * 0.18;
    k.cone('creep-fang', snout, 0.015, 0.04, 3, [0.33, 0.07, side * 0.03]).rotation.z = Math.PI;
  }
  const tail = k.cone('creep-tail', dark, 0.035, 0.15, 4, [-0.27, 0.08, 0]);
  tail.rotation.z = Math.PI / 2;
  wings(k, 0.14, 0.56);
}

function wings(k: Kit, y: number, span: number) {
  for (const side of [-1, 1]) {
    const pivot = k.limb([0.0, y, side * 0.1]);
    // Swept inner + angled outer bat wing membrane
    const inner = k.box('creep-wing', membrane, [0.38, 0.024, span * 0.58], [-0.03, 0, side * (span * 0.29)], pivot);
    inner.rotation.y = side * 0.1;
    const outer = k.box(
      'creep-wing',
      membrane,
      [0.26, 0.024, span * 0.46],
      [-0.1, -0.015, side * (span * 0.76)],
      pivot,
    );
    outer.rotation.y = side * -0.26;
    k.box('creep-wing-bone', dark, [0.045, 0.04, span], [0.13, 0.015, side * (span * 0.48)], pivot);
    const tip = k.cone('wing-tip', k.gem, 0.055, 0.15, 4, [0.08, 0.015, side * (span + 0.03)], pivot);
    tip.rotation.x = side * (Math.PI / 2);
  }
}

/** Bioluminescent Glow-Jelly (Wisp): faceted mushroom-jelly bell, glowing crystal core & symmetric tendrils. */
function wisp(k: Kit, variant: number) {
  k.prism('creep-bell', k.skin, 0.16, 0.26, 0.16, 5, [0, 0.22, 0]);
  k.cone('creep-cap', k.skin, 0.17, 0.14, 5, [0, 0.36, 0]);
  k.add('creep-glow', new THREE.OctahedronGeometry(0.13 * k.length, 0), k.gem, [0, 0.09, 0]);
  k.cone('creep-crown', k.gem, 0.045, 0.12, 4, [0, 0.45, 0]);
  // Eyes seated into the bell rim
  eyes(k, 0.21, 0.2, 0.075, 0.048);
  // Symmetric dark inner filaments
  for (const [x, z] of [
    [0.09, 0],
    [-0.09, 0.08],
    [-0.09, -0.08],
  ] as const)
    k.box('creep-strand', dark, [0.026, 0.18 + (variant % 2) * 0.05, 0.026], [x, -0.04, z]);
  // Symmetric swaying crystal tendrils
  for (const side of [-1, 1]) {
    const pivot = k.limb([0, 0.05, side * 0.11]);
    k.box('creep-strand', k.gem, [0.032, 0.22, 0.032], [0, -0.11, 0], pivot);
    k.add('wing-tip', new THREE.OctahedronGeometry(0.05 * k.length, 0), k.gem, [0, -0.24, 0], undefined, pivot);
  }
}

/** Boss Crystal Wyrm: muscular segmented volcanic-slate drake, horned crest, tall spine crystals, solid legs/wings. */
function wyrm(k: Kit, flying: boolean) {
  const hip = flying ? 0 : 0.18;
  // Solid interlocking chest & hip blocks (never pinched to a point)
  k.box('creep-chest', k.skin, [0.42, 0.28, 0.42], [0.08, hip + 0.15, 0]);
  k.box('creep-hip', k.skin, [0.34, 0.24, 0.36], [-0.24, hip + 0.13, 0]);
  const tail = k.cone('creep-tail', k.skin, 0.11, 0.36, 4, [-0.54, hip + 0.12, 0]);
  tail.rotation.z = Math.PI / 2 + 0.15;
  // Thick neck bridging chest to proud horned head
  const neck = k.box('creep-neck', k.skin, [0.16, 0.22, 0.2], [0.31, hip + 0.28, 0]);
  neck.rotation.z = -0.35;
  k.box('creep-head', k.skin, [0.26, 0.18, 0.26], [0.45, hip + 0.38, 0]);
  const jaw = k.cone('creep-muzzle', dark, 0.085, 0.18, 4, [0.64, hip + 0.35, 0]);
  jaw.rotation.z = -Math.PI / 2;
  // Eyes flush on the front-side of the head
  eyes(k, 0.55, hip + 0.41, 0.1, 0.05);
  // Swept horns & crystal crown rooted cleanly on top of the head
  for (const side of [-1, 1]) {
    const horn = k.cone('creep-tusk', snout, 0.04, 0.22, 4, [0.38, hip + 0.53, side * 0.1]);
    horn.rotation.set(side * -0.35, 0, 0.45);
  }
  for (const z of [-0.06, 0, 0.06])
    k.cone('boss-crown', k.gem, 0.04, z ? 0.14 : 0.21, 4, [0.46, hip + 0.52, z]);
  ridge(k, -0.44, 0.2, hip + 0.27, 4, 0.28);
  if (flying) wings(k, hip + 0.2, 0.72);
  else
    for (const x of [0.14, -0.26])
      for (const side of [-1, 1]) leg(k, [x, hip + 0.03, side * 0.17], [0.12, hip + 0.03, 0.11], snout);
}

const BUILDERS: Record<CreepKind, (k: Kit, variant: number, flying: boolean) => void> = {
  burrower,
  crawler,
  golem,
  bat,
  wisp,
  wyrm: (k, _v, flying) => wyrm(k, flying),
};

/** Build one creep: its kind and gem from creep-theme, the skin from its species or immunity. */
export function creepModel({
  name,
  modelScale = 1,
  flying = false,
  boss = false,
  immunity = 0,
}: {
  name: string;
  modelScale?: number;
  flying?: boolean;
  boss?: boolean;
  immunity?: number;
}) {
  const length = creepSize(modelScale);
  const theme = creepTheme(name);
  const kind: CreepKind = boss
    ? 'wyrm'
    : flying
      ? theme?.kind === 'wisp'
        ? 'wisp'
        : 'bat'
      : (theme?.kind ?? 'burrower');
  const variant = [...name].reduce((h, c) => Math.imul(h, 31) + c.charCodeAt(0), 0) >>> 0;
  const group = new THREE.Group();
  const body = new THREE.Group();
  let limbs = 0;

  const place = (
    partName: string,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    at: V3,
    scale?: V3,
    parent: THREE.Object3D = body,
  ) => {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = partName;
    mesh.position.set(at[0] * length, at[1] * length, at[2] * length);
    if (scale) mesh.scale.set(...scale);
    mesh.castShadow = false;
    mesh.userData.sharedMaterial = true;
    parent.add(mesh);
    return mesh;
  };

  const k: Kit = {
    skin: IMMUNITY_SKINS[immunity] ?? KIND_SKINS[kind],
    gem: crystalOf(theme?.color ?? '#cf9ae9'),
    body,
    length,
    add: place,
    box(partName, material, size, at, parent = body) {
      return place(
        partName,
        new THREE.BoxGeometry(size[0] * length, size[1] * length, size[2] * length),
        material,
        at,
        undefined,
        parent,
      );
    },
    cone(partName, material, radius, height, sides, at, parent = body) {
      return place(
        partName,
        new THREE.ConeGeometry(radius * length, height * length, Math.min(sides, 4)),
        material,
        at,
        undefined,
        parent,
      );
    },
    prism(partName, material, rTop, rBot, height, sides, at, parent = body) {
      return place(
        partName,
        new THREE.CylinderGeometry(
          rTop * length,
          rBot * length,
          height * length,
          Math.min(sides, 5),
        ),
        material,
        at,
        undefined,
        parent,
      );
    },
    limb(at) {
      const pivot = new THREE.Group();
      pivot.name = `creep-limb-${limbs++}`;
      pivot.position.set(at[0] * length, at[1] * length, at[2] * length);
      body.add(pivot);
      return pivot;
    },
  };
  BUILDERS[kind](k, variant, flying);

  // Resistances read cleanly on every animal: faceted steel shoulder shields & violet crystal spikes.
  const top = new THREE.Box3().setFromObject(body).max.y / length;
  for (const side of [-1, 1]) {
    if (immunity & 1)
      k.box('creep-armor', metal, [0.22, 0.05, 0.09], [-0.04, top - 0.05, side * 0.16]);
    if (immunity & 2) {
      const spike = k.cone('creep-crystal', violet, 0.048, 0.22, 4, [-0.12, top + 0.05, side * 0.12]);
      spike.rotation.x = side * 0.32;
    }
  }
  if (flying) {
    body.position.y = FLY_ALTITUDE;
    const shadow = new THREE.Mesh(new THREE.CircleGeometry(0.45 * length, 12), shadowMaterial);
    shadow.userData.sharedMaterial = true;
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.01;
    group.add(shadow);
  }
  group.add(body);
  const height = new THREE.Box3().setFromObject(body).max.y;
  group.userData = { length, height, flying, boss, kind, healthBarY: height + 0.15 };
  return group;
}

/** The moving parts of a creep model, in limb order. */
export function creepLimbs(model: THREE.Object3D) {
  const limbs: THREE.Object3D[] = [];
  model.traverse((part) => {
    if (part.name.startsWith('creep-limb-')) limbs.push(part);
  });
  return limbs;
}

export function animateCreep(
  limbs: THREE.Object3D[],
  time: number,
  flying: boolean,
  moving: boolean,
) {
  for (let i = 0; i < limbs.length; i++) {
    const swing = moving ? Math.sin(time * (flying ? 9 : 12) + (i % 2 ? Math.PI : 0)) : 0;
    if (flying) limbs[i].rotation.x = swing * 0.45;
    else limbs[i].rotation.z = swing * 0.55 * (Math.floor(i / 2) % 2 ? -1 : 1);
  }
}
