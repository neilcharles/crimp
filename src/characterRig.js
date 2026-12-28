import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { HOLD_TYPES } from './holds.js';
import { LIMB_DEFS, MODEL_SCALE, solveTwoBone } from './climber.js';

const S = MODEL_SCALE;
const V = () => new THREE.Vector3();
const UP = new THREE.Vector3(0, 1, 0);
const WALL_N = new THREE.Vector3(0, 0, 1); // out of the rock, toward the camera
const R_PI = new THREE.Quaternion().setFromAxisAngle(UP, Math.PI); // model faces +z, climber faces -z
const clamp = THREE.MathUtils.clamp;

// Bone chains in MPFB's "game_engine" skeleton (Unreal-mannequin naming).
const CHAINS = {
  leftHand:  { upper: 'upperarm_l', lower: 'lowerarm_l', end: 'hand_l', tip: 'middle_01_l', s: '_l' },
  rightHand: { upper: 'upperarm_r', lower: 'lowerarm_r', end: 'hand_r', tip: 'middle_01_r', s: '_r' },
  leftFoot:  { upper: 'thigh_l', lower: 'calf_l', end: 'foot_l', tip: 'ball_l' },
  rightFoot: { upper: 'thigh_r', lower: 'calf_r', end: 'foot_r', tip: 'ball_r' },
};
const FINGERS = ['index', 'middle', 'ring', 'pinky', 'thumb'];
// Garment tints (linear RGB, multiplied over the asset textures): a faded teal tee and stone cargo pants.
// The trouser texture is nearly black, so its tint is well above 1.
const TINTS = { 't-shirt': [0.45, 0.95, 1.05], cargo_pants: [7.5, 6.3, 5.2] };

/** Rotation that takes local axes (a, b) onto world axes (A, B); a→A exactly, b→B as closely as possible. */
function frameRotation(a, b, A, B, out = new THREE.Quaternion()) {
  const basis = (x, y) => {
    const xn = x.clone().normalize();
    const yn = y.clone().addScaledVector(xn, -y.dot(xn)).normalize();
    return new THREE.Matrix4().makeBasis(xn, yn, new THREE.Vector3().crossVectors(xn, yn));
  };
  return out.setFromRotationMatrix(basis(A, B).multiply(basis(a, b).transpose()));
}

/** Give `bone` the world rotation `q` (its parent's world matrix must be current). */
function setWorldRotation(bone, q) {
  const parentQ = bone.parent.getWorldQuaternion(new THREE.Quaternion());
  bone.quaternion.copy(parentQ.invert().multiply(q));
  bone.updateMatrixWorld(true);
}

const worldPos = (o) => o.getWorldPosition(V());
const worldQuat = (o) => o.getWorldQuaternion(new THREE.Quaternion());
/** A world direction expressed in `bone`'s local frame. */
const toLocalDir = (bone, dir) => dir.clone().applyQuaternion(worldQuat(bone).invert()).normalize();
const perp = (v, axis) => v.clone().addScaledVector(axis, -v.dot(axis));

/**
 * Drives the rigged MakeHuman climber (CC0, see assets/CREDITS.md) from the Climber's pose.
 * The Climber stays the source of truth; this class only places bones so the mesh matches it.
 */
