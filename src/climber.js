import * as THREE from 'three';
import { surfaceZ, HOLD_Z } from './wall.js';
import { staminaRate } from './stamina.js';
import { Ragdoll } from './ragdoll.js';
import { TopOut } from './topout.js';

const V = (x, y, z) => new THREE.Vector3(x, y, z);
const clamp = THREE.MathUtils.clamp;

// ---- Tunables -------------------------------------------------------------
const LIMB_SPEED = 1.1;        // m/s the selected limb moves under WASD
const GRAB_RADIUS = 0.12;      // how close a hand/foot must be to a hold to grab it
const BODY_GAP = 0.25;         // torso distance from the rock face
const BODY_FOLLOW = 5;         // how quickly the torso settles toward its rest spot
const TORSO_TURN = 4;          // how quickly the torso leans/rolls toward its target attitude
const FOOT_MAX_ABOVE_HIP = 0.15; // high-step limit: a foot can't go much above its hip
const MAX_TWIST = 1.0;         // how far (rad) the torso can turn side-on to the rock
const MAX_SHIFT = 0.35;        // how far (m) the torso shifts off its usual spot to make room for a leg
const MAX_REACH_SHIFT = 0.8;   // same, when he pushes up or leans out to reach with a hand
const REACH_LEAD = 0.25;       // how far ahead of a moving hand the body aims, so it follows the reach
// With no foot on there is nothing to push against: he hangs, and can barely shift (m) or turn (rad).
const HANG_ONE_HAND = { shift: 0.04, twist: 0.3 };
const HANG_TWO_HANDS = { shift: 0.12, twist: 0.4 };
// With a foot on, his weight can go this far (m) sideways past the outermost hold, by number of holds.
const BALANCE = { 2: 0.12, 3: 0.25, 4: 0.3 };
const STEP_UP_MIN = 0.12;      // a foot this much (m) higher than the other is one to stand up on
const STEP_OFF_TIME = 0.25;    // keep reaching this long against a stretched low leg and its foot comes off
const LEG_STRAIN_OK = 0.12;    // joint-limit overshoot (rad) tolerated when placing a foot
const LEG_STRAIN_NOW = 0.25;   // same, measured on the body as it is now rather than where it is heading
const LEG_STRAIN_SLIP = 0.4;   // a planted foot strained beyond this for SLIP_TIME seconds comes off
const SLIP_TIME = 0.4;
const KNEE_TURN = 9;           // how quickly the knee swings to a new bend direction
const KNEE_MAX_SPEED = 6;      // and the most it can swing, rad/s
const PUSH_OFF = 0.8;          // speed (m/s) he comes away from the rock when he falls
const GROUND_BODY_Y = 1.05;    // torso height when standing on the ground
/**
 * Proportions come from the character model's bind pose (assets/character/climber.glb, built with
 * MakeHuman/MPFB2 by tools/build_climber.py), scaled by MODEL_SCALE so he stands ~1.8 m. The model
 * faces +z in its own space; the climber faces -z, so model (x, y, z) maps to (-x, y, -z). `body` is
 * the midpoint between the shoulder centre and the hip centre. CharacterRig uses the same scale.
 */
export const MODEL_SCALE = 1.03;
const S = MODEL_SCALE;
/** The leg's IK target is the ankle, which sits behind and above the ball of the foot on the hold. */
export const TOE_TO_ANKLE = V(0, 0.0643 * S, 0.1284 * S);

