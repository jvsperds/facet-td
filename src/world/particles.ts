import * as THREE from 'three';

// Single-draw-call GPU combat particle pool.
// Every particle's trajectory, gravity, drag, size taper and alpha fade are evaluated in the
// vertex shader from a single uTime uniform. The CPU only writes newly spawned particles into
// a ring buffer and uploads the dirty slice, keeping idle and steady-state frames near 0 ms.

export type ParticlePreset = 'spark' | 'splinter' | 'frost' | 'venom' | 'ember' | 'muzzle';

const MAX_PARTICLES = 1800;

const vertexShader = /* glsl */ `
attribute vec3 aVel;
attribute vec3 aColor;
attribute vec4 aMeta; // x: born, y: life, z: size, w: gravity
uniform float uTime;
uniform float uPixelRatio;
varying vec3 vColor;
varying float vAlpha;

void main() {
  float age = uTime - aMeta.x;
  float life = aMeta.y;
  if (life <= 0.0 || age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    vAlpha = 0.0;
    vColor = vec3(0.0);
    return;
  }
  float t = age / life;
  // Exponential-like drag approximation without exp(): smooth velocity decay.
  float dragT = age / (1.0 + age * 1.4);
  vec3 pos = position + aVel * dragT;
  pos.y -= 0.5 * aMeta.w * age * age;
  pos.y = max(pos.y, 0.03);
  vColor = aColor;
  vAlpha = (1.0 - t) * (1.0 - t * 0.45);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
  gl_PointSize = max(1.5, aMeta.z * (1.0 - t * 0.55) * uPixelRatio);
}`;

const fragmentShader = /* glsl */ `
varying vec3 vColor;
varying float vAlpha;

void main() {
  vec2 uv = gl_PointCoord * 2.0 - 1.0;
  float d2 = dot(uv, uv);
  if (d2 > 1.0) discard;
  float glow = (1.0 - d2) * (1.0 - d2);
  vec3 col = mix(vColor, vec3(1.0), glow * 0.45);
  gl_FragColor = vec4(col, vAlpha * glow);
  #include <colorspace_fragment>
}`;

export type ParticlePool = ReturnType<typeof createParticlePool>;

