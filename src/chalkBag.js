import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Cloth } from './cloth.js';
import { mulberry32 } from './random.js';

const GRAVITY = 9.8;
const DROP = 0.08;      // from the belt to the middle of the bag
const RIM = 0.052;      // height of the rim above the middle
const AROUND = 40;
const { clamp, smoothstep } = THREE.MathUtils;

// Outline from the bottom up: height, half width, half depth. A full, slumped sack drawn in below a stiff rim.
const PROFILE = [
  [-0.078, 0.004, 0.003], [-0.0775, 0.024, 0.017], [-0.073, 0.042, 0.031], [-0.062, 0.0555, 0.042], [-0.046, 0.0615, 0.0475],
  [-0.028, 0.0595, 0.046], [-0.011, 0.053, 0.041], [0.004, 0.0455, 0.035], [0.017, 0.0395, 0.0305], [0.027, 0.0375, 0.029],
  [0.036, 0.0405, 0.0315], [0.045, 0.0445, 0.0345], [RIM, 0.046, 0.036],
];

/** A point on the bag's outline: `a` runs round it, with the back (away from him) at +z. Squarer than an ellipse. */
function outline(width, depth, a) {
  const c = Math.cos(a), s = Math.sin(a), k = Math.pow(Math.pow(Math.abs(c), 2.7) + Math.pow(Math.abs(s), 2.7), -1 / 2.7);
  return [width * c * k, depth * s * k * (s > 0 ? 1.08 : 0.9)];
}

/** Rows of points round the bag, joined into a surface facing outwards (or inwards). */
function surface(rows, inside) {
  const points = rows.flat(), triangles = [];
  for (let r = 0; r < rows.length - 1; r++) for (let k = 0; k < AROUND; k++) {
    const a = r * AROUND + k, b = r * AROUND + (k + 1) % AROUND, c = a + AROUND, d = b + AROUND;
    triangles.push(...(inside ? [a, b, c, b, d, c] : [a, c, b, b, c, d]));
  }
  return { points, triangles };
}

/** A chalk bag: a soft sack that swings from the belt on its strap, bulges and squashes, and never enters his body. */
export class ChalkBag {
  /** `hang` is the point on the belt it hangs from, in the model's rest pose; `pelvis` must be in that pose now. */
  constructor(scene, pelvis, scale, hang) {
    this.scale = scale;
    this.pelvis = pelvis;
    this.hang = pelvis.worldToLocal(hang.clone().multiplyScalar(scale));
    this.pelvisRest = pelvis.getWorldQuaternion(new THREE.Quaternion()).invert();
    this.at = null;
    this.frame = new THREE.Matrix4();
    this.anchor = [new Float32Array(16)];
    this.group = new THREE.Group(); // the stiff parts
    this.group.matrixAutoUpdate = false;
    scene.add(this.group);
    this.#makeSack(scene);
    this.#makeFittings();
    this.group.traverse((o) => { o.castShadow = o.receiveShadow = true; o.frustumCulled = false; });
  }