// The climber faces the wall (-z); the camera is behind, so their left is -x.
// `root` (shoulder / hip) is in torso space and rotates with the torso.
export const LIMB_DEFS = {
  leftHand:  { hand: true,  side: -1, root: V(-0.1947 * S,  0.2329 * S, -0.0125 * S), l1: 0.2545 * S, l2: 0.2630 * S },
  rightHand: { hand: true,  side:  1, root: V( 0.1947 * S,  0.2329 * S, -0.0125 * S), l1: 0.2545 * S, l2: 0.2630 * S },
  leftFoot:  { hand: false, side: -1, root: V(-0.1099 * S, -0.2329 * S,  0.0125 * S), l1: 0.4338 * S, l2: 0.4401 * S },
  rightFoot: { hand: false, side:  1, root: V( 0.1099 * S, -0.2329 * S,  0.0125 * S), l1: 0.4338 * S, l2: 0.4401 * S },
};
const ARM_REACH = LIMB_DEFS.leftHand.l1 + LIMB_DEFS.leftHand.l2;
const SHOULDER_Y = LIMB_DEFS.leftHand.root.y;

/**
 * Two-bone analytic IK. Writes the elbow/knee into `mid` and the reached end point into `end`.
 * `pole` is a hint direction the joint bends toward. Segment lengths are preserved exactly.
 */
export function solveTwoBone(root, target, l1, l2, pole, mid, end) {
  const dir = new THREE.Vector3().subVectors(target, root);
  const dist = clamp(dir.length(), 1e-4, l1 + l2 - 1e-4);
  dir.normalize();
  end.copy(root).addScaledVector(dir, dist);
  const cosA = clamp((l1 * l1 + dist * dist - l2 * l2) / (2 * l1 * dist), -1, 1);
  const along = l1 * cosA;
  const h = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  const perp = pole.clone().addScaledVector(dir, -pole.dot(dir));
  if (perp.lengthSq() < 1e-8) perp.set(0, 0, 1);
  perp.normalize();
  mid.copy(root).addScaledVector(dir, along).addScaledVector(perp, h);
}

// ---- Leg joint limits -------------------------------------------------------
const DEG = Math.PI / 180;
const KNEE_MIN_DIST = 0.25;    // hip to ankle with the knee folded as far as it goes
const HIP_OUT_ROT = 85 * DEG, HIP_IN_ROT = 35 * DEG; // thigh rotation about its own axis
const SHIN_LEAN = 65 * DEG;    // a foot standing on a hold needs the shin roughly above it
const KNEE_CLEARANCE = 0.06;   // knee centre to rock
// Furthest the thigh swings from hanging straight down, by direction (0 = forward, 90 = out, -90 = across the body).
const HIP_SWING = [[-180, 20], [-135, 25], [-90, 35], [-45, 65], [0, 125], [45, 125], [90, 95], [135, 40], [180, 20]];
function hipSwingLimit(az) {
  const i = Math.min(7, Math.floor((az / DEG + 180) / 45));
  const [a0, m0] = HIP_SWING[i], [a1, m1] = HIP_SWING[i + 1];
  return (m0 + (m1 - m0) * clamp((az / DEG - a0) / (a1 - a0), 0, 1)) * DEG;
}

const SWIVELS = 36;
const _t = V(0, 0, 0), _b = V(0, 0, 0), _n = V(0, 0, 0), _c = V(0, 0, 0), _dir = V(0, 0, 0), _e1 = V(0, 0, 0),
  _e2 = V(0, 0, 0), _knee = V(0, 0, 0), _ankle = V(0, 0, 0), _inv = new THREE.Quaternion();

/**
 * With hip and foot fixed, the knee can still swing around the line between them. Tries the whole circle and
 * returns the most natural option: `strain` is how far (rad) it breaks the joint limits, 0 for a
 * pose a person could hold. Writes the direction the knee bends toward into `bendOut`.
 */
