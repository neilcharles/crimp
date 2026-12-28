import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { mulberry32 } from './random.js';

const TAU = Math.PI * 2;

/** Paints a cut-out texture. See-through pixels get the average colour too, so edges don't pick up a dark fringe. */
function paint(width, height, draw) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.lineCap = 'round';
  draw(ctx);
  const { data } = ctx.getImageData(0, 0, width, height);
  const sum = [0, 0, 0];
  let n = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 200) { n++; for (let c = 0; c < 3; c++) sum[c] += data[i + c]; }
  for (let i = 0; i < data.length; i += 4) if (data[i + 3] < 40) for (let c = 0; c < 3; c++) data[i + c] = sum[c] / n;
  const t = new THREE.DataTexture(new Uint8Array(data.buffer), width, height);
  t.colorSpace = THREE.SRGBColorSpace;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

/** A spruce branch: a stem from the left edge to the right, with twigs swept forward and needles on everything. */
function branchTexture(rng) {
  return paint(256, 128, (ctx) => {
    const needles = (x0, y0, x1, y1, length) => {
      const a = Math.atan2(y1 - y0, x1 - x0), d = Math.hypot(x1 - x0, y1 - y0);
      for (let s = 0; s < d; s += 2.3) {
        for (const side of [-1, 1]) {
          const b = a + side * (0.6 + rng() * 0.5), l = length * (0.7 + rng() * 0.5) * (1 - 0.5 * s / d);
          const x = x0 + Math.cos(a) * s, y = y0 + Math.sin(a) * s;
          ctx.strokeStyle = `hsl(${72 + rng() * 34}, ${15 + rng() * 14}%, ${13 + rng() * 15}%)`;
          ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + Math.cos(b) * l, y + Math.sin(b) * l); ctx.stroke();
        }
      }
    };
    for (let x = 14; x < 232; x += 15 + rng() * 9) {
      for (const side of [-1, 1]) {
        const l = (58 * Math.pow(1 - x / 262, 0.7) + 6) * (0.75 + rng() * 0.35), a = side * (0.85 + rng() * 0.25);
        const x1 = x + Math.cos(a) * l, y1 = 64 + Math.sin(a) * l;
        ctx.strokeStyle = '#4b3a28'; ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(x, 64); ctx.lineTo(x1, y1); ctx.stroke();
        needles(x, 64, x1, y1, 8);
      }
    }
    ctx.strokeStyle = '#4b3a28'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(0, 64); ctx.lineTo(236, 64); ctx.stroke();
    needles(20, 64, 248, 64, 10);
  });
}

/** A tuft of dry mountain grass, rooted along the bottom edge. */
function grassTexture(rng) {
  return paint(128, 128, (ctx) => {
    for (let i = 0; i < 120; i++) {
      const x = 64 + (rng() - 0.5) * 60, lean = (x - 64) * 0.7 + (rng() - 0.5) * 40, h = 50 + rng() * 66;
      ctx.strokeStyle = `hsl(${40 + rng() * 26}, ${18 + rng() * 16}%, ${20 + rng() * 22}%)`;
      ctx.lineWidth = 1.2 + rng() * 1.2;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.quadraticCurveTo(x + lean * 0.2, h * 0.6, x + lean, h); ctx.stroke();
    }
  });
}

/** Cut-out foliage: lit the same on both faces, and kept from thinning away as mipmaps blur it in the distance. */
function foliageMaterial(map, size) {
  const m = new THREE.MeshStandardMaterial({ map, vertexColors: true, roughness: 0.9, metalness: 0, side: THREE.DoubleSide, alphaTest: 0.45 });
  m.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <normal_fragment_begin>',
        THREE.ShaderChunk.normal_fragment_begin.replace('gl_FrontFacing ? 1.0 : - 1.0', '1.0'))
      .replace('#include <alphatest_fragment>', /* glsl */ `
        vec2 texel = vMapUv * vec2( ${size.map((v) => v.toFixed(1)).join(', ')} );
        float blur = max( 0.0, 0.5 * log2( max( dot( dFdx( texel ), dFdx( texel ) ), dot( dFdy( texel ), dFdy( texel ) ) ) ) );
        diffuseColor.a *= 1.0 + blur * 0.12;
        #include <alphatest_fragment>`);
  };
  m.customProgramCacheKey = () => 'foliage' + size;
  return m;
}

