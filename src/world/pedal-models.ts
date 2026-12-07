import * as THREE from 'three';
import { PEDAL_COLORS, type PedalFamily } from './pedals';

// Carved Cave Runestone Pedals: a beveled cavern-stone pressure slab sunken into the floor with a
// dark recessed rune-well, a restrained faceted crystal sigil per spell family, and metallic tier
// corner studs (copper / silver / gold). Stays low so creeps walk smoothly over it.

const FAMILY_OF: [string, PedalFamily][] = [
  ['youbu', 'ensnare'],
  ['zhangqi', 'gale'],
  ['hongliu', 'torrent'],
  ['haojiao', 'howl'],
  ['suanwu', 'acid'],
  ['mabi', 'cask'],
  ['konghe', 'terror'],
  ['xuwu', 'decrepify'],
];

/** The spell family of a pedal tower id, e.g. gemtd_hongliushiban_yin is a torrent pedal. */
export function pedalFamilyOf(name: string): PedalFamily | null {
  const id = name.replace(/^gemtd_/, '');
  return FAMILY_OF.find(([prefix]) => id.startsWith(prefix))?.[1] ?? null;
}

const SLAB_MAT = new THREE.MeshStandardMaterial({
  color: '#5f6878',
  roughness: 0.92,
  flatShading: true,
});
const WELL_MAT = new THREE.MeshStandardMaterial({
  color: '#252b36',
  roughness: 0.96,
  flatShading: true,
});
const TIER_MATS = {
  copper: new THREE.MeshStandardMaterial({
    color: '#b8764a',
    roughness: 0.55,
    metalness: 0.45,
    flatShading: true,
  }),
  silver: new THREE.MeshStandardMaterial({
    color: '#c4d2df',
    roughness: 0.45,
    metalness: 0.55,
    flatShading: true,
  }),
  gold: new THREE.MeshStandardMaterial({
    color: '#e8bc58',
    roughness: 0.4,
    metalness: 0.58,
    flatShading: true,
  }),
};

const TOP = 0.06;

function crystalMat(color: string) {
  return new THREE.MeshStandardMaterial({
    color,
    emissive: color,
    emissiveIntensity: 0.36,
    roughness: 0.3,
    metalness: 0.12,
    flatShading: true,
  });
}

/** Carved stone pressure slab, recessed rune-well, family crystal sigil, and tier corner studs. */
export function pedalHead(name: string) {
  const family = pedalFamilyOf(name) ?? 'ensnare';
  const color = PEDAL_COLORS[family];
  const head = new THREE.Group();
  head.name = `pedal-${family}`;

  // Chunky beveled cavern-stone pressure plate
  const plate = new THREE.Mesh(new THREE.CylinderGeometry(0.32, 0.37, TOP, 8), SLAB_MAT);
  plate.position.y = TOP / 2;
  plate.rotation.y = Math.PI / 8;
  plate.userData.sharedMaterial = true;
  head.add(plate);

  // Dark recessed rune-well so the crystal inlay feels carved into stone, not neon-painted on top
  const well = new THREE.Mesh(new THREE.CylinderGeometry(0.23, 0.24, 0.014, 8), WELL_MAT);
  well.position.y = TOP + 0.002;
  well.rotation.y = Math.PI / 8;
  well.userData.sharedMaterial = true;
  head.add(well);

  // Restrained faceted crystal sigil shaped by spell family
  const gem = crystalMat(color);
  if (family === 'ensnare' || family === 'terror') {
    for (const rot of [Math.PI / 4, -Math.PI / 4]) {
      const bar = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.022, 0.055), gem);
      bar.position.y = TOP + 0.012;
      bar.rotation.y = rot;
      head.add(bar);
    }
  } else if (family === 'acid' || family === 'gale') {
    for (let i = 0; i < 3; i++) {
      const a = (i / 3) * Math.PI * 2;
      const shard = new THREE.Mesh(new THREE.OctahedronGeometry(0.075, 0), gem);
      shard.scale.set(1, 0.32, 1);
      shard.position.set(Math.cos(a) * 0.09, TOP + 0.014, Math.sin(a) * 0.09);
      head.add(shard);
    }
  } else {
    const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.14, 0), gem);
    core.scale.set(family === 'torrent' ? 0.78 : 1, 0.28, family === 'howl' ? 1.2 : 1);
    core.rotation.y = Math.PI / 4;
    core.position.y = TOP + 0.014;
    head.add(core);
  }

  // Tier corner studs: copper = 2 subtle bronze studs, silver = 4 silver studs, gold = 4 gold + rim brackets
  const tier = name.endsWith('_jin') ? 'gold' : name.endsWith('_yin') ? 'silver' : 'copper';
  const studMat = TIER_MATS[tier];
  const studCount = tier === 'copper' ? 2 : 4;
  for (let i = 0; i < studCount; i++) {
    const a = (i / studCount) * Math.PI * 2 + Math.PI / 4;
    const stud = new THREE.Mesh(new THREE.OctahedronGeometry(tier === 'gold' ? 0.042 : 0.032, 0), studMat);
    stud.scale.set(1, 0.55, 1);
    stud.position.set(Math.cos(a) * 0.275, TOP + 0.012, Math.sin(a) * 0.275);
    stud.userData.sharedMaterial = true;
    head.add(stud);
  }
  return head;
}
