// Correspondance des temps entre versions. Logique pure, partagée serveur/navigateur.
//
// Un montage (coupe MP4) est décrit par une EDL exprimée dans le temps du rendu
// de base : `removed` = plages [start, end) supprimées, `splits` = points de scission
// (qui ne suppriment rien). Tous les temps sont alignés sur les frontières d'images.

const EPS = 1e-6;

/** Première image d'un passage : l'image n montre l'état du film à n / fps, donc la première à partir de t. */
export function firstFrame(t, fps) {
  return Math.ceil(t * fps - 1e-3) / fps;
}

export function snap(t, fps) {
  return Math.round(t * fps) / fps;
}

/** Nettoie une EDL : aligne sur les images, borne, fusionne les chevauchements, trie. */
export function normalizeEdl(edl, duration, fps) {
  const removed = (edl?.removed ?? [])
    .map((r) => ({
      start: Math.max(0, Math.min(duration, snap(Math.min(r.start, r.end), fps))),
      end: Math.max(0, Math.min(duration, snap(Math.max(r.start, r.end), fps))),
    }))
    .filter((r) => r.end - r.start > EPS)
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of removed) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end + EPS) last.end = Math.max(last.end, r.end);
    else merged.push({ ...r });
  }
  const splits = [...new Set((edl?.splits ?? []).map((t) => snap(t, fps)))]
    .filter((t) => t > EPS && t < duration - EPS)
    .sort((a, b) => a - b);
  return { removed: merged, splits };
}

/** Plages conservées [start, end) dans le temps de base. */
export function keptSegments(removed, duration) {
  const out = [];
  let cur = 0;
  for (const r of removed) {
    if (r.start > cur + EPS) out.push({ start: cur, end: r.start });
    cur = Math.max(cur, r.end);
  }
  if (duration > cur + EPS) out.push({ start: cur, end: duration });
  return out;
}

export function removedTotal(removed) {
  return removed.reduce((s, r) => s + (r.end - r.start), 0);
}

/** Plage supprimée contenant t (début inclus, fin exclue), sinon null. */
export function removedAt(t, removed) {
  return removed.find((r) => t >= r.start - EPS && t < r.end - EPS) ?? null;
}

/** Temps de base -> temps du montage. Un instant supprimé est ramené au raccord. */
export function baseToCut(t, removed) {
  let shift = 0;
  for (const r of removed) {
    if (t >= r.end - EPS) shift += r.end - r.start;
    else if (t > r.start + EPS) return { t: r.start - shift, removed: true };
    else break;
  }
  return { t: t - shift, removed: false };
}

/** Temps du montage -> temps de base. */
export function cutToBase(t, removed) {
  let base = t;
  for (const r of removed) {
    if (base >= r.start - EPS) base += r.end - r.start;
    else break;
  }
  return base;
}

/**
 * Reporte une annotation du rendu de base vers le montage.
 * Retourne la nouvelle position + niveau de confiance :
 *  - "exacte" : le passage annoté est intact, seul son instant a été décalé ;
 *  - "incertaine" : tout ou partie du passage a été supprimé -> à repositionner.
 */
export function mapAnnotationThroughCut(a, removed) {
  if (a.kind !== "range") {
    const m = baseToCut(a.time, removed);
    return m.removed
      ? { kind: "instant", time: m.t, confidence: "incertaine",
          reason: "L'instant annoté a été supprimé par la coupe ; placé au raccord." }
      : { kind: "instant", time: m.t, confidence: "exacte",
          reason: shiftReason(a.time, m.t) };
  }
  const s = baseToCut(a.start, removed);
  const e = baseToCut(a.end, removed);
  const touched = removed.some((r) => r.start < a.end - EPS && r.end > a.start + EPS);
  if (e.t - s.t <= EPS) {
    return { kind: "instant", time: s.t, confidence: "incertaine",
      reason: "La plage annotée a été entièrement supprimée ; placée au raccord." };
  }
  if (touched) {
    return { kind: "range", start: s.t, end: e.t, confidence: "incertaine",
      reason: "Une partie de la plage annotée a été supprimée ; vérifier ses bornes." };
  }
  return { kind: "range", start: s.t, end: e.t, confidence: "exacte",
    reason: shiftReason(a.start, s.t) };
}

