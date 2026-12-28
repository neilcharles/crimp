import * as THREE from 'three';

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const Q = () => new THREE.Quaternion();
const DOWN = V(0, -1, 0);

// ---- Tunables -------------------------------------------------------------
const GRAVITY = 9.8;
const STEP = 1 / 240;        // physics step, short enough that a 60 m fall can't pass through the ground
const PASSES = 12;           // constraint passes per step
const AIR = 0.12;            // air drag per second on the body; hands and feet trail behind it
const LIMB_AIR = 0.5;
const SIDE_AIR = 1.0;        // extra sideways drag, so he lands at the foot of the cliff
const BOUNCE = 0.12;         // speed kept when something hits rock
const MAX_RISE = 0.8;        // his body as a whole never rebounds faster than this (m/s): a few centimetres
const FRICTION = 0.75;
const SETTLE = 4;            // once down, how quickly the leftover movement dies away (per second, growing each second)
const EASE = 1.0;            // a climbing pose can exceed the limits here; they close in this fast (m/s) so nothing snaps
const TUMBLE = V(1.7, 0.25, 0.6); // starting spin (rad/s): over backwards and a little to one side
const BUCKLE = { leftHand: 0.8, rightHand: 0.7, leftFoot: 0.72, rightFoot: 0.86 }; // how straight each limb can be once he's down
const STILL_FROM = 1.8, STILL_BY = 3.5; // seconds lying down between which the last movement fades to nothing
const LYING = 0.3;           // waist and shoulders this close (m) to the ground count as lying down
const TOPPLE_TIME = 4;       // if still propped up this long after landing, settle there anyway

const HAND_LENGTH = 0.12, FOOT_LENGTH = 0.148;
// Body parts are spheres: [radius, mass].
const PARTS = {
  shoulder: [0.085, 5], hip: [0.105, 7], waist: [0.11, 10], head: [0.105, 5],
  elbow: [0.05, 1.5], wrist: [0.04, 1], knee: [0.065, 3], ankle: [0.055, 1.5], tip: [0.035, 0.4],
};

/** World rotation of a body section, from the line across it and the line up it. */
function frame(right, up, out) {
  const x = right.clone().normalize();
  const y = up.clone().addScaledVector(x, -up.dot(x)).normalize();
  return out.setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, V().crossVectors(x, y)));
}

/**
 * The falling body: point masses joined by fixed lengths (position-based dynamics), with joint limits and
 * collisions against the cliff and the ground. The torso is two triangles meeting at the waist, so it can fold.
 * Starts from the climber's exact pose. Reads out as `body`, `hips`, `pelvisQuat`, `chestQuat`, `headDir` and `limbs`.
 */
export class Ragdoll {
  constructor(climber, surfaceZ, groundY) {
    this.surfaceZ = surfaceZ;
    this.groundY = groundY;
    this.points = [];
    this.links = [];
    this.slack = 0.4;     // how far (m) joints may still exceed their limits
    this.landed = false;  // torso or head has hit the ground
    this.resting = false; // finished moving
    this.time = 0; this.landedTime = 0; this.lyingTime = 0;
    this.body = climber.body.clone();
    this.hips = V(); this.headDir = V();
    this.pelvisQuat = Q(); this.chestQuat = Q();
    this.#build(climber);
    this.#readPose();
  }

