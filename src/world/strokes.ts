import * as THREE from 'three';

// Glow strokes: camera-facing ribbons and dots drawn from one preallocated buffer, so
// every beam, bolt, trail and flare on screen is a single draw call. Each vertex carries its
// colour with alpha and where it sits across the ribbon; the fragment fades to the edges, which
// gives the soft glow GemTD draws with wide translucent canvas strokes.

const MAX_QUADS = 6000;

const vertexShader = /* glsl */ `
attribute vec4 rgba;
attribute vec2 st;
varying vec4 vColor;
varying vec2 vSt;
void main() {
  vColor = rgba;
  vSt = st;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const fragmentShader = /* glsl */ `
varying vec4 vColor;
varying vec2 vSt;
void main() {
  vec2 a = abs(vSt);
  // Diamond (L1) falloff: ribbons stay razor-edged prismatic beams; flares read as cut diamonds.
  float diamond = clamp(1.0 - (a.x + a.y), 0.0, 1.0);
  // Subtle 4-point crystal star glint on flares (when vSt.y != 0).
  float starH = clamp(1.0 - a.y * 4.5, 0.0, 1.0) * clamp(1.0 - a.x, 0.0, 1.0);
  float starV = clamp(1.0 - a.x * 4.5, 0.0, 1.0) * clamp(1.0 - a.y, 0.0, 1.0);
  float star = max(starH, starV) * step(0.001, a.y) * 0.65;
  float glow = max(diamond * diamond * (1.8 - 0.8 * diamond), star);
  if (glow <= 0.005) discard;
  vec3 col = mix(vColor.rgb, vec3(1.0), diamond * diamond * 0.35);
  gl_FragColor = vec4(col, vColor.a * glow);
  #include <colorspace_fragment>
}`;

export function createStrokes(scene: THREE.Scene) {
  const positions = new Float32Array(MAX_QUADS * 4 * 3);
  const colors = new Float32Array(MAX_QUADS * 4 * 4);
  const sts = new Float32Array(MAX_QUADS * 4 * 2);
  const indices = new Uint16Array(MAX_QUADS * 6);
  for (let i = 0; i < MAX_QUADS; i++) {
    const v = i * 4;
    const j = i * 6;
    indices[j] = v;
    indices[j + 1] = v + 1;
    indices[j + 2] = v + 2;
    indices[j + 3] = v;
    indices[j + 4] = v + 2;
    indices[j + 5] = v + 3;
  }
  const posAttr = new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
  const colAttr = new THREE.BufferAttribute(colors, 4).setUsage(THREE.DynamicDrawUsage);
  const stAttr = new THREE.BufferAttribute(sts, 2).setUsage(THREE.DynamicDrawUsage);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', posAttr);
  geometry.setAttribute('rgba', colAttr);
  geometry.setAttribute('st', stAttr);
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.setDrawRange(0, 0);
  const mesh = new THREE.Mesh(
    geometry,
    new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    }),
  );
  mesh.name = 'combat-strokes';
  mesh.frustumCulled = false;
  mesh.renderOrder = 6;
  mesh.visible = false;
  scene.add(mesh);

  let quads = 0;
  let drawn = 0;
  const forward = new THREE.Vector3(0, -1, 0);
  const up = new THREE.Vector3(0, 0, -1);
  const along = new THREE.Vector3();
  const side = new THREE.Vector3();
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const d = new THREE.Vector3();
  const lo = new THREE.Vector3();
  const hi = new THREE.Vector3();
  const right = new THREE.Vector3();

  function corner(
    n: number,
    p: THREE.Vector3,
    col: THREE.Color,
    alpha: number,
    s: number,
    t: number,
  ) {
    positions[n * 3] = p.x;
    positions[n * 3 + 1] = p.y;
    positions[n * 3 + 2] = p.z;
    colors[n * 4] = col.r;
    colors[n * 4 + 1] = col.g;
    colors[n * 4 + 2] = col.b;
    colors[n * 4 + 3] = alpha;
    sts[n * 2] = s;
    sts[n * 2 + 1] = t;
  }

  /** One ribbon segment from `from` (width `wa`) to `to` (width `wb`); `cap` softens its ends. */
  function quad(
    from: THREE.Vector3,
    to: THREE.Vector3,
    wa: number,
    wb: number,
    color: THREE.Color,
    alpha: number,
    alphaB = alpha,
    cap: [number, number] = [0, 0],
    sideOverride?: THREE.Vector3,
  ) {
    if (quads >= MAX_QUADS || alpha + alphaB <= 0.004) return;
    if (sideOverride) side.copy(sideOverride);
    else {
      along.subVectors(to, from);
      side.crossVectors(along, forward);
      if (side.lengthSq() < 1e-8) side.set(1, 0, 0);
      side.normalize();
    }
    const n = quads++ * 4;
    a.copy(from).addScaledVector(side, -wa / 2);
    b.copy(from).addScaledVector(side, wa / 2);
    c.copy(to).addScaledVector(side, wb / 2);
    d.copy(to).addScaledVector(side, -wb / 2);
    corner(n, a, color, alpha, -1, cap[0]);
    corner(n + 1, b, color, alpha, 1, cap[0]);
    corner(n + 2, c, color, alphaB, 1, cap[1]);
    corner(n + 3, d, color, alphaB, -1, cap[1]);
  }

  return {
    mesh,
    /** Start a frame: face the ribbons toward `camera` and clear the buffer. */
    begin(camera?: THREE.Camera) {
      quads = 0;
      if (camera) {
        camera.getWorldDirection(forward);
        up.set(0, 1, 0).applyQuaternion(camera.quaternion);
      }
    },
    quad,
    /** A ribbon through `points`; width and alpha may change along it (0 to 1). */
    line(
      points: THREE.Vector3[],
      width: number | ((s: number) => number),
      color: THREE.Color,
      alpha: number | ((s: number) => number),
      length = points.length,
    ) {
      const last = length - 1;
      if (last <= 0) return;
      const wFn = typeof width === 'function' ? width : null;
      const aFn = typeof alpha === 'function' ? alpha : null;
      const wNum = wFn ? 0 : (width as number);
      const aNum = aFn ? 0 : (alpha as number);
      for (let i = 0; i < last; i++) {
        const s0 = i / last;
        const s1 = (i + 1) / last;
        quad(
          points[i],
          points[i + 1],
          wFn ? wFn(s0) : wNum,
          wFn ? wFn(s1) : wNum,
          color,
          aFn ? aFn(s0) : aNum,
          aFn ? aFn(s1) : aNum,
        );
      }
    },
    /** A round glow of radius `r` facing the camera. */
    dot(p: THREE.Vector3, r: number, color: THREE.Color, alpha: number) {
      right.crossVectors(up, forward).normalize();
      quad(
        lo.copy(p).addScaledVector(up, -r),
        hi.copy(p).addScaledVector(up, r),
        2 * r,
        2 * r,
        color,
        alpha,
        alpha,
        [-1, 1],
        right,
      );
    },
    end() {
      geometry.setDrawRange(0, quads * 6);
      mesh.visible = quads > 0;
      if (!quads && !drawn) return;
      // Upload only the vertices in use (4 per quad): avoids touching the idle tail of the buffer.
      if (quads > 0) {
        const verts = quads * 4;
        posAttr.clearUpdateRanges();
        posAttr.addUpdateRange(0, verts * 3);
        posAttr.needsUpdate = true;
        colAttr.clearUpdateRanges();
        colAttr.addUpdateRange(0, verts * 4);
        colAttr.needsUpdate = true;
        stAttr.clearUpdateRanges();
        stAttr.addUpdateRange(0, verts * 2);
        stAttr.needsUpdate = true;
      }
      drawn = quads;
    },
    get count() {
      return quads;
    },
  };
}
