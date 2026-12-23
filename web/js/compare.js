// Comparaison de deux versions : une vidéo de référence, muette, suit la tête de lecture du lecteur
// principal. L'instant équivalent est donné par un aligneur (shared/timemap.js), jamais supposé égal.

// Écarts en secondes : au-delà de HARD on saute, au-delà de LOOSE on rattrape par la vitesse jusqu'à TIGHT.
// La vitesse ne change qu'à l'entrée et à la sortie du rattrapage : la modifier sans cesse fait saccader la vidéo.
const HARD = 0.25, LOOSE = 0.05, TIGHT = 0.02, CATCH_UP = 0.2;

export class Reference {
  /** @param {{onError: () => void}} h */
  constructor(host, h) { this.host = host; this.h = h; this.v = null; }

  get active() { return Boolean(this.v); }

  open(url, fps) {
    this.close();
    const v = Object.assign(document.createElement("video"), { muted: true, playsInline: true, preload: "auto", src: url });
    v.tabIndex = -1;
    v.addEventListener("error", () => { if (this.v === v) this.h.onError(); });
    this.v = v; this.fps = fps || 30; this.target = null; this.jumpAt = 0; this.lead = 0.08; this.catching = 0; this.drift = null;
    this.host.appendChild(v);
  }

  close() {
    const v = this.v; this.v = null;
    if (!v) return;
    v.pause(); v.remove(); v.removeAttribute("src"); v.load(); // libère le décodeur
  }

  /** Appelé à chaque image : t = instant voulu dans la référence ; playing = la référence doit avancer. */
  sync(t, playing, rate) {
    const v = this.v;
    if (!v || v.readyState < 1) return;
    const last = Math.max(0, (Math.round(v.duration * this.fps) - 1) / this.fps);
    if (!playing || t >= last) {
      if (!v.paused) v.pause();
      const target = Math.min(last, Math.max(0, Math.round(t * this.fps) / this.fps)) + 0.5 / this.fps; // milieu de l'image
      if (this.target === null || Math.abs(target - this.target) > 1e-4) { this.target = target; v.currentTime = target; }
      return;
    }
    this.target = null;
    if (v.paused) { this.jump(t, rate); v.play().catch(() => {}); return; }
    if (v.seeking) return;
    const raw = v.currentTime - t;
    if (Math.abs(raw) > HARD) {
      if (performance.now() - this.jumpAt > 500) this.jump(t, rate);
      return;
    }
    // Les deux horloges avancent par à-coups d'une image : on juge l'écart moyen, pas l'écart instantané.
    const drift = this.drift = this.drift === null ? raw : this.drift + 0.15 * (raw - this.drift);
    if (Math.abs(drift) > LOOSE) this.catching = -Math.sign(drift);
    else if (Math.abs(drift) < TIGHT || Math.sign(drift) === this.catching) this.catching = 0;
    const want = rate * (1 + this.catching * CATCH_UP);
    if (v.playbackRate !== want) v.playbackRate = want;
  }

  /** Saut pendant la lecture : on vise un peu plus loin, du temps que met la vidéo à repartir. */
  jump(t, rate) {
    const v = this.v, from = performance.now();
    this.jumpAt = from; this.catching = 0; this.drift = null; v.playbackRate = rate;
    v.addEventListener("seeked", () => { this.lead += 0.5 * (Math.min(0.3, (performance.now() - from) / 1000) - this.lead); }, { once: true });
    v.currentTime = t + this.lead * rate;
  }
}
