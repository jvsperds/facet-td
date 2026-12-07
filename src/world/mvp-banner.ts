import * as THREE from 'three';

// 3D faceted flowing MVP war-banner planted on a tower's turret corner.
// Crimson scarlet with gold trim while building MVP stacks (levels 1-9), transforming into
// gleaming royal gold at full stack (level 10 / MVP_CAP). Cloth flutter runs in the vertex shader.

const clothVertexShader = /* glsl */ `
uniform float uTime;
uniform float uReduced;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  vUv = uv;
  // uv.y = 1.0 at the crossbar (pinned), 0.0 at the swallowtail tips (free).
  float free = 1.0 - uv.y;
  vec3 pos = position;
  if (uReduced < 0.5) {
    float wave1 = sin(uTime * 4.2 - free * 5.2 + uv.x * 2.4) * 0.11 * free * free;
    float wave2 = cos(uTime * 2.8 - free * 3.4 - uv.x * 1.8) * 0.045 * free;
    pos.z += wave1 + wave2;
    pos.x += sin(uTime * 3.1 - free * 3.8) * 0.03 * free;
  }
  vec4 wp = modelMatrix * vec4(pos, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const clothFragmentShader = /* glsl */ `
uniform vec3 uCloth;
uniform vec3 uTrim;
uniform float uGold;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  // Compute flat triangle normal from screen-space derivatives for crisp faceted cloth folds.
  vec3 n = normalize(cross(dFdx(vWorldPos), dFdy(vWorldPos)));
  if (!gl_FrontFacing) n = -n;
  float key = max(0.0, dot(n, normalize(vec3(0.45, 0.85, 0.4))));
  float rim = max(0.0, dot(n, normalize(vec3(-0.6, 0.35, -0.5))));

  // Gold edge trim and centered faceted diamond crest.
  float edge = step(0.86, abs(vUv.x * 2.0 - 1.0)) + step(0.92, vUv.y);
  vec2 c = (vUv - vec2(0.5, 0.58)) * vec2(2.6, 2.2);
  float d = abs(c.x) + abs(c.y);
  float crest = step(d, 0.42) * (1.0 - step(d, 0.16));
  float core = step(d, 0.16);

  vec3 base = mix(uCloth, uTrim, clamp(edge + crest, 0.0, 1.0));
  base = mix(base, vec3(1.0, 0.96, 0.82), core * (0.55 + 0.45 * uGold));

  float spec = pow(key, 5.0) * (0.28 + 0.45 * uGold);
  vec3 lit = base * (0.62 + key * 0.58 + rim * 0.25) + vec3(spec);
  gl_FragColor = vec4(lit, 1.0);
  #include <colorspace_fragment>
}`;

/** Build a swallowtail war-banner mesh hanging below y = 0 (width 0.42, length 0.88). */
function swallowtailGeometry(): THREE.BufferGeometry {
  const cols = 6;
  const rows = 6;
  const w = 0.44;
  const h = 0.88;
  const positions: number[] = [];
  const uvs: number[] = [];

  const pt = (ix: number, iy: number): [number, number, number, number, number] => {
    const u = ix / cols;
    const v = 1 - iy / rows; // 1 at crossbar, 0 at bottom tips
    const x = (u - 0.5) * w * (0.94 + 0.06 * v);
    // Swallowtail V-notch cut upward at the center bottom.
    const notch = (1 - Math.abs(u * 2 - 1)) * 0.24;
    const y = -(1 - v) * (h - notch);
    return [x, y, 0, u, v];
  };

  for (let iy = 0; iy < rows; iy++) {
    for (let ix = 0; ix < cols; ix++) {
      const a = pt(ix, iy);
      const b = pt(ix + 1, iy);
      const c = pt(ix + 1, iy + 1);
      const d = pt(ix, iy + 1);
      positions.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      uvs.push(a[3], a[4], b[3], b[4], c[3], c[4]);
      positions.push(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]);
      uvs.push(a[3], a[4], c[3], c[4], d[3], d[4]);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  return geo;
}

const CRIMSON_CLOTH = new THREE.Color('#d42e36');
const CRIMSON_TRIM = new THREE.Color('#e8b84b');
const GOLD_CLOTH = new THREE.Color('#f4c438');
const GOLD_TRIM = new THREE.Color('#fff2b2');

export type MvpBanner = ReturnType<typeof createMvpBanner>;

/** Create a 3D faceted flowing MVP banner mounted on the tower's corner parapet. */
export function createMvpBanner() {
  const group = new THREE.Group();
  group.name = 'mvp-banner';

  // Offset to the corner of the turret so the banner frames the tower without hiding its crystal.
  const mount = new THREE.Group();
  mount.position.set(0.36, 0, -0.36);
  mount.rotation.y = Math.PI * 0.25;
  group.add(mount);

  const poleMat = new THREE.MeshStandardMaterial({
    color: '#4e5563',
    roughness: 0.48,
    metalness: 0.45,
    flatShading: true,
  });
  const finialMat = new THREE.MeshStandardMaterial({
    color: '#e8b84b',
    roughness: 0.28,
    metalness: 0.5,
    emissive: '#a86b10',
    emissiveIntensity: 0.25,
    flatShading: true,
  });

  // Base socket collar
  const socket = new THREE.Mesh(new THREE.CylinderGeometry(0.065, 0.085, 0.1, 6), poleMat);
  socket.position.y = 0.05;
  mount.add(socket);

  // Vertical shaft
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.024, 0.032, 1.38, 6), poleMat);
  pole.position.y = 0.72;
  mount.add(pole);

  // Horizontal crossbar
  const bar = new THREE.Mesh(
    new THREE.CylinderGeometry(0.018, 0.018, 0.56, 6).rotateZ(Math.PI / 2),
    finialMat,
  );
  bar.position.set(0.24, 1.28, 0);
  mount.add(bar);

  // Top faceted diamond finial
  const finial = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.09, 0).scale(0.8, 1.45, 0.8),
    finialMat,
  );
  finial.position.y = 1.5;
  mount.add(finial);

  // Flowing swallowtail pennant hanging from the crossbar
  const uniforms = {
    uTime: { value: 0 },
    uReduced: { value: 0 },
    uCloth: { value: CRIMSON_CLOTH.clone() },
    uTrim: { value: CRIMSON_TRIM.clone() },
    uGold: { value: 0 },
  };
  const cloth = new THREE.Mesh(
    swallowtailGeometry(),
    new THREE.ShaderMaterial({
      vertexShader: clothVertexShader,
      fragmentShader: clothFragmentShader,
      uniforms,
      side: THREE.DoubleSide,
    }),
  );
  cloth.position.set(0.26, 1.27, 0);
  mount.add(cloth);

  let isMaxed = false;

  return {
    group,
    get maxed() {
      return isMaxed;
    },
    /** Switch between crimson (building stacks) and gleaming royal gold (full stack / level 10+). */
    setMaxed(maxed: boolean) {
      isMaxed = maxed;
      uniforms.uCloth.value.copy(maxed ? GOLD_CLOTH : CRIMSON_CLOTH);
      uniforms.uTrim.value.copy(maxed ? GOLD_TRIM : CRIMSON_TRIM);
      uniforms.uGold.value = maxed ? 1 : 0;
      poleMat.color.set(maxed ? '#c99b32' : '#4e5563');
      finialMat.color.set(maxed ? '#ffe98a' : '#e8b84b');
      finialMat.emissive.set(maxed ? '#ffbb24' : '#a86b10');
      finialMat.emissiveIntensity = maxed ? 0.65 : 0.25;
    },
    frame(seconds: number, reducedMotion: boolean) {
      uniforms.uTime.value = seconds;
      uniforms.uReduced.value = reducedMotion ? 1 : 0;
      if (!reducedMotion) {
        finial.rotation.y = seconds * (isMaxed ? 2.2 : 1.0);
      }
    },
  };
}
