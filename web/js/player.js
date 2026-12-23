// Adaptateur de lecture. Réutilise le composant officiel <hyperframes-player> en mode
// vidéo (type="video/mp4") ; si le composant n'est pas disponible ou ne devient pas prêt,
// on bascule sur un <video> natif avec la même interface.
export class Player extends EventTarget {
  constructor(host) {
    super();
    this.host = host;
    this.el = null;
    this.kind = null; // "hyperframes" | "native"
    this._rate = 1;
    // Son par le Mac : le volet navigateur de l'app Claude coupe le son des pages. Dans ce volet (ou si
    // localStorage « loktake.son » = « mac »), la vidéo est muette et le son est joué par le serveur local
    // (ffplay), calé sur lecture / pause / saut / vitesse. « page » force le son de la page.
    const pref = (() => { try { return localStorage.getItem("loktake.son"); } catch { return null; } })();
    this.sonMac = pref === "mac" || (pref !== "page" && /\bClaude\//.test(navigator.userAgent));
    this._sonUrl = null; this._sonTimer = null;
    if (this.sonMac) window.addEventListener("pagehide", () => this._sonStop(true));
  }

  async load(url, { width, height } = {}) {
    this.destroy();
    this._loaded = false;
    let ok = false;
    if (customElements.get("hyperframes-player") || (await waitDefined("hyperframes-player", 3000))) {
      ok = await this._mount(() => {
        const el = document.createElement("hyperframes-player");
        el.setAttribute("type", "video/mp4");
        el.setAttribute("disable-click-to-play", "");
        el.setAttribute("assets-loading-ui", "none");
        if (width) el.setAttribute("width", width);
        if (height) el.setAttribute("height", height);
        el.setAttribute("src", url);
        return el;
      }, "hyperframes");
    }
    if (!ok) {
      ok = await this._mount(() => {
        const v = document.createElement("video");
        v.preload = "auto"; v.playsInline = true; v.src = url;
        return v;
      }, "native");
    }
    if (!ok) throw new Error("La vidéo ne peut pas être lue par le navigateur.");
    if (this.sonMac) { this._sonUrl = url.replace(/\/media(\?.*)?$/, "/son"); this.el.muted = true; }
    this._loaded = true;
    this.playbackRate = this._rate;
    return this;
  }

  _mount(make, kind) {
    return new Promise((resolve) => {
      const el = make();
      this.el = el; this.kind = kind;
      this.host.appendChild(el);
      const readyEvt = kind === "native" ? "loadeddata" : "ready";
      const done = (good) => {
        clearTimeout(timer);
        el.removeEventListener(readyEvt, onReady); el.removeEventListener("error", onErr);
        if (!good) { el.remove(); this.el = null; }
        resolve(good);
      };
      const onReady = () => done(true);
      const onErr = () => done(false);
      el.addEventListener(readyEvt, onReady);
      el.addEventListener("error", onErr);
      const timer = setTimeout(() => done(kind === "native" ? el.readyState >= 2 : el.ready), 10000);
      for (const e of ["play", "pause", "ended"]) el.addEventListener(e, () => this.dispatchEvent(new Event(e)));
      if (this.sonMac) { el.addEventListener("play", () => this._sonSync()); el.addEventListener("pause", () => this._sonStop()); el.addEventListener("ended", () => this._sonStop()); }
    });
  }

  destroy() { this._sonStop(); this._sonUrl = null; this._loaded = false; if (this.el) { try { this.el.pause(); } catch {} this.el.remove(); this.el = null; } }

  get ready() { return Boolean(this.el) && this._loaded; }
  get paused() { return this.el ? this.el.paused : true; }
  get currentTime() { return this.el ? this.el.currentTime : 0; }
  /** Horloge de la vidéo elle-même : en lecture, le composant annonce un temps en retard de quelques images. */
  get mediaTime() { return (this.el?.shadowRoot?.querySelector("video") ?? this.el)?.currentTime ?? 0; }
  get duration() { return this.el ? this.el.duration : 0; }
  play() { const p = this.el?.play(); if (p?.catch) p.catch(() => {}); }
  pause() { this.el?.pause(); }
  /** @param {{keepPlaying?: boolean}} o  le composant HyperFrames se met en pause sur seek() : on peut relancer. */
  seek(t, { keepPlaying = false } = {}) {
    if (!this.el) return;
    const playing = !this.el.paused;
    if (this.kind === "hyperframes") this.el.seek(t); else this.el.currentTime = t;
    if (keepPlaying && playing && this.el.paused) this.play();
    if (!this.el.paused) this._sonSync();
  }
  get playbackRate() { return this._rate; }
  set playbackRate(r) { this._rate = r; if (this.el) this.el.playbackRate = r; if (this.el && !this.el.paused) this._sonSync(); }

  // ---- son par le Mac (voir le constructeur)
  _sonSync() {
    if (!this.sonMac || !this._sonUrl) return;
    clearTimeout(this._sonTimer); // regroupe les rafales (play + seek)
    this._sonTimer = setTimeout(() => {
      if (!this.el || this.el.paused) return;
      fetch(this._sonUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "play", t: this.el.currentTime, rate: this._rate }) }).catch(() => {});
    }, 60);
  }
  _sonStop(beacon = false) {
    if (!this.sonMac || !this._sonUrl) return;
    clearTimeout(this._sonTimer);
    const body = JSON.stringify({ action: "stop" });
    if (beacon && navigator.sendBeacon) navigator.sendBeacon(this._sonUrl, new Blob([body], { type: "application/json" }));
    else fetch(this._sonUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body }).catch(() => {});
  }
}

function waitDefined(name, ms) {
  return Promise.race([customElements.whenDefined(name).then(() => true), new Promise((r) => setTimeout(() => r(false), ms))]);
}
