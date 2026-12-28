import * as THREE from 'three';
import { getMaterials, makeRockGeometry, TEX_METRES } from './materials.js';
import { addHoldSurface, pickHoldType } from './holds.js';

// Small seeded RNG so the route is the same every run (change the seed for a new cliff).
export function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Depth of the rock face (z) at a given x/y. The wall lies in the XY plane and faces +z.
 * This is gameplay geometry: holds, the climber's body and limbs all follow it.
 */
export function surfaceZ(x, y) {
  let z =
    0.30 * Math.sin(x * 0.45 + 1.3) * Math.cos(y * 0.21) +
    0.12 * Math.sin(x * 1.7 + y * 1.1) +
    0.06 * Math.sin(y * 3.1 - x * 0.8) +
    0.25 * Math.sin(y * 0.09) +
    0.035 * Math.sin(x * 5.3 + y * 4.1) * Math.sin(y * 6.7 - x * 2.9);
  // A wandering vertical crack.
  const cx = x - (1.1 + 0.5 * Math.sin(y * 0.23));
  z -= 0.07 * Math.exp(-(cx * cx) / 0.012);
  // Beyond the climbing area the cliff curves back into an amphitheatre.
  // Out on the wings (well clear of the route) big buttresses and bulges break up the silhouette.
  const ax = Math.abs(x);
  if (ax > 8) {
    z -= 0.015 * (ax - 8) * (ax - 8);
    const w = THREE.MathUtils.smoothstep(ax, 8, 22);
    z += w * (2.2 * Math.sin(y * 0.17 + x * 0.11) * Math.sin(x * 0.23) + 1.2 * Math.sin(y * 0.41 - x * 0.3)
      + 0.6 * Math.sin(y * 0.9 + x * 0.7));
  }
  return z;
}

const HARDEST_AT = 60;       // holds get steadily harder up to this height (m), so short climbs are easy ones
export const HOLD_Z = 0.05; // how far a hold's grip point sits proud of the surface

/** Large-scale tone of the cliff: dark water streaks and broad lighter/darker patches. */
function rockTint(x, y) {
  const streak = Math.pow(0.5 + 0.5 * Math.sin(x * 2.3 + Math.sin(y * 0.15) * 1.5 + Math.sin(x * 0.7) * 3), 6);
  const patch = 0.5 + 0.5 * Math.sin(x * 0.21 + 1.7) * Math.sin(y * 0.13 + 0.4);
  const v = 0.92 + 0.18 * patch - 0.35 * streak * (0.5 + 0.5 * Math.sin(y * 0.05 + x * 0.1));
  return [v * 1.03, v, v * 0.95 + 0.03 * patch];
}

