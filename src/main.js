import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { Wall, plateauY, surfaceZ } from './wall.js';
import { Climber } from './climber.js';
import { CharacterRig } from './characterRig.js';
import { Environment, groundY, SUN_DIR } from './environment.js';
import { LEVELS } from './levels.js';
import { Input } from './input.js';
import { TouchControls } from './touch.js';
import { DIFFICULTY } from './stamina.js';

// ---- Renderer -------------------------------------------------------------------
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setSize(innerWidth, innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 0.9;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, innerWidth / innerHeight, 0.05, 3000);

// ---- Game objects -----------------------------------------------------------------
const env = new Environment(renderer, scene);
// Climbs: topping out unlocks the next. Progress is remembered between visits.
const NEXT_CLIMB_DELAY = 3; // seconds to enjoy the top before moving on
const savedLevel = Math.floor(Number(localStorage.getItem('level'))) || 0;
let unlocked = Math.min(Math.max(savedLevel, 0), LEVELS.length - 1);
let level = unlocked, summitTime = 0;
let wall = new Wall(LEVELS[level]);
wall.buildMeshes(scene, SUN_DIR);
const climber = new Climber(wall, groundY);
const rig = new CharacterRig(scene);
const bests = LEVELS.map(() => 0);
// `?debug` exposes the game objects on window for testing from the console.
if (new URLSearchParams(location.search).has('debug')) window.game = { climber, get wall() { return wall; }, camera, scene, rig, get touch() { return touch; } };

// ---- Post-processing (high quality only) ------------------------------------------
const composer = new EffectComposer(renderer, new THREE.WebGLRenderTarget(innerWidth, innerHeight, {
  type: THREE.HalfFloatType, samples: 4,
}));
composer.addPass(new RenderPass(scene, camera));
const gtao = new GTAOPass(scene, camera, innerWidth, innerHeight);
gtao.updateGtaoMaterial({ radius: 0.35, distanceExponent: 1.5, thickness: 1.5, scale: 1.2 });
gtao.blendIntensity = 0.85;
// Foliage is flat cards with see-through gaps, which this pass can't see through, so it skips them.
const { overrideVisibility } = gtao;
gtao.overrideVisibility = function () {
  overrideVisibility.call(this);
  scene.traverse((o) => { if (o.userData.cutOut) o.visible = false; });
};
composer.addPass(gtao);
composer.addPass(new UnrealBloomPass(new THREE.Vector2(innerWidth, innerHeight), 0.12, 0.5, 0.95));
composer.addPass(new OutputPass());

// Phones and tablets start on Low, drawn a bit sharper than on a desktop because their pixels are so small.
const touchDevice = matchMedia('(pointer: coarse)').matches;
let highQuality = !touchDevice;
function applyQuality() {
  const ratio = Math.min(devicePixelRatio, highQuality ? 2 : touchDevice ? 1.5 : 1);
  renderer.setPixelRatio(ratio);
  composer.setPixelRatio(ratio);
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
  env.setQuality(highQuality);
  rig.setDetail(highQuality);
  document.getElementById('quality').textContent = highQuality ? 'High' : 'Low';
}
applyQuality();

// ---- Input ------------------------------------------------------------------------
const input = new Input({
  onSelect: (name) => climber.select(name),
  onRestart: restart,
  onQuality: toggleQuality,
});
function restart() { if (climber.topOut) nextLevel(); else { climber.reset(); touch.cancel(); } }
function toggleQuality() { highQuality = !highQuality; applyQuality(); }
document.getElementById('restart').addEventListener('click', (ev) => { ev.currentTarget.blur(); restart(); });
document.getElementById('graphics').addEventListener('click', (ev) => { ev.currentTarget.blur(); toggleQuality(); });
document.getElementById('message').addEventListener('click', restart);

