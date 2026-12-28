const SELECT_KEYS = { q: 'leftHand', e: 'rightHand', z: 'leftFoot', x: 'rightFoot' };

export class Input {
  constructor({ onSelect, onRestart, onQuality }) {
    this.down = new Set();
    addEventListener('keydown', (ev) => {
      const k = ev.key.toLowerCase();
      if (ev.repeat) return;
      this.down.add(k);
      if (SELECT_KEYS[k]) onSelect(SELECT_KEYS[k]);
      if (k === 'r') onRestart();
      if (k === 'g') onQuality();
    });
    addEventListener('keyup', (ev) => this.down.delete(ev.key.toLowerCase()));
    addEventListener('blur', () => this.down.clear());
  }

  /** WASD as a vector in the wall plane: x right, y up. */
  moveVector() {
    const x = (this.down.has('d') ? 1 : 0) - (this.down.has('a') ? 1 : 0);
    const y = (this.down.has('w') ? 1 : 0) - (this.down.has('s') ? 1 : 0);
    const len = Math.hypot(x, y) || 1;
    return { x: x / len, y: y / len };
  }
}
