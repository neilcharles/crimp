import * as THREE from 'three';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const TEX = 'assets/textures/';
export const TEX_METRES = 2.7; // real-world size of one tile of the rock texture
const loader = new THREE.TextureLoader();

function tex(file, srgb = false) {
  const t = loader.load(TEX + file);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = 8;
  return t;
}

/**
 * Hides obvious texture repetition: blends the base albedo sample with a second sample that is
 * rotated and at a larger scale, using a smooth low-frequency mask.
 */
function antiTile(material, { fadeTo = null, fadeRange = [15, 90], sides = false, farTile = 0 } = {}) {
  // `fadeTo`: the texture's average linear albedo. With distance the albedo, normal and AO maps fade
  // to flat, which removes the moiré and stretched streaks a tiled texture makes far away.
  const fadeDecl = fadeTo ? `float distFade = smoothstep( ${fadeRange.map((v) => v.toFixed(1)).join(', ')}, length( vViewPosition ) );` : '';
  // `farTile`: rather than going flat, swap to the same texture this many times bigger, which keeps some pattern far off.
  const fadeAlbedo = farTile
    ? `vec2 uvFar = mat2( 0.6, 0.8, -0.8, 0.6 ) * vMapUv / ${farTile.toFixed(1)};
       vec3 far = mix( texture2D( map, uvFar ).rgb, texture2D( map, uvFar.yx * 0.37 + 0.4 ).rgb, 0.45 );
       diffuseColor.rgb = mix( diffuseColor.rgb, diffuse * far, distFade );`
    : fadeTo
    ? `diffuseColor.rgb = mix( diffuseColor.rgb, diffuse * vec3( ${fadeTo.map((v) => v.toFixed(3)).join(', ')} ), distFade );`
    : '';
  // `sides`: for the cliff, whose texture is projected straight on (uv = xy / tile). Where the rock turns away from
  // the front that would smear, so blend in the same texture projected from the side and from above.
  const sideAlbedo = sides ? /* glsl */ `
        vec3 sideW = pow( abs( normalize( vFaceN ) ), vec3( 4.0 ) );
        sideW /= sideW.x + sideW.y + sideW.z;
        vec4 front = mix( tA, tB, smoothstep( 0.3, 0.7, n ) );
        diffuseColor *= front * sideW.z + texture2D( map, vec2( vFaceZ, vMapUv.y ) ) * sideW.x + texture2D( map, vec2( vMapUv.x, vFaceZ ) ) * sideW.y;`
    : 'diffuseColor *= mix( tA, tB, smoothstep( 0.3, 0.7, n ) );';
  material.onBeforeCompile = (shader) => {
    if (sides) {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vFaceN; varying float vFaceZ;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>\nvFaceN = normal; vFaceZ = position.z / ${TEX_METRES.toFixed(2)};`);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vFaceN; varying float vFaceZ;')
        .replace('#include <normal_fragment_maps>',
          '#include <normal_fragment_maps>\n normal = normalize( mix( nonPerturbedNormal, normal, smoothstep( 0.15, 0.7, sideW.z ) ) );');
    }
    let fs = shader.fragmentShader.replace(
      '#include <map_fragment>',
      /* glsl */ `
      ${fadeDecl}
      #ifdef USE_MAP
        vec4 tA = texture2D( map, vMapUv );
        vec2 uvB = mat2( 0.8, -0.6, 0.6, 0.8 ) * vMapUv * 0.41 + vec2( 0.31, 0.17 );
        vec4 tB = texture2D( map, uvB );
        float n = 0.5 + 0.5 * sin( vMapUv.x * 0.83 + 2.0 * sin( vMapUv.y * 0.57 ) )
                            * cos( vMapUv.y * 0.71 + 1.3 * sin( vMapUv.x * 0.45 ) );
        ${sideAlbedo}
        ${fadeAlbedo}
      #endif`
    );
    if (fadeTo) {
      fs = fs
        .replace('#include <normal_fragment_maps>',
          '#include <normal_fragment_maps>\n normal = normalize( mix( normal, nonPerturbedNormal, distFade ) );')
        .replace('#include <aomap_fragment>',
          THREE.ShaderChunk.aomap_fragment.replace('aoMapIntensity + 1.0', 'aoMapIntensity * ( 1.0 - distFade ) + 1.0'));
    }
    shader.fragmentShader = fs;
  };
  material.customProgramCacheKey = () => 'antiTile' + (fadeTo ? 'Fade' + fadeRange : '') + farTile + (sides ? 'Sides' : '');
  return material;
}

let cache = null;

