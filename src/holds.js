import * as THREE from 'three';

const { smoothstep, lerp, clamp } = THREE.MathUtils;

/**
 * Hold types.
 *   hand / foot: how hard it is to use (multiplies that limb's stamina cost; 1 = ordinary)
 *   low / high:  how common it is at the bottom and top of the route
 *   curl:        how far the fingers close on it
 *   roll:        largest tilt in the wall plane
 */
export const HOLD_TYPES = {
  jug:    { hand: 0.75, foot: 0.9,  low: 0.45, high: 0.20, curl: 1.0,  roll: 0.15 },
  pinch:  { hand: 1.15, foot: 1.15, low: 0.20, high: 0.24, curl: 0.7,  roll: 0.30 },
  crimp:  { hand: 1.35, foot: 1.2,  low: 0.20, high: 0.31, curl: 1.15, roll: 0.20 },
  sloper: { hand: 1.25, foot: 1.05, low: 0.15, high: 0.25, curl: 0.3,  roll: 0.40 },
};

/** Picks a type; `t` is how far up the route it is (0..1), and higher means fewer jugs. */
export function pickHoldType(t, rng) {
  const entries = Object.entries(HOLD_TYPES).map(([name, d]) => [name, lerp(d.low, d.high, t)]);
  let pick = rng() * entries.reduce((sum, [, w]) => sum + w, 0);
  for (const [name, w] of entries) if ((pick -= w) <= 0) return name;
  return entries[0][0];
}

/**
 * How hard `limb` finds the hold it is on. A sloper has no edge, only friction, so it needs the pull to come from
 * straight below: it is fair with a long arm above the shoulder and close to useless from the side or from above.
 */
export function holdDifficulty(limb) {
  const type = HOLD_TYPES[limb.hold.type] ?? { hand: 1, foot: 1 };
  if (!limb.def.hand) return type.foot;
  if (limb.hold.type !== 'sloper') return type.hand;
  const pull = Math.hypot(limb.hold.pos.x - limb.root.x, limb.hold.pos.y - limb.root.y) || 1;
  const below = (limb.hold.pos.y - limb.root.y) / pull; // 1 = shoulder straight below the hold
  return type.hand * (1 + 1.2 * (1 - smoothstep(below, 0.1, 0.9)));
}

// ---- Shapes ------------------------------------------------------------------------
// Each hold is a swelling of the cliff face: height above the rock (m) at (u, v), metres from the hold's centre
// with v up. Every shape runs out to nothing at its edges, so the wall flows into it.
const bump = (r) => (r >= 1 ? 0 : (1 - r * r) ** 2);

const SHAPES = {
  // A ledge: cut sharply along the top, and fading into the wall below like the underside of a flake.
  jug: {
    extent: [0.19, 0.17], sharpV: [0.045],
    height(u, v) {
      const ends = 1 - smoothstep(Math.abs(u + v * 0.25), 0.055, 0.15);
      const top = 1 - smoothstep(v, 0.036 + 0.01 * Math.sin(u * 31), 0.056 + 0.01 * Math.sin(u * 31));
      const under = smoothstep(v, -0.14, 0.025);
      return 0.066 * ends * top * under ** 1.3 + 0.012 * bump(Math.hypot(u / 0.18, v / 0.16));
    },
  },
  // The same idea, but a thin edge.
  crimp: {
    extent: [0.19, 0.10], sharpV: [0.012],
    height(u, v) {
      const line = 0.012 + 0.006 * Math.sin(u * 27);
      const ends = 1 - smoothstep(Math.abs(u), 0.07, 0.17);
      const top = 1 - smoothstep(v, line - 0.005, line + 0.006);
      return 0.032 * ends * top * smoothstep(v, -0.085, line - 0.004) ** 1.6 + 0.004 * bump(Math.hypot(u / 0.18, v / 0.095));
    },
  },
  // A blunt vertical rib whose ends run out into the face.
  pinch: {
    extent: [0.125, 0.23], sharpU: [-0.032, 0.032],
    height(u, v) {
      const bend = u - 0.014 * Math.sin(v * 17);
      const along = 1 - smoothstep(Math.abs(v - 0.01), 0.045, 0.21);
      const side = 1 - smoothstep(Math.abs(bend), 0.012, 0.05 - 0.012 * along);
      return along * (0.056 * side + 0.014 * bump(Math.abs(bend) / 0.115));
    },
  },
  // A broad swell, fullest below the middle, with no edge anywhere.
  sloper: {
    extent: [0.21, 0.18],
    height: (u, v) => 0.062 * bump(Math.hypot(u / 0.2, (v + 0.012) / (v > -0.012 ? 0.18 : 0.15))) ** 0.8,
  },
};