  #point(part, pos, core = false) {
    const [r, mass] = PARTS[part];
    const p = { pos: pos.clone(), prev: pos.clone(), r, w: 1 / mass, core, drag: core ? AIR : LIMB_AIR, hit: null, speed: 0 };
    this.points.push(p);
    return p;
  }

  /** Keeps two points at least `min` and at most `max` apart. */
  #link(a, b, min, max = min) {
    const d = a.pos.distanceTo(b.pos);
    const link = { a, b, min, max, under: Math.max(0, min - d), over: Math.max(0, d - max) };
    this.links.push(link);
    return link;
  }

  #build(climber) {
    const { body, torsoQuat, limbs: L } = climber;
    const at = (v) => v.clone().applyQuaternion(torsoQuat).add(body);
    const rootL = L.leftHand.def.root, rootR = L.rightHand.def.root, hipL = L.leftFoot.def.root, hipR = L.rightFoot.def.root;
    const waist = (this.waist = this.#point('waist', body, true));
    const sl = this.#point('shoulder', at(rootL), true), sr = this.#point('shoulder', at(rootR), true);
    const hl = this.#point('hip', at(hipL), true), hr = this.#point('hip', at(hipR), true);
    const headRest = V(0, 0.5, -0.05);
    const head = (this.head = this.#point('head', at(headRest), true));
    Object.assign(this, { sl, sr, hl, hr });
    const rigid = (a, b) => this.#link(a, b, a.pos.distanceTo(b.pos));
    rigid(waist, sl); rigid(waist, sr); rigid(sl, sr);
    rigid(waist, hl); rigid(waist, hr); rigid(hl, hr);
    // The spine folds and twists only so far.
    const long = sl.pos.distanceTo(hl.pos), cross = sl.pos.distanceTo(hr.pos);
    this.#link(sl, hl, long * 0.78, long); this.#link(sr, hr, long * 0.78, long);
    this.#link(sl, hr, cross * 0.82, cross); this.#link(sr, hl, cross * 0.82, cross);
    const neck = head.pos.distanceTo(sl.pos), crown = head.pos.distanceTo(waist.pos);
    this.#link(head, sl, neck * 0.8, neck * 1.05); this.#link(head, sr, neck * 0.8, neck * 1.05);
    this.#link(head, waist, crown * 0.86, crown);

    // How each section's frame sits relative to the torso when he is upright.
    const mid = (a, b) => a.clone().add(b).multiplyScalar(0.5);
    this.chestRest = frame(rootR.clone().sub(rootL), mid(rootL, rootR), Q()).invert();
    this.pelvisRest = frame(hipR.clone().sub(hipL), mid(hipL, hipR).negate(), Q()).invert();
    this.headUp = headRest.clone().sub(mid(rootL, rootR)).normalize();

    this.limbs = {};
    for (const [name, limb] of Object.entries(L)) {
      const { hand, side, l1, l2 } = limb.def;
      const root = hand ? (side < 0 ? sl : sr) : (side < 0 ? hl : hr);
      const mid = this.#point(hand ? 'elbow' : 'knee', limb.mid);
      const end = this.#point(hand ? 'wrist' : 'ankle', limb.end);
      const length = hand ? HAND_LENGTH : FOOT_LENGTH;
      const dir = hand ? limb.end.clone().sub(limb.mid) : limb.target.clone().sub(limb.end);
      const tip = this.#point('tip', limb.end.clone().addScaledVector(dir.normalize(), length));
      this.#link(root, mid, l1); this.#link(mid, end, l2); this.#link(end, tip, length);
      const reach = this.#link(root, end, hand ? 0.17 : 0.27, l1 + l2);   // elbow and knee fold only so far
      if (hand) this.#link(mid, tip, Math.hypot(l2, length), l2 + length); // wrist: up to 90 degrees
      else this.#link(mid, tip, Math.hypot(l2, length) * 0.93, l2 + length * 0.8); // ankle: flexed to pointed
      this.limbs[name] = { hand, side, l1, root, mid, end, tip, reach };
    }
    // Keep limbs from passing through the torso, the head and each other.
    const apart = (a, b, gap = a.r + b.r) => this.#link(a, b, gap, Infinity);
    for (const { hand, mid, end, root } of Object.values(this.limbs)) {
      for (const core of [waist, sl, sr, hl, hr, head]) {
        if (core !== root) { apart(mid, core); apart(end, core); }
      }
      if (!hand) { apart(mid, head, 0.4); apart(end, head, 0.6); apart(mid, sl, 0.36); apart(mid, sr, 0.36); } // he isn't that supple
    }
    const { leftHand: lh, rightHand: rh, leftFoot: lf, rightFoot: rf } = this.limbs;
    this.#link(lf.mid, rf.mid, 0.13, 0.75); // no splits
    for (const [a, b] of [[lh, rh], [lf, rf], [lh, lf], [lh, rf], [rh, lf], [rh, rf]]) {
      for (const p of [a.mid, a.end]) for (const q of [b.mid, b.end]) apart(p, q);
    }

    // Peel off backwards: a push away from the rock plus a slow tumble about the body's centre.
    const v = V();
    for (const p of this.points) {
      v.crossVectors(TUMBLE, p.pos.clone().sub(body)).add(climber.vel);
      p.prev.addScaledVector(v, -STEP);
    }
  }

  update(dt) {
    if (this.resting) return;
    this.time += dt;
    while (this.time >= STEP && !this.resting) { this.time -= STEP; this.#step(); }
    this.#readPose();
  }

  #step() {
    const calm = this.landed ? Math.exp(-STEP * SETTLE * Math.min(3, 0.2 + this.lyingTime)) : 1;
    const fade = 1 - THREE.MathUtils.smoothstep(this.lyingTime, STILL_FROM, STILL_BY);
    const v = V();
    for (const p of this.points) {
      v.subVectors(p.pos, p.prev).multiplyScalar(calm * Math.exp(-STEP * p.drag));
      const side = Math.exp(-STEP * SIDE_AIR);
      v.x *= side; v.z *= side;
      v.y -= GRAVITY * STEP * STEP;
      p.prev.copy(p.pos);
      p.pos.add(v);
      p.fall = v.clone(); // movement this step before anything got in the way
      p.hit = null;
    }
    this.slack = Math.max(0, this.slack - EASE * STEP);
    for (const link of this.links) {
      link.under = Math.max(0, link.under - EASE * STEP);
      link.over = Math.max(0, link.over - EASE * STEP);
    }
    this.#updateFrames();
    for (let i = 0; i < PASSES; i++) {
      for (const link of this.links) this.#solveLink(link);
      for (const limb of Object.values(this.limbs)) this.#limitJoint(limb);
      for (const p of this.points) this.#collide(p);
    }
    for (const p of this.points) {
      if (p.hit) {
        // Kill the speed into the rock (bar a small bounce) and rub off the speed along it.
        v.subVectors(p.pos, p.prev);
        const out = v.dot(p.hit), into = Math.min(0, p.fall.dot(p.hit));
        v.addScaledVector(p.hit, -out).multiplyScalar(1 - FRICTION * 0.25);
        const bounce = -into / STEP > 1 ? -into * BOUNCE : 0;
        v.addScaledVector(p.hit, bounce);
        p.prev.subVectors(p.pos, v);
        if (p.core && p.grounded && !this.landed) this.#land();
      }
      if (fade < 1) p.pos.lerpVectors(p.prev, p.pos, fade);
    }
    this.#loseEnergy();
    if (!this.landed) return;
    this.landedTime += STEP;
    const low = (p) => p.pos.y - this.groundY(p.pos.x, p.pos.z) < LYING;
    if (this.landedTime > TOPPLE_TIME || (low(this.waist) && low(this.sl) && low(this.sr))) this.lyingTime += STEP;
    this.resting = this.lyingTime > STILL_BY;
  }

  /**
   * Pushing joints back inside their limits and body parts out of the rock moves them, which would carry on as speed and
   * fling him into the air. Nothing here can add energy to a limp body, so slow him to no more than he had before.
   */
  #loseEnergy() {
    let before = 0, after = 0;
    for (const p of this.points) {
      before += p.fall.lengthSq() / p.w;
      after += p.pos.distanceToSquared(p.prev) / p.w;
    }
    if (after > before) {
      const keep = Math.sqrt(before / after);
      for (const p of this.points) p.prev.lerpVectors(p.pos, p.prev, keep);
    }
    let mass = 0, rise = 0;
    for (const p of this.points) { mass += 1 / p.w; rise += (p.pos.y - p.prev.y) / p.w; }
    const excess = rise / mass - MAX_RISE * STEP;
    if (excess > 0) for (const p of this.points) p.prev.y += excess;
  }

  /** Hitting the ground takes the strength out of him: the limbs buckle. */
  #land() {
    this.landed = true;
    for (const [name, { reach }] of Object.entries(this.limbs)) {
      reach.over = reach.max * (1 - BUCKLE[name]);
      reach.max *= BUCKLE[name];
    }
  }

  #solveLink(link) {
    const { a, b } = link, min = link.min - link.under, max = link.max + link.over;
    const d = V().subVectors(b.pos, a.pos), len = d.length();
    if (len >= min && len <= max) return;
    d.multiplyScalar((len - (len < min ? min : max)) / ((len || 1e-6) * (a.w + b.w)));
    a.pos.addScaledVector(d, a.w);
    b.pos.addScaledVector(d, -b.w);
  }

  /** Knees fold backwards and elbows forwards only; a thigh can't swing far behind or across the body. */
  #limitJoint({ hand, side, l1, root, mid, end, tip }) {
    const quat = hand ? this.chestQuat : this.pelvisQuat;
    const share = (p, q, dir, amount) => { // move p along dir and q against it, by mass
      const k = amount / (p.w + q.w);
      p.pos.addScaledVector(dir, p.w * k);
      q.pos.addScaledVector(dir, -q.w * k);
    };
    const upper = V().subVectors(mid.pos, root.pos).normalize();
    if (!hand) {
      const back = V(0, 0, 1).applyQuaternion(quat), across = V(-side, 0, 0).applyQuaternion(quat);
      const behind = upper.dot(back) - 0.35 - this.slack * 2, over = upper.dot(across) - 0.35 - this.slack * 2;
      if (behind > 0) share(root, mid, back, behind * l1 * 0.5);
      if (over > 0) share(root, mid, across, over * l1 * 0.5);
      upper.subVectors(mid.pos, root.pos).normalize();
    }
    // The way the joint points when bent, carried along as the limb swings away from hanging straight down.
    const hang = DOWN.clone().applyQuaternion(quat);
    if (upper.dot(hang) < -0.9) return; // straight overhead: any direction will do
    const point = V(0, 0, hand ? 1 : -1).applyQuaternion(quat).applyQuaternion(Q().setFromUnitVectors(hang, upper));
    const wrong = -V().addVectors(root.pos, end.pos).multiplyScalar(-0.5).add(mid.pos).dot(point) - this.slack;
    if (wrong > 0) {
      const k = wrong / (mid.w + (root.w + end.w) / 4) * 0.5;
      mid.pos.addScaledVector(point, mid.w * k);
      root.pos.addScaledVector(point, -root.w * k / 2);
      end.pos.addScaledVector(point, -end.w * k / 2);
    }
    if (!hand) { // toes point the same way as the knee
      const toes = 0.05 - this.slack - V().subVectors(tip.pos, end.pos).dot(point);
      if (toes > 0) share(tip, end, point, toes * 0.5);
    }
  }

  /** Pushes a point out of the ground or the cliff. */
  #collide(p) {
    const e = 0.04, { x, y, z } = p.pos;
    const g = this.groundY(x, z);
    p.grounded = false;
    if (y - g < p.r * 1.5) {
      const n = V(g - this.groundY(x + e, z), e, g - this.groundY(x, z + e)).normalize();
      const depth = p.r - (y - g) * n.y;
      if (depth > 0) { p.pos.addScaledVector(n, depth); p.hit = n; p.grounded = true; }
    }
    const s = this.surfaceZ(p.pos.x, p.pos.y);
    if (p.pos.z - s < p.r * 3) {
      const n = V(s - this.surfaceZ(p.pos.x + e, p.pos.y), s - this.surfaceZ(p.pos.x, p.pos.y + e), e).normalize();
      const depth = p.r - (p.pos.z - s) * n.z;
      if (depth > 0) { p.pos.addScaledVector(n, depth); if (!p.grounded) p.hit = n; }
    }
  }

  #updateFrames() {
    const { sl, sr, hl, hr, waist } = this;
    const chest = V().addVectors(sl.pos, sr.pos).multiplyScalar(0.5);
    this.hips.addVectors(hl.pos, hr.pos).multiplyScalar(0.5);
    frame(V().subVectors(sr.pos, sl.pos), chest.clone().sub(waist.pos), this.chestQuat).multiply(this.chestRest);
    frame(V().subVectors(hr.pos, hl.pos), waist.pos.clone().sub(this.hips), this.pelvisQuat).multiply(this.pelvisRest);
    this.headDir.subVectors(this.head.pos, chest).normalize();
  }

  #readPose() {
    this.#updateFrames();
    this.body.copy(this.waist.pos);
  }
}