export class CharacterRig {
  constructor(scene) {
    this.scene = scene;
    this.ready = false;
    this.time = 0;
    this.ringScale = 1; // made bigger for touch, so a finger doesn't hide it
    this.lookQ = new THREE.Quaternion();
    this.grip = { leftHand: 0, rightHand: 0 };
    this.lastBend = {};
    this.#buildGrabRing();
    new GLTFLoader().loadAsync('assets/character/climber.glb')
      .then((gltf) => this.#setup(gltf))
      .catch((err) => console.error('Failed to load the climber model', err));
  }

  #buildGrabRing() {
    // Ring that marks the hold the selected limb would grab. Drawn on top so it never hides in rock.
    this.grabRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.09, 0.007, 8, 32),
      new THREE.MeshBasicMaterial({ color: 0xc8ffc8, transparent: true, opacity: 0.85, depthTest: false })
    );
    this.grabRing.renderOrder = 999;
    this.grabRing.visible = false;
    this.scene.add(this.grabRing);
  }

  #setup(gltf) {
    const model = (this.model = gltf.scene);
    model.scale.setScalar(S);
    this.bones = {};
    this.skinnedMeshes = [];
    model.traverse((o) => {
      if (o.isBone) this.bones[o.name] = o;
      if (!o.isMesh) return;
      o.castShadow = true; o.receiveShadow = true; o.frustumCulled = false;
      if (o.isSkinnedMesh) this.skinnedMeshes.push(o);
      this.#fixMaterial(o.material);
    });
    this.#addSelectionGlow();
    this.scene.add(model);
    model.updateMatrixWorld(true);

    // ---- Bind-pose measurements (model at origin, unrotated, scaled; MakeHuman rest = relaxed A-pose) ----
    const b = this.bones;
    const mid = (p, q) => worldPos(b[p]).add(worldPos(b[q])).multiplyScalar(0.5);
    this.centerLocal = mid('upperarm_l', 'upperarm_r').add(mid('thigh_l', 'thigh_r')).multiplyScalar(0.5).divideScalar(S);

    const BACK = new THREE.Vector3(0, 0, -1), DOWN = new THREE.Vector3(0, -1, 0);
    this.limbs = {};
    for (const [name, c] of Object.entries(CHAINS)) {
      const U = b[c.upper], L = b[c.lower], E = b[c.end], T = b[c.tip];
      const hand = LIMB_DEFS[name].hand;
      const pU = worldPos(U), pL = worldPos(L), pE = worldPos(E), pT = worldPos(T);
      const dU = pL.clone().sub(pU).normalize(), dL = pE.clone().sub(pL).normalize(), dE = pT.clone().sub(pE).normalize();
      // Which way the joint already bends in the rest pose (elbows: forward; knees: barely, so assume back).
      let flex = perp(dL, dU);
      if (flex.length() < (hand ? 0.05 : 0.15)) flex = hand ? BACK.clone().negate() : BACK.clone();
      flex.normalize();
      const hinge = new THREE.Vector3().crossVectors(dU, flex).normalize();
      // Palm normal from the knuckle line; soles face down.
      let side = DOWN.clone();
      if (hand) {
        const knuckles = worldPos(b[`index_01${c.s}`]).sub(worldPos(b[`pinky_01${c.s}`]));
        side = new THREE.Vector3().crossVectors(dE, knuckles).normalize().multiplyScalar(c.s === '_l' ? 1 : -1);
      }
      const limb = {
        U, L, E,
        l1: pU.distanceTo(pL), l2: pL.distanceTo(pE),
        U_aim: toLocalDir(U, dU), U_flex: toLocalDir(U, flex),
        L_aim: toLocalDir(L, dL), L_hinge: toLocalDir(L, hinge),
        E_aim: toLocalDir(E, dE), E_side: toLocalDir(E, side),
        fingers: [],
      };
      if (hand) {
        for (const f of FINGERS) {
          for (let k = 1; k <= 3; k++) {
            const bone = b[`${f}_0${k}${c.s}`];
            if (!bone) continue;
            const next = b[`${f}_0${k + 1}${c.s}`], prev = b[`${f}_0${k - 1}${c.s}`] || E;
            const dir = next ? worldPos(next).sub(worldPos(bone)) : worldPos(bone).sub(worldPos(prev));
            dir.normalize();
            // Rotating about (dir × palm) curls the finger toward the palm.
            const axis = toLocalDir(bone, new THREE.Vector3().crossVectors(dir, side));
            limb.fingers.push({ bone, axis, bind: bone.quaternion.clone(), amount: f === 'thumb' ? 0.3 : k === 2 ? 1.1 : 0.8 });
          }
        }
      }
      this.limbs[name] = limb;
    }
    this.head = b.head;
    this.headBind = b.head.quaternion.clone();
    this.spine = b.spine_02;
    this.back = [b.spine_01, b.spine_02, b.spine_03].map((bone) => ({ bone, bind: bone.quaternion.clone() }));
    this.hipsLocal = mid('thigh_l', 'thigh_r').divideScalar(S);

    // Highlight ranges: the end bone plus all its descendants (contiguous in the joint list).
    const joints = this.skinnedMeshes[0].skeleton.bones;
    this.hiRange = {};
    for (const [name, c] of Object.entries(CHAINS)) {
      const ids = [];
      b[c.end].traverse((o) => { if (o.isBone) ids.push(joints.indexOf(o)); });
      this.hiRange[name] = new THREE.Vector2(Math.min(...ids), Math.max(...ids));
    }

    this.#addChalkBag();
    this.ready = true;
  }

  /** The exporter marks everything alpha-blended; only hair, brows and lashes actually need alpha. */
  #fixMaterial(mat) {
    const n = mat.name;
    const cutout = /short02|eyebrow|eyelash/.test(n);
    mat.transparent = false;
    mat.depthWrite = true;
    mat.alphaTest = cutout ? 0.5 : 0;
    if (cutout) mat.side = THREE.DoubleSide;
    mat.roughness = /low-poly/.test(n) ? 0.2 : 0.85; // eyes glossy, everything else matte
    mat.metalness = 0;
    for (const [key, rgb] of Object.entries(TINTS)) if (n.includes(key)) mat.color.setRGB(...rgb);
  }

  /** Rim glow on whichever hand/foot is selected, picked by bone weights (works on skin and shoes). */
  #addSelectionGlow() {
    this.glowUniforms = { hiRange: { value: new THREE.Vector2(-10, -10) }, hiStrength: { value: 0 } };
    for (const mesh of this.skinnedMeshes) {
      const mat = mesh.material;
      mat.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, this.glowUniforms);
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nuniform vec2 hiRange;\nvarying float vHi;')
          .replace('#include <begin_vertex>', /* glsl */ `
            #include <begin_vertex>
            vHi = 0.0;
            #ifdef USE_SKINNING
              vec4 si = vec4( skinIndex ); // integer attribute in WebGL2
              vec4 inRange = step( vec4( hiRange.x - 0.5 ), si ) * step( si, vec4( hiRange.y + 0.5 ) );
              vHi = dot( inRange, skinWeight );
            #endif`);
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', '#include <common>\nuniform float hiStrength;\nvarying float vHi;')
          .replace('#include <opaque_fragment>', /* glsl */ `
            float rimF = pow( 1.0 - abs( dot( normalize( normal ), normalize( vViewPosition ) ) ), 2.0 );
            outgoingLight += vec3( 1.0, 0.72, 0.25 ) * hiStrength * vHi * ( 0.35 + 2.0 * rimF );
            #include <opaque_fragment>`);
      };
      mat.customProgramCacheKey = () => 'climberGlow' + mat.name;
    }
  }

  #addChalkBag() {
    const lathe = (pts) => new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), 16);
    const fabric = new THREE.MeshPhysicalMaterial({ color: 0x3b4636, roughness: 0.95, sheen: 0.7, sheenColor: 0xa8b8a0 });
    const chalk = new THREE.MeshStandardMaterial({ color: 0xf2f0ea, roughness: 1 });
    const bag = new THREE.Group();
    const pouch = new THREE.Mesh(lathe([[0.001, -0.05], [0.04, -0.048], [0.046, -0.02], [0.045, 0.03], [0.042, 0.045], [0.001, 0.045]]), fabric);
    const lip = new THREE.Mesh(new THREE.TorusGeometry(0.042, 0.006, 6, 16), chalk);
    lip.position.y = 0.045; lip.rotation.x = Math.PI / 2;
    for (const m of [pouch, lip]) { m.castShadow = true; bag.add(m); }
    // Attach to the pelvis bone, given a point in model space (bind pose, model at the origin).
    const pelvis = this.bones.pelvis;
    const place = (obj, modelPoint) => {
      pelvis.add(obj);
      obj.position.copy(pelvis.worldToLocal(modelPoint.clone().multiplyScalar(S)));
      obj.quaternion.copy(worldQuat(pelvis).invert());
      obj.scale.setScalar(1 / S);
    };
    place(bag, new THREE.Vector3(0.05, 0.95, -0.14)); // back of the waist (model -z)
  }

  update(climber, dt) {
    this.time += dt;
    const t = this.time;
    const climbing = climber.state === 'climbing';

    const c = climber.grabCandidate;
    this.grabRing.visible = !!c && climbing;
    if (c) {
      this.grabRing.position.set(c.pos.x, c.pos.y, c.pos.z + c.size * 0.4);
      // Green for a good hold, through yellow, to red for a hard one.
      const { hand, foot } = HOLD_TYPES[c.type];
      const hard = climber.limbs[climber.selected].def.hand ? hand : foot;
      this.grabRing.material.color.setHSL(0.33 * clamp((1.6 - hard) / 0.8, 0, 1), 0.9, 0.65);
      this.grabRing.scale.setScalar(this.ringScale * (1 + 0.08 * Math.sin(t * 8)));
    }
    if (!this.ready) return;

    // ---- Root: model placed so its body centre sits on climber.body, rotated with the torso ----
    const model = this.model;
    const top = climber.topOut; // set while he mantles and walks off
    const doll = climber.ragdoll; // set once he has fallen: a limp body, with the pelvis and chest turning separately
    const q = (doll ? doll.pelvisQuat : climber.torsoQuat).clone().multiply(R_PI);
    model.quaternion.copy(q);
    model.position.copy(doll ? doll.hips : climber.body).sub((doll ? this.hipsLocal : this.centerLocal).clone().multiplyScalar(S).applyQuaternion(q));
    if (climbing && climber.stamina < 35) { // shiver when nearly spent
      const s = 0.004 * (1 - climber.stamina / 35);
      model.position.x += (Math.random() - 0.5) * s;
      model.position.y += (Math.random() - 0.5) * s;
    }
    // Breathing: a small rhythmic flex of the mid spine, quicker when tired.
    const tired = climbing ? 1 - climber.stamina / 100 : 0;
    const breath = Math.sin(t * (2 + 3 * tired)) * (0.015 + 0.02 * tired);
    for (const { bone, bind } of this.back) bone.quaternion.copy(bind);
    if (!doll) this.spine.quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), breath));
    this.head.quaternion.copy(this.headBind);
    model.updateMatrixWorld(true);
    if (doll) {
      // Share the bend between pelvis and chest over the three spine joints.
      const fold = doll.chestQuat.clone().multiply(doll.pelvisQuat.clone().invert());
      const third = new THREE.Quaternion().slerp(fold, 1 / 3);
      for (const { bone } of this.back) setWorldRotation(bone, third.clone().multiply(worldQuat(bone)));
    }

    // ---- Limbs ----
    const mid = V(), end = V(), pole = V();
    for (const [name, limb] of Object.entries(this.limbs)) {
      const src = climber.limbs[name], def = src.def;
      const root = worldPos(limb.U);
      const target = src.end.clone();
      let handDir = null;
      const offset = V(); // from the grip point to the wrist
      if (def.hand && src.hold) {
        // Fingers wrap the hold: aim the hand up the rock and pull the wrist just below the grip point.
        const fore = src.end.clone().sub(src.mid).normalize();
        handDir = perp(fore.clone().addScaledVector(UP, 0.8), WALL_N).normalize().addScaledVector(WALL_N, -0.35).normalize();
        offset.addScaledVector(handDir, -0.07).addScaledVector(WALL_N, 0.02);
      } else if (def.hand && top?.planted[name]) {
        offset.set(0, 0.05, 0.06); // heel of the hand pressing down on the slope
      }
      const ease = top ? 1 - Math.exp(-dt * 12) : 1; // hands turn over smoothly while he tops out
      target.add((limb.offset ??= V()).lerp(offset, ease));
      pole.subVectors(src.mid, src.root);
      solveTwoBone(root, target, limb.l1, limb.l2, pole, mid, end);

      const d1 = mid.clone().sub(root).normalize(), d2 = end.clone().sub(mid).normalize();
      let bend = perp(d2, d1);
      if (bend.lengthSq() < 1e-6) bend = this.lastBend[name] || perp(pole.clone().negate(), d1);
      bend.normalize();
      this.lastBend[name] = bend.clone();
      const hinge = new THREE.Vector3().crossVectors(d1, bend).normalize();

      setWorldRotation(limb.U, frameRotation(limb.U_aim, limb.U_flex, d1, bend));
      setWorldRotation(limb.L, frameRotation(limb.L_aim, limb.L_hinge, d2, hinge));

      if (def.hand) {
        // Gripping: palm to the rock. Free: hand hangs on from the forearm, palm toward the body.
        const dir = handDir || (doll ? doll.limbs[name].tip.pos.clone().sub(doll.limbs[name].end.pos).normalize() : d2);
        const palm = handDir
          ? WALL_N.clone().negate()
          : new THREE.Vector3(-def.side, -0.3, 0).applyQuaternion(climber.torsoQuat);
        if (top?.planted[name]) { dir.set(def.side * -0.2, -0.15, -1).normalize(); palm.set(0, -1, 0); }
        const turn = frameRotation(limb.E_aim, limb.E_side, dir, palm);
        limb.turn = limb.turn && top ? limb.turn.slerp(turn, ease) : turn;
        setWorldRotation(limb.E, limb.turn);
        const g = (this.grip[name] += ((src.hold ? HOLD_TYPES[src.hold.type].curl : top?.planted[name] ? 0.05 : 0.25) - this.grip[name]) * (1 - Math.exp(-dt * 10)));
        for (const f of limb.fingers) {
          f.bone.quaternion.copy(f.bind).multiply(new THREE.Quaternion().setFromAxisAngle(f.axis, f.amount * g));
        }
        limb.E.updateMatrixWorld(true);
      } else {
        // Shoe: ball of the foot on the hold, sole roughly down.
        const toeDir = src.target.clone().sub(worldPos(limb.E)).normalize();
        setWorldRotation(limb.E, frameRotation(limb.E_aim, limb.E_side, toeDir, doll ? d2 : UP.clone().negate()));
      }
    }

    // ---- Selection glow ----
    this.glowUniforms.hiRange.value.copy(this.hiRange[climber.selected]);
    this.glowUniforms.hiStrength.value = climbing ? 0.4 + 0.15 * Math.sin(t * 5) : 0;

    if (doll) { // the head lolls
      const up = doll.headUp.clone().applyQuaternion(doll.chestQuat);
      const loll = new THREE.Quaternion().setFromUnitVectors(up, doll.headDir);
      setWorldRotation(this.head, loll.multiply(worldQuat(this.head)));
      this.lookQ.identity();
      return;
    }

    // ---- Head follows the selected limb ----
    const sel = climber.limbs[climber.selected];
    const inv = climber.torsoQuat.clone().invert();
    const local = sel.end.clone().sub(worldPos(this.head)).applyQuaternion(inv);
    const yaw = clamp(Math.atan2(-local.x, -local.z), -0.8, 0.8);
    const pitch = clamp(Math.atan2(local.y, Math.hypot(local.x, local.z)), -0.6, 0.55);
    const lean = Math.asin(clamp(-V().set(0, 1, 0).applyQuaternion(climber.torsoQuat).z, -1, 1)); // looks ahead while topping out
    const look = new THREE.Quaternion().setFromEuler(new THREE.Euler(climbing ? pitch : lean * 0.7, climbing ? yaw : 0, 0, 'YXZ'));
    this.lookQ.slerp(look, 1 - Math.exp(-dt * 6));
    const lookWorld = climber.torsoQuat.clone().multiply(this.lookQ).multiply(inv);
    setWorldRotation(this.head, lookWorld.multiply(worldQuat(this.head)));
  }
}
