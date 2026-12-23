// Calque posé sur la vidéo : montre l'endroit pointé par un retour, et permet d'en désigner un
// (clic = point, glisser = cadre). Coordonnées en fractions de l'image, bandes noires exclues.
export class SpotLayer {
  /** @param {{onStart?: () => void, onSpot?: (s: object) => void}} h */
  constructor(host, h = {}) {
    this.host = host; this.h = h; this.ratio = 16 / 9; this.spot = null;
    this.el = Object.assign(document.createElement("div"), { className: "spots" });
    this.mark = Object.assign(document.createElement("div"), { className: "spot", hidden: true });
    this.el.appendChild(this.mark);
    host.appendChild(this.el);
    new ResizeObserver(() => this.layout()).observe(host);
    this.el.addEventListener("pointerdown", (e) => this.draw(e));
  }

  setRatio(r) { this.ratio = r; this.layout(); }

  /** Le calque recouvre exactement l'image, centrée dans son cadre. */
  layout() {
    const W = this.host.clientWidth, H = this.host.clientHeight;
    const w = Math.min(W, H * this.ratio), h = w / this.ratio;
    Object.assign(this.el.style, { width: `${w}px`, height: `${h}px`, left: `${(W - w) / 2}px`, top: `${(H - h) / 2}px` });
  }

  setDrawing(on) { this.el.classList.toggle("drawing", on); }

  show(s) {
    if (s === this.spot) return;
    this.spot = s; this.paint(s);
  }
  paint(s) {
    this.mark.hidden = !s;
    if (!s) return;
    const pc = (v) => `${v * 100}%`;
    this.mark.classList.toggle("point", !s.w);
    Object.assign(this.mark.style, { left: pc(s.x), top: pc(s.y), width: s.w ? pc(s.w) : "", height: s.w ? pc(s.h) : "" });
  }

  draw(e) {
    if (!this.el.classList.contains("drawing") || e.button) return;
    e.preventDefault();
    this.h.onStart?.();
    const r = this.el.getBoundingClientRect();
    const at = (ev) => ({ x: Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (ev.clientY - r.top) / r.height)) });
    const a = at(e);
    const shape = (ev) => {
      const b = at(ev);
      if (Math.hypot((b.x - a.x) * r.width, (b.y - a.y) * r.height) < 6) return { x: a.x, y: a.y }; // simple clic
      return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.max(0.005, Math.abs(b.x - a.x)), h: Math.max(0.005, Math.abs(b.y - a.y)) };
    };
    this.el.setPointerCapture(e.pointerId);
    this.paint(shape(e));
    const move = (ev) => this.paint(shape(ev));
    const end = (ev) => {
      this.el.removeEventListener("pointermove", move);
      this.el.removeEventListener("pointerup", end); this.el.removeEventListener("pointercancel", end);
      this.spot = undefined; // force le prochain affichage
      if (ev.type === "pointerup") this.h.onSpot?.(shape(ev)); else this.show(null);
    };
    this.el.addEventListener("pointermove", move);
    this.el.addEventListener("pointerup", end); this.el.addEventListener("pointercancel", end);
  }
}
