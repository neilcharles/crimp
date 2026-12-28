# crimp

**[Play it in your browser](https://neilcharles.github.io/crimp/)**, on a computer, phone or tablet.

A 3D browser climbing game built with three.js (bundled in `vendor/`, so there's no build step and it runs offline).

## Run

ES modules and the texture files need to be served over HTTP:

```sh
python3 tools/serve.py
# open http://localhost:8000
```

Plain `python3 -m http.server` also works, but the browser may keep running old scripts after an edit.

## Controls

| Key | Action |
| --- | --- |
| `Q` / `E` | Select left / right hand |
| `Z` / `X` | Select left / right foot |
| `W A S D` | Move the selected limb across the rock |
| (release keys) | Grab the hold under the limb (a ring marks it) |
| Mouse drag | Orbit the camera |
| Mouse wheel | Zoom |
| `G` | Toggle graphics quality (High: ambient occlusion and bloom; Low: no post-processing, smaller shadows) |
| `R` | Restart |
| Climb buttons | Go back to any climb you've unlocked |
| Difficulty slider | Easy (50% stronger), Medium (25% stronger) or Hard; stronger means every hold costs less stamina |

There are four climbs: 4 m, 20 m, 40 m and 60 m. Get both hands on the last row of holds (or his chest up to it) and he finishes by himself, mantling
over the lip and walking onto the plateau; that moves you on to the next climb after a few seconds (or press `R`);
a fall restarts the same climb. The browser remembers how far you've got.

On a phone or tablet:

| Touch | Action |
| --- | --- |
| Drag a hand or foot | Move that limb; it follows your finger at its normal speed. Dragging the forearm or shin works too, which is how to choose between two limbs on one hold |
| Tap a limb's badge in the panel | Choose that limb for your next drag |
| Lift your finger | Grab the hold under the limb |
| Drag anywhere else | Orbit the camera |
| Pinch | Zoom |
| Buttons in the panel | Climb, difficulty, graphics (starts on Low), restart |

To play on one, run `python3 tools/serve.py --lan` and open `http://<this computer's address>:8000` on the same network.

When a hand reaches, he pushes up with his legs and leans to follow it, as far as the other holds allow.
If a straight low leg is holding him back, keep reaching: that foot comes off and he stands up on the higher one.
Reaching up needs a foot on: with both feet off he just hangs, so get a foot back on before reaching higher.
Moving a limb lets go of its hold. If no hand is gripping, or stamina runs out, you fall all the way to the ground and crumple there.
Stamina depends on the pose: it comes back in a good stance (all limbs on, hands high, legs fairly straight) and drains
with fewer holds, low hands, bent arms, deep squats, wide feet, or leaning out past your feet.
Harder holds cost more: jugs are easiest, then pinches, then crimps. Slopers are fair hanging straight below them and very
poor from the side or above. Limb badges show the hold type, coloured from green (easy) to red (burning).
A foot can't step much higher than its hip, and only goes where the hip and knee can bend. For high steps he shifts and turns
side-on to make room; a planted foot that ends up in an impossible position slips off.

## Structure

Gameplay and visuals are kept separate, so the gameplay classes run headless (e.g. in Node for tests).

- `src/main.js`: renderer, post-processing chain, quality toggle, camera, HUD, game loop
- `src/wall.js`: cliff shape (`surfaceZ`), seeded hold placement, `findHold`; `buildMeshes()` creates the visuals (holds merged into 5 m bands)
- `src/levels.js`: the climbs: height and route seed of each
- `src/climber.js`: climber state machine, pose planner (torso shift and twist that keep the legs within their joint limits, `solveLeg`), reach constraints, two-bone IK
- `src/ragdoll.js`: takes over the pose when he falls: point masses joined by links, joint limits, collisions with the cliff and ground
- `src/topout.js`: the automatic finish: mantle over the lip, then a walk onto the plateau (`plateauY` in `wall.js`)
- `src/stamina.js`: stamina rate from the pose: each limb's weight x awkwardness x hold difficulty, divided by his strength (`DIFFICULTY`)
- `src/holds.js`: hold types (jug, pinch, crimp, sloper): shape (a swelling of the cliff surface, sharing its texture), difficulty, how common they are, finger curl
- `src/characterRig.js`: loads the rigged glTF climber and poses its skeleton from `Climber` each frame (IK re-solved on the model's bones, finger curl, head look), and adds the chalk bag and selection-glow shader
- `src/environment.js`: HDRI sky and sun, terrain (`groundY`), boulders, trees
- `src/mountains.js`: the mountain ring: branching-ridge height function, polar mesh (dense only where the camera can look), baked sun shadows, per-pixel rock/grass/forest/snow
- `src/haze.js`: replaces three.js's fog with height-dependent, bluish haze
- `src/scenery.js`: rocks, trees, grass and painted shadows on top of the cliff
- `src/plants.js`: the spruce and grass models and their cut-out textures
- `src/random.js`: seeded random numbers
- `src/cloth.js`: cloth simulation for anything worn over the bones
- `src/outfit.js`: his shirt, trousers and belt (the trousers are only simulated on High)
- `src/chalkBag.js`: the soft, swinging chalk bag
- `src/materials.js`: shared PBR materials (with anti-tiling and distance fade) and the rock-chunk generator
- `src/input.js`: keyboard state
- `src/touch.js`: touch controls: dragging limbs, orbit, pinch zoom
- `vendor/three/`: the parts of three.js r170 the game uses (MIT). A new `three/addons/...` import needs its file copied here too
- `tools/`: `build_climber.py` makes the raw character in Blender with MPFB2; `fit_clothes.py` turns `climber_raw.glb` into the game's `climber.glb` (fits the clothes, removes hidden skin)
- `assets/`: CC0 textures, HDRI and the rigged character (see `assets/CREDITS.md`)

Tunable gameplay values are at the top of `src/climber.js`. Limb lengths and shoulder/hip positions in
`LIMB_DEFS` are measured from the character model's bind pose, scaled by `MODEL_SCALE`. Add `?debug` to the URL to expose
`window.game` (`climber`, `wall`, `camera`, `scene`) in the console.
