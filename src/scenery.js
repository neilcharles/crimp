import * as THREE from 'three';
import { makeRockGeometry } from './materials.js';
import { getPlants } from './plants.js';
import { mulberry32 } from './random.js';

const { smoothstep } = THREE.MathUtils;

/**
 * Dresses the top of the cliff: outcrops and stones, grass, a few trees near the edge, and a wood behind that closes off
 * the view. Places are given as (x, d), with d in metres back from the edge; `ground(x, d)` returns the point there.
 * The way he walks off is left clear. Returns the meshes made.
 */
export function buildTopScenery(scene, mats, ground, seed, sunDir) {
  const rng = mulberry32(seed + 4000), meshes = [], shadows = [];
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), tint = new THREE.Color();
  const between = (a, b) => a + rng() * (b - a);
  const either = () => (rng() < 0.5 ? -1 : 1);

  /** One instanced mesh per part, for a list of { x, d, sink, scale, turn, tip, tint }. */
  const plant = (parts, places) => {
    for (const { geometry, material, solid, tinted } of parts) {
      const mesh = new THREE.InstancedMesh(geometry, material, places.length);
      places.forEach((o, i) => {
        const at = ground(o.x, o.d);
        at.y -= o.sink ?? 0;
        q.setFromEuler(new THREE.Euler(o.tip ?? 0, o.turn, (o.tip ?? 0) * 0.7));
        mesh.setMatrixAt(i, m.compose(at, q, s.set(...o.scale)));
        if (tinted) mesh.setColorAt(i, tint.setRGB(...o.tint));
      });
      mesh.castShadow = !!solid && material !== mats.bark; // trees and grass have painted shadows instead
      mesh.receiveShadow = true;
      mesh.userData.cutOut = !solid; // see-through cards: left out of the ambient occlusion pass
      scene.add(mesh);
      meshes.push(mesh);
    }
  };

  // ---- Rocks: a few big outcrops, then stones of every size ----
  const taken = []; // circles nothing else may stand in: [x, d, radius]
  const free = (x, d, r) => taken.every(([a, b, c]) => Math.hypot(a - x, b - d) > c + r);
  const onPath = (x, d, r) => Math.abs(x) - r < 3.2 && d - r < 7.5;
  const outcrops = [], stones = [];
  const rock = (list, x, d, r, flat) => {
    if (onPath(x, d, r) || !free(x, d, r * 0.5)) return false;
    list.push({ x, d, sink: r * flat * 0.5, turn: rng() * 6.3, tip: between(-0.2, 0.2), tint: Array(3).fill(between(0.8, 1.08)),
      scale: [r * between(0.8, 1.25), r * flat, r * between(0.8, 1.25)] });
    taken.push([x, d, r]);
    if (r > 0.5) shadows.push([x, d, r * 0.95, r * flat * 1.1]);
    return true;
  };
  for (const [x, d, r, flat] of [[-5.6, 7.6, 1.5, 0.85], [5.9, 9.4, 1.9, 0.8], [2.6, 12.5, 1.25, 0.75], [-9.5, 4.2, 1.3, 0.7], [9.8, 3.6, 1.1, 0.75]]) {
    const side = seed % 2 ? 1 : -1; // each climb gets its own arrangement
    const X = (x + between(-0.6, 0.6)) * side, D = d + between(-0.8, 0.8);
    if (!rock(outcrops, X, D, r, flat)) continue;
    for (let i = 0; i < 5; i++) { // broken blocks round its foot
      const a = rng() * 6.3, reach = r * between(1.2, 1.9);
      rock(stones, X + Math.cos(a) * reach, D + Math.sin(a) * reach, r * between(0.15, 0.36), between(0.6, 0.9));
    }
  }
  for (let i = 0; i < 26; i++) { const d = between(9, 55); rock(outcrops, either() * between(2, 12 + d), d, between(0.7, 2), between(0.55, 0.9)); }
  for (let i = 0; i < 150; i++) {
    const d = 1.2 + Math.pow(rng(), 1.5) * 32;
    rock(stones, either() * between(0, 8 + d), d, 0.06 + Math.pow(rng(), 3) * 0.5, between(0.5, 0.85));
  }
  const rockGeometry = (detail, cuts) => makeRockGeometry(rng, { uvScale: 0.5, detail, cuts });
  const boulders = [rockGeometry(14, 9), rockGeometry(14, 11)];
  boulders.forEach((geometry, k) => plant([{ geometry, material: mats.rockPlain, solid: true, tinted: true }], outcrops.filter((_, i) => i % 2 === k)));
  plant([{ geometry: rockGeometry(5, 7), material: mats.rockPlain, solid: true, tinted: true }], stones);

  // ---- Trees ----
  const plants = getPlants(), near = [], far = [];
  const tree = (x, d, h) => {
    const r = h * 0.11;
    if (Math.abs(x) < 4.6 && d < 10 || !free(x, d, r)) return;
    taken.push([x, d, r]);
    // The detailed models are only for trees near where he ends up standing.
    const w = (h / 8) * between(0.85, 1.2), g = between(0.75, 1.15);
    (Math.hypot(x, d) < 17 ? near : far).push({ x, d, sink: 0.05, turn: rng() * 6.3, tip: between(-0.03, 0.03), tint: [g * between(0.9, 1.15), g, g * between(0.8, 1)], scale: [w, h / 8, w] });
    if (d < 45) shadows.push([x, d, h * 0.15, h * 0.8]);
  };
  for (let i = 0; i < 16; i++) tree(either() * between(5, 20), between(2.5, 11), between(2, 6.5)); // stragglers by the edge
  for (let i = 0; i < 150; i++) { const d = between(12, 30); tree(between(-1, 1) * (16 + d * 1.3), d, between(4, 9.5)); }
  for (let i = 0; i < 90; i++) tree(either() * between(13, 42), between(2.5, 14), between(3.5, 9)); // closing off both ends of the edge
  for (let i = 0; i < 420; i++) { const d = 26 + Math.pow(rng(), 1.4) * 110; tree(between(-1, 1) * (30 + d * 1.1), d, between(6, 13)); }
  for (const [models, list] of [[plants.near, near], [plants.far, far]]) {
    models.forEach(({ foliage, trunk }, k) => plant([
      { geometry: foliage, material: plants.needles, tinted: true },
      { geometry: trunk, material: plants.bark, solid: true },
    ], list.filter((_, i) => i % models.length === k)));
  }

  // ---- Grass ----
  const grass = [];
  for (let i = 0; i < 1500 && grass.length < 900; i++) {
    const d = 1.8 + Math.pow(rng(), 1.3) * 30, x = between(-1, 1) * (7 + d * 0.9);
    const clump = Math.sin(x * 0.9 + Math.sin(d * 0.6) * 2) * Math.sin(d * 0.8 + x * 0.3);
    if (clump < rng() - 0.55 || (Math.abs(x) < 1.6 && d < 5) || !free(x, d, 0.1)) continue;
    const h = between(0.16, 0.42) * smoothstep(d, 0.5, 4), g = between(0.75, 1.15);
    grass.push({ x, d, sink: 0.03, turn: rng() * 6.3, tint: [g, g, g * 0.9], scale: [h * 1.4, h, h * 1.4] });
  }
  plant([{ geometry: plants.grass, material: plants.blades, tinted: true }], grass);

  meshes.push(buildShadows(scene, ground, shadows, sunDir));
  return meshes;
}