/** Grid positions across [-extent, extent]: fine steps around the sharp edges, coarser elsewhere. */
function gridSteps(extent, sharp = []) {
  const out = [-extent];
  while (out[out.length - 1] < extent - 0.004) {
    const x = out[out.length - 1];
    const away = Math.min(...sharp.map((e) => Math.abs(x + 0.003 - e)), 1);
    out.push(Math.min(extent, x + clamp(0.006 + (away - 0.014) * 0.4, 0.006, 0.024)));
  }
  return out;
}
const GRIDS = Object.fromEntries(Object.entries(SHAPES).map(([type, { extent, sharpU, sharpV }]) =>
  [type, { us: gridSteps(extent[0], sharpU), vs: gridSteps(extent[1], sharpV) }]));

/**
 * Adds a hold's surface to the growing lists in `out`. It shares the wall's texture coordinates and tint, so the
 * rock pattern carries on across the join. `wall` supplies surfaceZ(x, y), tint(x, y), metres per texture tile, topY.
 */
export function addHoldSurface(hold, rng, wall, out) {
  const { us, vs } = GRIDS[hold.type], { height } = SHAPES[hold.type];
  const scale = 0.85 + (hold.size - 0.04) * 6; // 0.85 to 1.15 of the type's normal size
  const roll = (rng() * 2 - 1) * HOLD_TYPES[hold.type].roll, cos = Math.cos(roll), sin = Math.sin(roll);
  const flip = rng() < 0.5 ? -1 : 1, a = rng() * 6.28, b = rng() * 6.28;
  const first = out.position.length / 3, n = us.length;

  // Wobble the outline and roughen the surface so no two match.
  const heights = vs.flatMap((v) => us.map((u) => {
    const h = height((u + 0.007 * Math.sin(v * 38 + a)) * flip, v + 0.006 * Math.sin(u * 34 + b));
    return h + Math.min(1, h / 0.02) * 0.003 * (Math.sin(u * 71 + a) * Math.sin(v * 63 + b) + 0.6 * Math.sin(u * 47 - v * 59 + b));
  }));
  vs.forEach((v, j) => us.forEach((u, i) => {
    const h = heights[j * n + i];
    const x = hold.pos.x + (u * cos - v * sin) * scale, y = Math.min(hold.pos.y + (u * sin + v * cos) * scale, wall.topY);
    // Where the swelling ends, dip just under the face, which hides the join.
    out.position.push(x, y, wall.surfaceZ(x, y) + h * scale - 0.012 * (1 - smoothstep(h, 0, 0.005)));
    out.uv.push(x / wall.tile, y / wall.tile);

    // Normal: the face's own slope (measured over the wall mesh's spacing, so the shading matches it at the
    // join) plus the slope of the swelling.
    const i0 = Math.max(0, i - 1), i1 = Math.min(n - 1, i + 1), j0 = Math.max(0, j - 1), j1 = Math.min(vs.length - 1, j + 1);
    const hu = (heights[j * n + i1] - heights[j * n + i0]) / (us[i1] - us[i0]);
    const hv = (heights[j1 * n + i] - heights[j0 * n + i]) / (vs[j1] - vs[j0]);
    const e = 0.12;
    const nx = -(wall.surfaceZ(x + e, y) - wall.surfaceZ(x - e, y)) / (2 * e) - (hu * cos - hv * sin);
    const ny = -(wall.surfaceZ(x, y + e) - wall.surfaceZ(x, y - e)) / (2 * e) - (hu * sin + hv * cos);
    const len = Math.hypot(nx, ny, 1);
    out.normal.push(nx / len, ny / len, 1 / len);

    // Handled rock is a little paler, and chalk collects on the raised part.
    const raised = smoothstep(h, 0.008, 0.035);
    const chalk = hold.chalk ? raised * (0.55 + 0.45 * Math.sin(u * 53 + a) * Math.sin(v * 47 + b)) : 0;
    const pale = 1 + 0.32 * raised; // enough to pick holds out from a distance
    const t = wall.tint(x, y);
    out.color.push(t[0] * pale * (1 + 0.55 * chalk), t[1] * pale * (1 + 0.72 * chalk), t[2] * pale * (1 + 0.95 * chalk));
  }));
  for (let j = 0; j < vs.length - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const k = j * n + i;
      if (Math.max(heights[k], heights[k + 1], heights[k + n], heights[k + n + 1]) < 0.001) continue; // buried
      const f = first + k;
      out.index.push(f, f + 1, f + n, f + 1, f + n + 1, f + n);
    }
  }
}
