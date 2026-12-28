import * as THREE from 'three';
import { surfaceZ, HOLD_Z } from './wall.js';

const GRAB_PX = 56;       // a touch this close (CSS px) to a hand or foot, or its forearm or shin, picks it up
const MATCHED_PX = 10;    // hands or feet this close together on screen count as sharing a hold
const TIE_PX = 4;         // limbs this evenly matched are told apart by which side of the hold was touched
const DRAG_PX = 8;        // the finger must move this far before the limb lets go, so a tap only selects it
const CLOSE_ENOUGH = 0.01; // m from the finger's spot at which the limb stops
const EASE_IN = 10;       // it slows down over the last 1/EASE_IN metres rather than overshooting

/**
 * Touch controls: drag a hand or foot to move it and lift the finger to grab; drag anywhere else to look around;
 * pinch to zoom. A dragged limb heads for the finger at its normal speed, so touch has no advantage over the keyboard.
 */
export class TouchControls {
  constructor(element, camera, getClimber, { onSelect, onOrbit, onZoom, onFirstTouch }) {
    Object.assign(this, { element, camera, getClimber, onSelect, onOrbit, onZoom });
    this.preferred = null;      // limb chosen from the panel, for the next drag
    this.drag = null;           // { id, name, x, y (finger), dx, dy (limb relative to finger), moved }
    this.looking = new Map();   // pointer id -> last position, for fingers that aren't on a limb
    const on = (type, fn) => element.addEventListener(type, (ev) => { if (ev.pointerType !== 'mouse') fn(ev); });
    on('pointerdown', (ev) => {
      onFirstTouch?.();
      onFirstTouch = null;
      element.setPointerCapture(ev.pointerId);
      this.#down(ev);
    });
    on('pointermove', (ev) => this.#move(ev));
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) on(type, (ev) => this.#up(ev));
    // iOS Safari zooms the page on a pinch or double tap even where touch-action forbids it.
    for (const type of ['gesturestart', 'dblclick']) document.addEventListener(type, (ev) => ev.preventDefault());
  }

  /** Make the next touch near this limb pick it, whatever else is on the same hold. */
  prefer(name) { this.preferred = name; }

  /** Forget the limb being dragged (he fell, topped out or restarted). */
  cancel() {
    this.preferred = null;
    if (this.drag) this.looking.set(this.drag.id, { x: this.drag.x, y: this.drag.y });
    this.drag = null;
  }

  #onScreen(point) {
    const p = point.clone().project(this.camera), r = this.element.getBoundingClientRect();
    return { x: r.left + (p.x + 1) / 2 * r.width, y: r.top + (1 - p.y) / 2 * r.height };
  }

  /**
   * The limb a touch is meant for, or null: the nearest hand or foot, or with none in range the nearest forearm or shin.
   * Hands or feet matched on one hold are in the same place, so there too the forearm or shin tells them apart, and
   * failing that the side of the hold that was touched.
   */
  #pick(climber, x, y) {
    const found = Object.values(climber.limbs).map((limb) => {
      const at = this.#onScreen(limb.target), joint = this.#onScreen(limb.mid);
      const ex = joint.x - at.x, ey = joint.y - at.y;
      const along = THREE.MathUtils.clamp(((x - at.x) * ex + (y - at.y) * ey) / (ex * ex + ey * ey || 1), 0, 1);
      const toLimb = Math.hypot(at.x + ex * along - x, at.y + ey * along - y), toEnd = Math.hypot(at.x - x, at.y - y);
      return { limb, at, toLimb, toEnd };
    });
    const preferred = found.find((f) => f.limb.name === this.preferred && f.toEnd < GRAB_PX);
    if (preferred) return preferred;
    const nearest = found.reduce((a, b) => (b.toEnd < a.toEnd ? b : a));
    const matched = (f) => Math.hypot(f.at.x - nearest.at.x, f.at.y - nearest.at.y) < MATCHED_PX;
    const [best, next] = found.filter(nearest.toEnd < GRAB_PX ? matched : (f) => f.toLimb < GRAB_PX)
      .sort((a, b) => a.toLimb - b.toLimb);
    if (!next || next.toLimb - best.toLimb > TIE_PX) return best ?? null;
    const a = best.limb.def, b = next.limb.def;
    const wantsBest = a.hand !== b.hand ? a.hand === (y < best.at.y) : a.side === Math.sign(x - best.at.x || a.side);
    return wantsBest ? best : next;
  }

  #down(ev) {
    const { clientX: x, clientY: y, pointerId: id } = ev;
    const climber = this.getClimber();
    if (!this.drag && !this.looking.size && climber.state === 'climbing') {
      const best = this.#pick(climber, x, y);
      if (best) {
        const { limb, at } = best;
        this.drag = { id, name: limb.name, x, y, dx: at.x - x, dy: at.y - y, startX: x, startY: y, moved: false };
        this.onSelect(limb.name);
        return;
      }
    }
    this.looking.set(id, { x, y });
  }

  #move(ev) {
    const { clientX: x, clientY: y, pointerId: id } = ev, { drag, looking } = this;
    if (drag?.id === id) {
      drag.x = x; drag.y = y;
      drag.moved ||= Math.hypot(x - drag.startX, y - drag.startY) > DRAG_PX;
      if (drag.moved) this.preferred = null; // used up
      return;
    }
    const last = looking.get(id);
    if (!last) return;
    if (looking.size === 1) this.onOrbit(x - last.x, y - last.y);
    else {
      const other = [...looking].find(([k]) => k !== id)[1];
      const before = Math.hypot(last.x - other.x, last.y - other.y), after = Math.hypot(x - other.x, y - other.y);
      if (before > 1 && after > 1) this.onZoom(before / after);
    }
    last.x = x; last.y = y;
  }

  #up(ev) {
    if (this.drag?.id === ev.pointerId) this.drag = null;
    this.looking.delete(ev.pointerId);
  }

  /** Movement for this frame, or null when no limb is being dragged. `held` keeps the limb off the rock until the finger lifts. */
  moveVector() {
    const { drag } = this, climber = this.getClimber();
    if (!drag) return null;
    if (climber.state !== 'climbing' || climber.selected !== drag.name) { this.cancel(); return null; }
    if (!drag.moved) return null;
    const { target } = climber.limbs[drag.name];
    const goal = this.#rockUnder(drag.x + drag.dx, drag.y + drag.dy, target.z);
    if (!goal) return { x: 0, y: 0, held: true };
    const x = goal.x - target.x, y = goal.y - target.y, d = Math.hypot(x, y);
    if (d < CLOSE_ENOUGH) return { x: 0, y: 0, held: true };
    const speed = Math.min(1, d * EASE_IN);
    return { x: (x / d) * speed, y: (y / d) * speed, held: true };
  }

  /** The spot on the cliff behind a point on the screen. */
  #rockUnder(px, py, z) {
    const r = this.element.getBoundingClientRect(), from = this.camera.position;
    const ray = new THREE.Vector3(((px - r.left) / r.width) * 2 - 1, 1 - ((py - r.top) / r.height) * 2, 0.5)
      .unproject(this.camera).sub(from);
    if (ray.z > -1e-3) return null; // pointing away from the cliff
    const at = new THREE.Vector3();
    for (let i = 0; i < 4; i++) { // the face bulges, so home in on its depth there
      at.copy(from).addScaledVector(ray, (z - from.z) / ray.z);
      z = surfaceZ(at.x, at.y) + HOLD_Z;
    }
    return at;
  }
}