export function solveLeg(def, hip, torsoQuat, toe, bendOut) {
  const { l1, l2, side } = def;
  _ankle.copy(toe).add(TOE_TO_ANKLE);
  _dir.subVectors(_ankle, hip);
  const raw = _dir.length();
  const dist = clamp(raw, 0.05, l1 + l2 - 1e-4);
  _dir.divideScalar(raw || 1);
  const reachStrain = 12 * Math.max(0, raw - (l1 + l2) * 0.995) + 4 * Math.max(0, KNEE_MIN_DIST - raw);
  const along = (l1 * l1 + dist * dist - l2 * l2) / (2 * dist);
  const h = Math.sqrt(Math.max(0, l1 * l1 - along * along));
  _e1.set(0, 0, 1).addScaledVector(_dir, -_dir.z);
  if (_e1.lengthSq() < 1e-6) _e1.set(side, 0, 0);
  _e1.normalize();
  _e2.crossVectors(_dir, _e1);
  _inv.copy(torsoQuat).invert();

  let best = Infinity, strain = 0;
  for (let i = 0; i < SWIVELS; i++) {
    const a = (i / SWIVELS) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
    _knee.copy(hip).addScaledVector(_dir, along).addScaledVector(_e1, h * ca).addScaledVector(_e2, h * sa);
    // Thigh and shin in torso space, mirrored so +x is outward for either leg (+z is behind the climber).
    _t.subVectors(_knee, hip).divideScalar(l1).applyQuaternion(_inv);
    _b.copy(hip).addScaledVector(_dir, dist).sub(_knee).divideScalar(l2);
    const lean = Math.acos(clamp(-_b.y, -1, 1));
    _b.applyQuaternion(_inv);
    _t.x *= side; _b.x *= side;
    const swing = Math.acos(clamp(-_t.y, -1, 1));
    const swingOver = Math.max(0, swing - hipSwingLimit(Math.atan2(_t.x, -_t.z)));
    // Rotation about the thigh: where the shin folds compared with where an unrotated hip would send it.
    _b.addScaledVector(_t, -_b.dot(_t));
    const bent = _b.length();
    const k = _t.z / Math.max(1e-3, 1 - _t.y);
    _n.set(-_t.x * k, (1 - _t.y) * k, 1 - _t.z * k);
    const twist = Math.atan2(_c.crossVectors(_n, _b).dot(_t), _n.dot(_b)) * Math.min(1, bent * 2);
    const twistOver = Math.max(0, twist - HIP_OUT_ROT, -twist - HIP_IN_ROT);
    const inRock = Math.max(0, surfaceZ(_knee.x, _knee.y) + KNEE_CLEARANCE - _knee.z);
    const s = reachStrain + swingOver + twistOver + Math.max(0, lean - SHIN_LEAN) + 4 * inRock;
    const cost = 10 * s + 0.1 * (twist * twist + lean * lean) + 0.05 * swing * swing - 0.5 * _t.x;
    if (cost < best) {
      best = cost; strain = s;
      if (bendOut) bendOut.copy(_e1).multiplyScalar(ca).addScaledVector(_e2, sa);
    }
  }
  return { cost: best, strain };
}

/** Torso attitude: a slight lean into the rock, a turn about the vertical, then a roll in the wall plane. */
const torsoAttitude = (twist, roll, out) => out.setFromEuler(new THREE.Euler(-0.12, twist, roll, 'ZYX'));
/** Turning side-on needs more room, or the near shoulder ends up in the rock. */
const bodyGap = (twist) => BODY_GAP + 0.1 * Math.abs(Math.sin(twist));

/** Pure gameplay + pose state. Rendering lives in ClimberMesh. */
export class Climber {
  /** `groundY(x, z)` is the height of the ground he lands on. */
  constructor(wall, groundY = () => 0) {
    this.wall = wall;
    this.groundY = groundY;
    this.strength = 1; // set by the difficulty (stamina.js); kept across restarts
    this.body = V(0, 1.2, 0.4);
    this.vel = V(0, 0, 0);
    this.torsoQuat = new THREE.Quaternion();
    this.limbs = {};
    for (const [name, def] of Object.entries(LIMB_DEFS)) {
      this.limbs[name] = {
        name, def, hold: null,
        target: V(0, 0, 0), // where the hand / toe wants to be
        bend: V(def.side, 0, 0), strainTime: 0, // knee bend direction; how long the leg has been over-strained
        root: V(), mid: V(), end: V(), // solved shoulder|hip, elbow|knee, wrist|ankle
      };
    }
    this.reset();
  }

