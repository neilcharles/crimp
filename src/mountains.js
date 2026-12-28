import * as THREE from 'three';
import { getMaterials } from './materials.js';

const { smoothstep, clamp } = THREE.MathUtils;

// ---- Height ------------------------------------------------------------------------
function hash2(i, j) {
  let h = Math.imul(i, 374761393) + Math.imul(j, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise in 0..1. */
function noise(x, y) {
  const i = Math.floor(x), j = Math.floor(y), fx = x - i, fy = y - j;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10), v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const a = hash2(i, j), b = hash2(i + 1, j), c = hash2(i, j + 1), d = hash2(i + 1, j + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

/** Ridge line where the noise crosses its middle: 1 on the crest, 0 far from it. `round` widens the crest from a knife edge. */
const ridge = (n, round) => 1 - (Math.sqrt((2 * n - 1) ** 2 + round * round) - round);

const RING_START = 450, RING_FULL = 1500;

/** 0 in the valley, rising to 1 where the mountains reach full size. */
export const ringAmount = (x, z) => smoothstep(Math.hypot(x, z), RING_START, RING_FULL);

/** Height the mountains add to the terrain: 0 inside RING_START, full size from RING_FULL. */
export function mountainY(x, z) {
  const ring = ringAmount(x, z);
  if (ring === 0) return 0;
  // Bend the ground plan so crest lines wander.
  let u = x + 130 * noise(x / 340 + 7.1, z / 340) + 35 * noise(x / 110, z / 110 + 6.3);
  let v = z + 130 * noise(x / 340, z / 340 + 3.7) + 35 * noise(x / 110 + 9.2, z / 110);
  // Ridges branching off ridges: each level is about half the width and height of the last, and strongest near
  // the crests above it, so valleys stay smooth. Crests get rounder as they get smaller, and the last level is
  // still several mesh cells wide; finer or sharper ones would be sampled as sawteeth.
  let sum = 0, height = 1, width = 560, near = 1;
  for (let level = 0; level < 5; level++) {
    const r = ridge(noise(u / width + level * 3.1, v / width - level * 1.7), 0.16 + 0.05 * level);
    sum += height * near * r * r;
    near = clamp(near * (0.25 + 1.1 * r), 0, 1);
    [u, v] = [0.8 * u - 0.6 * v, 0.6 * u + 0.8 * v]; // turn, so levels don't line up
    height *= 0.47; width *= 0.48;
  }
  // Some groups of peaks stand high, with passes between others.
  const size = 0.45 + 0.75 * smoothstep(noise(x / 620 + 5.5, z / 620 + 1.9), 0.2, 0.8);
  return ring * (20 + 265 * size * sum);
}

// ---- Mesh --------------------------------------------------------------------------
export const RING_INNER = 440; // where this mesh takes over from the valley mesh
const RING_OUTER = 2400, ROWS = 220;
// The camera always looks roughly toward the cliff (-z), so nearly all columns go there.
const SEEN = THREE.MathUtils.degToRad(128), SEEN_COLS = 900, REST_COLS = 100;

const columnAngle = (i) => (i <= SEEN_COLS // measured from -z
  ? -SEEN + (2 * SEEN * i) / SEEN_COLS
  : SEEN + ((2 * Math.PI - 2 * SEEN) * (i - SEEN_COLS)) / REST_COLS);

export function buildMountains(scene, groundY, sunDir) {
  const cols = SEEN_COLS + REST_COLS + 1, growth = Math.log(RING_OUTER / RING_INNER);
  const pos = new Float32Array(cols * ROWS * 3), light = new Float32Array(cols * ROWS * 2);
  for (let j = 0; j < ROWS; j++) {
    const r = RING_INNER * Math.exp((growth * j) / (ROWS - 1));
    const tuck = 3 * (1 - smoothstep(r, RING_INNER, RING_INNER + 40)); // inner edge hides under the valley mesh
    for (let i = 0; i < cols; i++) {
      const a = columnAngle(i), x = Math.sin(a) * r, z = -Math.cos(a) * r;
      pos.set([x, groundY(x, z) - tuck, z], (j * cols + i) * 3);
    }
  }

  // Bake what the climber's shadow map can't cover: sun shadows between peaks, and darker gullies.
  const heightAt = (x, z) => {
    const v = ((Math.log(Math.hypot(x, z) / RING_INNER)) / growth) * (ROWS - 1);
    const u = ((Math.atan2(x, -z) + SEEN) / (2 * SEEN)) * SEEN_COLS;
    if (v < 0 || v >= ROWS - 1 || u < 0 || u >= SEEN_COLS) return -Infinity;
    const j = Math.floor(v), i = Math.floor(u), fv = v - j, fu = u - i, k = j * cols + i;
    const h = (n) => pos[n * 3 + 1];
    return (h(k) * (1 - fu) + h(k + 1) * fu) * (1 - fv) + (h(k + cols) * (1 - fu) + h(k + cols + 1) * fu) * fv;
  };
  for (let k = 0; k < cols * ROWS; k++) {
    const x = pos[k * 3], y = pos[k * 3 + 1], z = pos[k * 3 + 2];
    let sun = 1;
    for (let t = 14; t < 420; t *= 1.3) {
      sun = Math.min(sun, 0.5 + (y + sunDir.y * t - heightAt(x + sunDir.x * t, z + sunDir.z * t)) / (0.1 * t));
      if (sun <= 0) break;
    }
    let around = 0, count = 0;
    for (const [dx, dz] of [[22, 0], [-22, 0], [0, 22], [0, -22]]) {
      const h = heightAt(x + dx, z + dz);
      if (h > -Infinity) { around += h; count++; }
    }
    light[k * 2] = clamp(sun, 0, 1);
    light[k * 2 + 1] = clamp(0.5 + (count ? y - around / count : 0) / 14, 0, 1); // 0 gully, 0.5 flat, 1 crest
  }

  const indexFor = (step) => {
    const out = [], js = [], is = [];
    for (let j = 0; j < ROWS - 1; j += step) js.push(j);
    js.push(ROWS - 1);
    for (let i = 0; i < cols; i += step) is.push(i);
    for (let j = 0; j < js.length - 1; j++) {
      for (let i = 0; i < is.length - 1; i++) {
        const a = js[j] * cols + is[i], b = js[j] * cols + is[i + 1], c = js[j + 1] * cols + is[i], d = js[j + 1] * cols + is[i + 1];
        out.push(a, b, c, b, d, c);
      }
    }
    return new THREE.BufferAttribute(new Uint32Array(out), 1);
  };
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('baked', new THREE.BufferAttribute(light, 2));
  const fine = indexFor(1), coarse = indexFor(2);
  geo.setIndex(fine);
  geo.computeVertexNormals(); // from the fine mesh, so Low quality keeps the detailed shading

  const mesh = new THREE.Mesh(geo, mountainMaterial());
  mesh.name = 'mountains';
  scene.add(mesh);
  return { setQuality: (high) => geo.setIndex(high ? fine : coarse) };
}

// ---- Material ----------------------------------------------------------------------
const ROCK_AVG = 0.154; // average linear brightness of the rock texture

/** Rock, scree, grass and snow chosen per pixel from slope and height, with rock detail projected from three sides. */
function mountainMaterial() {
  const { map, normalMap } = getMaterials().rock;
  const mat = new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { rockMap: { value: map }, rockNormal: { value: normalMap } });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec2 baked;
        varying vec2 vBaked; varying vec3 vPos; varying vec3 vUpNormal;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vBaked = baked; vPos = position; vUpNormal = normal;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', /* glsl */ `#include <common>
        uniform sampler2D rockMap, rockNormal;
        varying vec2 vBaked; varying vec3 vPos; varying vec3 vUpNormal;
        float mHash( vec2 p ) { p = fract( p * vec2( 0.1031, 0.1030 ) ); p += dot( p, p.yx + 33.33 ); return fract( ( p.x + p.y ) * p.x * 7.13 ); }
        float mNoise( vec2 p ) {
          vec2 i = floor( p ), f = fract( p ); f = f * f * ( 3.0 - 2.0 * f );
          return mix( mix( mHash( i ), mHash( i + vec2( 1, 0 ) ), f.x ), mix( mHash( i + vec2( 0, 1 ) ), mHash( i + vec2( 1, 1 ) ), f.x ), f.y );
        }
        vec3 triplanar( sampler2D t, vec3 p, vec3 w ) {
          return texture2D( t, p.zy ).rgb * w.x + texture2D( t, p.xz ).rgb * w.y + texture2D( t, p.xy ).rgb * w.z;
        }
        // Tangent-space normal map as a world-space nudge.
        vec3 triBump( vec3 p, vec3 w ) {
          vec2 a = texture2D( rockNormal, p.zy ).xy * 2.0 - 1.0, b = texture2D( rockNormal, p.xz ).xy * 2.0 - 1.0, c = texture2D( rockNormal, p.xy ).xy * 2.0 - 1.0;
          return vec3( 0.0, a.y, a.x ) * w.x + vec3( b.x, 0.0, b.y ) * w.y + vec3( c.x, c.y, 0.0 ) * w.z;
        }`)
      .replace('#include <map_fragment>', /* glsl */ `
        vec3 mN = normalize( vUpNormal );
        vec3 mW = pow( abs( mN ), vec3( 4.0 ) ); mW /= mW.x + mW.y + mW.z;
        vec3 mBump = triBump( vPos / 95.0, mW ) + 0.7 * triBump( vPos / 31.0, mW );
        vec3 mBumped = normalize( mN + 1.1 * mBump );
        // Texture as contrast around its own average, at two scales so the tiling doesn't show.
        vec3 mTex = triplanar( rockMap, vPos / 83.0, mW ) * 0.55 + triplanar( rockMap, vPos.zyx / 29.0, mW.zyx ) * 0.45;
        float mTone = dot( mTex, vec3( 0.333 ) ) / ROCK_AVG;
        float mBig = mNoise( vPos.xz / 140.0 ), mMid = mNoise( vPos.xz / 37.0 ), mFine = mNoise( vPos.xz / 9.0 );
        float mRough = ( mMid - 0.5 ) * 0.6 + ( mFine - 0.5 ) * 0.4;
        float mBands = mNoise( vec2( vPos.y / 9.0 + mBig * 6.0, mBig * 3.0 ) );

        vec3 rockC = mix( vec3( 0.12, 0.105, 0.09 ), vec3( 0.23, 0.19, 0.15 ), 0.6 * mBig + 0.4 * mBands ) * mix( 1.0, mTone, 0.9 );
        vec3 screeC = vec3( 0.27, 0.245, 0.21 ) * mix( 1.0, mTone, 0.35 );
        vec3 grassC = mix( vec3( 0.075, 0.09, 0.032 ), vec3( 0.13, 0.12, 0.05 ), mMid ) * ( 0.75 + 0.5 * mFine );
        vec3 forestC = vec3( 0.034, 0.042, 0.016 ) * ( 0.6 + 0.9 * mNoise( vPos.xz / 5.0 ) );

        float flatness = mBumped.y * 0.45 + mN.y * 0.55;
        float gully = 1.0 - vBaked.y;
        vec3 mC = mix( rockC, screeC, smoothstep( 0.70, 0.80, flatness + 0.12 * ( gully - 0.5 ) + 0.1 * mRough ) );
        float grassTop = 95.0 + 70.0 * ( mBig - 0.5 ) + 50.0 * mRough;
        mC = mix( mC, grassC, smoothstep( 0.72, 0.84, flatness + 0.12 * mRough ) * ( 1.0 - smoothstep( grassTop - 25.0, grassTop + 25.0, vPos.y ) ) );
        float treeTop = 25.0 + 60.0 * ( mMid - 0.5 ) + 40.0 * ( gully - 0.5 );
        mC = mix( mC, forestC, smoothstep( 0.62, 0.72, flatness + 0.2 * mRough ) * smoothstep( 0.42, 0.55, mBig + 0.35 * mRough )
          * ( 1.0 - smoothstep( treeTop - 12.0, treeTop + 12.0, vPos.y ) ) );
        float snowLine = 285.0 - 60.0 * ( gully - 0.5 ) + 60.0 * mRough;
        mC = mix( mC, vec3( 0.78, 0.81, 0.86 ), smoothstep( snowLine - 12.0, snowLine + 22.0, vPos.y ) * smoothstep( 0.66, 0.76, flatness + 0.12 * mRough ) );
        // Match the valley mesh where the two meet.
        vec3 valleyC = vec3( 0.153, 0.112, 0.061 ) * mix( vec3( 1.0 ), vec3( 0.70, 0.89, 0.57 ), smoothstep( 12.0, 45.0, vPos.z ) );
        mC = mix( valleyC, mC, smoothstep( 455.0, 640.0, length( vPos.xz ) + 160.0 * mRough ) );
        diffuseColor.rgb = mC * mix( 0.72, 1.12, vBaked.y );`
        .replace('ROCK_AVG', ROCK_AVG.toFixed(3)))
      .replace('#include <normal_fragment_maps>', 'normal = normalize( ( viewMatrix * vec4( mBumped, 0.0 ) ).xyz );')
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        reflectedLight.directDiffuse *= vBaked.x; reflectedLight.directSpecular *= 0.3 * vBaked.x;`);
  };
  mat.customProgramCacheKey = () => 'mountains';
  return mat;
}
