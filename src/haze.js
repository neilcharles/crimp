import * as THREE from 'three';

/**
 * Replaces three.js's flat fog with air: haze pools in the valley and thins with height, and distance turns things
 * blue before it turns them pale. Uses the scene's fog colour as the horizon colour and `density` per metre high up.
 * Must run before any material compiles.
 */
export function installHaze() {
  THREE.ShaderChunk.fog_pars_vertex = /* glsl */ `
    #ifdef USE_FOG
      varying float vFogDepth; varying float vFogY;
    #endif`;
  THREE.ShaderChunk.fog_vertex = /* glsl */ `
    #ifdef USE_FOG
      vFogDepth = length( mvPosition.xyz );
      vFogY = dot( viewMatrix[ 1 ].xyz, mvPosition.xyz - viewMatrix[ 3 ].xyz ); // world height
    #endif`;
  THREE.ShaderChunk.fog_pars_fragment = /* glsl */ `
    #ifdef USE_FOG
      uniform vec3 fogColor; uniform float fogDensity;
      varying float vFogDepth; varying float vFogY;
    #endif`;
  // Goes in ahead of tone mapping, where colours are still linear light. three.js adds fog after it, which makes
  // the haze look different depending on whether post-processing is on.
  THREE.ShaderChunk.fog_fragment = '';
  THREE.ShaderChunk.tonemapping_fragment = /* glsl */ `
    #ifdef USE_FOG
      // Average thickness of the valley haze along the view ray (it halves about every 30 m up).
      float hzA = max( cameraPosition.y + 60.0, 0.0 ) / 45.0, hzB = max( vFogY + 60.0, 0.0 ) / 45.0;
      float hzD = hzB - hzA;
      float hzLow = abs( hzD ) < 0.01 ? exp( - hzA ) : ( exp( - hzA ) - exp( - hzB ) ) / hzD;
      float hzT = vFogDepth * fogDensity * ( 1.0 + 1.8 * hzLow );
      vec3 hzKeep = exp( - hzT * vec3( 0.85, 1.0, 1.2 ) );
      vec3 hzColor = mix( fogColor * vec3( 0.76, 0.80, 0.90 ), fogColor, 1.0 - exp( - hzT * 0.9 ) );
      gl_FragColor.rgb = gl_FragColor.rgb * hzKeep + hzColor * ( 1.0 - hzKeep );
    #endif
    ${THREE.ShaderChunk.tonemapping_fragment}`;
}