  /** Restarts at the bottom, on a different cliff if one is given. */
  reset(wall = this.wall) {
    this.wall = wall;
    this.state = 'climbing'; // climbing | falling | fallen | mantling | summit
    this.topOut = null; // plays the finish: over the lip and onto the plateau
    this.ragdoll = null; // takes over the pose from the moment he falls
    this.stamina = 100;
    this.effort = {}; // stamina cost per second of each limb on a hold
    this.selected = 'rightHand';
    this.vel.set(0, 0, 0);
    this.fallFrom = 0;
    this.torsoQuat.identity();
    this.stepOffTime = 0;
    this.reach = null; // where the free hand is heading, for the body to follow
    this.plan = { x: 0, y: 0, twist: 0 }; // torso shift and turn that make room for the legs
    for (const limb of Object.values(this.limbs)) {
      limb.hold = this.wall.start[limb.name];
      limb.target.copy(limb.hold.pos);
      limb.strainTime = 0;
    }
    this.body.set(0, 1.2, surfaceZ(0, 1.2) + BODY_GAP);
    for (let i = 0; i < 60; i++) { this.#planPose(); this.#orientTorso(1 / 60); this.#solveBody(1 / 60); }
    this.grabCandidate = null;
    this.#solveLimbs(1);
  }

  select(name) {
    if (!this.limbs[name]) return;
    if (name !== this.selected) this.grabCandidate = null; // that was for the other limb
    this.selected = name;
  }

  get height() { return Math.max(0, this.body.y - GROUND_BODY_Y); }
  get gripCount() { return Object.values(this.limbs).filter((l) => l.hold).length; }

  /** World position of a limb's shoulder or hip. */
  rootOf(limb, out = V()) {
    return out.copy(limb.def.root).applyQuaternion(this.torsoQuat).add(this.body);
  }

  /** `move` is {x, y} in -1..1. `held` (touch) means the limb is still being moved even when it is momentarily still. */
  update(dt, move) {
    if (this.state === 'climbing') this.#updateClimbing(dt, move);
    else if (this.ragdoll) return this.#updateFalling(dt);
    else if (this.topOut) {
      this.topOut.update(dt);
      if (this.topOut.done) this.state = 'summit';
    }
    this.#solveLimbs(dt);
  }

  /** Both hands on the last row of holds, just under the slope onto the plateau. */
  #handsAtTop() {
    const { leftHand, rightHand } = this.limbs;
    return [leftHand, rightHand].every((l) => l.hold && l.hold.pos.y > this.wall.height - 0.3);
  }

