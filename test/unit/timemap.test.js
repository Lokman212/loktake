import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeEdl, keptSegments, baseToCut, cutToBase, mapAnnotationThroughCut,
  mapAnnotationAcrossRender, mapClipsThroughCut, clipsAt, removedAt, buildAligner,
} from "../../shared/timemap.js";

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test("normalizeEdl aligne sur les images, fusionne et borne", () => {
  const e = normalizeEdl({ removed: [{ start: 2.01, end: 3 }, { start: 2.9, end: 4.004 }, { start: 9, end: 12 }], splits: [5.02, 5.02, 0, 10] }, 10, 30);
  assert.equal(e.removed.length, 2);
  near(e.removed[0].start, 2.0); near(e.removed[0].end, 4.0);
  near(e.removed[1].start, 9); near(e.removed[1].end, 10);
  assert.deepEqual(e.splits.map((s) => Math.round(s * 30)), [151]);
});

test("scinder ne supprime rien : segments conservés = film entier", () => {
  const e = normalizeEdl({ removed: [], splits: [3] }, 10, 30);
  assert.deepEqual(keptSegments(e.removed, 10), [{ start: 0, end: 10 }]);
});

test("baseToCut / cutToBase sont inverses hors des plages supprimées", () => {
  const removed = [{ start: 2, end: 3 }, { start: 5, end: 6.5 }];
  for (const t of [0, 1.9, 3, 4.2, 6.5, 9]) near(cutToBase(baseToCut(t, removed).t, removed), t);
  assert.deepEqual(baseToCut(2.5, removed), { t: 2, removed: true });
  near(baseToCut(7, removed).t, 4.5);
  assert.equal(removedAt(2, removed)?.start, 2);
  assert.equal(removedAt(3, removed), null);
});

test("annotation intacte après coupe : exacte et décalée", () => {
  const m = mapAnnotationThroughCut({ kind: "instant", time: 8 }, [{ start: 2, end: 3 }]);
  assert.equal(m.confidence, "exacte"); near(m.time, 7);
});

test("annotation dans un passage supprimé : à repositionner (incertaine)", () => {
  const m = mapAnnotationThroughCut({ kind: "instant", time: 2.5 }, [{ start: 2, end: 3 }]);
  assert.equal(m.confidence, "incertaine"); near(m.time, 2);
  const r = mapAnnotationThroughCut({ kind: "range", start: 1, end: 2.5 }, [{ start: 2, end: 3 }]);
  assert.equal(r.confidence, "incertaine"); near(r.start, 1); near(r.end, 2);
  const gone = mapAnnotationThroughCut({ kind: "range", start: 2.2, end: 2.8 }, [{ start: 2, end: 3 }]);
  assert.equal(gone.kind, "instant"); assert.equal(gone.confidence, "incertaine");
});

test("clips projetés à travers la coupe", () => {
  const clips = [{ id: "a", start: 0, end: 4 }, { id: "b", start: 4, end: 6 }, { id: "c", start: 2.2, end: 2.8 }];
  const out = mapClipsThroughCut(clips, [{ start: 2, end: 3 }]);
  assert.deepEqual(out.map((c) => [c.id, c.start, c.end, c.cutInside]), [["a", 0, 3, true], ["b", 3, 5, false]]);
});

test("nouveau rendu : suit la scène ciblée, jamais « exacte »", () => {
  const from = { clips: [{ id: "intro", start: 0, end: 3 }, { id: "fin", start: 3, end: 8 }], duration: 8, timelineReliable: true };
  const to = { clips: [{ id: "intro", start: 0, end: 4 }, { id: "fin", start: 4, end: 9 }], duration: 9, timelineReliable: true };
  const a = { kind: "instant", time: 5, targets: [{ id: "fin" }] };
  const m = mapAnnotationAcrossRender(a, from, to);
  near(m.time, 6); assert.equal(m.confidence, "probable");
  const b = mapAnnotationAcrossRender({ kind: "instant", time: 1, targets: [{ id: "intro" }] }, from, to);
  assert.equal(b.confidence, "incertaine"); // la scène a changé de durée
  const c = mapAnnotationAcrossRender({ kind: "instant", time: 1, targets: [] }, from, to);
  assert.equal(c.confidence, "incertaine");
});