/** Shared PBR materials (Poly Haven CC0 textures, see assets/CREDITS.md). Created on first use. */
export function getMaterials() {
  if (cache) return cache;
  const rockMaps = {
    map: tex('rock_face_03_diff_2k.jpg', true),
    normalMap: tex('rock_face_03_nor_gl_2k.jpg'),
    aoMap: tex('rock_face_03_arm_2k.jpg'), // R = AO, G = roughness
  };
  rockMaps.roughnessMap = rockMaps.aoMap;

  const groundMaps = {
    map: tex('rocks_ground_02_col_1k.jpg', true),
    normalMap: tex('rocks_ground_02_nor_gl_1k.jpg'),
    aoMap: tex('rocks_ground_02_arm_1k.jpg'),
  };
  groundMaps.roughnessMap = groundMaps.aoMap;

  cache = {
    // Cliff face: vertex colours carry large-scale tone (streaks, patches).
    rock: antiTile(new THREE.MeshStandardMaterial({
      ...rockMaps, vertexColors: true, roughness: 1, metalness: 0, normalScale: new THREE.Vector2(1.3, 1.3),
    })),
    // The climbed face and its holds, which share one projection so that they join up.
    cliff: antiTile(new THREE.MeshStandardMaterial({
      ...rockMaps, vertexColors: true, roughness: 1, metalness: 0, normalScale: new THREE.Vector2(1.3, 1.3),
    }), { sides: true }),
    // Same rock without vertex colours, for boulders (tinted per instance).
    rockPlain: antiTile(new THREE.MeshStandardMaterial({
      ...rockMaps, roughness: 1, metalness: 0, normalScale: new THREE.Vector2(1.1, 1.1),
    }), { sides: true }),
    ground: antiTile(new THREE.MeshStandardMaterial({
      ...groundMaps, vertexColors: true, roughness: 1, metalness: 0,
    }), { fadeTo: [0.153, 0.112, 0.061] }),
  };
  // The same ground laid over the rock on top of the cliff; its vertex alpha says how much covers it.
  cache.soil = antiTile(new THREE.MeshStandardMaterial({
    ...groundMaps, vertexColors: true, roughness: 1, metalness: 0,
    transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  }), { fadeTo: [0.153, 0.112, 0.061], fadeRange: [6, 26], farTile: 5 });
  return cache;
}

/**
 * A lumpy rock chunk: a subdivided icosahedron pushed around by smooth noise.
 * UVs are a planar projection in local units scaled by `uvScale`.
 */
export function makeRockGeometry(rng, { uvScale = 0.3, detail = 2, cuts = 0 } = {}) {
  let g = new THREE.IcosahedronGeometry(1, detail);
  g.deleteAttribute('uv');
  g.deleteAttribute('normal');
  g = mergeVertices(g);
  const pos = g.attributes.position;
  const [a, b, c, d] = [rng() * 10, rng() * 10, rng() * 10, rng() * 10];
  // `cuts`: planes that slice the lump, for the flat faces and edges of broken rock. Such rocks are bedded in the ground:
  // the lower half goes straight down, so no underside shows on a slope.
  const planes = Array.from({ length: cuts }, () => {
    const z = rng(), t = rng() * Math.PI * 2, r = Math.sqrt(1 - z * z);
    return { n: new THREE.Vector3(r * Math.cos(t), z, r * Math.sin(t)), at: 0.58 + rng() * 0.28 };
  });
  const uv = new Float32Array(pos.count * 2);
  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (cuts && y < 0) { const out = Math.min(4, 1 / Math.hypot(x, z, 1e-6)); x *= out; z *= out; }
    const n = 1
      + 0.22 * Math.sin(x * 2.7 + a) * Math.sin(y * 2.9 + b) * Math.sin(z * 3.1 + c)
      + 0.09 * Math.sin(x * 6.3 + d + y * 4.7)
      + 0.05 * Math.sin(y * 9.1 - z * 7.3 + a);
    x *= n; y *= n; z *= n;
    for (const { n: f, at } of planes) {
      const over = (x * f.x + y * f.y + z * f.z - at) * 0.92;
      if (over > 0) { x -= f.x * over; y -= f.y * over; z -= f.z * over; }
    }
    if (cuts) {
      const rough = 1 + 0.025 * Math.sin(x * 11 + a) * Math.sin(y * 13 + b) + 0.015 * Math.sin(z * 19 + x * 7 + c);
      x *= rough; y *= rough; z *= rough;
    }
    pos.setXYZ(i, x, y, z);
    uv[i * 2] = x * uvScale + a;
    uv[i * 2 + 1] = (y + z * 0.5) * uvScale + b;
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.computeVertexNormals();
  return g;
}
