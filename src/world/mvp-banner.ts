import * as THREE from 'three';

// Persistent 3D faceted flowing MVP war-banners planted on towers that earned MVP stacks.
// - Levels 1..9 (I..IX): Crimson swallowtail pennant with crisp Roman numeral and gold trim.
// - Level 10+ (X, maxed): Upgraded taller gilded Royal Grand Banner with crowned starburst
//   finial, ornate gold filigree cloth, glowing 'X', and twin flowing side streamers.

const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'] as const;

export function romanNumeral(level: number): string {
  const clamped = Math.max(1, Math.min(10, Math.floor(level)));
  return ROMAN[clamped];
}

const clothVertexShader = /* glsl */ `
uniform float uTime;
uniform float uReduced;
uniform float uAmp;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  vUv = uv;
  // uv.y = 1.0 at the crossbar (pinned), 0.0 at the swallowtail tips (free).
  float free = 1.0 - uv.y;
  vec3 pos = position;
  if (uReduced < 0.5) {
    float wave1 = sin(uTime * 4.2 - free * 5.2 + uv.x * 2.4) * 0.11 * uAmp * free * free;
    float wave2 = cos(uTime * 2.8 - free * 3.4 - uv.x * 1.8) * 0.045 * uAmp * free;
    pos.z += wave1 + wave2;
    pos.x += sin(uTime * 3.1 - free * 3.8) * 0.03 * uAmp * free;
  }
  vec4 wp = modelMatrix * vec4(pos, 1.0);
  vWorldPos = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const clothFragmentShader = /* glsl */ `
uniform sampler2D uMap;
uniform float uGold;
varying vec2 vUv;
varying vec3 vWorldPos;