// ---- Levels -----------------------------------------------------------------------
const levelButtons = LEVELS.map(({ height }, i) => {
  const button = document.createElement('button');
  button.textContent = `${height} m`;
  button.addEventListener('click', () => { button.blur(); startLevel(i); });
  document.getElementById('levels').append(button);
  return button;
});
function showLevels() {
  levelButtons.forEach((button, i) => {
    button.disabled = i > unlocked;
    button.classList.toggle('current', i === level);
  });
}
showLevels();

function startLevel(i) {
  if (i !== level) {
    level = i;
    wall.removeMeshes();
    wall = new Wall(LEVELS[level]);
    wall.buildMeshes(scene, SUN_DIR);
  }
  climber.reset(wall);
  touch.cancel();
  camTarget.copy(climber.body);
  showLevels();
}
/** After the last climb this just restarts it. */
function nextLevel() { startLevel(Math.min(level + 1, LEVELS.length - 1)); }

function updateLevel(dt) {
  if (!climber.topOut) { summitTime = 0; return; }
  if (level === unlocked && level < LEVELS.length - 1) {
    unlocked++;
    localStorage.setItem('level', unlocked);
    showLevels();
  }
  if (climber.state === 'summit') summitTime += dt;
  if (summitTime > NEXT_CLIMB_DELAY && level < LEVELS.length - 1) nextLevel();
}

// Difficulty: takes effect straight away and is remembered between visits.
const slider = document.getElementById('difficulty');
const levels = Object.keys(DIFFICULTY);
function applyDifficulty() {
  const level = levels[slider.value];
  climber.strength = DIFFICULTY[level];
  document.getElementById('difficulty-name').textContent = level;
  slider.setAttribute('aria-valuetext', level);
  localStorage.setItem('difficulty', level);
}
const saved = levels.indexOf(localStorage.getItem('difficulty'));
slider.value = saved < 0 ? levels.indexOf('Hard') : saved;
slider.addEventListener('input', applyDifficulty);
applyDifficulty();

// Camera: orbit around the climber by dragging, zoom with the wheel.
let camDist = 3.2, yaw = 0.25, pitch = 0.15, dragging = false;
renderer.domElement.addEventListener('pointerdown', (ev) => {
  if (ev.pointerType !== 'mouse') return; // see TouchControls
  dragging = true;
  renderer.domElement.setPointerCapture(ev.pointerId);
});
renderer.domElement.addEventListener('pointerup', () => (dragging = false));
renderer.domElement.addEventListener('pointermove', (ev) => {
  if (dragging) orbit(ev.movementX, ev.movementY);
});
addEventListener('wheel', (ev) => zoomTo(camDist + ev.deltaY * 0.003), { passive: true });
function orbit(dx, dy) {
  yaw = THREE.MathUtils.clamp(yaw - dx * 0.005, -1.25, 1.25);
  pitch = THREE.MathUtils.clamp(pitch + dy * 0.005, -0.45, 1.25);
}
function zoomTo(dist) { camDist = THREE.MathUtils.clamp(dist, 1.5, 12); }

// Touch: drag a hand or foot, drag elsewhere to look, pinch to zoom.
let touching = false; // has a finger been used? Changes the hints, and shows them for touch
function useTouchHints() {
  touching = true;
  document.body.classList.add('touch');
  rig.ringScale = 2;
}
if (touchDevice) useTouchHints();
const touch = new TouchControls(renderer.domElement, camera, () => climber, {
  onSelect: (name) => climber.select(name),
  onOrbit: orbit,
  onZoom: (factor) => zoomTo(camDist * factor),
  onFirstTouch: useTouchHints,
});

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  composer.setSize(innerWidth, innerHeight);
});

for (const badge of document.querySelectorAll('.limb')) {
  badge.addEventListener('pointerdown', () => { climber.select(badge.dataset.limb); touch.prefer(badge.dataset.limb); });
}

// ---- HUD --------------------------------------------------------------------------
const hud = {
  height: document.getElementById('height'),
  best: document.getElementById('best'),
  stamina: document.getElementById('stamina'),
  message: document.getElementById('message'),
  limbs: [...document.querySelectorAll('.limb')],
};

