import * as THREE from 'three';
import { RGBELoader } from 'three/addons/loaders/RGBELoader.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { getMaterials, makeRockGeometry } from './materials.js';
import { gridGeometry } from './wall.js';
import { mulberry32 } from './random.js';
import { buildMountains, mountainY, ringAmount, RING_INNER } from './mountains.js';
import { installHaze } from './haze.js';

const HDRI = 'assets/hdri/kloofendal_48d_partly_cloudy_puresky_2k.hdr';

/**
 * Direction towards the sun in the HDRI, measured from the image (brightest pixel at u=0.595,
 * 47.9° elevation) and converted with three.js's equirect convention: u = atan2(z, x) / 2π + 0.5.
 */
export const SUN_DIR = (() => {
  const a = (0.595 - 0.5) * 2 * Math.PI, el = THREE.MathUtils.degToRad(47.9);
  return new THREE.Vector3(Math.cos(a) * Math.cos(el), Math.sin(el), Math.sin(a) * Math.cos(el)).normalize();
})();

/**
 * Terrain height. Flat at the foot of the cliff, a talus slope down into a valley ~60 m below,
 * and a ring of mountains from ~450 m out.
 */
export function groundY(x, z) {
  const d = Math.max(0, z - 7);
  const drop = 60 * (1 - Math.exp(-d / 70));
  const roll = 1.6 * Math.sin(x * 0.06 + 0.5) * Math.sin(z * 0.045) * Math.min(1, d / 30);
  const bumps = 0.25 * Math.sin(x * 0.37 + z * 0.23) * Math.sin(z * 0.41 - x * 0.19);
  const ring = ringAmount(x, z);
  return -drop * (1 - ring) - 60 * ring + roll + bumps * Math.min(1, 0.3 + d / 10) + mountainY(x, z);
}

/** Axis coordinates: `fine` spacing inside [lo, hi], growing smoothly to `coarse` outside. */
function axis(min, max, lo, hi, fine, coarse) {
  const out = [];
  const step = (v) => {
    const away = v < lo ? lo - v : v > hi ? v - hi : 0;
    return Math.min(coarse, fine + away * 0.08);
  };
  for (let v = lo; v >= min; v -= step(v)) out.unshift(v);
  for (let v = lo + step(lo); v <= max; v += step(v)) out.push(v);
  return out;
}

export class Environment {
  constructor(renderer, scene) {
    this.scene = scene;
    this.rng = mulberry32(99);

    installHaze();
    // Haze, tinted to the HDRI's horizon so distant terrain melts into the sky.
    scene.fog = new THREE.FogExp2(0xb4c3cf, 0.00028);
    scene.background = new THREE.Color(0xb4c3cf); // until the HDRI arrives

    new RGBELoader().load(HDRI, (hdr) => {
      hdr.mapping = THREE.EquirectangularReflectionMapping;
      scene.background = hdr;
      scene.environment = hdr;
      scene.environmentIntensity = 0.65;
    });

    this.sun = new THREE.DirectionalLight(0xfff0dc, 3.2);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    Object.assign(this.sun.shadow.camera, { left: -3.5, right: 3.5, top: 3.5, bottom: -3.5, near: 1, far: 60 });
    this.sun.shadow.bias = -0.0003;
    this.sun.shadow.normalBias = 0.02;
    scene.add(this.sun, this.sun.target);

    const mats = getMaterials();
    this.#buildGround(mats);
    this.mountains = buildMountains(scene, groundY, SUN_DIR);
    this.#buildBoulders(mats);
    this.#buildTrees();
  }

  /** Keep the tight shadow frustum centred on the climber. */
  update(focus) {
    this.sun.position.copy(focus).addScaledVector(SUN_DIR, 30);
    this.sun.target.position.copy(focus);
  }

  setQuality(high) {
    this.mountains.setQuality(high);
    const size = high ? 2048 : 1024;
    if (this.sun.shadow.mapSize.x === size) return;
    this.sun.shadow.mapSize.set(size, size);
    this.sun.shadow.map?.dispose();
    this.sun.shadow.map = null;
  }