  #startTopOut() {
    this.state = 'mantling';
    this.topOut = new TopOut(this);
    this.grabCandidate = null;
    this.effort = {};
    for (const l of Object.values(this.limbs)) l.hold = null;
  }

  // ---- Climbing -----------------------------------------------------------
  #updateClimbing(dt, move) {
    const sel = this.limbs[this.selected];
    const moving = move.held || move.x !== 0 || move.y !== 0;
    if (moving && sel.hold) sel.hold = null; // moving a limb lets go of its hold

    this.reach = sel.def.hand && !sel.hold
      ? sel.target.clone().add(V(move.x * REACH_LEAD, move.y * REACH_LEAD, 0)) : null;
    this.#planPose();
    this.#orientTorso(dt);
    this.#solveBody(dt);

    // Selected limb: driven by input, constrained to its reach.
    if (moving) {
      sel.target.x += move.x * LIMB_SPEED * dt;
      sel.target.y += move.y * LIMB_SPEED * dt;
    }
    if (!sel.hold) {
      this.#clampToReach(sel);
      sel.target.z = surfaceZ(sel.target.x, sel.target.y) + HOLD_Z;
    }
    this.#stepOffLowFoot(sel, move, dt);
    const offered = this.grabCandidate; // the hold the ring was marking
    this.grabCandidate = sel.hold ? null : this.wall.findHold(sel.target, GRAB_RADIUS);
    if (this.grabCandidate && !sel.def.hand && !this.#footFits(sel, this.grabCandidate.pos, LEG_STRAIN_OK + 0.05)) {
      this.grabCandidate = null; // hold is within grab radius but no leg could stand on it from here
    }
    // Letting go takes the hold that was marked, even if a borderline foothold just stopped fitting this very frame.
    if (!moving && !sel.hold) this.grabCandidate ??= offered;
    if (!moving && this.grabCandidate) {
      sel.hold = this.grabCandidate;
      this.grabCandidate = null;
    }

    for (const limb of Object.values(this.limbs)) {
      if (limb.hold) limb.target.copy(limb.hold.pos);
      else if (limb !== sel) this.#dangle(limb, dt, 6);
    }

    this.#solveLimbs(0); // stamina depends on the pose, so bring it up to date with this frame's holds
    const { rate, effort } = staminaRate(this);
    this.effort = effort;
    this.stamina = clamp(this.stamina + rate * dt, 0, 100);

    const handGrips = (this.limbs.leftHand.hold ? 1 : 0) + (this.limbs.rightHand.hold ? 1 : 0);
    if (handGrips === 0 || this.stamina <= 0) this.#startFall();
    else if (this.body.y > this.wall.height - 0.6 || this.#handsAtTop()) this.#startTopOut();
  }

  /** Torso roll from the holds: its long axis follows feet to hands, shoulders tilt toward the higher hand. */
  #rollTarget() {
    const L = this.limbs;
    const pts = (ls) => ls.filter((l) => l.hold).map((l) => l.hold.pos);
    const hands = pts([L.leftHand, L.rightHand]), feet = pts([L.leftFoot, L.rightFoot]);
    const avg = (ps) => ps.reduce((a, p) => a.add(p), V(0, 0, 0)).divideScalar(ps.length);
    let roll = 0;
    if (hands.length && feet.length) {
      const d = avg(hands).sub(avg(feet));
      roll = -Math.atan2(d.x, Math.max(0.2, d.y)) * 0.6;
    }
    if (L.leftHand.hold && L.rightHand.hold) {
      roll += clamp((L.rightHand.hold.pos.y - L.leftHand.hold.pos.y) * 0.5, -0.25, 0.25);
    }
    return clamp(roll, -0.45, 0.45);
  }

  #orientTorso(dt) {
    const target = torsoAttitude(this.plan.twist, this.#rollTarget(), new THREE.Quaternion());
    this.torsoQuat.slerp(target, 1 - Math.exp(-dt * TORSO_TURN));
  }

  /** Where the torso settles for the current holds, before any shift to make room for the legs. */
  #restSpot() {
    const hands = [], feet = [];
    for (const l of Object.values(this.limbs)) if (l.hold) (l.def.hand ? hands : feet).push(l);
    const avg = (ls) => ls.reduce((a, l) => a.add(l.hold.pos), V(0, 0, 0)).divideScalar(ls.length);
    const spot = this.body.clone();
    if (hands.length && feet.length) {
      const h = avg(hands), f = avg(feet);
      spot.set((h.x + f.x) / 2, ((h.y - SHOULDER_Y - ARM_REACH * 0.7) + (f.y + 0.9)) / 2, 0);
    } else if (hands.length) {
      const h = avg(hands);
      // Hanging off straight arms; from one hand, the body swings in until that shoulder is nearly under it.
      const inward = hands.length === 1 ? hands[0].def.side * 0.12 : 0;
      spot.set(h.x - inward, h.y - SHOULDER_Y - ARM_REACH * (inward ? 1 : 0.95), 0);
    }
    return spot;
  }

  /**
   * Finds the torso turn and shift that let the legs reach their holds within their joint limits, so a high
   * foot turns him side-on, and that push the body toward whatever a free hand is reaching for. Improves on last frame's answer, which keeps it steady and cheap.
   */
  #planPose() {
    const roll = this.#rollTarget();
    const limbs = Object.values(this.limbs);
    const legs = limbs.filter((l) => !l.def.hand && (l.hold || l.name === this.selected));
    const arms = limbs.filter((l) => l.def.hand && l.hold);
    const rest = this.#restSpot(), body = V(0, 0, 0), root = V(0, 0, 0), q = new THREE.Quaternion();
    const place = (p) => {
      torsoAttitude(p.twist, roll, q);
      body.set(rest.x + p.x, rest.y + p.y, 0);
      body.z = surfaceZ(body.x, body.y) + bodyGap(p.twist);
    };
    const cost = (p) => {
      place(p);
      let c = 1.2 * p.twist * p.twist + 4 * (p.x * p.x + p.y * p.y);
      for (const l of arms) {
        root.copy(l.def.root).applyQuaternion(q).add(body);
        c += 40 * Math.max(0, root.distanceTo(l.hold.pos) - ARM_REACH * 0.98);
      }
      if (this.reach) {
        // Weaker than the planted limbs' limits, so he stretches only as far as they allow.
        root.copy(this.limbs[this.selected].def.root).applyQuaternion(q).add(body);
        c += 15 * Math.max(0, root.distanceTo(this.reach) - ARM_REACH * 0.96);
      }
      for (const l of legs) {
        root.copy(l.def.root).applyQuaternion(q).add(body);
        c += solveLeg(l.def, root, q, l.hold ? l.hold.pos : l.target).cost;
      }
      return c;
    };
    const range = this.#supportRange(rest);
    let best = {};
    for (const key of ['twist', 'x', 'y']) best[key] = clamp(this.plan[key], ...range[key]);
    let bestCost = cost(best);
    for (const [turn, move] of [[0.5, 0.15], [0.15, 0.05], [0.04, 0.015]]) {
      for (const [key, step] of [['twist', turn], ['x', move], ['y', move]]) {
        for (const sign of [-1, 1]) {
          const p = { ...best, [key]: clamp(best[key] + sign * step, ...range[key]) };
          const c = cost(p);
          if (c < bestCost - 0.01) { best = p; bestCost = c; }
        }
      }
    }
    this.plan = best;
    place(best);
    this.planBody = body;
    this.planQuat = q;
  }

  /** How far the torso can shift and turn from `rest`, given what is holding him up. */
  #supportRange(rest) {
    const held = Object.values(this.limbs).filter((l) => l.hold);
    if (!held.some((l) => !l.def.hand)) {
      const { shift, twist } = held.length > 1 ? HANG_TWO_HANDS : HANG_ONE_HAND;
      return { twist: [-twist, twist], x: [-shift, shift], y: [-shift, shift] };
    }
    const shift = this.reach ? MAX_REACH_SHIFT : MAX_SHIFT;
    const xs = held.map((l) => l.hold.pos.x), margin = BALANCE[held.length] ?? 0;
    return {
      twist: [-MAX_TWIST, MAX_TWIST],
      x: [Math.max(-shift, Math.min(...xs) - margin - rest.x), Math.min(shift, Math.max(...xs) + margin - rest.x)],
      y: [-shift, shift],
    };
  }

  /** Could this leg stand at `pos` with the torso where it is heading? */
  #footFits(limb, pos, limit) {
    const hip = V(0, 0, 0).copy(limb.def.root).applyQuaternion(this.planQuat).add(this.planBody);
    return pos.y <= hip.y + FOOT_MAX_ABOVE_HIP + 0.02 && solveLeg(limb.def, hip, this.planQuat, pos).strain <= limit;
  }

  /** Move the torso toward a comfortable spot given the current holds, then enforce limb reach. */
  #solveBody(dt) {
    const hands = [], feet = [];
    for (const l of Object.values(this.limbs)) if (l.hold) (l.def.hand ? hands : feet).push(l);
    const desired = this.planBody;
    const k = 1 - Math.exp(-dt * BODY_FOLLOW);
    this.body.x += (desired.x - this.body.x) * k;
    this.body.y += (desired.y - this.body.y) * k;
    this.body.z = surfaceZ(this.body.x, this.body.y) + bodyGap(this.plan.twist);

    // Reach constraints: feet first, hands last so hands always win.
    const order = [...feet, ...hands];
    const root = V(), d = V();
    for (let iter = 0; iter < 8; iter++) {
      for (const l of order) {
        this.rootOf(l, root);
        d.subVectors(l.hold.pos, root);
        const len = d.length(), max = (l.def.l1 + l.def.l2) * 0.995;
        if (len > max) this.body.addScaledVector(d, (len - max) / len);
      }
    }
    this.body.z = Math.max(this.body.z, surfaceZ(this.body.x, this.body.y) + 0.15);

    // Feet that can no longer reach, or are held in a position no leg can keep, slip off.
    for (const l of feet) {
      this.rootOf(l, root);
      const overstretched = root.distanceTo(l.hold.pos) > (l.def.l1 + l.def.l2) + 0.03;
      const tooHigh = l.hold.pos.y > this.#footMaxY(l) + 0.1;
      l.strainTime = this.#footFits(l, l.hold.pos, LEG_STRAIN_SLIP) ? 0 : l.strainTime + dt;
      if (overstretched || tooHigh || l.strainTime > SLIP_TIME) { l.hold = null; l.strainTime = 0; }
    }
  }

  /**
   * When a hand is reaching at full stretch and a straight low leg is what holds the body back, let that foot
   * come off so he can stand up on the other, higher one.
   */
  #stepOffLowFoot(sel, move, dt) {
    const { leftFoot, rightFoot } = this.limbs;
    let low = null;
    if (this.reach && leftFoot.hold && rightFoot.hold && (move.x || move.y)) {
      const [a, b] = leftFoot.hold.pos.y < rightFoot.hold.pos.y ? [leftFoot, rightFoot] : [rightFoot, leftFoot];
      const used = (l, p) => this.rootOf(l).distanceTo(p) / (l.def.l1 + l.def.l2); // 1 = limb straight
      const hip = this.rootOf(a);
      const pullsAway = (hip.x - a.hold.pos.x) * move.x + (hip.y - a.hold.pos.y) * move.y > 0;
      const higher = b.hold.pos.y - a.hold.pos.y > STEP_UP_MIN;
      if (higher && pullsAway && used(sel, sel.target) > 0.93 && used(a, a.hold.pos) > 0.96 && used(b, b.hold.pos) < 0.88) low = a;
    }
    this.stepOffTime = low ? this.stepOffTime + dt : 0;
    if (this.stepOffTime > STEP_OFF_TIME) {
      low.hold = null;
      this.stepOffTime = 0;
    }
  }

  #footMaxY(limb) {
    return this.rootOf(limb).y + FOOT_MAX_ABOVE_HIP;
  }

  #clampToReach(limb) {
    const root = this.rootOf(limb);
    const d = V().subVectors(limb.target, root);
    const max = (limb.def.l1 + limb.def.l2) * 0.98;
    if (d.length() > max) limb.target.copy(root).addScaledVector(d.setLength(max), 1);
    if (limb.def.hand) return;
    limb.target.y = Math.min(limb.target.y, this.#footMaxY(limb));
    // Stop the foot where the leg runs out of movement: back off toward an easy spot below the hip.
    const onRock = (p) => { p.z = surfaceZ(p.x, p.y) + HOLD_Z; return p; };
    const fits = (p) => this.#footFits(limb, onRock(p), LEG_STRAIN_OK)
      && solveLeg(limb.def, root, this.torsoQuat, p).strain <= LEG_STRAIN_NOW;
    if (fits(limb.target)) return;
    const from = limb.target.clone(), easy = root.clone().add(V(limb.def.side * 0.15, -0.65, 0));
    let lo = 0, hi = 1; // fraction of the way to the easy spot
    for (let i = 0; i < 6; i++) {
      const m = (lo + hi) / 2;
      if (fits(limb.target.lerpVectors(from, easy, m))) hi = m; else lo = m;
    }
    onRock(limb.target.lerpVectors(from, easy, hi));
  }

  #restPose(limb) {
    const { side, hand } = limb.def;
    const off = hand ? V(side * 0.12, -0.5, 0.12) : V(side * 0.04, -0.92, 0.04);
    return this.rootOf(limb).add(off);
  }

  #dangle(limb, dt, rate) {
    limb.target.lerp(this.#restPose(limb), 1 - Math.exp(-dt * rate));
  }

  // ---- Falling ------------------------------------------------------------
  #startFall() {
    this.state = 'falling';
    this.fallFrom = this.height;
    this.vel.set(0, 0, PUSH_OFF);
    for (const l of Object.values(this.limbs)) l.hold = null;
    this.grabCandidate = null;
    this.effort = {};
    this.ragdoll = new Ragdoll(this, surfaceZ, this.groundY);
  }

  /** Tumbles to the ground and crumples there; the body keeps settling after the state becomes 'fallen'. */
  #updateFalling(dt) {
    const doll = this.ragdoll;
    doll.update(dt);
    this.body.copy(doll.body);
    this.torsoQuat.copy(doll.chestQuat);
    for (const [name, l] of Object.entries(this.limbs)) {
      const { root, mid, end, tip } = doll.limbs[name];
      l.root.copy(root.pos); l.mid.copy(mid.pos); l.end.copy(end.pos);
      l.target.copy(l.def.hand ? end.pos : tip.pos);
    }
    if (doll.landed) this.state = 'fallen';
  }

  // ---- Pose ---------------------------------------------------------------
  #solveLimbs(dt) {
    const pole = V(), ik = V(), axis = V(), bend = V();
    for (const limb of Object.values(this.limbs)) {
      const { def } = limb;
      this.rootOf(limb, limb.root);
      ik.copy(limb.target);
      if (def.hand) {
        // Elbows drop down and out, and stay off the rock when he turns side-on.
        pole.set(def.side * 0.7, -1, 0.2).applyQuaternion(this.torsoQuat);
        pole.z = Math.max(pole.z, 0.2);
        if (this.topOut) this.topOut.elbowPole(def.side, pole);
      } else {
        ik.add(TOE_TO_ANKLE);
        if (!this.topOut || this.topOut.onFace(limb)) solveLeg(def, limb.root, this.torsoQuat, limb.target, bend);
        else bend.set(def.side * 0.12, 0.3, -1); // on top: knees forward
        // Swing the knee around the hip-ankle line rather than letting it jump.
        axis.subVectors(ik, limb.root).normalize();
        const flat = (v) => v.addScaledVector(axis, -v.dot(axis)).normalize();
        flat(limb.bend); flat(bend);
        const angle = Math.atan2(pole.crossVectors(limb.bend, bend).dot(axis), limb.bend.dot(bend));
        const maxTurn = KNEE_MAX_SPEED * dt;
        limb.bend.applyAxisAngle(axis, clamp(angle * (1 - Math.exp(-dt * KNEE_TURN)), -maxTurn, maxTurn));
        pole.copy(limb.bend);
      }
      solveTwoBone(limb.root, ik, def.l1, def.l2, pole, limb.mid, limb.end);
    }
  }
}