export function createParticlePool(scene: THREE.Scene) {
  const positions = new Float32Array(MAX_PARTICLES * 3);
  const velocities = new Float32Array(MAX_PARTICLES * 3);
  const colors = new Float32Array(MAX_PARTICLES * 3);
  const meta = new Float32Array(MAX_PARTICLES * 4); // born, life, size, gravity

  const posAttr = new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
  const velAttr = new THREE.BufferAttribute(velocities, 3).setUsage(THREE.DynamicDrawUsage);
  const colAttr = new THREE.BufferAttribute(colors, 3).setUsage(THREE.DynamicDrawUsage);
  const metaAttr = new THREE.BufferAttribute(meta, 4).setUsage(THREE.DynamicDrawUsage);

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', posAttr);
  geometry.setAttribute('aVel', velAttr);
  geometry.setAttribute('aColor', colAttr);
  geometry.setAttribute('aMeta', metaAttr);
  geometry.setDrawRange(0, 0);

  const uniforms = {
    uTime: { value: 0 },
    uPixelRatio: {
      value: typeof devicePixelRatio === 'number' ? Math.min(devicePixelRatio, 2) : 1,
    },
  };
  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const points = new THREE.Points(geometry, material);
  points.name = 'combat-particles';
  points.frustumCulled = false;
  points.renderOrder = 7;
  points.visible = false;
  scene.add(points);

  let clock = 0;
  let cursor = 0;
  let used = 0;
  let cap = MAX_PARTICLES;
  let density = 1;
  let dirtyLo = MAX_PARTICLES;
  let dirtyHi = 0;
  let latestExpiry = 0;
  let seed = 1337;

  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };

  function write(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    r: number,
    g: number,
    b: number,
    life: number,
    size: number,
    gravity: number,
  ) {
    const i = cursor;
    cursor = (cursor + 1) % cap;
    if (used < cap) used++;
    const i3 = i * 3;
    const i4 = i * 4;
    positions[i3] = x;
    positions[i3 + 1] = y;
    positions[i3 + 2] = z;
    velocities[i3] = vx;
    velocities[i3 + 1] = vy;
    velocities[i3 + 2] = vz;
    colors[i3] = r;
    colors[i3 + 1] = g;
    colors[i3 + 2] = b;
    meta[i4] = clock;
    meta[i4 + 1] = life;
    meta[i4 + 2] = size;
    meta[i4 + 3] = gravity;
    if (i < dirtyLo) dirtyLo = i;
    if (i + 1 > dirtyHi) dirtyHi = i + 1;
    const expiry = clock + life;
    if (expiry > latestExpiry) latestExpiry = expiry;
  }

  function flushDirty() {
    if (dirtyLo >= dirtyHi) return;
    const count = dirtyHi - dirtyLo;
    for (const attr of [posAttr, velAttr, colAttr, metaAttr]) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(dirtyLo * attr.itemSize, count * attr.itemSize);
      attr.needsUpdate = true;
    }
    geometry.setDrawRange(0, used);
    dirtyLo = MAX_PARTICLES;
    dirtyHi = 0;
  }

  return {
    mesh: points,

    setQuality(tier: 'high' | 'low') {
      cap = tier === 'low' ? 600 : MAX_PARTICLES;
      density = tier === 'low' ? 0.5 : 1;
      if (cursor >= cap) cursor = 0;
      if (used > cap) {
        used = cap;
        geometry.setDrawRange(0, used);
      }
    },

    /** Spawn a themed burst of GPU particles at `origin`. Zero per-frame allocations. */
    burst(
      origin: THREE.Vector3,
      color: THREE.Color,
      preset: ParticlePreset,
      count: number,
      scale = 1,
    ) {
      const n = Math.max(1, Math.round(count * density));
      const r = color.r;
      const g = color.g;
      const b = color.b;
      for (let k = 0; k < n; k++) {
        const theta = rand() * Math.PI * 2;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);
        let speed = 1.6 + rand() * 1.8;
        let vy = 0.8 + rand() * 1.6;
        let life = 0.24 + rand() * 0.2;
        let size = (4.5 + rand() * 3.5) * scale;
        let gravity = 5.5;
        let ox = origin.x;
        let oy = origin.y;
        let oz = origin.z;

        switch (preset) {
          case 'spark':
            speed = (2.2 + rand() * 2.4) * scale;
            vy = (1.2 + rand() * 2.2) * scale;
            life = 0.18 + rand() * 0.16;
            size = (4.2 + rand() * 2.8) * scale;
            gravity = 6.5;
            break;
          case 'splinter':
            speed = (1.8 + rand() * 1.8) * scale;
            vy = (1.4 + rand() * 1.8) * scale;
            life = 0.26 + rand() * 0.2;
            size = (5.2 + rand() * 3.2) * scale;
            gravity = 9.0;
            break;
          case 'frost':
            speed = (0.7 + rand() * 1.1) * scale;
            vy = (0.35 + rand() * 0.8) * scale;
            life = 0.34 + rand() * 0.24;
            size = (5.0 + rand() * 3.5) * scale;
            gravity = 1.2;
            break;
          case 'venom':
            speed = (0.8 + rand() * 1.2) * scale;
            vy = (1.1 + rand() * 1.5) * scale;
            life = 0.32 + rand() * 0.24;
            size = (5.5 + rand() * 3.5) * scale;
            gravity = 4.2;
            break;
          case 'ember':
            speed = (0.9 + rand() * 1.4) * scale;
            vy = (1.5 + rand() * 2.0) * scale;
            life = 0.35 + rand() * 0.28;
            size = (5.0 + rand() * 3.5) * scale;
            gravity = -1.6; // embers drift upward
            break;
          case 'muzzle':
            speed = (0.5 + rand() * 0.9) * scale;
            vy = (0.3 + rand() * 0.7) * scale;
            life = 0.12 + rand() * 0.1;
            size = (4.0 + rand() * 2.5) * scale;
            gravity = 0.5;
            ox += (rand() - 0.5) * 0.12;
            oy += (rand() - 0.5) * 0.12;
            oz += (rand() - 0.5) * 0.12;
            break;
        }
        const tint = 0.85 + rand() * 0.3;
        write(
          ox,
          oy,
          oz,
          cosT * speed,
          vy,
          sinT * speed,
          Math.min(1, r * tint),
          Math.min(1, g * tint),
          Math.min(1, b * tint),
          life,
          size,
          gravity,
        );
      }
    },

    frame(dt: number, reducedMotion: boolean) {
      clock += dt;
      uniforms.uTime.value = clock;
      if (reducedMotion || clock > latestExpiry || used === 0) {
        points.visible = false;
        // Still clear dirty range if anything was queued under reduced motion.
        dirtyLo = MAX_PARTICLES;
        dirtyHi = 0;
        return;
      }
      flushDirty();
      points.visible = true;
    },

    clear() {
      meta.fill(0);
      metaAttr.clearUpdateRanges();
      metaAttr.needsUpdate = true;
      used = 0;
      cursor = 0;
      latestExpiry = 0;
      dirtyLo = MAX_PARTICLES;
      dirtyHi = 0;
      geometry.setDrawRange(0, 0);
      points.visible = false;
    },

    get activeCount() {
      if (!points.visible || used === 0) return 0;
      let n = 0;
      for (let i = 0; i < used; i++) {
        const born = meta[i * 4];
        const life = meta[i * 4 + 1];
        if (life > 0 && clock >= born && clock < born + life) n++;
      }
      return n;
    },
  };
}