  #makeSack(scene) {
    const rng = mulberry32(12), lumps = [0, 1, 2, 3].map(() => rng() * 6.3);
    const { points, triangles } = surface(PROFILE.map(([y, w, d]) => Array.from({ length: AROUND }, (_, k) => {
      const a = (k / AROUND) * Math.PI * 2, full = 1 - smoothstep(y, -0.01, 0.035);
      const lump = 1 + full * (0.07 * Math.sin(a * 2 + lumps[0]) + 0.045 * Math.sin(a * 3 + y * 60 + lumps[1]));
      const gather = 1 + 0.045 * Math.sin(a * 10 + lumps[2]) * smoothstep(y, -0.05, 0.02) * (1 - smoothstep(y, 0.03, 0.046)); // where the cord draws it in
      const [x, z] = outline(w * lump * gather, d * lump * gather, a);
      return [x + 0.007 * full, y - 0.01 * full * Math.cos(a - 0.4), z]; // slumped to one side
    })), false);
    this.cloth = new Cloth(points.map((p) => {
      const soft = 1 - smoothstep(p[1], -0.03, 0.034);
      return { p, bones: [0, 0, 0, 0], weights: [1, 0, 0, 0], reach: 0.017 * soft, inward: 0.012 };
    }), triangles, { scale: this.scale, ease: 1.02, drag: 1, hold: 0.045, bend: 0.25, squash: 0.5 });
    const geometry = new THREE.BufferGeometry(), colors = [];
    const cloth = new THREE.Color(0x5a4034), base = new THREE.Color(0x2b2d2f), chalk = new THREE.Color(0xd9d5cc), c = new THREE.Color();
    for (const [x, y, z] of points) {
      c.copy(y < -0.05 ? base : cloth);
      const dust = smoothstep(y, 0, RIM) * 0.22;
      c.lerp(chalk, clamp(dust, 0, 0.6));
      colors.push(c.r, c.g, c.b);
    }
    geometry.setAttribute('position', new THREE.BufferAttribute(this.cloth.pos, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('normal', new THREE.BufferAttribute(this.cloth.normal, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(triangles);
    this.sack = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 }));
    this.sack.castShadow = this.sack.receiveShadow = true;
    this.sack.frustumCulled = false;
    scene.add(this.sack);
  }