function shiftReason(from, to) {
  const d = to - from;
  return Math.abs(d) < EPS ? "Passage intact, même position." :
    `Passage intact, décalé de ${d.toFixed(2)} s par la coupe.`;
}

/** Projette les clips du rendu de base sur le montage (pour afficher les scènes). */
export function mapClipsThroughCut(clips, removed) {
  const out = [];
  for (const c of clips) {
    const s = baseToCut(c.start, removed).t;
    const e = baseToCut(c.end, removed).t;
    if (e - s <= EPS) continue;
    const cutInside = removed.some((r) => r.start < c.end - EPS && r.end > c.start + EPS);
    out.push({ ...c, start: s, end: e, cutInside });
  }
  return out;
}

/**
 * Reporte une annotation vers un NOUVEAU RENDU HyperFrames (le code a changé).
 * La correspondance n'est jamais garantie : au mieux "probable".
 */
export function mapAnnotationAcrossRender(a, from, to) {
  const oldClips = from.clips ?? [];
  const newClips = to.clips ?? [];
  const sameTimeline = timelinesEquivalent(oldClips, newClips) &&
    Math.abs((from.duration ?? 0) - (to.duration ?? 0)) < 0.02;
  const clampT = (t) => Math.max(0, Math.min(to.duration ?? t, t));

  // 1) Ancrage sur une scène/élément ciblé présent dans les deux rendus.
  const target = (a.targets ?? []).map((tg) => ({
    old: oldClips.find((c) => c.id === tg.id),
    neu: newClips.find((c) => c.id === tg.id),
  })).find((p) => p.old && p.neu);

  if (target) {
    const { old, neu } = target;
    const sameLen = Math.abs((old.end - old.start) - (neu.end - neu.start)) < 0.02;
    const shift = neu.start - old.start;
    const conf = sameLen && (from.timelineReliable && to.timelineReliable) ? "probable" : "incertaine";
    const reason = sameLen
      ? (Math.abs(shift) < 0.005 ? `Scène « ${neu.id} » au même endroit.` : `Suit la scène « ${neu.id} » (décalée de ${shift.toFixed(2)} s).`)
      : `La scène « ${neu.id} » a changé de durée ; position approximative.`;
    return withPos(a, (t) => clampT(t + shift), conf, reason);
  }
  if (sameTimeline) {
    return withPos(a, clampT, from.timelineReliable && to.timelineReliable ? "probable" : "incertaine",
      "Structure du film inchangée ; même instant.");
  }
  return withPos(a, clampT, "incertaine",
    "La structure du film a changé et aucune scène commune n'est ciblée ; même instant par défaut.");
}

function withPos(a, f, confidence, reason) {
  if (a.kind === "range") {
    const start = f(a.start), end = f(a.end);
    if (end - start <= EPS) return { kind: "instant", time: start, confidence: "incertaine", reason: reason + " Plage hors du nouveau film." };
    return { kind: "range", start, end, confidence, reason };
  }
  return { kind: "instant", time: f(a.time), confidence, reason };
}

function timelinesEquivalent(a, b) {
  if (!a.length || a.length !== b.length) return false;
  const key = (c) => `${c.id}|${c.start.toFixed(3)}|${c.end.toFixed(3)}`;
  const sa = new Set(a.map(key));
  return b.every((c) => sa.has(key(c)));
}

/** Clips (scènes/éléments) recouvrant un instant ou une plage. */
export function clipsAt(clips, a) {
  const s = a.kind === "range" ? a.start : a.time;
  const e = a.kind === "range" ? a.end : a.time;
  return (clips ?? []).filter((c) =>
    a.kind === "range" ? c.start < e - EPS && c.end > s + EPS : c.start <= s + EPS && c.end > s + EPS);
}

/**
 * Aligneur de deux versions, pour les lire côte à côte : (t dans `from`) -> instant équivalent dans `to`.
 * Chaque scène présente dans les deux versions est calée sur son début ; on ne corrige rien à l'intérieur,
 * pour que les changements de rythme restent visibles. Retourne { t, state, confidence } ; state vaut :
 *  - "cale"    : la scène a la même durée dans les deux versions (elle peut être décalée) ;
 *  - "modifie" : sa durée a changé ;
 *  - "absent"  : `to` n'a plus rien à montrer ici (scène ajoutée, allongée ou coupée) ; t = image d'attente ;
 *  - "defaut"  : aucune scène commune, même instant.
 * Entre un montage et son rendu d'origine, la correspondance est exacte (liste des coupes).
 */
