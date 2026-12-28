import * as THREE from 'three';
import { ChalkBag } from './chalkBag.js';
import { Cloth, Smoothed, computeNormals, weld } from './cloth.js';

const { smoothstep } = THREE.MathUtils;
const BELT_Y = 1.0;    // heights and lengths here are in the model's own metres, standing at rest
const HEM_DROP = 0.088; // how far the shirt hangs below the belt
const SHIRT = 0x3b6671;

const meshNamed = (meshes, name) => meshes.find((m) => m.material.name.includes(name));

/** The points of a skinned mesh, joined across texture seams, with the bones that move each. */
function pointsOf(mesh) {
  const { position, skinIndex, skinWeight } = mesh.geometry.attributes;
  const { map, points } = weld(position);
  for (const o of points) {
    o.bones = [0, 1, 2, 3].map((k) => skinIndex.getComponent(o.vertex, k));
    o.weights = [0, 1, 2, 3].map((k) => skinWeight.getComponent(o.vertex, k));
    const sum = o.weights.reduce((a, b) => a + b, 0) || 1;
    o.weights = o.weights.map((w) => w / sum);
  }
  return { points, map, triangles: Array.from(mesh.geometry.index.array, (i) => map[i]) };
}

/** Open edges of a surface, as lists of points in order round each opening, running the way its faces do. */
function openings(triangles) {
  const edges = new Set(), next = new Map(), loops = [];
  const each = (f) => { for (let t = 0; t < triangles.length; t += 3) for (let k = 0; k < 3; k++) f(triangles[t + k], triangles[t + (k + 1) % 3]); };
  each((a, b) => edges.add(a + ',' + b));
  each((a, b) => { if (!edges.has(b + ',' + a)) next.set(a, b); });
  while (next.size) {
    const loop = [];
    for (let p = next.keys().next().value; next.has(p);) { loop.push(p); const q = next.get(p); next.delete(p); p = q; }
    loops.push(loop);
  }
  return loops;
}

/** The skin weights of point `o`, with a good share given to one bone. */
function sharedWith(o, bone) {
  const all = new Map([[bone, 0.35]]);
  o.bones.forEach((b, k) => all.set(b, (all.get(b) ?? 0) + o.weights[k] * 0.65));
  const top = [...all].sort((a, b) => b[1] - a[1]).slice(0, 4), sum = top.reduce((s, [, w]) => s + w, 0);
  while (top.length < 4) top.push([0, 0]);
  return { bones: top.map(([b]) => b), weights: top.map(([, w]) => w / sum) };
}

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** The model's waistband is wider than his waist and would push the shirt out in a ledge, so narrow it. */
function takeIn([x, y, z]) {
  const k = 1 - 0.075 * smoothstep(y, 0.86, 0.99);
  return [x * k, y, 0.02 + (z - 0.02) * k];
}

/** Moves points outwards along the surface normal by `amount(point)`. */
function letOut(points, triangles, amount) {
  const pos = new Float32Array(points.flatMap((o) => o.p)), normal = new Float32Array(pos.length);
  computeNormals(pos, triangles, normal);
  points.forEach((o, i) => {
    const by = amount(o.p, i);
    o.p = o.p.map((v, c) => v + normal[i * 3 + c] * by);
    o.loose = by;
  });
}

/**
 * What he wears: a T-shirt and trousers simulated as cloth, a belt over the shirt, and a chalk bag hanging from it.
 * Replaces the stiff garments in the model.
 */
