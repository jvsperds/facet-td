import * as THREE from 'three';

// Single-draw-call GPU 3D faceted crystal particle pool.
// Each particle is a flat-shaded 3D crystal shard (InstancedBufferGeometry, 8 tris) whose
// trajectory, gravity, drag, 3D tumbling rotation, scale taper and facet lighting are evaluated
// entirely in the shader from a single uTime uniform. The CPU only writes newly spawned shards
// into a ring buffer and uploads the dirty slice.

export type ParticlePreset = 'spark' | 'splinter' | 'frost' | 'venom' | 'ember' | 'muzzle';

const MAX_PARTICLES = 1600;

const vertexShader = /* glsl */ `
attribute vec3 aOrigin;
attribute vec3 aVel;
attribute vec3 aColor;
attribute vec4 aMeta;  // x: born, y: life, z: size, w: gravity
attribute vec4 aShape; // x,y,z: shard aspect scale, w: tumble speed
uniform float uTime;
varying vec3 vColor;
varying vec3 vNormal;
varying float vAlpha;

mat3 rotAxis(vec3 axis, float a) {
  float c = cos(a);
  float s = sin(a);
  float t = 1.0 - c;
  return mat3(
    t * axis.x * axis.x + c,          t * axis.x * axis.y - s * axis.z, t * axis.x * axis.z + s * axis.y,
    t * axis.x * axis.y + s * axis.z, t * axis.y * axis.y + c,          t * axis.y * axis.z - s * axis.x,
    t * axis.x * axis.z - s * axis.y, t * axis.y * axis.z + s * axis.x, t * axis.z * axis.z + c
  );
}

void main() {
  float age = uTime - aMeta.x;
  float life = aMeta.y;
  if (life <= 0.0 || age < 0.0 || age >= life) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    vAlpha = 0.0;
    vColor = vec3(0.0);
    vNormal = vec3(0.0, 1.0, 0.0);
    return;
  }
  float t = age / life;
  float dragT = age / (1.0 + age * 1.45);
  vec3 worldPos = aOrigin + aVel * dragT;
  worldPos.y -= 0.5 * aMeta.w * age * age;
  worldPos.y = max(worldPos.y, 0.03);

  // Align initial shard axis loosely with velocity, then tumble crisply in 3D.
  vec3 axis = normalize(vec3(aVel.z + 0.37, aVel.x - 0.51, aVel.y + 0.29));
  float phase = dot(aOrigin, vec3(7.13, 13.7, 5.31));
  mat3 rot = rotAxis(axis, phase + age * aShape.w);

  float shrink = 1.0 - t * t * 0.85;
  vec3 localPos = rot * (position * aShape.xyz * (aMeta.z * shrink));
  vNormal = normalize(rot * normal);
  vColor = aColor;
  vAlpha = 1.0 - t * t;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(worldPos + localPos, 1.0);
}`;

const fragmentShader = /* glsl */ `
varying vec3 vColor;
varying vec3 vNormal;
varying float vAlpha;

void main() {
  if (vAlpha <= 0.01) discard;
  vec3 n = normalize(vNormal);
  // Crisp faceted crystal lighting matching the cavern arena key + cool rim.
  float key = max(0.0, dot(n, normalize(vec3(0.45, 0.85, 0.4))));
  float rim = max(0.0, dot(n, normalize(vec3(-0.6, 0.35, -0.5))));
  float spec = pow(key, 6.0);
  vec3 lit = vColor * (0.62 + key * 0.65 + rim * 0.28) + vec3(spec * 0.75);
  gl_FragColor = vec4(lit, vAlpha);
  #include <colorspace_fragment>
}`;

export type ParticlePool = ReturnType<typeof createParticlePool>;

