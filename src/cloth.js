import * as THREE from 'three';

const GRAVITY = 9.8;

/** Finds the points a mesh shares between faces, whatever else (texture seams) splits them. Returns point per vertex. */
export function weld(position) {
  const ids = new Map(), map = new Uint32Array(position.count), points = [];
  for (let i = 0; i < position.count; i++) {
    const p = [position.getX(i), position.getY(i), position.getZ(i)], key = p.map((v) => Math.round(v * 1e5)).join();
    if (!ids.has(key)) { ids.set(key, points.length); points.push({ p, vertex: i }); }
    map[i] = ids.get(key);
  }
  return { map, points };
}

/**
 * A soft surface worn over something that moves. Each point has an anchor, where it would be if it were stiff, given by
 * bones as in ordinary skinning. The point itself is free to fall, swing and crease, but keeps its distance from its
 * neighbours, and may only stray so far from its anchor: `reach` in any direction, and `inward` towards the body.
 *
 * Points are { p, bones, weights, reach, inward, bumps, ease, squash }, with p in the pose the bones' `inverses` belong to. Those with
 * `bumps` set are also kept out of `this.capsules`, a list of { a, b, ra, rb }: two ends and the radius at each.
 * `ease` is how much more cloth there is than needed, `squash` how strongly it resists being pushed together (and so
 * folds instead), `hold` how much it springs back into shape. A point's own `ease` and `squash` win over the cloth's.
 */