export class Outfit {
  constructor(scene, meshes, pelvis, scale) {
    this.scene = scene;
    this.scale = scale;
    const shirt = meshNamed(meshes, 't-shirt'), trousers = meshNamed(meshes, 'cargo_pants'), belt = meshNamed(meshes, 'belt');
    this.skeleton = shirt.skeleton;
    this.matrices = this.skeleton.bones.map(() => new Float32Array(16));
    const round = belt.geometry.attributes.position;
    for (let i = 0; i < round.count; i++) round.setXYZ(i, ...takeIn([round.getX(i), round.getY(i), round.getZ(i)]));
    this.pieces = [this.#makeTrousers(trousers), this.#makeShirt(shirt, trousers, belt)];
    this.#measureThighs(trousers);
    shirt.visible = false;
    this.stiffTrousers = trousers;
    this.setDetail(true);
    this.#letOutBelt(belt);
    this.bag = new ChalkBag(scene, pelvis, scale, new THREE.Vector3(0.055, BELT_Y - 0.012, -0.107));
  }

  /** Simulating the trousers takes about as long as all the rest, so slower devices do without. */
  setDetail(high) {
    const [soft] = this.pieces;
    this.stiffTrousers.visible = !high;
    if (high && !soft.mesh.visible) soft.cloth.started = false;
    soft.mesh.visible = high;
  }

  #piece(cloth, geometry, material, write) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    for (const name of ['position', 'normal']) geometry.attributes[name].setUsage(THREE.DynamicDrawUsage);
    return { cloth, mesh, write };
  }