  #buildGround(mats) {
    const xs = axis(-2200, 2200, -130, 130, 2, 45);
    const zs = axis(-2200, 2200, -70, 220, 2, 45);
    const rng = this.rng;
    const rockC = new THREE.Color(1.35, 1.3, 1.3);
    const scrub = new THREE.Color(0.62, 0.86, 0.45), base = new THREE.Color(1, 1, 1), c = new THREE.Color();
    const geo = gridGeometry(xs.length, zs.length, (i, j) => {
      const x = xs[i], z = zs[j];
      const y = groundY(x, z);
      const e = 1.5;
      const slope = Math.hypot(groundY(x + e, z) - groundY(x - e, z), groundY(x, z + e) - groundY(x, z - e)) / (2 * e);
      // Near the cliff: bare talus. Valley: dry scrub in patches, rock where it's steep.
      const far = THREE.MathUtils.smoothstep(z, 12, 45);
      const patch = 0.5 + 0.5 * Math.sin(x * 0.05 + 2) * Math.sin(z * 0.07);
      c.copy(base).lerp(scrub, far * (0.55 + 0.45 * patch));
      c.lerp(rockC, THREE.MathUtils.smoothstep(slope, 0.45, 0.9));
      c.multiplyScalar(0.95 + rng() * 0.08);
      return { p: [x, y, z], uv: [x / 3, -z / 3], c: [c.r, c.g, c.b] };
    });
    // Grid runs +x by +z, which winds downward; flip so the ground faces up. Leave out what the mountains cover.
    const idx = geo.index.array, keep = [], pos = geo.attributes.position;
    const covered = (n) => Math.hypot(pos.getX(n), pos.getZ(n)) > RING_INNER + 40;
    for (let k = 0; k < idx.length; k += 3) {
      if (covered(idx[k]) && covered(idx[k + 1]) && covered(idx[k + 2])) continue;
      keep.push(idx[k], idx[k + 2], idx[k + 1]);
    }
    geo.setIndex(keep);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, mats.ground);
    mesh.receiveShadow = true;
    this.scene.add(mesh);
  }

  #buildBoulders(mats) {
    const rng = this.rng;
    const variants = Array.from({ length: 4 }, () => makeRockGeometry(rng, { uvScale: 0.35 }));
    const per = 60;
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    const col = new THREE.Color();
    for (const geo of variants) {
      const mesh = new THREE.InstancedMesh(geo, mats.rockPlain, per);
      for (let k = 0; k < per; k++) {
        // Rockfall collects at the base; bigger blocks roll further.
        const z = 1.5 + Math.pow(rng(), 1.6) * 60;
        const x = (rng() * 2 - 1) * (10 + z * 1.2);
        if (Math.abs(x) < 3 && z < 5) { k--; continue; } // keep the start clear
        const r = 0.15 + Math.pow(rng(), 3) * (0.6 + z * 0.04);
        s.set(r * (0.8 + rng() * 0.6), r * (0.5 + rng() * 0.4), r * (0.8 + rng() * 0.6));
        p.set(x, groundY(x, z) + s.y * 0.35, z);
        q.setFromEuler(new THREE.Euler(rng() * 0.5, rng() * Math.PI * 2, rng() * 0.5));
        m.compose(p, q, s);
        mesh.setMatrixAt(k, m);
        col.setScalar(0.85 + rng() * 0.25);
        mesh.setColorAt(k, col);
      }
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.scene.add(mesh);
    }
  }

  #buildTrees() {
    const rng = this.rng;
    const foliage = mergeGeometries([
      new THREE.ConeGeometry(1.4, 3.2, 7).translate(0, 2.6, 0),
      new THREE.ConeGeometry(1.1, 2.6, 7).translate(0, 4.0, 0),
      new THREE.ConeGeometry(0.75, 2.0, 7).translate(0, 5.2, 0),
    ]);
    const trunk = new THREE.CylinderGeometry(0.12, 0.18, 1.6, 6).translate(0, 0.8, 0);
    const fMat = new THREE.MeshStandardMaterial({ color: 0x2e4228, roughness: 0.95, flatShading: true });
    const tMat = new THREE.MeshStandardMaterial({ color: 0x4a3626, roughness: 1 });
    const n = 700;
    const fMesh = new THREE.InstancedMesh(foliage, fMat, n);
    const tMesh = new THREE.InstancedMesh(trunk, tMat, n);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    const col = new THREE.Color();
    for (let k = 0; k < n; k++) {
      const z = 28 + Math.pow(rng(), 0.8) * 330;
      const x = (rng() * 2 - 1) * (40 + z * 0.9);
      // Trees grow in clumps: thin out in a low-frequency pattern.
      if (Math.sin(x * 0.04) * Math.sin(z * 0.05 + 1) < -0.25) { k--; continue; }
      const h = 0.7 + rng() * 0.9;
      s.set(h * (0.85 + rng() * 0.3), h, h * (0.85 + rng() * 0.3));
      p.set(x, groundY(x, z) - 0.2, z);
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rng() * Math.PI * 2);
      m.compose(p, q, s);
      fMesh.setMatrixAt(k, m);
      tMesh.setMatrixAt(k, m);
      col.setHSL(0.27 + rng() * 0.06, 0.3, 0.75 + rng() * 0.3);
      fMesh.setColorAt(k, col);
    }
    fMesh.castShadow = tMesh.castShadow = false;
    fMesh.receiveShadow = true;
    this.scene.add(fMesh, tMesh);
  }
}