/** Only touches the page when the text changes: replacing it every frame can make a browser lose a tap on it. */
function setText(el, text) { if (el.textContent !== text) el.textContent = text; }

function updateHud() {
  const best = (bests[level] = Math.max(bests[level], climber.height));
  const next = LEVELS[level + 1];
  setText(hud.height, `${climber.height.toFixed(1)} m`);
  setText(hud.best, `${best.toFixed(1)} m`);
  const s = climber.stamina;
  hud.stamina.style.width = `${s}%`;
  hud.stamina.style.background = s > 50 ? '#6fd36f' : s > 20 ? '#e6c84a' : '#e05a4a';
  for (const el of hud.limbs) {
    const limb = climber.limbs[el.dataset.limb];
    // Badge: hold type, coloured by how hard the limb is working (green easy, red burning).
    const cost = climber.effort[limb.name];
    el.style.background = limb.hold && cost !== undefined ? `hsla(${120 * (1 - Math.min(1, cost / 6))}, 65%, 45%, 0.55)` : '';
    const candidate = climber.selected === limb.name ? climber.grabCandidate : null;
    setText(el.querySelector('.hold'), limb.hold ? limb.hold.type : candidate ? `→ ${candidate.type}` : '');
    el.classList.toggle('selected', climber.selected === limb.name);
  }
  const again = touching ? 'tap to retry' : 'press R';
  setText(hud.message,
    climber.state === 'fallen' ? `You fell from ${climber.fallFrom.toFixed(1)} m — ${again}` :
    climber.state === 'summit' ? (next ? `Topped out! Next: ${next.height} m` : `Summit! ${touching ? 'Tap' : 'Press R'} to climb it again`) : '');
}

// Loading screen: hide once every texture and the HDRI have arrived.
const loading = document.getElementById('loading');
THREE.DefaultLoadingManager.onProgress = (_url, done, total) => {
  loading.querySelector('span').textContent = `${Math.round((done / total) * 100)}%`;
};
THREE.DefaultLoadingManager.onLoad = () => loading.classList.add('hidden');

// ---- Loop -------------------------------------------------------------------------
const camTarget = new THREE.Vector3().copy(climber.body);
const clock = new THREE.Clock();

function frame() {
  const dt = Math.min(clock.getDelta(), 1 / 20);
  climber.update(dt, climber.state === 'climbing' ? touch.moveVector() ?? input.moveVector() : { x: 0, y: 0 });
  rig.update(climber, dt);
  updateLevel(dt);

  camTarget.lerp(climber.body, 1 - Math.exp(-dt * 4));
  if (climber.ragdoll) { // a fall is far too fast for that gentle follow, so never trail by more than this
    const lag = camTarget.clone().sub(climber.body).clampLength(0, 0.7);
    camTarget.copy(climber.body).add(lag);
  }
  const dist = camDist * Math.max(1, 0.7 / camera.aspect); // step back on a tall, narrow screen so his arms fit
  camera.position.set(
    camTarget.x + Math.sin(yaw) * Math.cos(pitch) * dist,
    camTarget.y + 0.2 + Math.sin(pitch) * dist,
    camTarget.z + Math.cos(yaw) * Math.cos(pitch) * dist
  );
  // Never let the camera sink into the ground or the rock.
  camera.position.y = Math.max(camera.position.y, groundY(camera.position.x, camera.position.z) + 0.3);
  const { x, y, z } = camera.position;
  const minZ = surfaceZ(x, Math.min(y, wall.height)) + 0.4;
  if (z < minZ) {
    // Over the plateau it can stay as long as it's above it; otherwise back out of the face.
    const up = plateauY(wall.height, x, Math.max(0, minZ - 0.4 - z)) + 0.4 - y;
    if (climber.topOut && up < minZ - z) camera.position.y += Math.max(0, up);
    else camera.position.z = minZ;
  }
  camera.lookAt(camTarget.x, camTarget.y + 0.15, camTarget.z);

  env.update(climber.body);
  updateHud();
  if (highQuality) composer.render(dt); else renderer.render(scene, camera);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