export function buildAligner(from, to) {
  if (to.kind === "cut" && to.derivedFrom === from.id) {
    const removed = to.edl?.removed ?? [];
    return (t) => ({ t: baseToCut(t, removed).t, state: removedAt(t, removed) ? "absent" : "cale", confidence: "exacte" });
  }
  if (from.kind === "cut" && from.derivedFrom === to.id) {
    const removed = from.edl?.removed ?? [];
    return (t) => ({ t: cutToBase(t, removed), state: "cale", confidence: "exacte" });
  }
  const frame = 1 / (to.media?.fps ?? 30);
  const ends = { from: from.media?.duration ?? Infinity, to: to.media?.duration ?? Infinity };
  const marks = commonScenes(from, to);
  if (!marks.length) return (t) => ({ t: Math.min(ends.to, t), state: "defaut", confidence: "incertaine" });
  if (marks[0].from > EPS) marks.unshift({ from: 0, to: 0 });
  const confidence = from.timeline?.confidence === "probable" && to.timeline?.confidence === "probable" ? "probable" : "incertaine";
  return (t) => {
    let i = marks.length - 1;
    while (i > 0 && marks[i].from > t + EPS) i--;
    const a = marks[i], b = marks[i + 1] ?? ends;
    const equal = Math.abs((b.from - a.from) - (b.to - a.to)) < frame + 1e-3;
    const at = a.to + Math.max(0, t - a.from), last = Math.max(a.to, b.to - frame);
    if (at > last + frame / 2 && !equal) return { t: last, state: "absent", confidence };
    return { t: at, state: equal ? "cale" : "modifie", confidence };
  };
}

/** Débuts des scènes communes, dans l'ordre des deux films (une scène déplacée est ignorée). */
function commonScenes(from, to) {
  const other = new Map(sceneClips(to).map((c) => [c.id, c]));
  const all = sceneClips(from).filter((c) => other.has(c.id))
    .map((c) => ({ from: firstFrame(c.start, from.media?.fps ?? 30), to: firstFrame(other.get(c.id).start, to.media?.fps ?? 30) })).sort((a, b) => a.from - b.from || a.to - b.to);
  // Plus longue suite croissante dans les deux films.
  all.forEach((m, i) => {
    m.n = 1; m.prev = null;
    for (const p of all.slice(0, i)) if (p.from < m.from - EPS && p.to < m.to - EPS && p.n >= m.n) { m.n = p.n + 1; m.prev = p; }
  });
  const out = [];
  for (let m = all.reduce((a, b) => (!a || b.n > a.n ? b : a), null); m; m = m.prev) out.unshift({ from: m.from, to: m.to });
  return out;
}

/** Les scènes : la piste dont les clips se suivent sur tout le film (ni calques permanents, ni sous-titres). */
function sceneClips(v) {
  const film = v.media?.duration ?? 0;
  const clips = (v.timeline?.clips ?? []).filter((c) => (c.depth ?? 0) === 0 && !["audio", "captions"].includes(c.trackKind));
  const useful = clips.filter((c) => c.end - c.start < 0.8 * film); // le reste : fond, grain, habillage permanent
  if (!useful.length) return clips;
  let best = null;
  for (const track of new Set(useful.map((c) => c.trackIndex))) {
    const list = useful.filter((c) => c.trackIndex === track).sort((a, b) => a.start - b.start);
    const covered = list.reduce((s, c) => s + c.end - c.start, 0) / (film || 1);
    const linked = list.filter((c, i) => i && Math.abs(c.start - list[i - 1].end) < 0.1).length + 1;
    const cand = { list, covered, score: Math.min(1, covered) * linked / list.length, mean: covered / list.length };
    if (!best || cand.score > best.score + 0.1 || (cand.score > best.score - 0.1 && cand.mean > best.mean)) best = cand;
  }
  return best.covered > 0.7 ? best.list : useful; // scènes réparties sur plusieurs pistes : on les prend toutes
}