  #makeTrousers(source) {
    const { points, map, triangles } = pointsOf(source);
    // Snug at the waist, a little room in the thigh, and tapering from the knee to a neat cuff.
    letOut(points, triangles, ([, y]) => 0.004 + 0.004 * smoothstep(y, 0.4, 0.6) * (1 - smoothstep(y, 0.75, 0.92)));
    for (const o of points) o.p = takeIn(o.p);
    const flared = points.map((o) => o.p);
    for (const o of points) {
      const [x, y, z] = o.p;
      if (y > 0.55) continue;
      const level = flared.filter((p) => p[0] * x > 0 && Math.abs(p[1] - y) < 0.03);
      const cx = level.reduce((s, p) => s + p[0], 0) / level.length, cz = level.reduce((s, p) => s + p[2], 0) / level.length;
      const k = 1 - 0.3 * (1 - smoothstep(y, 0.1, 0.55));
      o.p = [cx + (x - cx) * k, y, cz + (z - cz) * k];
    }
    for (const o of points) {
      const y = o.p[1];
      const room = 0.005 + 0.011 * (1 - smoothstep(y, 0.7, 0.9)) * smoothstep(y, 0.2, 0.5);
      o.reach = y > 0.97 ? 0 : room * smoothstep(0.97 - y, 0, 0.06);
      o.inward = Math.max(0.004, o.loose - 0.001);
    }
    const cloth = new Cloth(points, triangles, { scale: this.scale, ease: 1.01, drag: 4, hold: 0.04, bend: 0, squash: 0.4, iterations: 3 });
    // The stiff version is let out too, for when these aren't simulated.
    const { position } = source.geometry.attributes;
    for (let i = 0; i < map.length; i++) position.setXYZ(i, ...points[map[i]].p);
    const geometry = source.geometry.clone();
    geometry.deleteAttribute('skinIndex');
    geometry.deleteAttribute('skinWeight');
    return this.#piece(cloth, geometry, source.material, ({ position, normal }) => {
      for (const [attribute, data] of [[position, cloth.pos], [normal, cloth.normal]]) {
        const out = attribute.array;
        for (let i = 0; i < map.length; i++) { const k = map[i] * 3; out[i * 3] = data[k]; out[i * 3 + 1] = data[k + 1]; out[i * 3 + 2] = data[k + 2]; }
      }
    });
  }

  #makeShirt(source, trousers, belt) {
    const { points, triangles } = pointsOf(source);
    const legs = pointsOf(trousers).points, waist = pointsOf(belt).points;
    const low = (loop) => loop.reduce((s, i) => s + points[i].p[1], 0) / loop.length;
    let loops = openings(triangles).filter((l) => l.length > 8);
    const hem = loops.reduce((a, b) => (low(a) < low(b) ? a : b));

    // The model's shirt stops at the waist, tucked in. Carry it on down over the hips.
    const hips = source.skeleton.bones.findIndex((b) => b.name === 'pelvis');
    const rings = 4, first = low(hem);
    let above = hem;
    for (let r = 1; r <= rings; r++) {
      const y = first - (first - (BELT_Y - HEM_DROP)) * (r / rings);
      const ring = above.map((i) => {
        const from = points[i], angle = Math.atan2(from.p[2] - 0.02, from.p[0]);
        // Moves with whatever part of the trousers it lies on.
        const lies = legs.reduce((best, o) => {
          let turn = Math.abs(Math.atan2(o.p[2] - 0.02, o.p[0]) - angle);
          turn = Math.min(turn, 2 * Math.PI - turn);
          const d = Math.abs(o.p[1] - y) + turn * 0.15;
          return d < best.d ? { d, o } : best;
        }, { d: Infinity }).o;
        points.push({ p: [from.p[0], y, from.p[2]], ...sharedWith(lies, hips), bumps: true });
        return points.length - 1;
      });
      for (let k = 0; k < above.length; k++) {
        const a = above[k], b = above[(k + 1) % above.length], c = ring[k], d = ring[(k + 1) % ring.length];
        triangles.push(b, a, c, b, c, d);
      }
      above = ring;
    }
    loops = loops.map((l) => (l === hem ? above : l));

    const sleeve = (p) => smoothstep(Math.abs(p[0]), 0.2, 0.3) * smoothstep(p[1], 1.15, 1.25);
    const body = (p) => 1 - smoothstep(Math.abs(p[0]), 0.17, 0.22);
    letOut(points, triangles, (p) => 0.003 + 0.007 * sleeve(p)
      + body(p) * (0.007 * smoothstep(p[1], BELT_Y + 0.02, BELT_Y + 0.14) * (1 - smoothstep(p[1], 1.2, 1.4))
        + 0.004 * smoothstep(BELT_Y - p[1], 0.02, 0.09)));
    // Keep it outside the trousers all the way round.
    for (const o of points) {
      if (o.p[1] > BELT_Y + 0.05) continue;
      const angle = Math.atan2(o.p[2] - 0.02, o.p[0]), r = Math.hypot(o.p[0], o.p[2] - 0.02);
      let need = 0;
      for (const { p } of legs) {
        if (Math.abs(p[1] - o.p[1]) > 0.025) continue;
        let turn = Math.abs(Math.atan2(p[2] - 0.02, p[0]) - angle);
        turn = Math.min(turn, 2 * Math.PI - turn);
        if (turn < 0.13) need = Math.max(need, Math.hypot(p[0], p[2] - 0.02) + 0.011);
      }
      if (Math.abs(o.p[1] - BELT_Y) < 0.03) for (const { p } of waist) { // and filling the belt
        let turn = Math.abs(Math.atan2(p[2] - 0.02, p[0]) - angle);
        turn = Math.min(turn, 2 * Math.PI - turn);
        if (turn < 0.06) need = Math.max(need, Math.hypot(p[0], p[2] - 0.02) + 0.001);
      }
      if (need > r) { o.p[0] *= need / r; o.p[2] = 0.02 + (o.p[2] - 0.02) * need / r; }
    }
    // Above the belt it runs straight down from the ribs, with no hollow for a fold to form in.
    const TOP = 1.22, polar = ({ p }) => ({ angle: Math.atan2(p[2] - 0.02, p[0]), r: Math.hypot(p[0], p[2] - 0.02) });
    const radius = (ring, angle) => { // of a ring of points, at some angle round it
      let sum = 0, total = 0;
      for (const q of ring) { const w = Math.exp(-((1 - Math.cos(q.angle - angle)) * 60)); sum += w * q.r; total += w; }
      return sum / total;
    };
    const ribs = points.filter((o) => Math.abs(o.p[1] - TOP) < 0.03 && Math.abs(o.p[0]) < 0.24).map(polar), round = waist.map(polar);
    for (const o of points) {
      if (o.p[1] < BELT_Y || o.p[1] > TOP || Math.abs(o.p[0]) > 0.24) continue;
      const { angle, r } = polar(o), t = (o.p[1] - BELT_Y) / (TOP - BELT_Y);
      const line = (radius(round, angle) + 0.001) * (1 - t) + radius(ribs, angle) * t, k = (r + (line - r) * (1 - t * t * t)) / r;
      o.p[0] *= k; o.p[2] = 0.02 + (o.p[2] - 0.02) * k;
    }
    for (const o of points) {
      if (o.p[1] < BELT_Y - 0.02) { o.ease = 1.01; o.squash = 0.12; } // the tail hangs rather than sticks out
      else if (o.p[1] < 1.16) o.ease = 1; // nothing spare to sag into a roll above the belt
    }
    for (const o of points) if (o.p[1] > BELT_Y + 0.03 && o.p[1] < 1.3 && Math.abs(o.p[0]) < 0.24) o.bumps = true; // a high knee reaches his ribs
    const bag = [0.055, 0.92, -0.13];
    for (const o of points) {
      const [, y] = o.p, up = smoothstep(y, 1.22, 1.48), cinch = 1 - smoothstep(Math.abs(y - BELT_Y), 0.022, 0.16);
      const skirt = y < BELT_Y;
      const free = skirt ? 0.05 : 0.016 * (1 - up) + 0.012 * sleeve(o.p);
      o.reach = Math.max(0.0015, free * (1 - cinch) * (skirt ? smoothstep(distance(o.p, bag), 0.05, 0.13) * 0.9 + 0.1 : 1));
      o.inward = skirt ? 0.005 : Math.max(0.003, o.loose * 0.9);
    }
    const collar = loops.reduce((a, b) => (low(a) > low(b) ? a : b));
    for (const i of collar) points[i].reach = 0;

    const cloth = new Cloth(points, triangles, { scale: this.scale, ease: 1.02, drag: 4, hold: 0.03, bend: 0.12, squash: 0.55 });
    const fine = new Smoothed(cloth.count, triangles);
    const geometry = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'rest']) geometry.setAttribute(name, new THREE.BufferAttribute(new Float32Array(fine.count * 3), 3));
    geometry.setIndex(new THREE.BufferAttribute(fine.triangles, 1));
    const rest = geometry.attributes.rest.array;
    fine.apply(cloth.rest, cloth.restNormal, rest, new Float32Array(rest.length));
    // How far each point is from an edge, for the hems and their stitching.
    const edge = new Float32Array(fine.count), neck = new Float32Array(fine.count);
    const rims = loops.map((l) => l.flatMap((i, k) => {
      const a = points[i].p, b = points[l[(k + 1) % l.length]].p;
      return [0, 0.25, 0.5, 0.75].map((t) => a.map((v, c) => v + (b[c] - v) * t));
    }));
    for (let i = 0; i < fine.count; i++) {
      const p = [rest[i * 3], rest[i * 3 + 1], rest[i * 3 + 2]];
      const to = rims.map((rim) => rim.reduce((m, q) => Math.min(m, distance(p, q)), 1));
      edge[i] = Math.min(...to);
      neck[i] = to[loops.indexOf(collar)];
    }
    geometry.setAttribute('edge', new THREE.BufferAttribute(edge, 1));
    geometry.setAttribute('neck', new THREE.BufferAttribute(neck, 1));
    return this.#piece(cloth, geometry, shirtMaterial(), ({ position, normal }) => fine.apply(cloth.pos, cloth.normal, position.array, normal.array));
  }

  /** His thighs, as capsules that push the tail of the shirt aside when he lifts his knees. */
  #measureThighs(trousers) {
    const { bones } = this.skeleton, { points } = pointsOf(trousers), S = this.scale;
    this.thighs = ['l', 'r'].map((side) => {
      const id = bones.findIndex((b) => b.name === 'thigh_' + side), bone = bones[id], knee = bones.find((b) => b.name === 'calf_' + side);
      const a = bone.getWorldPosition(new THREE.Vector3()).divideScalar(S), b = knee.getWorldPosition(new THREE.Vector3()).divideScalar(S);
      const radius = (from, to) => { // typical thickness between two fractions of the way down
        const all = [];
        for (const { p } of points) {
          const q = new THREE.Vector3(...p), t = q.clone().sub(a).dot(b.clone().sub(a)) / a.distanceToSquared(b);
          if (Math.sign(p[0]) === Math.sign(a.x) && t > from && t < to) all.push(q.distanceTo(a.clone().lerp(b, t)));
        }
        return all.sort((x, y) => x - y)[Math.floor(all.length * 0.6)];
      };
      const at = radius(0.2, 0.4), end = radius(0.75, 0.95);
      return { bone, knee, a: new THREE.Vector3(), b: new THREE.Vector3(), ra: (at - 0.005) * S, rb: (end + 0.004) * S };
    });
    this.pieces[1].cloth.capsules = this.thighs;
  }

  /** The belt goes round the outside of the shirt. */
  #letOutBelt(belt) {
    const p = belt.geometry.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), z = p.getZ(i) - 0.02, r = Math.hypot(x, z), k = (r + 0.0095) / r;
      p.setXYZ(i, x * k, p.getY(i), z * k + 0.02);
    }
    belt.material.color.set(0x2a2d2c);
  }

  /** Call once the bones are in place. `falling` is his limp body when he has come off. */
  update(dt, body, falling) {
    const { bones, boneInverses } = this.skeleton, m = new THREE.Matrix4();
    bones.forEach((bone, i) => m.multiplyMatrices(bone.matrixWorld, boneInverses[i]).toArray(this.matrices[i]));
    for (const o of this.thighs) { o.knee.getWorldPosition(o.b); o.bone.getWorldPosition(o.a).lerp(o.b, 0.22); }
    const floor = falling && body.y - body.floor(body.x, body.z) < 1.3 ? body.floor : null;
    for (const { cloth, mesh, write } of this.pieces) {
      if (!mesh.visible) continue;
      cloth.update(dt, this.matrices, floor);
      write(mesh.geometry.attributes);
      mesh.geometry.attributes.position.needsUpdate = mesh.geometry.attributes.normal.needsUpdate = true;
    }
    this.bag.update(dt, floor);
  }
}