/** Builds an indexed grid. `vertex(i, j)` returns { p: [x,y,z], uv: [u,v], c: [r,g,b] }. */
export function gridGeometry(nu, nv, vertex) {
  const pos = new Float32Array(nu * nv * 3), uv = new Float32Array(nu * nv * 2), col = new Float32Array(nu * nv * 3);
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const k = j * nu + i, v = vertex(i, j);
      pos.set(v.p, k * 3); uv.set(v.uv, k * 2); col.set(v.c, k * 3);
    }
  }
  const index = [];
  for (let j = 0; j < nv - 1; j++) {
    for (let i = 0; i < nu - 1; i++) {
      const a = j * nu + i, b = a + 1, c = a + nu, d = c + 1;
      index.push(a, b, c, b, d, c);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}

/** Height of the cliff's skyline: flat at the summit notch above the route, ragged further out. */
function topY(height, x) {
  const t = THREE.MathUtils.smoothstep(Math.abs(x), 7, 40);
  return height + t * (14 + 9 * Math.sin(x * 0.045 + 1) + 5 * Math.sin(x * 0.13 + 2) + 2.5 * Math.sin(x * 0.41));
}

const LIP_RISE = 0.5, LIP_DEPTH = 2; // above the last holds the rock rolls back over this height and distance (m)

/** Height of the top of the cliff `d` metres back from the skyline: a rounded slope, then the plateau. */
export function plateauY(height, x, d) {
  const s = Math.min(1, d / LIP_DEPTH);
  const roll = LIP_RISE * Math.sqrt(1 - (1 - s) * (1 - s));
  const away = THREE.MathUtils.smoothstep(d, 0.3, 6);
  return topY(height, x) + roll
    + away * (0.4 * Math.sin(x * 0.3) + 0.04 * d * Math.sin(x * 0.02 + d * 0.01))
    + Math.min(1, d / 0.5) * 0.02 * Math.sin(x * 3.1 + d * 1.7) * Math.sin(d * 2.9 - x * 1.3);
}

export class Wall {
  constructor({ height = 60, corridor = 2.0, seed = 7 } = {}) {
    this.height = height;
    this.corridor = corridor;
    this.seed = seed;
    this.holds = [];
    this.#generateHolds(mulberry32(seed));
  }

  // ---- Gameplay data ---------------------------------------------------------
  #addHold(x, y, size) {
    const pos = new THREE.Vector3(x, y, surfaceZ(x, y) + HOLD_Z);
    const hold = { pos, size, type: 'jug', index: this.holds.length, chalk: false };
    this.holds.push(hold);
    return hold;
  }

  #generateHolds(rng) {
    const { height, corridor } = this;
    const chalkRng = mulberry32(this.seed + 1000); // separate stream so chalk doesn't reshuffle the route
    const typeRng = mulberry32(this.seed + 2000); // and the same for hold types; start and finish holds stay jugs
    this.start = {
      leftFoot: this.#addHold(-0.16, 0.35, 0.07),
      rightFoot: this.#addHold(0.16, 0.38, 0.07),
      leftHand: this.#addHold(-0.25, 1.75, 0.06),
      rightHand: this.#addHold(0.25, 1.72, 0.06),
    };
    // A few easy first moves so the opening sequence is always possible.
    for (const [x, y] of [[0.3, 2.05], [-0.3, 2.3], [0.2, 0.85], [-0.2, 1.1]]) this.#addHold(x, y, 0.065);
    for (const h of this.holds) h.chalk = true;

    for (let y = 0.7; y < height - 0.2; y += 0.3) {
      const n = 4 + Math.floor(rng() * 3);
      for (let i = 0; i < n; i++) {
        const x = (rng() * 2 - 1) * corridor;
        const yy = y + (rng() - 0.5) * 0.15;
        if (this.findHold({ x, y: yy }, 0.15)) continue; // avoid overlapping holds
        const h = this.#addHold(x, yy, 0.04 + rng() * 0.05);
        h.chalk = chalkRng() < 0.45; // well-travelled holds carry chalk
        h.type = pickHoldType(y / HARDEST_AT, typeRng);
      }
    }
    // Big holds need room: where one crowds a neighbour, make it a slim type that fits beside or above it.
    for (const h of this.holds.slice(8)) {
      if (h.type !== 'jug' && h.type !== 'sloper') continue;
      const near = this.holds.find((o) => o !== h && Math.hypot(o.pos.x - h.pos.x, o.pos.y - h.pos.y) < 0.21);
      if (near) h.type = Math.abs(near.pos.x - h.pos.x) > Math.abs(near.pos.y - h.pos.y) ? 'pinch' : 'crimp';
    }
    // A row of jugs just below the lip.
    for (let x = -corridor; x <= corridor; x += 0.35) this.#addHold(x, height - 0.15, 0.08).chalk = true;
  }

  /** Nearest hold to `point` within `radius`, or null. */
  findHold(point, radius) {
    let best = null, bestD = radius * radius;
    for (const h of this.holds) {
      const dx = h.pos.x - point.x, dy = h.pos.y - point.y;
      const d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = h; }
    }
    return best;
  }

  // ---- Visuals -----------------------------------------------------------------
  buildMeshes(scene) {
    this.meshes = [];
    const mats = getMaterials();
    const rng = mulberry32(this.seed * 31 + 1);
    this.#buildFace(scene, mats);
    this.#buildTop(scene, mats);
    this.#buildHoldMeshes(scene, mats, rng);
  }

  /** Takes the cliff out of the scene again. The materials are shared, so they stay. */
  removeMeshes() {
    for (const mesh of this.meshes) { mesh.removeFromParent(); mesh.geometry.dispose(); }
    this.meshes = [];
  }

  #buildFace(scene, mats) {
    // Dense vertices around the climbing corridor, coarser out on the wings.
    const xs = [];
    for (let x = -150; x <= 150.0001;) {
      xs.push(x);
      const ax = Math.abs(x);
      x += ax < 6 ? 0.12 : ax < 12 ? 0.3 : ax < 30 ? 1.0 : 3.0;
    }
    const ys = [];
    for (let y = -2; y < this.height; y += 0.12) ys.push(y);
    for (let y = this.height; y < this.height + 33; y += 1) ys.push(y);

    const geo = gridGeometry(xs.length, ys.length, (i, j) => {
      const x = xs[i], y = Math.min(ys[j], topY(this.height, x)); // rows above the skyline collapse onto it
      return { p: [x, y, surfaceZ(x, y)], uv: [x / TEX_METRES, y / TEX_METRES], c: rockTint(x, y) };
    });
    const mesh = new THREE.Mesh(geo, mats.cliff);
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    scene.add(mesh);
    this.meshes.push(mesh);
    this.xs = xs;
    this.face = geo;
  }

  #buildTop(scene, mats) {
    // The slope above the lip and the plateau behind it: rows close together at first, then ever wider.
    const depths = [];
    for (let i = 0; i < 16; i++) depths.push(LIP_DEPTH * (1 - Math.cos((i / 16) * Math.PI / 2)));
    for (let d = LIP_DEPTH; d < 360; d += Math.max(0.2, (d - 6) * 0.12)) depths.push(d);
    const { xs, height } = this;
    const grid = (color) => gridGeometry(xs.length, depths.length, (i, j) => {
      const x = xs[i], d = depths[j], y = plateauY(height, x, d), z = surfaceZ(x, topY(height, x)) - d;
      return { p: [x, y, z], uv: [x / TEX_METRES, y / TEX_METRES], c: color(x, d, y) };
    });
    const rock = grid((x, d, y) => rockTint(x, y));
    this.#joinNormals(rock);

    // Bare rock at the edge; gravel and thin soil creep in over it further back, scrubby in the distance.
    const soil = grid(() => [1, 1, 1]);
    const p = soil.attributes.position, uv = soil.attributes.uv, tint = new Float32Array(p.count * 4);
    const { smoothstep } = THREE.MathUtils;
    for (let k = 0; k < p.count; k++) {
      const x = p.getX(k), z = p.getZ(k), d = depths[Math.floor(k / xs.length)];
      const patch = Math.sin(x * 1.1 + 2 * Math.sin(d * 0.7)) * Math.sin(d * 1.3 + 1.5 * Math.sin(x * 0.6));
      const near = 1 - smoothstep(d, 8, 16); // the rows get too far apart for small patches
      const cover = smoothstep(d + 0.9 * patch, 1.4, 3.6) * (1 - 0.45 * near * smoothstep(patch, 0.55, 0.95));
      const tone = 1.2 + 0.16 * Math.sin(x * 0.31 + 2 * Math.sin(z * 0.13)) * Math.sin(z * 0.23 + 1.3 * Math.sin(x * 0.17)) + 0.08 * near * patch;
      const scrub = smoothstep(d, 8, 40) * (0.5 + 0.3 * Math.sin(x * 0.09) * Math.sin(d * 0.07));
      tint.set([tone - 0.45 * scrub, tone - 0.2 * scrub, tone - 0.05 - 0.6 * scrub, cover], k * 4);
      uv.setXY(k, x / 3, -z / 3);
    }
    soil.setAttribute('color', new THREE.BufferAttribute(tint, 4));

    for (const [geo, mat] of [[rock, mats.cliff], [soil, mats.soil]]) {
      const mesh = new THREE.Mesh(geo, mat);
      mesh.receiveShadow = true;
      scene.add(mesh);
      this.meshes.push(mesh);
    }
    this.#scatterStones(scene, mats);
  }

  /** The face and the top meet along one row of vertices; give both the same normals so no seam shows. */
  #joinNormals(top) {
    const a = this.face.attributes, b = top.attributes, n = this.xs.length;
    const from = a.position.count - n; // the face's last row
    const u = new THREE.Vector3(), v = new THREE.Vector3();
    // Rows above the skyline are squashed onto it and have no normal of their own: use the last real one.
    for (let i = 0; i < n; i++) {
      let k = from + i;
      while (k >= n && a.position.getY(k) - a.position.getY(k - n) < 1e-4) k -= n;
      u.fromBufferAttribute(a.normal, k - n);
      v.fromBufferAttribute(b.normal, i).add(u).normalize();
      b.normal.setXYZ(i, v.x, v.y, v.z);
      for (; k <= from + i; k += n) a.normal.setXYZ(k, v.x, v.y, v.z);
    }
    a.normal.needsUpdate = true;
  }

  #scatterStones(scene, mats) {
    const rng = mulberry32(this.seed + 3000), count = 90;
    const mesh = new THREE.InstancedMesh(makeRockGeometry(rng, { uvScale: 0.35 }), mats.rockPlain, count);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    for (let k = 0; k < count; k++) {
      const d = 2.5 + Math.pow(rng(), 1.5) * 40;
      const side = rng() < 0.5 ? -1 : 1, x = side * (this.corridor + 0.8 + rng() * (6 + d)); // his way stays clear
      const r = 0.05 + Math.pow(rng(), 3) * (0.2 + d * 0.03);
      s.set(r * (0.8 + rng() * 0.6), r * (0.5 + rng() * 0.4), r * (0.8 + rng() * 0.6));
      p.set(x, plateauY(this.height, x, d) + s.y * 0.3, surfaceZ(x, topY(this.height, x)) - d);
      q.setFromEuler(new THREE.Euler(rng() * 0.5, rng() * Math.PI * 2, rng() * 0.5));
      mesh.setMatrixAt(k, m.compose(p, q, s));
    }
    mesh.castShadow = mesh.receiveShadow = true;
    scene.add(mesh);
    this.meshes.push(mesh);
  }

  /** Holds are merged into bands up the wall, so only the ones near the camera are drawn. */
  #buildHoldMeshes(scene, mats, rng) {
    const BAND = 5; // metres
    const face = { surfaceZ, tint: rockTint, tile: TEX_METRES, topY: this.height };
    const bands = [];
    for (const h of this.holds) {
      const band = (bands[Math.floor(h.pos.y / BAND)] ??= { position: [], normal: [], uv: [], color: [], index: [] });
      addHoldSurface(h, rng, face, band);
    }
    for (const band of bands.filter(Boolean)) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(band.position, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(band.normal, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(band.uv, 2));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(band.color, 3));
      geo.setIndex(band.index);
      const mesh = new THREE.Mesh(geo, mats.cliff);
      mesh.name = 'holds';
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      scene.add(mesh);
      this.meshes.push(mesh);
    }
  }
}