/** Collects quads into one geometry. */
class Cards {
  constructor() { this.pos = []; this.nor = []; this.uv = []; this.col = []; this.index = []; }
  vertex(p, n, u, v, shade) {
    this.pos.push(p.x, p.y, p.z); this.nor.push(n.x, n.y, n.z); this.uv.push(u, v); this.col.push(shade, shade, shade);
    return this.pos.length / 3 - 1;
  }
  build() {
    const g = new THREE.BufferGeometry();
    for (const [name, data, size] of [['position', this.pos, 3], ['normal', this.nor, 3], ['uv', this.uv, 2], ['color', this.col, 3]]) {
      g.setAttribute(name, new THREE.Float32BufferAttribute(data, size));
    }
    g.setIndex(this.index);
    return g;
  }
}

/**
 * A spruce about 8 m tall: whorls of drooping branches, each a pair of bent cards in a shallow V, round a tapered trunk.
 * `simple` makes a much lighter one for further off.
 */
function spruce(rng, simple) {
  const H = 8, cards = new Cards(), up = new THREE.Vector3(0, 1, 0);
  const levels = simple ? 9 : 19, segments = simple ? 1 : 2;
  const out = new THREE.Vector3(), across = new THREE.Vector3(), p = new THREE.Vector3(), n = new THREE.Vector3();
  const lean = rng() * TAU;
  for (let i = 0; i < levels; i++) {
    const t = i / (levels - 1), y0 = 0.7 + t * (H - 0.95), count = simple ? 4 : t > 0.85 ? 4 : 6;
    for (let k = 0; k < count; k++) {
      const a = lean + i * 2.4 + (k + rng() * 0.5) * (TAU / count), length = (2.05 * Math.pow(1 - t, 0.85) + 0.32) * (0.75 + rng() * 0.4);
      const y = y0 + (rng() - 0.5) * 0.3, rise = 0.45 * t - 0.12, droop = 0.42 * (1 - t) + 0.08;
      const width = length * (simple ? 0.62 : 0.42) + 0.12;
      out.set(Math.cos(a), 0, Math.sin(a));
      across.crossVectors(up, out);
      for (const roll of [-1, 1]) {
        const tilt = roll * (0.45 + rng() * 0.25), base = [];
        for (let s = 0; s <= segments; s++) {
          const u = s / segments;
          for (const side of [-1, 1]) {
            p.copy(out).multiplyScalar(u * length).addScaledVector(across, side * width * Math.cos(tilt));
            p.y = y + length * (rise * u - droop * u * u) + side * width * Math.sin(tilt) * 0.8;
            n.copy(p).setY(0).normalize().multiplyScalar(0.8).addScaledVector(up, 0.75).normalize();
            const shade = 0.42 + 0.68 * u * (0.7 + 0.3 * t); // dark in by the trunk
            base.push(cards.vertex(p, n, u, side * 0.5 + 0.5, shade));
          }
        }
        for (let s = 0; s < segments; s++) {
          const [a0, a1, b0, b1] = base.slice(s * 2, s * 2 + 4);
          cards.index.push(a0, b0, a1, a1, b0, b1);
        }
      }
    }
  }
  const trunk = new THREE.CylinderGeometry(0.02, 0.17, H, simple ? 5 : 8, 1, true).translate(0, H / 2 - 0.15, 0);
  return { foliage: cards.build(), trunk };
}

function grassTuft() {
  const cards = new Cards(), p = new THREE.Vector3(), n = new THREE.Vector3(0, 1, 0);
  for (let k = 0; k < 3; k++) {
    const a = (k / 3) * Math.PI, base = cards.pos.length / 3;
    for (const [s, v] of [[-1, 0], [1, 0], [-1, 1], [1, 1]]) {
      cards.vertex(p.set(Math.cos(a) * s * 0.5, v, Math.sin(a) * s * 0.5), n, s / 2 + 0.5, v, 0.5 + 0.6 * v);
    }
    cards.index.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);
  }
  return cards.build();
}

let cache = null;

/** Tree and grass models with their materials. Made on first use, then shared by every climb. */
export function getPlants() {
  if (cache) return cache;
  const rng = mulberry32(404);
  cache = {
    near: [spruce(rng), spruce(rng), spruce(rng)],
    far: [spruce(rng, true), spruce(rng, true)],
    grass: mergeGeometries([grassTuft(), grassTuft().rotateY(0.6).scale(0.7, 0.75, 0.7).translate(0.4, 0, 0.25)]),
    needles: foliageMaterial(branchTexture(rng), [256, 128]),
    blades: foliageMaterial(grassTexture(rng), [128, 128]),
    bark: new THREE.MeshStandardMaterial({ color: 0x57463a, roughness: 1 }),
  };
  return cache;
}