/** Washed cotton jersey: a slight heather, a ribbed collar, and stitched hems. */
function shirtMaterial() {
  const material = new THREE.MeshStandardMaterial({ color: SHIRT, roughness: 0.95, side: THREE.DoubleSide });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 rest;\nattribute float edge;\nattribute float neck;\nvarying vec3 vRest;\nvarying float vEdge;\nvarying float vNeck;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvRest = rest; vEdge = edge; vNeck = neck;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', /* glsl */ `#include <common>
        varying vec3 vRest;
        varying float vEdge;
        varying float vNeck;
        float speck( vec3 p ) {
          vec3 i = floor( p ), f = fract( p );
          f = f * f * ( 3.0 - 2.0 * f );
          #define H( o ) fract( sin( dot( i + o, vec3( 127.1, 311.7, 74.7 ) ) ) * 43758.5453 )
          return mix( mix( mix( H( vec3( 0, 0, 0 ) ), H( vec3( 1, 0, 0 ) ), f.x ), mix( H( vec3( 0, 1, 0 ) ), H( vec3( 1, 1, 0 ) ), f.x ), f.y ),
                      mix( mix( H( vec3( 0, 0, 1 ) ), H( vec3( 1, 0, 1 ) ), f.x ), mix( H( vec3( 0, 1, 1 ) ), H( vec3( 1, 1, 1 ) ), f.x ), f.y ), f.z );
        }`)
      .replace('#include <color_fragment>', /* glsl */ `
        #include <color_fragment>
        float pixel = length( fwidth( vRest ) );
        float weave = 1.0 - smoothstep( 0.0008, 0.004, pixel ); // threads fade out before they can shimmer
        diffuseColor.rgb *= 0.95 + 0.1 * speck( vRest * 14.0 );
        diffuseColor.rgb *= 1.0 + weave * 0.22 * ( speck( vRest * vec3( 420.0, 1300.0, 420.0 ) ) - 0.5 );
        float width = max( 0.0011, pixel * 0.6 ), strength = 0.0011 / width;
        float stitch = 1.0 - smoothstep( 0.0, width, abs( vEdge - 0.019 ) );
        stitch += 1.0 - smoothstep( 0.0, width, abs( vEdge - 0.0145 ) );
        diffuseColor.rgb *= 1.0 - 0.45 * strength * min( stitch, 1.0 );
        diffuseColor.rgb *= 1.0 - 0.2 * ( 1.0 - smoothstep( 0.016, 0.018, vNeck ) );
        if ( ! gl_FrontFacing ) diffuseColor.rgb *= 0.55; // inside of the cloth`);
  };
  return material;
}