/**
 * Soft painted shadows, for things too far from the climber to be in the real shadow map: one patch each, draped over
 * the ground and stretched away from the sun. `shadows` lists [x, d, half width, height of the thing].
 */
function buildShadows(scene, ground, shadows, sunDir) {
  const away = new THREE.Vector2(-sunDir.x, -sunDir.z).normalize(), reach = Math.hypot(sunDir.x, sunDir.z) / sunDir.y;
  const N = 6, pos = [], col = [], index = [];
  for (const [x, d, r, h] of shadows) {
    const base = pos.length / 3, length = h * reach;
    for (let j = 0; j <= N * 2; j++) {
      for (let i = 0; i <= N; i++) {
        const u = (i / N) * 2 - 1, v = j / (N * 2); // across, and along from just before the foot to the tip
        const along = -r * 1.2 + v * (length + r * 1.2), w = u * r * 1.5;
        // d runs back from the edge, the way -z does.
        const p = ground(x + away.x * along - away.y * w, Math.max(0.3, d - (away.y * along + away.x * w)));
        pos.push(p.x, p.y + 0.035, p.z);
        const taper = 1 - 0.75 * smoothstep(v, 0.3, 1);
        const edge = (1 - smoothstep(Math.abs(u) / taper, 0.35, 1)) * smoothstep(v, 0, 0.18) * (1 - smoothstep(v, 0.75, 1));
        col.push(0, 0, 0, 0.62 * edge);
      }
    }
    for (let j = 0; j < N * 2; j++) for (let i = 0; i < N; i++) {
      const a = base + j * (N + 1) + i, b = a + 1, c = a + N + 1;
      index.push(a, b, c, b, c + 1, c);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
  geo.setIndex(index);
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
    vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
  }));
  mesh.renderOrder = 1; // over the soil, which is see-through too
  mesh.userData.cutOut = true;
  scene.add(mesh);
  return mesh;
}
