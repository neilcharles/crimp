import * as THREE from 'three';
import { surfaceZ, plateauY, HOLD_Z } from './wall.js';

const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);
const { smoothstep, clamp } = THREE.MathUtils;

// ---- Tunables -------------------------------------------------------------
const STAND = 1.18;          // torso height above the ground when walking
const STRIDE = 0.6;          // metres per step
const STEP_TIME = 0.52;      // seconds per step
const STEPS = 6;             // steps taken across the plateau after standing up
const SOLE = 0.03;           // ball of the foot to the ground
const FOOT_X = 0.11;
const FOLD = 0.33;           // a moving foot goes no nearer its hip than this
const HAND_AT = 0.15;        // how far (m) back from the lip the hands press down
const STAND_UP = 2.75;       // when (s) he is up on both feet and starts walking

/**
 * The finish of a climb, played automatically: he slaps both hands onto the slope above the lip, walks his feet up,
 * presses out the mantle, gets a foot over, stands and walks onto the plateau. Works from whatever pose he arrives in.
 *
 * Places along the way are given by `u`: metres above the lip while negative (down the face), metres back from it
 * once positive. Limbs follow a list of moves; the torso follows keyframes.
 */
export class TopOut {
  constructor(climber) {
    this.climber = climber;
    this.height = climber.wall.height;
    this.x = climber.body.x;
    this.time = 0;
    this.done = false;
    this.quat = new THREE.Quaternion();
    const { leftHand: lh, rightHand: rh, leftFoot: lf, rightFoot: rf } = climber.limbs;
    this.planted = { leftHand: !!lh.hold, rightHand: !!rh.hold };

    // The lower foot steps first and the other one goes over the top.
    const [first, second] = lf.target.y <= rf.target.y ? [lf, rf] : [rf, lf];
    const [h1, h2] = lh.target.y <= rh.target.y ? [lh, rh] : [rh, lh];
    this.moves = Object.fromEntries(Object.keys(climber.limbs).map((n) => [n, []]));
    const move = (limb, from, to, u, spread, lift) => {
      this.moves[limb.name].push({ from, to, pos: this.#place(this.x + limb.def.side * spread, u, limb.def.hand), lift });
    };
    move(first, 0, 0.35, -1.12, 0.16, 0.06);
    move(h1, 0.25, 0.65, HAND_AT, 0.23, 0.2);
    move(second, 0.45, 0.8, -0.95, 0.16, 0.06);
    move(h2, 0.65, 1.0, HAND_AT + 0.03, 0.23, 0.2);
    move(first, 1.0, 1.35, -0.55, 0.16, 0.06);
    move(second, 1.4, 1.95, 0.34, 0.17, 0.3);
    move(first, 1.95, STAND_UP - 0.1, 0.72, FOOT_X, 0.3);
    let u = 0.72;
    for (let i = 0; i < STEPS; i++) {
      const last = i === STEPS - 1; // bring the feet together
      if (!last) u += STRIDE;
      const t = STAND_UP + i * STEP_TIME;
      move(i % 2 ? first : second, t + 0.05, t + STEP_TIME, u, FOOT_X, 0.09);
    }
    this.release = { [h1.name]: 2.0, [h2.name]: 2.2 };
    for (const [name, list] of Object.entries(this.moves)) {
      let at = climber.limbs[name].target.clone();
      for (const m of list) { m.start = at; at = m.pos; }
    }

    // Torso keyframes: [time, height, depth from the lip (negative = out over the drop), forward lean].
    const { body } = climber, H = this.height;
    const lip = surfaceZ(this.x, H);
    const over = (d) => plateauY(H, this.x, Math.max(0, d));
    this.keys = [
      [0, body.y, lip - body.z, 0.12],
      [0.55, H - 0.42, -0.34, 0.1],
      [1.0, H - 0.2, -0.31, 0.35],
      [1.5, H + 0.36, -0.12, 0.85],
      [1.95, H + 0.56, 0.0, 0.85],
      [2.35, over(0.18) + 0.8, 0.18, 0.55],
      [STAND_UP, over(0.36) + STAND - 0.08, 0.36, 0.2],
    ];
    for (let i = 1; i < STEPS; i++) {
      const d = 0.72 + i * STRIDE - 0.42;
      this.keys.push([STAND_UP + i * STEP_TIME, over(d) + STAND, d, 0.1]);
    }
    const end = u - 0.13;
    this.keys.push([STAND_UP + STEPS * STEP_TIME, over(end) + STAND + 0.05, end, 0.02]);
    this.length = this.keys.at(-1)[0];
  }

  /** A point on the face or the plateau for a hand or the ball of a foot. */
  #place(x, u, hand) {
    if (u < 0) return V(x, this.height + u, surfaceZ(x, this.height + u) + HOLD_Z);
    return V(x, plateauY(this.height, x, u) + SOLE, surfaceZ(x, this.height) - u);
  }

  /** Smooth curve through the torso keyframes, without stopping at each one. */
  #torsoAt(t) {
    const k = this.keys;
    let i = 0;
    while (i < k.length - 2 && t > k[i + 1][0]) i++;
    const a = k[i], b = k[i + 1], h = b[0] - a[0], s = clamp((t - a[0]) / h, 0, 1);
    const slope = (j, c) => (j === 0 || j === k.length - 1 ? 0 : (k[j + 1][c] - k[j - 1][c]) / (k[j + 1][0] - k[j - 1][0]));
    return [1, 2, 3].map((c) => {
      const s2 = s * s, s3 = s2 * s;
      return (2 * s3 - 3 * s2 + 1) * a[c] + (s3 - 2 * s2 + s) * h * slope(i, c)
        + (3 * s2 - 2 * s3) * b[c] + (s3 - s2) * h * slope(i + 1, c);
    });
  }