export function createParticlePool(scene: THREE.Scene) {
  // Base 3D faceted crystal shard (8 flat-shaded triangles).
  const base = new THREE.OctahedronGeometry(0.11, 0);
  base.computeVertexNormals();

  const origins = new Float32Array(MAX_PARTICLES * 3);
  const velocities = new Float32Array(MAX_PARTICLES * 3);
  const colors = new Float32Array(MAX_PARTICLES * 3);
  const meta = new Float32Array(MAX_PARTICLES * 4); // born, life, size, gravity
  const shapes = new Float32Array(MAX_PARTICLES * 4); // sx, sy, sz, spinSpeed

  const origAttr = new THREE.InstancedBufferAttribute(origins, 3).setUsage(THREE.DynamicDrawUsage);
  const velAttr = new THREE.InstancedBufferAttribute(velocities, 3).setUsage(
    THREE.DynamicDrawUsage,
  );
  const colAttr = new THREE.InstancedBufferAttribute(colors, 3).setUsage(THREE.DynamicDrawUsage);
  const metaAttr = new THREE.InstancedBufferAttribute(meta, 4).setUsage(THREE.DynamicDrawUsage);
  const shapeAttr = new THREE.InstancedBufferAttribute(shapes, 4).setUsage(THREE.DynamicDrawUsage);

  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute('position', base.getAttribute('position'));
  geometry.setAttribute('normal', base.getAttribute('normal'));
  geometry.setAttribute('aOrigin', origAttr);
  geometry.setAttribute('aVel', velAttr);
  geometry.setAttribute('aColor', colAttr);
  geometry.setAttribute('aMeta', metaAttr);
  geometry.setAttribute('aShape', shapeAttr);
  geometry.instanceCount = 0;

  const uniforms = {
    uTime: { value: 0 },
  };
  const material = new THREE.ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    depthWrite: false,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'combat-particles';
  mesh.frustumCulled = false;
  mesh.renderOrder = 7;
  mesh.visible = false;
  scene.add(mesh);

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
    sx: number,
    sy: number,
    sz: number,
    spin: number,
  ) {
    const i = cursor;
    cursor = (cursor + 1) % cap;
    if (used < cap) used++;
    const i3 = i * 3;
    const i4 = i * 4;
    origins[i3] = x;
    origins[i3 + 1] = y;
    origins[i3 + 2] = z;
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
    shapes[i4] = sx;
    shapes[i4 + 1] = sy;
    shapes[i4 + 2] = sz;
    shapes[i4 + 3] = spin;
    if (i < dirtyLo) dirtyLo = i;
    if (i + 1 > dirtyHi) dirtyHi = i + 1;
    const expiry = clock + life;
    if (expiry > latestExpiry) latestExpiry = expiry;
  }

  function flushDirty() {
    if (dirtyLo >= dirtyHi) return;
    const count = dirtyHi - dirtyLo;
    for (const attr of [origAttr, velAttr, colAttr, metaAttr, shapeAttr]) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(dirtyLo * attr.itemSize, count * attr.itemSize);
      attr.needsUpdate = true;
    }
    geometry.instanceCount = used;
    dirtyLo = MAX_PARTICLES;
    dirtyHi = 0;
  }

  return {
    mesh,

    setQuality(tier: 'high' | 'low') {
      cap = tier === 'low' ? 600 : MAX_PARTICLES;
      density = tier === 'low' ? 0.5 : 1;
      if (cursor >= cap) cursor = 0;
      if (used > cap) {
        used = cap;
        geometry.instanceCount = used;
      }
    },

    /** Spawn a themed burst of 3D faceted crystal shards at `origin`. Zero per-frame allocations. */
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
        let life = 0.26 + rand() * 0.2;
        let size = (0.75 + rand() * 0.55) * scale;
        let gravity = 6.0;
        let sx = 0.7;
        let sy = 1.5;
        let sz = 0.7;
        let spin = (rand() > 0.5 ? 1 : -1) * (8 + rand() * 10);
        let ox = origin.x;
        let oy = origin.y;
        let oz = origin.z;

        switch (preset) {
          case 'spark':
            // Razor-thin electric crystal needles bursting fast.
            speed = (2.4 + rand() * 2.4) * scale;
            vy = (1.1 + rand() * 2.1) * scale;
            life = 0.2 + rand() * 0.16;
            size = (0.7 + rand() * 0.5) * scale;
            gravity = 6.5;
            sx = 0.35;
            sy = 2.3;
            sz = 0.35;
            spin *= 1.5;
            break;
          case 'splinter':
            // Chunky fractured gem/armor shards tumbling heavily.
            speed = (1.8 + rand() * 1.9) * scale;
            vy = (1.5 + rand() * 1.9) * scale;
            life = 0.28 + rand() * 0.22;
            size = (0.85 + rand() * 0.55) * scale;
            gravity = 9.5;
            sx = 0.75;
            sy = 1.65;
            sz = 0.55;
            break;
          case 'frost':
            // Wide flat crystalline ice flakes drifting gently.
            speed = (0.8 + rand() * 1.2) * scale;
            vy = (0.4 + rand() * 0.9) * scale;
            life = 0.38 + rand() * 0.24;
            size = (0.85 + rand() * 0.55) * scale;
            gravity = 1.4;
            sx = 1.35;
            sy = 0.32;
            sz = 1.35;
            spin *= 0.6;
            break;
          case 'venom':
            // Faceted toxic crystal spores popping outward.
            speed = (0.9 + rand() * 1.3) * scale;
            vy = (1.2 + rand() * 1.6) * scale;
            life = 0.34 + rand() * 0.24;
            size = (0.8 + rand() * 0.5) * scale;
            gravity = 4.6;
            sx = 0.95;
            sy = 1.15;
            sz = 0.95;
            break;
          case 'ember':
            // Angular rising molten crystal cinders.
            speed = (0.9 + rand() * 1.4) * scale;
            vy = (1.5 + rand() * 2.1) * scale;
            life = 0.36 + rand() * 0.28;
            size = (0.75 + rand() * 0.5) * scale;
            gravity = -1.8;
            sx = 0.65;
            sy = 1.35;
            sz = 0.65;
            break;
          case 'muzzle':
            // Tight burst of launch crystal glints at the emitter tip.
            speed = (0.6 + rand() * 1.0) * scale;
            vy = (0.3 + rand() * 0.7) * scale;
            life = 0.14 + rand() * 0.1;
            size = (0.55 + rand() * 0.35) * scale;
            gravity = 0.8;
            sx = 0.45;
            sy = 1.8;
            sz = 0.45;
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
          sx,
          sy,
          sz,
          spin,
        );
      }
    },

    frame(dt: number, reducedMotion: boolean) {
      clock += dt;
      uniforms.uTime.value = clock;
      if (reducedMotion || clock > latestExpiry || used === 0) {
        mesh.visible = false;
        dirtyLo = MAX_PARTICLES;
        dirtyHi = 0;
        return;
      }
      flushDirty();
      mesh.visible = true;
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
      geometry.instanceCount = 0;
      mesh.visible = false;
    },

    get activeCount() {
      if (!mesh.visible || used === 0) return 0;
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