test("clipsAt : instant et plage", () => {
  const clips = [{ id: "a", start: 0, end: 2 }, { id: "b", start: 2, end: 4 }];
  assert.deepEqual(clipsAt(clips, { kind: "instant", time: 2 }).map((c) => c.id), ["b"]);
  assert.deepEqual(clipsAt(clips, { kind: "range", start: 1, end: 3 }).map((c) => c.id), ["a", "b"]);
});

const film = (clips, duration, o = {}) => ({ id: "x", kind: "render", media: { fps: 30, duration }, ...o,
  timeline: { confidence: "probable", clips: clips.map(([id, start, end, trackIndex = 1, trackKind = "graphics"]) => ({ id, start, end, trackIndex, trackKind, depth: 0 })) } });

test("comparaison : chaque scène commune est calée sur son début, un passage ajouté attend", () => {
  const avant = film([["fond", 0, 20, 0], ["a", 0, 5], ["b", 5, 10], ["c", 10, 20]], 20);
  const apres = film([["fond", 0, 23, 0], ["a", 0, 5], ["b", 5, 10], ["neuve", 10, 13], ["c", 13, 23]], 23);
  const f = buildAligner(apres, avant);
  near(f(6).t, 6); assert.equal(f(6).state, "modifie"); // b, puis un ajout : l'intervalle a changé de durée
  assert.equal(f(11).state, "absent"); near(f(11).t, 10 - 1 / 30);
  near(f(15).t, 12); assert.equal(f(15).state, "cale"); assert.equal(f(15).confidence, "probable");
  near(buildAligner(avant, apres)(12).t, 15);
});

test("comparaison : même image de part et d'autre d'un début de scène entre deux images", () => {
  // Relevé sur un vrai film : la scène commence à 54,986 s dans l'un, 54,820 s dans l'autre.
  const f = buildAligner(film([["a", 0, 54.986], ["b", 54.986, 60]], 60), film([["a", 0, 54.82], ["b", 54.82, 59.834]], 59.834));
  near(f(1650 / 30).t * 30, 1645, 1e-6);
  near(f(1651 / 30).t * 30, 1646, 1e-6);
});

test("comparaison : sous-titres renumérotés, scène déplacée et film sans repère", () => {
  const caps = (n, d) => Array.from({ length: n }, (_, i) => [`cap-${i}`, i * d, (i + 1) * d, 0]);
  const f = buildAligner(film([["a", 0, 6], ["b", 6, 12], ...caps(20, 0.6)], 12), film([["a", 0, 6], ["b", 6, 12], ...caps(15, 0.8)], 12));
  near(f(7).t, 7); assert.equal(f(7).state, "cale");
  const g = buildAligner(film([["a", 0, 4], ["b", 4, 8], ["c", 8, 12]], 12), film([["b", 0, 4], ["a", 4, 8], ["c", 8, 12]], 12));
  near(g(9).t, 9);
  const h = buildAligner(film([["a", 0, 4]], 4), film([["z", 0, 4]], 4));
  assert.deepEqual([h(2).t, h(2).state, h(2).confidence], [2, "defaut", "incertaine"]);
});

test("comparaison : montage et rendu d'origine, correspondance exacte", () => {
  const base = film([["a", 0, 10]], 10, { id: "v1" });
  const cut = film([["a", 0, 9]], 9, { id: "c1", kind: "cut", derivedFrom: "v1", edl: { removed: [{ start: 2, end: 3 }] } });
  near(buildAligner(cut, base)(5).t, 6);
  near(buildAligner(base, cut)(6).t, 5);
  assert.equal(buildAligner(base, cut)(2.5).state, "absent");
  assert.equal(buildAligner(base, cut)(6).confidence, "exacte");
});