export class Cloth {
  constructor(points, triangles, { scale = 1, ease = 1, drag = 2.5, hold = 0.01, bend = 0.12, squash = 0.25, iterations = 4 } = {}) {
    const n = (this.count = points.length);
    Object.assign(this, { triangles, drag, hold, iterations });
    this.rest = new Float32Array(points.flatMap((o) => o.p));
    this.restNormal = new Float32Array(n * 3);
    computeNormals(this.rest, triangles, this.restNormal);
    this.bones = new Uint16Array(points.flatMap((o) => o.bones));
    this.weights = new Float32Array(points.flatMap((o) => o.weights));
    this.reach = new Float32Array(points.map((o) => o.reach));
    this.inward = new Float32Array(points.map((o) => o.inward));
    this.bumps = points.flatMap((o, i) => (o.bumps ? [i * 3] : []));
    this.capsules = [];
    for (const name of ['pos', 'prev', 'anchor', 'anchorFrom', 'anchorNormal', 'normal']) this[name] = new Float32Array(n * 3);
    this.started = false;

    // Links along every edge, and weak ones across each pair of faces, which resist creasing.
    const edges = new Map();
    for (let t = 0; t < triangles.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const a = triangles[t + k], b = triangles[t + (k + 1) % 3], c = triangles[t + (k + 2) % 3];
        const key = a < b ? a * n + b : b * n + a;
        if (edges.has(key)) edges.get(key).push(c); else edges.set(key, [a, b, c]);
      }
    }
    const links = [];
    const link = (a, b, pull, push) => {
      const freeA = this.reach[a] > 0, freeB = this.reach[b] > 0;
      if (!freeA && !freeB) return;
      const loose = Math.min(points[a].ease ?? ease, points[b].ease ?? ease);
      const r = this.rest, d = Math.hypot(r[a * 3] - r[b * 3], r[a * 3 + 1] - r[b * 3 + 1], r[a * 3 + 2] - r[b * 3 + 2]);
      links.push([a, b, d * scale * loose, pull, push, freeA ? (freeB ? 0.5 : 1) : 0, freeB ? (freeA ? 0.5 : 1) : 0]);
    };
    for (const [a, b, c, d] of edges.values()) {
      link(a, b, 0.9, Math.min(points[a].squash ?? squash, points[b].squash ?? squash));
      if (bend && d !== undefined && d !== c) link(c, d, bend * 0.3, bend);
    }
    this.linkEnds = new Uint32Array(links.flatMap((l) => [l[0] * 3, l[1] * 3]));
    this.linkData = new Float32Array(links.flatMap((l) => l.slice(2)));
  }

  /** Places the anchors from bone matrices (world matrix x inverse of the rest pose), as flat arrays of 16. */
  #placeAnchors(matrices) {
    const { rest, restNormal, bones, weights, anchor, anchorNormal } = this;
    for (let i = 0; i < this.count; i++) {
      const k = i * 3, x = rest[k], y = rest[k + 1], z = rest[k + 2], u = restNormal[k], v = restNormal[k + 1], w = restNormal[k + 2];
      let px = 0, py = 0, pz = 0, nx = 0, ny = 0, nz = 0;
      for (let j = i * 4; j < i * 4 + 4; j++) {
        const s = weights[j];
        if (s === 0) continue;
        const e = matrices[bones[j]];
        px += s * (e[0] * x + e[4] * y + e[8] * z + e[12]);
        py += s * (e[1] * x + e[5] * y + e[9] * z + e[13]);
        pz += s * (e[2] * x + e[6] * y + e[10] * z + e[14]);
        nx += s * (e[0] * u + e[4] * v + e[8] * w);
        ny += s * (e[1] * u + e[5] * v + e[9] * w);
        nz += s * (e[2] * u + e[6] * v + e[10] * w);
      }
      const l = Math.hypot(nx, ny, nz) || 1;
      anchor[k] = px; anchor[k + 1] = py; anchor[k + 2] = pz;
      anchorNormal[k] = nx / l; anchorNormal[k + 1] = ny / l; anchorNormal[k + 2] = nz / l;
    }
  }

  /** `floor(x, z)`, if given, is a height nothing may drop below. */
  update(dt, matrices, floor) {
    const { pos, prev, anchor, anchorFrom } = this;
    anchorFrom.set(anchor);
    this.#placeAnchors(matrices);
    const jump = Math.hypot(anchor[0] - anchorFrom[0], anchor[1] - anchorFrom[1], anchor[2] - anchorFrom[2]);
    if (!this.started || jump > 0.3 + 60 * dt) { // first time, or he was put back at the start of a climb
      pos.set(anchor); prev.set(anchor); anchorFrom.set(anchor);
      this.started = true;
    }
    if (dt > 0) {
      const steps = Math.min(3, Math.ceil(dt * 59)), h = Math.min(dt / steps, 1 / 60);
      for (let s = 1; s <= steps; s++) this.#step(h, s / steps, floor);
    }
    computeNormals(pos, this.triangles, this.normal);
  }

  #step(h, along, floor) {
    const { pos, prev, anchor, anchorFrom, anchorNormal, reach, inward, linkEnds, linkData, hold, iterations } = this;
    const keepSpeed = Math.exp(-this.drag * h), fall = GRAVITY * h * h; // the air is still, and slows it
    for (let i = 0, k = 0; i < this.count; i++, k += 3) {
      if (reach[i] === 0) {
        for (let c = k; c < k + 3; c++) prev[c] = pos[c] = anchorFrom[c] + (anchor[c] - anchorFrom[c]) * along;
        continue;
      }
      const vx = pos[k] - prev[k], vy = pos[k + 1] - prev[k + 1], vz = pos[k + 2] - prev[k + 2];
      prev[k] = pos[k]; prev[k + 1] = pos[k + 1]; prev[k + 2] = pos[k + 2];
      pos[k] += vx * keepSpeed;
      pos[k + 1] += vy * keepSpeed - fall;
      pos[k + 2] += vz * keepSpeed;
    }
    for (let it = 0; it < iterations; it++) {
      for (let e = 0, d = 0; e < linkEnds.length; e += 2, d += 5) {
        const a = linkEnds[e], b = linkEnds[e + 1];
        const x = pos[b] - pos[a], y = pos[b + 1] - pos[a + 1], z = pos[b + 2] - pos[a + 2];
        const length = Math.sqrt(x * x + y * y + z * z) || 1e-6, off = length - linkData[d];
        const m = (off > 0 ? linkData[d + 1] : linkData[d + 2]) * off / length, ma = m * linkData[d + 3], mb = m * linkData[d + 4];
        pos[a] += x * ma; pos[a + 1] += y * ma; pos[a + 2] += z * ma;
        pos[b] -= x * mb; pos[b + 1] -= y * mb; pos[b + 2] -= z * mb;
      }
      if (it < iterations - 2) continue;
      // Stay near the anchor, and out of the body.
      const last = it === iterations - 1, pull = last ? hold : 0;
      for (let i = 0, k = 0; i < this.count; i++, k += 3) {
        if (reach[i] === 0) continue;
        const ax = anchorFrom[k] + (anchor[k] - anchorFrom[k]) * along;
        const ay = anchorFrom[k + 1] + (anchor[k + 1] - anchorFrom[k + 1]) * along;
        const az = anchorFrom[k + 2] + (anchor[k + 2] - anchorFrom[k + 2]) * along;
        const nx = anchorNormal[k], ny = anchorNormal[k + 1], nz = anchorNormal[k + 2];
        let x = (pos[k] - ax) * (1 - pull), y = (pos[k + 1] - ay) * (1 - pull), z = (pos[k + 2] - az) * (1 - pull);
        const deep = -(x * nx + y * ny + z * nz) - inward[i];
        if (deep > 0) {
          x += nx * deep; y += ny * deep; z += nz * deep;
          if (last) { // friction: cloth lying on him moves with him
            const f = 0.35;
            prev[k] += (pos[k] - prev[k] - (anchor[k] - anchorFrom[k]) * 0.5) * f;
            prev[k + 1] += (pos[k + 1] - prev[k + 1] - (anchor[k + 1] - anchorFrom[k + 1]) * 0.5) * f;
            prev[k + 2] += (pos[k + 2] - prev[k + 2] - (anchor[k + 2] - anchorFrom[k + 2]) * 0.5) * f;
          }
        }
        const far = Math.sqrt(x * x + y * y + z * z), keep = far > reach[i] ? reach[i] / far : 1;
        pos[k] = ax + x * keep; pos[k + 1] = ay + y * keep; pos[k + 2] = az + z * keep;
        if (last && floor) pos[k + 1] = Math.max(pos[k + 1], floor(pos[k], pos[k + 2]) + 0.006);
      }
      if (this.capsules.length) this.#avoidCapsules(along);
    }
  }

  #avoidCapsules(along) {
    const { pos, anchor, anchorFrom, reach } = this;
    for (const { a, b, ra, rb } of this.capsules) {
      const x = b.x - a.x, y = b.y - a.y, z = b.z - a.z, l2 = x * x + y * y + z * z;
      for (const k of this.bumps) {
        const t = Math.max(0, Math.min(1, ((pos[k] - a.x) * x + (pos[k + 1] - a.y) * y + (pos[k + 2] - a.z) * z) / l2));
        const dx = pos[k] - a.x - x * t, dy = pos[k + 1] - a.y - y * t, dz = pos[k + 2] - a.z - z * t;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6, r = ra + (rb - ra) * t;
        if (d < r) { const m = Math.min(r - d, 0.006) / d; // gently, so that neighbours aren't torn apart
          pos[k] += dx * m; pos[k + 1] += dy * m; pos[k + 2] += dz * m; }
      }
    }
    // But not so far that the cloth would tear away from its neighbours: better that it slips out of sight.
    for (const k of this.bumps) {
      const x = anchorFrom[k] + (anchor[k] - anchorFrom[k]) * along, y = anchorFrom[k + 1] + (anchor[k + 1] - anchorFrom[k + 1]) * along;
      const z = anchorFrom[k + 2] + (anchor[k + 2] - anchorFrom[k + 2]) * along;
      const d = Math.hypot(pos[k] - x, pos[k + 1] - y, pos[k + 2] - z), most = reach[k / 3] + 0.08;
      if (d > most) { const m = most / d; pos[k] = x + (pos[k] - x) * m; pos[k + 1] = y + (pos[k + 1] - y) * m; pos[k + 2] = z + (pos[k + 2] - z) * m; }
    }
  }
}