  #makeFittings() {
    const rng = mulberry32(5);
    const add = (geometry, color, roughness = 1) => {
      const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color, roughness }));
      this.group.add(mesh);
      return mesh;
    };
    const ring = (y, grow, wobble = 0) => new THREE.CatmullRomCurve3(Array.from({ length: 20 }, (_, k) => {
      const [x, z] = outline(0.047 + grow, 0.037 + grow, (k / 20) * Math.PI * 2);
      return new THREE.Vector3(x, y + (rng() - 0.5) * wobble, z);
    }), true);
    const lumpy = (g, by) => { // fleece and chalk are uneven
      const p = g.attributes.position;
      for (let i = 0; i < p.count; i++) p.setXYZ(i, ...['getX', 'getY', 'getZ'].map((f) => p[f](i) + (rng() - 0.5) * by));
      g.computeVertexNormals();
      return g;
    };
    // Fleece rolled over the rim and down inside, with chalk in the bottom.
    const row = (y, grow) => Array.from({ length: AROUND }, (_, k) => {
      const [x, z] = outline(0.045 + grow, 0.035 + grow, (k / AROUND) * Math.PI * 2);
      return [x, y, z];
    });
    const lining = surface([row(RIM, 0), row(0.027, -0.0095), row(0.012, -0.007)], true);
    const inner = new THREE.BufferGeometry();
    inner.setAttribute('position', new THREE.Float32BufferAttribute(lining.points.flat(), 3));
    inner.setIndex(lining.triangles);
    inner.computeVertexNormals();
    const roll = lumpy(new THREE.TubeGeometry(ring(RIM, -0.001, 0.002), 72, 0.0052, 7, true), 0.0016);
    for (const g of [inner, roll]) add(g, 0xcfc8ba);
    add(lumpy(new THREE.CircleGeometry(0.0375, 24).rotateX(-Math.PI / 2).scale(1, 1, 0.8).translate(0, 0.018, 0), 0.004), 0xf4f2ee);

    // Drawstring, its toggle and loose ends.
    const cord = [new THREE.TubeGeometry(ring(0.027, -0.0085), 48, 0.0017, 5, true)];
    for (const [dx, dy] of [[0.007, -0.034], [-0.004, -0.041]]) {
      cord.push(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([
        new THREE.Vector3(0.012, 0.027, 0.031), new THREE.Vector3(0.012 + dx * 0.4, 0.02, 0.041), new THREE.Vector3(0.012 + dx, 0.027 + dy, 0.054),
      ]), 10, 0.0015, 5));
    }
    add(mergeGeometries(cord), 0xd08a2c, 0.8);
    add(new THREE.CapsuleGeometry(0.005, 0.008, 4, 10).translate(0.0135, 0.0215, 0.039), 0x1d1f20, 0.45);

    // Webbing loops up to the belt, on the side against him.
    const web = [];
    for (const x of [-0.022, 0.022]) web.push(new THREE.BoxGeometry(0.013, DROP - 0.012, 0.0025).translate(x, 0.05, -0.0385));
    web.push(new THREE.BoxGeometry(0.06, 0.013, 0.003).translate(0, 0.022, -0.0385));
    add(mergeGeometries(web), 0x24272a, 0.9);

    // A brush in an elastic loop on one side.
    const side = 0.056;
    add(new THREE.CapsuleGeometry(0.0048, 0.088, 4, 8).scale(0.75, 1, 1).rotateX(0.1).rotateZ(0.12).translate(side, 0.012, 0.004), 0xb98a55, 0.7);
    add(lumpy(new THREE.BoxGeometry(0.007, 0.022, 0.008, 3, 4, 3), 0.0012).rotateX(0.1).rotateZ(0.12).translate(side + 0.0045, 0.047, 0.008), 0xb9ad92);
    add(new THREE.TorusGeometry(0.0072, 0.0016, 5, 14).rotateX(Math.PI / 2).scale(1, 3.5, 1).translate(side - 0.001, 0.012, 0.004), 0x24272a, 0.9);
  }

  /** `floor(x, z)`, if given, is the ground's height. */
  update(dt, floor) {
    const { pelvis, scale: S } = this;
    const hang = pelvis.localToWorld(this.hang.clone());
    const turn = pelvis.getWorldQuaternion(new THREE.Quaternion()).multiply(this.pelvisRest);
    const back = new THREE.Vector3(0, 0, -1).applyQuaternion(turn), down = new THREE.Vector3(0, -1, 0).applyQuaternion(turn);
    const length = DROP * S, out = 0.047 * S; // the bag's own thickness keeps its middle this far off him
    if (!this.at || this.at.distanceTo(hang) > 0.5 + 60 * dt) {
      this.at = hang.clone().addScaledVector(down, length).addScaledVector(back, out);
      this.was = this.at.clone();
      this.lastHang = hang.clone();
    }
    // The bag as a weight on a string.
    const steps = Math.max(1, Math.min(6, Math.ceil(dt * 200))), h = Math.min(dt / steps, 1 / 60), v = new THREE.Vector3(), from = new THREE.Vector3();
    for (let s = 1; s <= steps && dt > 0; s++) {
      from.lerpVectors(this.lastHang, hang, s / steps);
      const carried = v.subVectors(hang, this.lastHang).divideScalar(steps).clone();
      v.subVectors(this.at, this.was);
      // Friction against him, and air, wear the swing down.
      v.lerp(carried, 1 - Math.exp(-2.2 * h));
      v.y -= GRAVITY * h * h;
      this.was.copy(this.at);
      this.at.add(v);
      for (let k = 0; k < 3; k++) {
        v.subVectors(this.at, from).setLength(Math.hypot(length, out));
        this.at.copy(from).add(v);
        const near = out - v.dot(back);
        if (near > 0) this.at.addScaledVector(back, near);
        const high = -v.dot(down) + 0.02; // the strap can't fold up through the belt
        if (high > 0) this.at.addScaledVector(down, high);
      }
      if (floor) this.at.y = Math.max(this.at.y, floor(this.at.x, this.at.z) + 0.045 * S);
    }
    this.lastHang.copy(hang);

    // Upright along the strap, with its flat side to him.
    const up = v.copy(hang).addScaledVector(back, out).sub(this.at).normalize().clone();
    const right = new THREE.Vector3().crossVectors(up, back).normalize(), z = new THREE.Vector3().crossVectors(right, up);
    this.frame.makeBasis(right, up, z).scale(new THREE.Vector3(S, S, S)).setPosition(this.at);
    this.group.matrix.copy(this.frame);
    this.group.matrixWorldNeedsUpdate = true;
    this.frame.toArray(this.anchor[0]);
    this.cloth.update(dt, this.anchor, floor);
    const { position, normal } = this.sack.geometry.attributes;
    position.needsUpdate = normal.needsUpdate = true;
  }
}