  update(dt) {
    const c = this.climber;
    const t = (this.time = Math.min(this.time + dt, this.length + 1));
    const [y, depth, lean] = this.#torsoAt(t);
    const walk = smoothstep(t, STAND_UP - 0.3, STAND_UP + 0.3) * (1 - smoothstep(t, this.length - 0.5, this.length));
    // Arms and shoulders swing against the legs: which foot is ahead, -1 (right) to 1 (left).
    const { leftFoot: lf, rightFoot: rf, leftHand, rightHand } = c.limbs;
    const stride = clamp((rf.target.z - lf.target.z) / STRIDE, -1, 1) * walk;
    c.body.set(this.x, y, surfaceZ(this.x, this.height) - depth);
    this.quat.setFromEuler(new THREE.Euler(-lean, -0.12 * stride, 0, 'ZYX'));
    c.torsoQuat.slerp(this.quat, 1 - Math.exp(-dt * 9));

    for (const [name, list] of Object.entries(this.moves)) {
      const limb = c.limbs[name];
      for (const m of list) {
        if (t < m.from || t >= this.release[name]) break;
        const s = smoothstep(t, m.from, m.to), arc = Math.sin(Math.PI * s) * m.lift;
        limb.target.lerpVectors(m.start, m.pos, s);
        // Lift clear of the rock: outwards on the face, upwards on top, and both when going over the lip.
        limb.target.y += m.pos.y > this.height ? arc : arc * 0.3;
        if (m.start.y < this.height) limb.target.z += arc * 0.8;
        if (!limb.def.hand && s > 0 && s < 1) this.#keepClear(limb, Math.sin(Math.PI * s));
      }
    }
    for (const limb of [leftHand, rightHand]) {
      const { name, def } = limb;
      const pressing = t >= this.moves[name][0].from;
      this.planted[name] = pressing && t < this.release[name];
      if (t >= this.release[name]) {
        // Arms hang and swing.
        const swing = -def.side * stride;
        const hang = V(def.side * 0.07, -0.49, -0.07 - 0.2 * swing).add(def.root).applyQuaternion(c.torsoQuat).add(c.body);
        limb.target.lerp(hang, 1 - Math.exp(-dt * 9));
      }
    }
    this.done = t >= this.length;
  }

  /** Swings a foot out around its hip where the straight path would fold the leg up impossibly tight. */
  #keepClear(limb, amount) {
    const root = this.climber.rootOf(limb);
    const away = limb.target.clone().sub(root), near = away.length();
    if (near >= FOLD) return;
    away.addScaledVector(V(limb.def.side * 0.7, 0, 0.7), FOLD - near).setLength(FOLD);
    limb.target.lerp(away.add(root), amount);
  }

  /** The way the elbows point: out to the sides while he presses, then behind him as the arms swing. */
  elbowPole(side, out) {
    const press = smoothstep(this.time, 0, 0.8), swing = smoothstep(this.time, 2.0, 2.7);
    return out.set(side * 0.7, -1, 0.2).lerp(V(side, 0.1, 0.6), press).lerp(V(side * 0.3, 0, 1), swing);
  }

  /** Is this foot still on the face, where the rock limits the knee? */
  onFace(limb) { return limb.target.y < this.height; }
}