/** Smooth normals for a triangle list. */
export function computeNormals(pos, triangles, out) {
  out.fill(0);
  for (let t = 0; t < triangles.length; t += 3) {
    const a = triangles[t] * 3, b = triangles[t + 1] * 3, c = triangles[t + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx;
    for (const i of [a, b, c]) { out[i] += x; out[i + 1] += y; out[i + 2] += z; }
  }
  for (let i = 0; i < out.length; i += 3) {
    const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
    out[i] /= l; out[i + 1] /= l; out[i + 2] /= l;
  }
}

/** Splits every face in four for drawing, bulging the new points outwards so that curves look round. */
export class Smoothed {
  constructor(count, triangles) {
    const mids = new Map(), ends = [], fine = [];
    const mid = (a, b) => {
      const key = a < b ? a * count + b : b * count + a;
      if (!mids.has(key)) { mids.set(key, count + mids.size); ends.push(a, b); }
      return mids.get(key);
    };
    for (let t = 0; t < triangles.length; t += 3) {
      const a = triangles[t], b = triangles[t + 1], c = triangles[t + 2], ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      fine.push(a, ab, ca, ab, b, bc, ca, bc, c, ab, bc, ca);
    }
    this.coarse = count;
    this.count = count + mids.size;
    this.ends = new Uint32Array(ends);
    this.triangles = new Uint32Array(fine);
  }

  /** Fills `out` with the fine points for the coarse ones, and `outNormal` with their normals. */
  apply(pos, normal, out, outNormal) {
    out.set(pos);
    outNormal.set(normal);
    const { ends } = this;
    for (let i = 0, k = this.coarse * 3; i < ends.length; i += 2, k += 3) {
      const a = ends[i] * 3, b = ends[i + 1] * 3;
      const x = pos[b] - pos[a], y = pos[b + 1] - pos[a + 1], z = pos[b + 2] - pos[a + 2];
      const most = 0.12 * Math.sqrt(x * x + y * y + z * z), limit = (d) => Math.max(-most, Math.min(most, d)); // sharp folds stay sharp
      const u = limit((x * normal[a] + y * normal[a + 1] + z * normal[a + 2]) / 8);
      const v = limit(-(x * normal[b] + y * normal[b + 1] + z * normal[b + 2]) / 8);
      for (let c = 0; c < 3; c++) out[k + c] = (pos[a + c] + pos[b + c]) / 2 - u * normal[a + c] - v * normal[b + c];
      const nx = normal[a] + normal[b], ny = normal[a + 1] + normal[b + 1], nz = normal[a + 2] + normal[b + 2];
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;
      outNormal[k] = nx / l; outNormal[k + 1] = ny / l; outNormal[k + 2] = nz / l;
    }
  }
}