void main() {
  vec3 n = normalize(cross(dFdx(vWorldPos), dFdy(vWorldPos)));
  if (!gl_FrontFacing) n = -n;
  float key = max(0.0, dot(n, normalize(vec3(0.45, 0.85, 0.4))));
  float rim = max(0.0, dot(n, normalize(vec3(-0.6, 0.35, -0.5))));

  vec4 tex = texture2D(uMap, vUv);
  float spec = pow(key, 5.0) * (0.24 + 0.52 * uGold);
  vec3 lit = tex.rgb * (0.64 + key * 0.56 + rim * 0.26) + vec3(spec);
  gl_FragColor = vec4(lit, 1.0);
  #include <colorspace_fragment>
}`;

const bannerTextures = new Map<string, THREE.Texture>();
let fallbackTexture: THREE.DataTexture | null = null;

function bannerTexture(level: number): THREE.Texture {
  const maxed = level >= 10;
  const label = romanNumeral(level);
  const key = `${label}:${maxed ? 1 : 0}`;
  const cached = bannerTextures.get(key);
  if (cached) return cached;

  if (typeof document === 'undefined') {
    if (!fallbackTexture) {
      fallbackTexture = new THREE.DataTexture(new Uint8Array([220, 60, 60, 255]), 1, 1);
      fallbackTexture.needsUpdate = true;
    }
    return fallbackTexture;
  }

  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    if (!fallbackTexture) {
      fallbackTexture = new THREE.DataTexture(new Uint8Array([220, 60, 60, 255]), 1, 1);
      fallbackTexture.needsUpdate = true;
    }
    return fallbackTexture;
  }

  // Cloth gradient
  const grad = ctx.createLinearGradient(0, 0, 0, 256);
  if (maxed) {
    grad.addColorStop(0, '#ffe37a');
    grad.addColorStop(0.5, '#f2b82e');
    grad.addColorStop(1, '#c98514');
  } else {
    grad.addColorStop(0, '#e33b42');
    grad.addColorStop(0.65, '#ba222b');
    grad.addColorStop(1, '#8c1720');
  }
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 256);

  // Outer metallic border trim
  ctx.strokeStyle = maxed ? '#fff6cc' : '#ebc054';
  ctx.lineWidth = maxed ? 12 : 9;
  ctx.strokeRect(6, 6, 116, 244);

  if (maxed) {
    // Royal inner filigree frame & crimson-gold diamond crest behind 'X'
    ctx.strokeStyle = '#992222';
    ctx.lineWidth = 4;
    ctx.strokeRect(16, 16, 96, 200);

    ctx.fillStyle = '#a81e28';
    ctx.beginPath();
    ctx.moveTo(64, 40);
    ctx.lineTo(102, 102);
    ctx.lineTo(64, 164);
    ctx.lineTo(26, 102);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#fff3b8';
    ctx.lineWidth = 5;
    ctx.stroke();

    // Small golden crown motif above the crest
    ctx.fillStyle = '#fff5c2';
    ctx.beginPath();
    ctx.moveTo(42, 34);
    ctx.lineTo(48, 18);
    ctx.lineTo(56, 28);
    ctx.lineTo(64, 14);
    ctx.lineTo(72, 28);
    ctx.lineTo(80, 18);
    ctx.lineTo(86, 34);
    ctx.closePath();
    ctx.fill();
  } else {
    // Subtle dark-crimson diamond backing so the gold Roman numeral pops sharply
    ctx.fillStyle = 'rgba(55, 10, 16, 0.45)';
    ctx.beginPath();
    ctx.moveTo(64, 48);
    ctx.lineTo(100, 102);
    ctx.lineTo(64, 156);
    ctx.lineTo(28, 102);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = '#ebc054';
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  // Bold centered Roman numeral (I .. X)
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const fontSize = label.length >= 4 ? 38 : label.length === 3 ? 46 : label.length === 2 ? 54 : 62;
  ctx.font = `900 ${fontSize}px Georgia, "Times New Roman", serif`;
  ctx.lineWidth = 6;
  ctx.strokeStyle = maxed ? '#6e1418' : '#3a0b10';
  ctx.strokeText(label, 64, 104);
  ctx.fillStyle = maxed ? '#fff9d6' : '#ffe68c';
  ctx.fillText(label, 64, 104);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  bannerTextures.set(key, tex);
  return tex;
}

/** Build a swallowtail war-banner mesh hanging below y = 0. */
function swallowtailGeometry(w: number, h: number, notchDepth: number): THREE.BufferGeometry {
  const cols = 6;
  const rows = 6;
  const positions: number[] = [];
  const uvs: number[] = [];

  const pt = (ix: number, iy: number): [number, number, number, number, number] => {
    const u = ix / cols;
    const v = 1 - iy / rows; // 1 at crossbar, 0 at bottom tips
    const x = (u - 0.5) * w * (0.94 + 0.06 * v);
    const notch = (1 - Math.abs(u * 2 - 1)) * notchDepth;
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

/** Narrow flowing ribbon streamer for the maxed Royal Grand Banner. */
function streamerGeometry(): THREE.BufferGeometry {
  return swallowtailGeometry(0.085, 0.72, 0.14);
}

const STREAMER_TEX_CACHE: { tex?: THREE.DataTexture } = {};
function streamerTexture() {
  if (!STREAMER_TEX_CACHE.tex) {
    STREAMER_TEX_CACHE.tex = new THREE.DataTexture(new Uint8Array([216, 48, 52, 255]), 1, 1);
    STREAMER_TEX_CACHE.tex.colorSpace = THREE.SRGBColorSpace;
    STREAMER_TEX_CACHE.tex.needsUpdate = true;
  }
  return STREAMER_TEX_CACHE.tex;
}

export type MvpBanner = ReturnType<typeof createMvpBanner>;

/** Create a persistent 3D faceted flowing MVP banner mounted on the tower's corner parapet. */
export function createMvpBanner(initialLevel = 1) {
  const group = new THREE.Group();
  group.name = 'mvp-banner';

  const mount = new THREE.Group();
  mount.position.set(0.36, 0, -0.36);
  mount.rotation.y = Math.PI * 0.25;
  group.add(mount);

  const poleMat = new THREE.MeshStandardMaterial({
    color: '#4e5563',
    roughness: 0.45,
    metalness: 0.48,
    flatShading: true,
  });
  const finialMat = new THREE.MeshStandardMaterial({
    color: '#e8b84b',
    roughness: 0.24,
    metalness: 0.55,
    emissive: '#a86b10',
    emissiveIntensity: 0.28,
    flatShading: true,
  });
  const gemCoreMat = new THREE.MeshStandardMaterial({
    color: '#fff4b8',
    roughness: 0.15,
    metalness: 0.2,
    emissive: '#ffbb22',
    emissiveIntensity: 0.9,
    flatShading: true,
  });

  // Base socket collar
  const socket = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.09, 0.11, 8), poleMat);
  socket.position.y = 0.055;
  mount.add(socket);

  // Vertical shaft (scales taller when maxed)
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

  // Standard diamond finial (levels 1-9)
  const stdFinial = new THREE.Mesh(
    new THREE.OctahedronGeometry(0.09, 0).scale(0.8, 1.45, 0.8),
    finialMat,
  );
  stdFinial.position.y = 1.5;
  mount.add(stdFinial);

  // Upgraded Royal Crowned Starburst Finial + Twin Streamers (level 10 / maxed)
  const royalGroup = new THREE.Group();
  royalGroup.visible = false;
  mount.add(royalGroup);

  const royalFinial = new THREE.Group();
  royalFinial.position.y = 1.72;
  royalGroup.add(royalFinial);
  // Central glowing crystal core + 4-pointed golden royal starburst halo
  royalFinial.add(new THREE.Mesh(new THREE.OctahedronGeometry(0.11, 0), gemCoreMat));
  for (let i = 0; i < 4; i++) {
    const spike = new THREE.Mesh(new THREE.ConeGeometry(0.042, 0.24, 4), finialMat);
    spike.rotation.z = (i * Math.PI) / 2;
    spike.position.set(
      Math.cos((i * Math.PI) / 2 + Math.PI / 2) * 0.14,
      Math.sin((i * Math.PI) / 2 + Math.PI / 2) * 0.14,
      0,
    );
    royalFinial.add(spike);
  }
  // Ornate gold base pedestal ring on maxed banner
  const royalPedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.13, 0.12, 8), finialMat);
  royalPedestal.position.y = 0.06;
  royalGroup.add(royalPedestal);
  // Crossbar end-cap gems
  for (const x of [-0.04, 0.62]) {
    const cap = new THREE.Mesh(new THREE.OctahedronGeometry(0.055, 0), finialMat);
    cap.position.set(x, 1.48, 0);
    royalGroup.add(cap);
  }

  // Main flowing swallowtail pennant
  const uniforms = {
    uTime: { value: 0 },
    uReduced: { value: 0 },
    uAmp: { value: 1 },
    uMap: { value: bannerTexture(initialLevel) },
    uGold: { value: 0 },
  };
  const clothMat = new THREE.ShaderMaterial({
    vertexShader: clothVertexShader,
    fragmentShader: clothFragmentShader,
    uniforms,
    side: THREE.DoubleSide,
  });
  const stdCloth = new THREE.Mesh(swallowtailGeometry(0.44, 0.86, 0.22), clothMat);
  stdCloth.position.set(0.26, 1.27, 0);
  mount.add(stdCloth);

  const royalCloth = new THREE.Mesh(swallowtailGeometry(0.56, 1.06, 0.28), clothMat);
  royalCloth.position.set(0.3, 1.47, 0);
  royalGroup.add(royalCloth);

  // Twin crimson-gold side streamers on maxed banner
  const streamerUniforms = {
    uTime: { value: 0 },
    uReduced: { value: 0 },
    uAmp: { value: 1.4 },
    uMap: { value: streamerTexture() },
    uGold: { value: 0.35 },
  };
  const streamerMat = new THREE.ShaderMaterial({
    vertexShader: clothVertexShader,
    fragmentShader: clothFragmentShader,
    uniforms: streamerUniforms,
    side: THREE.DoubleSide,
  });
  const sGeo = streamerGeometry();
  for (const x of [0.0, 0.6]) {
    const s = new THREE.Mesh(sGeo, streamerMat);
    s.position.set(x, 1.46, 0.01);
    royalGroup.add(s);
  }

  let currentLevel = -1;
  let isMaxed = false;

  function setLevel(level: number) {
    const clamped = Math.max(1, Math.min(10, Math.floor(level)));
    if (clamped === currentLevel) return;
    currentLevel = clamped;
    isMaxed = clamped >= 10;

    uniforms.uMap.value = bannerTexture(clamped);
    uniforms.uGold.value = isMaxed ? 1 : 0;

    stdCloth.visible = !isMaxed;
    stdFinial.visible = !isMaxed;
    royalGroup.visible = isMaxed;

    pole.scale.y = isMaxed ? 1.16 : 1;
    pole.position.y = isMaxed ? 0.82 : 0.72;
    bar.scale.x = isMaxed ? 1.2 : 1;
    bar.position.set(isMaxed ? 0.29 : 0.24, isMaxed ? 1.48 : 1.28, 0);

    poleMat.color.set(isMaxed ? '#c99b32' : '#4e5563');
    finialMat.color.set(isMaxed ? '#ffe98a' : '#e8b84b');
    finialMat.emissive.set(isMaxed ? '#ffbb24' : '#a86b10');
    finialMat.emissiveIntensity = isMaxed ? 0.7 : 0.28;
  }

  setLevel(initialLevel);

  return {
    group,
    get level() {
      return currentLevel;
    },
    get maxed() {
      return isMaxed;
    },
    setLevel,
    setMaxed(maxed: boolean) {
      setLevel(maxed ? 10 : 1);
    },
    frame(seconds: number, reducedMotion: boolean) {
      uniforms.uTime.value = seconds;
      uniforms.uReduced.value = reducedMotion ? 1 : 0;
      streamerUniforms.uTime.value = seconds + 0.6;
      streamerUniforms.uReduced.value = reducedMotion ? 1 : 0;
      if (!reducedMotion) {
        stdFinial.rotation.y = seconds * 1.1;
        royalFinial.rotation.y = seconds * 2.2;
      }
    },
  };
}
