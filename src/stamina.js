import * as THREE from 'three';
import { holdDifficulty } from './holds.js';

const { smoothstep, clamp } = THREE.MathUtils;
/** 0 at `from`, 1 at `to`, eased; `from` may be the larger. */
const ramp = (v, from, to) => (from < to ? smoothstep(v, from, to) : 1 - smoothstep(v, to, from));

/** How strong he is on each difficulty: effort is divided by this, so 1.5 makes every hold cost a third less. */
export const DIFFICULTY = { Easy: 1.5, Medium: 1.25, Hard: 1 };

// ---- Tunables (stamina points per second; the bar holds 100) -----------------------
const REST = { 4: 10, 3: 5, 2: 2, 1: 0, 0: 0 }; // recovery before effort is taken off, by holds in use
const SHAKE_OUT = 1.8;         // a stance that recovers at all does so this much faster, so good rests are quick
const ARM_COST = 9;            // hanging all his weight off two straight arms
const ONE_ARM = 1.7;           // the same weight on one arm costs this much more
const LEG_COST = 4;            // standing with all his weight on legs of awkwardness 1
const HAND_SHARE = { 2: 0.25, 1: 0.4, 0: 1 }; // part of his weight on the hands, by feet in use
const LEAN_SHARE = 0.4;        // extra share on the hands when his weight is well outside his feet
const BALANCED = 0.1;          // his weight can be this far (m) to the side of a foot and still rest on it

/** 1 = hanging off a straight arm overhead. Bent arms cost more; pulling on something below the shoulder costs most. */
function armAwkwardness(limb) {
  const reach = limb.def.l1 + limb.def.l2;
  const lockedOff = ramp(limb.root.distanceTo(limb.hold.pos) / reach, 0.8, 0.4);
  const low = ramp((limb.hold.pos.y - limb.root.y) / reach, 0.25, -0.5);
  return 1 + 0.9 * lockedOff + 3.6 * low;
}

/** 0.2 = standing on a straight leg under the hip. Deep squats and wide feet cost more. */
function legAwkwardness(limb) {
  const reach = limb.def.l1 + limb.def.l2;
  const squat = ramp(limb.root.distanceTo(limb.end) / reach, 0.85, 0.4);
  const wide = ramp(Math.abs(limb.hold.pos.x - limb.root.x), 0.2, 0.6);
  return 0.2 + squat + 0.7 * wide;
}

/**
 * How fast stamina changes (points per second) in the climber's current pose. Every limb on a hold costs
 *   weight carried x awkwardness of its position x difficulty of the hold,
 * so a bad hold hurts most when the body position also loads it. Difficulty comes from the hold's type (holds.js).
 * All of it is divided by his strength (set by the difficulty). `effort` lists each limb's cost.
 */
export function staminaRate(climber) {
  const held = Object.values(climber.limbs).filter((l) => l.hold);
  const hands = held.filter((l) => l.def.hand), feet = held.filter((l) => !l.def.hand);

  let handShare = HAND_SHARE[feet.length];
  if (feet.length) {
    const xs = feet.map((l) => l.hold.pos.x);
    const outside = Math.max(0, Math.min(...xs) - climber.body.x, climber.body.x - Math.max(...xs));
    handShare += LEAN_SHARE * ramp(outside, BALANCED, BALANCED + 0.3);
  }
  if (!hands.length) handShare = 0;

  const effort = {};
  // He leans more on whichever hand is better placed, so an awkward one is partly spared if the other is good.
  const cost = hands.map((l) => armAwkwardness(l) * holdDifficulty(l));
  const ease = cost.map((c) => 1 / Math.sqrt(c)), allEase = ease.reduce((a, b) => a + b, 0);
  hands.forEach((l, i) => {
    effort[l.name] = ARM_COST * (hands.length === 1 ? ONE_ARM : 1) * handShare * (ease[i] / allEase) * cost[i];
  });
  for (const l of feet) {
    effort[l.name] = (LEG_COST * clamp(1 - handShare, 0, 1) / feet.length) * legAwkwardness(l) * holdDifficulty(l);
  }
  for (const name in effort) effort[name] /= climber.strength;
  const total = Object.values(effort).reduce((a, b) => a + b, 0);
  const net = REST[held.length] - total;
  return { rate: net > 0 ? net * SHAKE_OUT : net, effort };
}
