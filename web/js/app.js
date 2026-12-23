// LokTake — application principale.
import { api } from "./api.js";
import { Player } from "./player.js";
import { Timeline } from "./timeline.js";
import { Reference } from "./compare.js";
import { SpotLayer } from "./spot.js";
import { formatTime, formatTimecode, formatAnnotationTime, frameAt, STATUSES, statusLabel } from "/shared/format.js";
import { clipsAt, removedAt, keptSegments, removedTotal, baseToCut, buildAligner, firstFrame } from "/shared/timemap.js";
import { buildClaudeText } from "/shared/claude-export.js";

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Statut = un mot + une icône + une couleur (jamais la couleur seule).
const STATUS_STYLE = {
  a_traiter: { c: "var(--st-traiter)", bg: "var(--st-traiter-bg)", icon: "◆" },
  a_verifier: { c: "var(--st-verifier)", bg: "var(--st-verifier-bg)", icon: "!" },
  valide: { c: "var(--st-valide)", bg: "var(--st-valide-bg)", icon: "✓" },
};
const statusText = (id) => `${STATUS_STYLE[id]?.icon ?? ""} ${statusLabel(id)}`.trim();

const S = {
  appState: null, project: null, versions: [], version: null, annotations: [], draft: null,
  peaks: null, filmstrip: null,
  time: 0, rate: 1, selection: null, selectedAnnId: null, selectedCut: null,
  tab: "retours", statusFilter: "open", allVersions: false, previewSkip: true, loop: false, fullscreen: false,
  targetsOff: new Set(), targetsOn: new Set(), job: null,
  compare: null, // { ref: version comparée, align, state } quand deux versions sont affichées
  cmpMode: lsGet("lt:cmpMode") === "alterner" ? "alterner" : "cote", cmpSide: "avant",
  spot: null, pointing: false, // endroit de l'image pointé pour le retour en cours de saisie
};

const player = new Player($("#mainMedia"));
const reference = new Reference($("#refMedia"), {
  onError: () => { toast("La version à comparer ne peut pas être lue.", { error: true }); closeCompare(); },
});
const mainSpot = new SpotLayer($("#mainMedia"), {
  onStart: () => { if (!player.paused) player.pause(); },
  onSpot: (s) => { S.spot = { ...s, t: S.time }; setPointing(false); renderSpots(); setTab("retours"); $("#commentInput").focus({ preventScroll: S.fullscreen }); },
});
const refSpot = new SpotLayer($("#refMedia"));
const timeline = new Timeline($("#timeline"), {
  onSeek: (t) => seek(t),
  onScrub: (t) => seek(t),
  onSelection: (sel) => { S.selection = sel; S.selectedCut = null; renderSelectionInfo(); renderComposer(); renderScrubSel(); },
  onAnnotation: (id) => focusAnnotation(id),
  onCut: (c) => { S.selectedCut = c; if (c.type === "removed") setSelection({ start: c.start, end: c.end }); else seek(c.t); setTab("montage"); updateTimeline(); renderMontage(); },
  onClipRange: (c) => { if (c) { setSelection({ start: c.start, end: c.end }); seek(c.start); } },
  onZoom: (z) => { $("#zoom").value = z; },
});

// ====================================================================== chargement

async function init() {
  bindUi();
  S.appState = await api.state();
  const sel = $("#projectSelect");
  if (!S.appState.projects.length) {
    sel.innerHTML = `<option>Aucun projet HyperFrames trouvé</option>`;
    $("#screenEmpty").textContent = `Aucun projet trouvé dans : ${S.appState.roots.join(", ")}`;
    return;
  }
  sel.innerHTML = S.appState.projects.map((p) => `<option value="${esc(p.id)}" title="${esc(p.path)}">${esc(projectLabel(p))}</option>`).join("");
  const h = parseHash();
  const pid = (h.pid && S.appState.projects.some((p) => p.id === h.pid)) ? h.pid : (lsGet("lt:lastProject") ?? S.appState.projects[0].id);
  await openProject(S.appState.projects.some((p) => p.id === pid) ? pid : S.appState.projects[0].id, h);
  setInterval(pollVersions, 5000);
}

/** Plusieurs projets portent souvent le même nom de dossier (« Video ») : on affiche alors le dossier parent. */
function projectLabel(p) {
  const twins = S.appState.projects.filter((x) => x.name === p.name).length > 1;
  return (twins && p.path.split("/").filter(Boolean).at(-2)) || p.name;
}

async function openProject(pid, hint = {}) {
  $("#projectSelect").value = pid;
  lsSet("lt:lastProject", pid);
  const data = await api.project(pid);
  S.project = data.project;
  S.settings = data.settings ?? {};
  S.versions = data.versions;
  S.annotations = await api.annotations(pid);
  renderVersionSelect();
  const playable = S.versions.filter(usable);
  // Un rendu apparu depuis la dernière session (ex. produit par Claude) est ouvert en priorité.
  const known = S.settings.knownVersionIds ? new Set(S.settings.knownVersionIds) : null;
  const newest = known && playable.filter((v) => v.kind === "render" && !known.has(v.id)).at(-1);
  const vid = [hint.vid, newest?.id, S.settings.lastVersionId].find((id) => id && playable.some((v) => v.id === id))
    ?? playable.filter((v) => v.kind === "render").at(-1)?.id ?? playable.at(-1)?.id;
  if (vid) {
    await openVersion(vid, { time: hint.t ?? (vid === S.settings.lastVersionId ? S.settings.lastTime : 0) });
    if (newest && vid === newest.id && !hint.vid) toast(`Nouveau rendu ouvert : ${newest.file}`);
  } else {
    S.version = null;
    player.destroy();
    let empty = $("#screenEmpty");
    if (!empty) { empty = Object.assign(document.createElement("div"), { id: "screenEmpty", className: "screen-empty" }); $("#screen").appendChild(empty); }
    empty.textContent = "Aucun rendu MP4 dans ce projet. Lancez « npx hyperframes render », puis « Actualiser ».";
    renderVersionSelect(); renderAll();
  }
}

async function openVersion(vid, { time = 0 } = {}) {
  const v = S.versions.find((x) => x.id === vid);
  if (!v) return;
  S.version = v;
  S.selection = null; S.selectedAnnId = null; S.selectedCut = null; S.targetsOff.clear(); S.targetsOn.clear();
  S.peaks = null; S.filmstrip = null; S.draft = null; S.spot = null; setPointing(false);
  $("#versionSelect").value = vid;
  if (S.compare) { const ref = defaultReference(); ref ? openCompare(ref) : closeCompare(); }
  $("#screenEmpty")?.remove();
  writeHash();
  renderAll();
  try {
    await player.load(api.mediaUrl(S.project.id, v), { width: v.media.width, height: v.media.height });
  } catch (e) { toast(e.message, { error: true }); }
  $("#screen").style.setProperty("--ar", v.media.width / v.media.height); // cadre du volet étroit
  mainSpot.setRatio(v.media.width / v.media.height);
  player.playbackRate = S.rate;
  seek(Number(time) || 0);
  saveSettingsSoon();
  // Données secondaires (en parallèle) : forme d'onde, vignettes, brouillon de coupe.
  const pid = S.project.id;
  const [peaks, film, draft] = await Promise.all([
    api.peaks(pid, vid).catch(() => null),
    api.filmstripMeta(pid, vid).catch(() => null),
    v.kind === "render" ? api.draft(pid, vid).catch(() => null) : null,
  ]);
  if (S.version?.id !== vid) return;
  S.peaks = peaks;
  S.filmstrip = film ? { ...film, url: `${api.filmstripUrl(pid, vid)}?h=${v.fingerprint.hash}` } : null;
  S.draft = draft;
  timeline.setData({ peaks: S.peaks, filmstrip: S.filmstrip });
  renderAll();
}

async function pollVersions() {
  if (!S.project || document.hidden || S.job) return;
  try {
    const data = await api.project(S.project.id);
    const known = new Set(S.versions.map((v) => v.id));
    const fresh = data.versions.filter((v) => !known.has(v.id) && !v.missing);
    const changed = JSON.stringify(data.versions.map((v) => [v.id, v.missing])) !== JSON.stringify(S.versions.map((v) => [v.id, v.missing]));
    S.versions = data.versions;
    if (S.version) S.version = S.versions.find((v) => v.id === S.version.id) ?? S.version;
    if (changed) {
      renderVersionSelect(); renderBanners(); renderCompare();
      if (S.compare && S.versions.find((v) => v.id === S.compare.ref.id)?.missing) { closeCompare(); toast("Le fichier de la version comparée n'existe plus."); }
    }
    await pollReplies();
    for (const v of fresh) toast(`Nouvelle version détectée : ${v.file}`, { action: "Ouvrir", onAction: () => openVersion(v.id) });
  } catch { /* serveur arrêté : on réessaie plus tard */ }
}

/** Réponses de Claude arrivées pendant que la page est ouverte. */
async function pollReplies() {
  if (document.querySelector('.ann-text[contenteditable="true"]') || document.activeElement?.closest?.(".ann")) return; // saisie en cours
  const pid = S.project.id, before = S.annotations;
  const next = await api.annotations(pid);
  if (S.project.id !== pid || S.annotations !== before) return; // modifié entre-temps : prochain passage
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  const seen = new Map(before.map((a) => [a.id, a.reply?.at]));
  const fresh = next.filter((a) => a.reply && !a.origin && a.reply.at !== seen.get(a.id));
  S.annotations = next;
  renderAnnotations(); updateTimeline(); renderBanners(); renderVerdict();
  if (fresh.length) toast(`Claude a répondu à ${fresh.length > 1 ? `${fresh.length} retours` : fresh[0].id}`, { action: "Voir", onAction: () => { S.statusFilter = "a_verifier"; focusAnnotation(fresh[0].id); } });
}

// ====================================================================== lecture

function fps() { return S.version?.media?.fps ?? 30; }
function duration() { return S.version?.media?.duration ?? 0; }
function lastFrameTime() { return Math.max(0, (Math.round(duration() * fps()) - 1) / fps()); }

/** Place la tête de lecture au début de l'image contenant t. */
function seek(t) {
  if (!S.version) return;
  const f = fps();
  const snapped = Math.min(lastFrameTime(), Math.max(0, Math.floor(t * f + 1e-6) / f));
  S.time = snapped;
  player.seek(snapped + 0.5 / f); // milieu de l'image : affichage exact de l'image visée
  renderTime();
  if (S.compare && player.paused) syncCompare(false);
}
function stepFrames(n) { if (!player.paused) player.pause(); seek(S.time + n / fps()); }
function togglePlay() {
  if (!S.version) return;
  if (player.paused) {
    if (S.time >= lastFrameTime() - 1e-6) seek(S.loop && S.selection ? S.selection.start : 0);
    if (S.loop && S.selection && (S.time < S.selection.start || S.time >= S.selection.end)) seek(S.selection.start);
    player.play();
  } else player.pause();
}

let wasPlaying = false;
function tick() {
  requestAnimationFrame(tick);
  if (!S.version || !player.ready) return;
  const playing = !player.paused;
  if (playing) {
    let t = player.currentTime;
    // Un saut demandé pendant la lecture met quelques images à se refléter dans currentTime :
    // on n'en relance pas un autre tant qu'il n'a pas abouti.
    const js = S.jump;
    if (js && performance.now() - js.at < 600 && Math.abs(t - js.target) > 0.08) t = js.target;
    else {
      S.jump = null;
      // Aperçu du montage : on saute les plages supprimées (le MP4 n'est pas modifié).
      if (S.version.kind === "render" && S.previewSkip && S.draft?.removed?.length) {
        const r = removedAt(t, S.draft.removed);
        if (r) { jumpTo(r.end); t = r.end; }
      }
      if (S.loop && S.selection && t >= S.selection.end) { jumpTo(S.selection.start); t = S.selection.start; }
    }
    S.time = t;
    renderTime(true);
  } else if (wasPlaying) {
    seek(player.currentTime); // à la pause, on se cale sur l'image affichée
    saveSettingsSoon();
  }
  if (playing !== wasPlaying) {
    $("#playIcon").setAttribute("d", playing ? "M6 4h4v16H6zM14 4h4v16h-4z" : "M7 4l13 8-13 8z");
    wasPlaying = playing;
  }
  if (S.compare) syncCompare(playing); // après la mise à jour de S.time : un retard d'une image se verrait
}

function jumpTo(t) {
  const target = t + 0.5 / fps();
  S.jump = { target, at: performance.now() };
  player.seek(target, { keepPlaying: true });
}

function renderTime(follow = false) {
  const t = S.time, d = duration();
  $("#timecode").textContent = formatTimecode(t, fps());
  const pct = d ? (t / d) * 100 : 0;
  $("#scrubFill").style.width = `${pct}%`;
  $("#scrubKnob").style.left = `${pct}%`;
  timeline.setTime(t, follow);
  renderSpots();
  if (player.paused) renderComposerTarget();
}

// ====================================================================== rendu général

function renderAll() {
  renderHeaderBadge(); renderHint(); renderBanners(); updateTimeline(); renderSelectionInfo();
  renderComposer(); renderAnnotations(); renderMontage(); renderScrubSel(); renderCompare(); renderTime();
}

function versionLabel(v) {
  const n = S.versions.filter((x) => x.kind === "render").indexOf(v) + 1;
  const name = v.file.split("/").pop();
  if (v.kind === "cut") return `Montage · ${name}`;
  return `Version ${String(n).padStart(2, "0")} · ${name}`;
}

function renderVersionSelect() {
  const renders = S.versions.filter((v) => v.kind === "render");
  const cuts = S.versions.filter((v) => v.kind === "cut");
  const opt = (v) => `<option value="${esc(v.id)}" ${v.missing || !v.media ? "disabled" : ""}>${esc(versionLabel(v))}${v.missing ? " (fichier remplacé/absent)" : ""} — ${new Date(v.fileDate).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}</option>`;
  $("#versionSelect").innerHTML =
    (renders.length ? `<optgroup label="Rendus HyperFrames">${renders.slice().reverse().map(opt).join("")}</optgroup>` : "") +
    (cuts.length ? `<optgroup label="MP4 montés (coupes, code non modifié)">${cuts.slice().reverse().map(opt).join("")}</optgroup>` : "") ||
    `<option>Aucun rendu</option>`;
  if (S.version) $("#versionSelect").value = S.version.id;
}

function renderHeaderBadge() {
  const b = $("#versionBadge"), v = S.version;
  if (!v) { b.textContent = ""; b.className = "vbadge"; return; }
  b.className = `vbadge ${v.kind}`;
  b.textContent = v.file.split("/").pop();
  b.title = `${v.kind === "cut" ? "MP4 monté" : "Rendu original"} — ${v.file}`;
  b.insertAdjacentHTML("afterbegin", `<b class="tag">${v.kind === "cut" ? "Montage" : "Rendu"}</b>`);
}

function renderHint() {
  const v = S.version;
  $("#hint").innerHTML = v ? `<kbd>Espace</kbd> lecture <kbd>←</kbd><kbd>→</kbd> image par image <kbd>I</kbd><kbd>O</kbd> plage <kbd>↑</kbd> ajouter un retour <kbd>P</kbd> pointer ${S.compare ? "<kbd>A</kbd> avant / après" : "<kbd>C</kbd> comparer"}` : "";
  const m = v?.media;
  $("#mediaInfo").textContent = m ? `${m.width}×${m.height} · ${m.fps} i/s · ${formatTime(m.duration).replace(/\.\d+$/, "")}${m.hasAudio ? "" : " · muet"}` : "";
  $("#mediaInfo").title = m ? `${m.frames} images · lecteur ${player.kind === "hyperframes" ? "HyperFrames" : "natif"}` : "";
}

function renderBanners() {
  const v = S.version, out = [];
  if ((S.appState?.api ?? 1) < 2) out.push(banner("warn", "LokTake a été mis à jour. <b>Redémarrez-le</b> pour enregistrer les endroits pointés et recevoir les réponses de Claude."));
  if (v) {
    if (v.missing) out.push(banner("danger", "Le fichier de cette version n'existe plus (remplacé ou supprimé). Ses annotations restent consultables."));
    if (v.kind === "cut") {
      const base = S.versions.find((b) => b.id === v.derivedFrom);
      out.push(banner("info", `<b>MP4 monté</b> à partir de <code>${esc(base?.file ?? v.derivedFrom)}</code> : seules des coupes vidéo ont été appliquées. <b>Le code source HyperFrames n'a pas été modifié.</b>`,
        base ? `<button class="btn small" data-act="open-base">Voir l'original</button>` : ""));
    }
    const cand = carryCandidate();
    const answered = cand?.list.filter((a) => a.reply).length;
    if (cand) out.push(banner("info", `${answered ? `<b>Claude a répondu à ${answered} retour(s).</b> ` : ""}${cand.list.length} retour(s) ouvert(s) sur <code>${esc(cand.from.file)}</code> ne sont pas encore reportés sur cette version.`,
      `<button class="btn small primary" data-act="carry">Reporter ici</button>`));
    const repos = S.annotations.filter((a) => a.versionId === v.id && a.needsReposition).length;
    if (repos) out.push(banner("warn", `${repos} annotation(s) <b>à repositionner</b> : leur correspondance avec cette version n'est pas certaine.`,
      `<button class="btn small" data-act="show-repos">Afficher</button>`));
  }
  $("#banners").innerHTML = out.join("");
}
const banner = (kind, html, actions = "") => `<div class="banner ${kind}"><div>${html}</div><span class="spacer"></span>${actions}</div>`;

/** Rendu précédent dont des retours ouverts n'ont pas été reportés sur la version courante. */
function carryCandidate() {
  const v = S.version;
  if (!v || v.kind !== "render") return null;
  const renders = S.versions.filter((x) => x.kind === "render");
  const prev = renders.slice(0, renders.indexOf(v)).reverse();
  const carried = new Set(S.annotations.filter((a) => a.versionId === v.id && a.origin).map((a) => a.origin.annotationId));
  for (const from of prev) {
    const list = S.annotations.filter((a) => a.versionId === from.id && a.status !== "valide" && !carried.has(a.id));
    if (list.length) return { from, list };
    if (S.annotations.some((a) => a.versionId === from.id)) return null; // on ne remonte pas plus loin
  }
  return null;
}

function clipsForVersion() {
  return (S.version?.timeline?.clips ?? []).map((c) => ({ ...c, uid: `${c.id}@${c.start}` }));
}

function updateTimeline() {
  const v = S.version;
  if (!v) { timeline.setData({ duration: 0 }); return; }
  const isCut = v.kind === "cut";
  const draft = !isCut ? S.draft : null;
  const joints = isCut ? (v.report?.joints ?? []).map((j) => j.at) : [];
  const hot = new Set(currentTargets().filter(isTargetOn).map((c) => c.id));
  timeline.setData({
    duration: v.media.duration, fps: v.media.fps,
    clips: clipsForVersion(),
    annotations: S.annotations.filter((a) => a.versionId === v.id),
    removed: draft?.removed ?? [], splits: draft?.splits ?? [], joints,
    showCuts: isCut || S.tab === "montage" || Boolean(draft?.removed?.length || draft?.splits?.length),
    isCutVersion: isCut,
    selectedAnnId: S.selectedAnnId, selectedCut: S.selectedCut, hotClips: hot,
  });
  const tl = v.timeline;
  const w = $("#tlWarn");
  if (!tl || tl.error) { w.textContent = "⚠ scènes indisponibles"; w.title = tl?.error ?? "Timeline HyperFrames non lue"; }
  else if (tl.confidence !== "probable") { w.textContent = "⚠ scènes : correspondance incertaine"; w.title = tl.reason; }
  else { w.textContent = ""; w.title = ""; }
}

function setSelection(sel) {
  S.selection = sel;
  timeline.setSelection(sel);
  renderSelectionInfo(); renderComposer(); renderScrubSel();
}
function renderSelectionInfo() {
  const s = S.selection;
  const el = $("#selInfo");
  el.classList.toggle("idle", !s);
  el.textContent = s ? `Sélection  ${formatTime(s.start)} – ${formatTime(s.end)} · ${(s.end - s.start).toFixed(2)} s · ${Math.round((s.end - s.start) * fps())} img` : "Glissez pour sélectionner une plage · double-clic sur une scène";
}
function renderScrubSel() {
  const el = $("#scrubSel"), s = S.selection, d = duration();
  if (!s || !d) { el.style.display = "none"; return; }
  el.style.display = "block";
  el.style.left = `${(s.start / d) * 100}%`; el.style.width = `${((s.end - s.start) / d) * 100}%`;
}

// ====================================================================== annotations : saisie

function currentTarget() {
  return S.selection ? { kind: "range", start: S.selection.start, end: S.selection.end } : { kind: "instant", time: S.time };
}
function isTargetOn(c) {
  // Par défaut, les pistes audio ne sont pas ciblées (clic sur la puce pour les inclure).
  return c.trackKind === "audio" ? S.targetsOn.has(c.id) : !S.targetsOff.has(c.id);
}
function currentTargets() {
  if (!S.version) return [];
  return clipsAt(clipsForVersion().filter((c) => c.depth === 0), currentTarget());
}
function renderComposerTarget() {
  const t = currentTarget();
  const el = $("#targetLabel");
  el.className = `target-label ${t.kind === "range" ? "range" : ""}`;
  el.textContent = t.kind === "range" ? `${formatTime(t.start)} – ${formatTime(t.end)}` : formatTimecode(t.time, fps());
  el.title = t.kind === "range" ? "Le retour portera sur la plage sélectionnée" : "Le retour portera sur l'image au curseur";
  $("#clearSel").classList.toggle("hidden", !S.selection);
  const clips = currentTargets();
  const key = clips.map((c) => c.id).join("|");
  if (key !== renderComposerTarget.last) {
    renderComposerTarget.last = key;
    $("#targetChips").innerHTML = clips.map((c) =>
      `<button class="chip ${isTargetOn(c) ? "on" : "off"}" data-target="${esc(c.id)}" aria-pressed="${isTargetOn(c)}" title="${esc(c.sourceFile ?? "")} — cliquer pour inclure ou exclure">${esc(c.id)}</button>`).join("");
    timeline.content.querySelectorAll(".clip").forEach((el) => el.classList.toggle("hot", clips.some((c) => el.dataset.uid === c.uid && isTargetOn(c))));
  }
}
function renderComposer() {
  const ok = Boolean(S.version) && !S.version.missing;
  $("#commentInput").disabled = !ok; $("#addBtn").disabled = !ok; $("#spotBtn").disabled = !ok;
  renderComposerTarget();
}

function closeComposer() {
  if (!$("#commentInput").value.trim()) $("#composer").classList.remove("open");
}

async function addAnnotation() {
  const text = $("#commentInput").value.trim();
  if (!text || !S.version) { $("#commentInput").focus(); return; }
  const target = currentTarget();
  const targets = currentTargets().filter(isTargetOn)
    .map((c) => ({ id: c.id, sourceFile: c.sourceFile, trackKind: c.trackKind, auto: true }));
  try {
    const a = await api.createAnnotation(S.project.id, { versionId: S.version.id, ...target, comment: text, status: "a_traiter", targets, ...(S.spot ? { spot: S.spot } : {}) });
    S.annotations.push(a);
    S.selectedAnnId = a.id; S.spot = null;
    $("#commentInput").value = "";
    renderAnnotations(); updateTimeline(); renderBanners(); renderSpots(); renderVerdict();
    document.querySelector(`.ann[data-id="${a.id}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    toast(`${a.id} ajouté · ${formatAnnotationTime(a, fps())}`);
  } catch (e) { toast(e.message, { error: true }); }
}

// ====================================================================== annotations : liste

function visibleAnnotations() {
  const f = S.statusFilter;
  return S.annotations
    .filter((a) => S.allVersions || a.versionId === S.version?.id)
    .filter((a) => f === "all" || (f === "open" ? a.status !== "valide" : f === "repos" ? a.needsReposition : a.status === f))
    .sort((a, b) => (a.versionId === S.version?.id ? 0 : 1) - (b.versionId === S.version?.id ? 0 : 1)
      || (a.kind === "range" ? a.start : a.time) - (b.kind === "range" ? b.start : b.time));
}

/** Retours affichés dans la liste : version courante, ou toutes. */
function renderFilters(mine) {
  const scope = S.allVersions ? S.annotations : mine;
  const count = { open: scope.filter((a) => a.status !== "valide").length, all: scope.length };
  for (const s of STATUSES) count[s.id] = scope.filter((a) => a.status === s.id).length;
  document.querySelectorAll("#statusFilter button").forEach((b) => {
    const on = b.dataset.f === S.statusFilter;
    b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
    b.querySelector(".n").textContent = count[b.dataset.f] || "";
  });
  $("#reposFilter").classList.toggle("hidden", S.statusFilter !== "repos");
  const others = S.annotations.length - mine.length;
  $("#allVersionsRow").classList.toggle("hidden", !others && !S.allVersions);
  $("#allVersionsRow span").textContent = `Toutes versions${others ? ` (+${others})` : ""}`;
}

/** Vignette du passage, prise dans la bande d'images déjà chargée pour la timeline. */
function thumbStyle(a) {
  const f = S.filmstrip, m = S.version?.media;
  if (!f || !m || a.versionId !== S.version.id) return "";
  const i = Math.min(f.count - 1, Math.max(0, Math.floor((a.kind === "range" ? a.start : a.time) / f.step)));
  return `background-image:url('${esc(f.url)}');background-size:${f.count * 100}% 100%;background-position:${f.count > 1 ? (i / (f.count - 1)) * 100 : 0}% 0`;
}

/** Scènes visées, de la plus courte à la plus longue : la scène précise passe avant les calques permanents. */
function sortedTargets(a, length) {
  return [...(a.targets ?? [])].sort((x, y) => (length.get(x.id) ?? Infinity) - (length.get(y.id) ?? Infinity));
}

function annotationDetails(a, targets) {
  const f = a.fps ?? fps();
  const placeBtn = `<button class="btn small" data-act="place" title="${S.selection ? "Placer sur la plage sélectionnée" : "Placer à l'image du curseur"}">Placer ici</button>`;
  const sources = [...new Set(targets.map((t) => t.sourceFile).filter(Boolean))];
  const rows = [
    targets.length && [targets.length > 1 ? "Scènes" : "Scène", targets.map((t) => esc(t.id)).join(", ")],
    sources.length && ["Source", sources.map(esc).join("<br>")],
    ["Image", a.kind === "range" ? `f${frameAt(a.start, f)} – f${Math.max(frameAt(a.start, f), Math.ceil(a.end * f - 1e-6) - 1)}` : `f${frameAt(a.time, f)}`],
    a.origin && ["Reporté de", `${esc(a.origin.annotationId)} <small>${esc(a.origin.versionFile?.split("/").pop() ?? "")} · correspondance ${esc(a.mapping?.confidence ?? "?")}</small>`],
    a.carriedTo?.length && ["Reporté vers", a.carriedTo.map((c) => esc(c.annotationId)).join(", ")],
  ].filter(Boolean);
  return `${a.needsReposition ? `<div class="ann-warn"><b>! À repositionner</b> ${esc(a.mapping?.reason ?? "Correspondance incertaine.")}
      <div class="row"><button class="btn small" data-act="confirm">Position OK</button>${placeBtn}</div></div>` : ""}
    <dl class="ann-details">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
    <div class="ann-actions">
      ${defaultReference(a) ? `<button class="btn small" data-act="compare" title="Voir ce passage dans les deux versions">Comparer</button>` : ""}
      <button class="btn small" data-act="edit">Modifier</button>${a.needsReposition ? "" : placeBtn}
      ${a.spot ? `<button class="btn small" data-act="unspot" title="Le retour ne désignera plus un endroit de l'image">Retirer le repère</button>` : ""}
      <button class="btn small quiet" data-act="delete">Supprimer</button>
    </div>`;
}

function renderAnnotations() {
  const list = visibleAnnotations();
  const mine = S.annotations.filter((a) => a.versionId === S.version?.id);
  $("#annCount").textContent = mine.filter((a) => a.status !== "valide").length || "";
  const todo = mine.filter((a) => a.status === "a_traiter").length;
  $("#copyCount").textContent = todo ? `${todo} à traiter` : "";
  renderFilters(mine);
  if (!list.length) {
    $("#annList").innerHTML = mine.length
      ? `<li class="ann-empty"><b>Aucun retour pour ce filtre.</b><button class="link" data-act="show-all">Afficher tous les retours</button></li>`
      : `<li class="ann-empty"><b>Aucun retour sur cette version.</b>Placez le curseur ou sélectionnez une plage, puis écrivez votre retour.</li>`;
    return;
  }
  const length = new Map(clipsForVersion().map((c) => [c.id, c.end - c.start]));
  const m = S.version?.media;
  $("#annList").style.setProperty("--ratio", m ? `${m.width} / ${m.height}` : "16 / 9");
  $("#annList").classList.toggle("portrait", Boolean(m && m.height > m.width));
  let group = S.version?.id;
  $("#annList").innerHTML = list.map((a) => {
    const other = a.versionId !== S.version?.id;
    const st = STATUS_STYLE[a.status] ?? STATUS_STYLE.a_traiter;
    const sel = a.id === S.selectedAnnId;
    const targets = sortedTargets(a, length);
    const thumb = thumbStyle(a);
    let title = "";
    if (a.versionId !== group) {
      group = a.versionId;
      const ov = S.versions.find((v) => v.id === a.versionId);
      title = `<li class="ann-group" title="${esc(a.versionFile)}">${esc(ov ? versionLabel(ov) : a.versionFile)}</li>`;
    }
    return `${title}<li class="ann ${sel ? "sel" : ""} ${other ? "other" : ""} ${a.status === "valide" ? "done" : ""} ${thumb ? "" : "no-thumb"}" data-id="${a.id}">
      ${thumb ? `<div class="ann-thumb" style="${thumb}" aria-hidden="true"></div>` : ""}
      <div class="ann-body">
        <div class="ann-head">
          <button class="ann-time" data-act="goto" title="Aller au passage">${a.kind === "range" ? `${formatTime(a.start)} – ${formatTime(a.end)}` : formatTime(a.time)}</button>
          <select class="status-sel" data-act="status" style="--c:${st.c};--cb:${st.bg}" aria-label="Statut de ${a.id}">
            ${STATUSES.map((s) => `<option value="${s.id}" ${s.id === a.status ? "selected" : ""}>${statusText(s.id)}</option>`).join("")}
          </select>
        </div>
        <div class="ann-text" data-role="text">${esc(a.comment)}</div>
        ${a.reply ? `<div class="ann-reply"><b>Claude</b> ${esc(a.reply.text)}</div>` : ""}
        <div class="ann-meta"><span class="ann-id">${a.id}</span>${a.spot ? `<span title="Un endroit de l'image est pointé">⌖ ${a.spot.w ? "Cadre" : "Point"}</span>` : ""}${targets.length ? `<span class="ann-scene">${esc(targets[0].id)}${targets.length > 1 ? ` +${targets.length - 1}` : ""}</span>` : ""}${a.needsReposition && !sel ? `<span class="ann-flag">! À repositionner</span>` : ""}</div>
        ${other ? `<div class="ann-actions"><button class="btn small" data-act="goto">Ouvrir cette version</button><button class="btn small quiet" data-act="delete">Supprimer</button></div>` : sel ? annotationDetails(a, targets) : ""}
      </div>
    </li>`;
  }).join("");
}

async function focusAnnotation(id, { scroll = true } = {}) {
  const a = S.annotations.find((x) => x.id === id);
  if (!a) return;
  if (a.versionId !== S.version?.id) {
    const v = S.versions.find((x) => x.id === a.versionId);
    if (!v || v.missing) { toast("Le fichier de cette version n'existe plus.", { error: true }); return; }
    S.allVersions = true; $("#allVersions").checked = true;
    await openVersion(v.id);
  }
  S.selectedAnnId = id;
  if (!player.paused) player.pause();
  if (a.kind === "range") { setSelection({ start: a.start, end: a.end }); seek(firstFrame(a.start, fps())); }
  else { setSelection(null); seek(a.time); }
  setTab("retours");
  renderAnnotations(); updateTimeline(); renderVerdict(); renderSpots();
  if (scroll) document.querySelector(`.ann[data-id="${id}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

async function patchAnnotation(id, patch) {
  try {
    const a = await api.updateAnnotation(S.project.id, id, patch);
    S.annotations = S.annotations.map((x) => (x.id === id ? a : x));
    renderAnnotations(); updateTimeline(); renderBanners(); renderVerdict(); renderSpots();
    return a;
  } catch (e) { toast(e.message, { error: true }); }
}

async function onAnnListClick(e) {
  if (e.target.closest('[data-act="show-all"]')) { S.statusFilter = "all"; renderAnnotations(); return; }
  const li = e.target.closest(".ann"); if (!li) return;
  const id = li.dataset.id;
  const a = S.annotations.find((x) => x.id === id);
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (act === "status") return;
  if (act === "delete") {
    try {
      const removed = await api.deleteAnnotation(S.project.id, id);
      S.annotations = S.annotations.filter((x) => x.id !== id);
      if (S.selectedAnnId === id) S.selectedAnnId = null;
      renderAnnotations(); updateTimeline(); renderBanners(); renderVerdict(); renderSpots();
      toast(`${id} supprimé`, { action: "Annuler", onAction: async () => {
        const back = await api.restoreAnnotation(S.project.id, removed);
        S.annotations.push(back); renderAnnotations(); updateTimeline();
      } });
    } catch (err) { toast(err.message, { error: true }); }
    return;
  }
  if (act === "edit") return editComment(li, a);
  if (act === "unspot") return patchAnnotation(id, { spot: null });
  if (act === "compare") { await focusAnnotation(id, { scroll: false }); openCompare(defaultReference(a)); $("#stage").scrollIntoView({ block: "nearest", behavior: "smooth" }); return; }
  if (act === "confirm") return patchAnnotation(id, { needsReposition: false });
  if (act === "place") {
    const t = currentTarget();
    const targets = currentTargets().filter(isTargetOn).map((c) => ({ id: c.id, sourceFile: c.sourceFile, trackKind: c.trackKind, auto: true }));
    const keepManual = a.targets?.some((x) => !x.auto);
    return patchAnnotation(id, { ...t, ...(keepManual ? {} : { targets }), ...(a.spot ? { spot: { ...a.spot, t: S.time } } : {}), needsReposition: false });
  }
  if (e.target.closest('[data-role="text"][contenteditable="true"]')) return;
  focusAnnotation(id, { scroll: false });
}

function editComment(li, a) {
  const el = li.querySelector('[data-role="text"]');
  el.contentEditable = "true"; el.focus();
  document.getSelection().selectAllChildren(el); document.getSelection().collapseToEnd();
  const finish = async (save) => {
    el.removeEventListener("keydown", onKey); el.removeEventListener("blur", onBlur);
    el.contentEditable = "false";
    const text = el.innerText.trim();
    if (save && text && text !== a.comment) await patchAnnotation(a.id, { comment: text });
    else renderAnnotations();
  };
  const onKey = (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); finish(true); }
    if (ev.key === "Escape") { ev.preventDefault(); finish(false); }
  };
  const onBlur = () => finish(true);
  el.addEventListener("keydown", onKey); el.addEventListener("blur", onBlur);
}

async function carryFromPrevious() {
  const cand = carryCandidate(); if (!cand) return;
  try {
    const created = await api.carry(S.project.id, { fromVersionId: cand.from.id, toVersionId: S.version.id, promote: true });
    S.annotations = await api.annotations(S.project.id);
    renderAll();
    toast(`${created.length} retour(s) reporté(s). Les « à traiter » passent « à vérifier » ; positions à confirmer.`);
  } catch (e) { toast(e.message, { error: true }); }
}

// ====================================================================== comparaison avant / après

const usable = (v) => Boolean(v && !v.missing && v.media);

/** Version à comparer par défaut : celle d'où vient le retour, l'original d'un montage, sinon le rendu précédent. */
function defaultReference(a = S.annotations.find((x) => x.id === S.selectedAnnId)) {
  const v = S.version;
  if (!v) return null;
  const find = (id) => S.versions.find((x) => x.id === id && x.id !== v.id && usable(x));
  const renders = S.versions.filter((x) => x.kind === "render" && usable(x));
  const i = renders.findIndex((x) => x.id === v.id);
  return (a?.versionId === v.id && find(a.origin?.versionId)) || find(v.derivedFrom)
    || (i >= 0 ? renders[i - 1] ?? renders[i + 1] : renders.at(-1)) || null;
}

function openCompare(ref) {
  if (!ref) { toast("Il faut deux rendus présents sur le disque pour comparer. Donnez un nouveau nom à chaque rendu (v02, v03…)."); return; }
  S.compare = { ref, align: buildAligner(S.version, ref), key: "" };
  reference.open(api.mediaUrl(S.project.id, ref), ref.media.fps);
  refSpot.setRatio(ref.media.width / ref.media.height);
  renderCompare(); renderHint();
}
function closeCompare() {
  if (!S.compare) return;
  S.compare = null;
  reference.close();
  renderCompare(); renderHint();
}
function toggleCompare() { S.compare ? closeCompare() : openCompare(defaultReference()); }

/** La référence est « avant » si elle est plus ancienne que la version ouverte. */
function refIsBefore() { return S.versions.indexOf(S.versions.find((v) => v.id === S.compare.ref.id)) < S.versions.indexOf(S.versions.find((v) => v.id === S.version.id)); }

function setCompareMode(mode) { S.cmpMode = mode; lsSet("lt:cmpMode", mode); renderCompare(); }
function alternate() {
  if (S.cmpMode !== "alterner") { S.cmpSide = "avant"; setCompareMode("alterner"); return; }
  S.cmpSide = S.cmpSide === "avant" ? "apres" : "avant"; renderCompare();
}

function renderCompare() {
  const c = S.compare, screen = $("#screen"), btn = $("#compareBtn");
  btn.setAttribute("aria-pressed", String(Boolean(c)));
  btn.title = c ? "Quitter la comparaison (C)" : "Comparer deux versions (C)";
  $("#stage").classList.toggle("comparing", Boolean(c));
  screen.dataset.mode = c ? S.cmpMode : "";
  renderVerdict(); renderSpots();
  if (!c) return;
  const before = refIsBefore();
  const shown = S.cmpSide === "avant" ? before : !before; // la référence est-elle affichée en mode « alterner » ?
  for (const [pane, isRef] of [[$("#paneRef"), true], [$("#paneMain"), false]]) {
    const first = isRef === before;
    pane.style.order = first ? 1 : 2;
    pane.classList.toggle("off", S.cmpMode === "alterner" && isRef !== shown);
    pane.querySelector(".tag").textContent = first ? "Avant" : "Après";
  }
  document.querySelectorAll("#cmpMode button").forEach((b) => { const on = b.dataset.mode === S.cmpMode; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  document.querySelectorAll("#cmpSide button").forEach((b) => { const on = b.dataset.side === S.cmpSide; b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on)); });
  $("#cmpSide").classList.toggle("hidden", S.cmpMode !== "alterner");
  $("#mainName").textContent = versionLabel(S.version); $("#mainName").title = S.version.file;
  $("#cmpSelect").innerHTML = S.versions.filter((v) => usable(v) && v.id !== S.version.id).reverse()
    .map((v) => `<option value="${esc(v.id)}" ${v.id === c.ref.id ? "selected" : ""}>${esc(versionLabel(v))}</option>`).join("");
}

/** Instant équivalent dans la référence. Un retour reporté sert de repère sûr autour de son passage. */
function referenceTime(t) {
  const c = S.compare, a = S.annotations.find((x) => x.id === S.selectedAnnId);
  if (a?.versionId === S.version.id && !a.needsReposition) {
    const twin = a.origin?.versionId === c.ref.id ? a.origin.annotationId : a.carriedTo?.find((x) => x.versionId === c.ref.id)?.annotationId;
    const b = twin && S.annotations.find((x) => x.id === twin && !x.needsReposition);
    const start = (x) => firstFrame(annStart(x), x.fps ?? fps());
    const end = a.kind === "range" ? a.end : a.time;
    if (b && t >= start(a) - 1 && t <= end + 1) return { t: Math.max(0, t + start(b) - start(a)), state: "cale", confidence: "exacte" };
  }
  return c.align(t);
}

function syncCompare(playing) {
  const now = playing ? player.mediaTime : S.time;
  const c = S.compare, m = referenceTime(now);
  const waiting = m.state === "absent";
  reference.sync(m.t, playing && !waiting, S.rate);
  const shift = m.t - now, unsure = m.confidence === "incertaine";
  const key = `${m.state}|${unsure}|${m.state === "cale" ? Math.round(shift * fps()) : ""}`;
  if (key === c.key) return;
  c.key = key;
  $("#paneRef").classList.toggle("waiting", waiting);
  const text = { modifie: "Durée de la scène modifiée", absent: "Passage absent de l'autre version", defaut: "Même instant" }[m.state]
    ?? (Math.abs(shift) < 0.5 / fps() ? "Même instant" : `Même scène, ${shift > 0 ? "+" : "−"}${Math.abs(shift).toFixed(2).replace(".", ",")} s`);
  const el = $("#cmpSync");
  el.textContent = unsure ? `! Calage incertain · ${text.toLowerCase()}` : text;
  el.classList.toggle("unsure", unsure);
  el.title = unsure ? "Les scènes de ces versions ne sont pas connues avec certitude (code modifié après le rendu, ou aucune scène commune)."
    : "Chaque scène commune est calée sur son début ; à l'intérieur, rien n'est corrigé.";
}

const annStart = (a) => (a.kind === "range" ? a.start : a.time);
function toCheck() { return S.annotations.filter((a) => a.versionId === S.version?.id && a.status === "a_verifier").sort((a, b) => annStart(a) - annStart(b)); }

/** Sous les deux images : le retour en cours de vérification et la décision. */
function renderVerdict() {
  const el = $("#verdict"), list = S.compare ? toCheck() : [];
  const a = S.compare && S.annotations.find((x) => x.id === S.selectedAnnId && x.versionId === S.version?.id);
  el.classList.toggle("hidden", !a && !list.length);
  if (!a && !list.length) { el.innerHTML = ""; return; }
  const others = list.filter((x) => x.id !== a?.id).length;
  const nextBtn = others ? `<button class="btn small" data-act="next">${a ? "Suivant" : "Commencer"}</button>` : "";
  if (!a) { el.innerHTML = `<div class="verdict-text">${list.length} retour(s) à vérifier sur cette version</div>${nextBtn}`; return; }
  const st = STATUS_STYLE[a.status];
  el.innerHTML = `<div class="verdict-text" title="${esc(a.comment)}"><span class="verdict-id">${a.id}</span> ${esc(a.comment)}
      ${a.reply ? `<div class="ann-reply" title="${esc(a.reply.text)}"><b>Claude</b> ${esc(a.reply.text)}</div>` : ""}</div>
    ${a.status === "a_verifier" ? `<button class="btn small" data-act="redo">À reprendre</button><button class="btn small primary" data-act="ok">Valider</button>`
      : `<span class="verdict-status" style="color:${st.c}">${statusText(a.status)}</span>`}${nextBtn}`;
}

function nextToCheck() {
  const list = toCheck(), cur = S.annotations.find((x) => x.id === S.selectedAnnId);
  const next = list.find((x) => x.id !== cur?.id && cur && (annStart(x) > annStart(cur) || (annStart(x) === annStart(cur) && x.id > cur.id))) ?? list.find((x) => x.id !== cur?.id);
  if (next) focusAnnotation(next.id, { scroll: !matchMedia("(max-width: 1080px)").matches });
  return next;
}

async function onVerdict(act) {
  if (act === "next") { nextToCheck(); return; }
  const a = S.annotations.find((x) => x.id === S.selectedAnnId); if (!a) return;
  if (act === "ok") {
    if (!(await patchAnnotation(a.id, { status: "valide", needsReposition: false }))) return;
    const undo = { action: "Annuler", onAction: () => patchAnnotation(a.id, { status: a.status, needsReposition: a.needsReposition }) };
    toast(nextToCheck() ? `${a.id} validé` : `${a.id} validé. Tout est vérifié sur cette version.`, undo);
  }
  if (act === "redo") {
    if (!(await patchAnnotation(a.id, { status: "a_traiter" }))) return;
    toast(`${a.id} repassé « à traiter »`, { action: "Préciser", onAction: () => {
      setFullscreen(false); setTab("retours"); S.statusFilter = "open"; S.selectedAnnId = a.id; renderAnnotations();
      const li = document.querySelector(`.ann[data-id="${a.id}"]`);
      if (li) { li.scrollIntoView({ block: "center" }); editComment(li, S.annotations.find((x) => x.id === a.id)); }
    } });
  }
}

// ====================================================================== endroit pointé dans l'image

function setPointing(on) {
  S.pointing = on && Boolean(S.version) && player.ready;
  if (S.pointing && S.compare && S.cmpMode === "alterner") { S.cmpSide = refIsBefore() ? "apres" : "avant"; renderCompare(); } // on pointe sur la version ouverte
  if (S.pointing && !player.paused) player.pause();
  mainSpot.setDrawing(S.pointing);
  renderSpotButton();
}
function renderSpotButton() {
  const b = $("#spotBtn");
  b.textContent = S.pointing ? "Cliquez ou tracez sur la vidéo" : S.spot ? `⌖ ${S.spot.w ? "Cadre" : "Point"} placé ✕` : "Pointer dans l'image";
  b.title = S.pointing ? "Échap pour annuler" : S.spot ? "Retirer le repère" : "Cliquer un point ou tracer un cadre sur la vidéo (P)";
  b.setAttribute("aria-pressed", String(S.pointing));
}

/** Repère du retour en cours de saisie, sinon celui du retour sélectionné quand la tête est sur son passage. */
function renderSpots() {
  const a = S.annotations.find((x) => x.id === S.selectedAnnId && x.versionId === S.version?.id);
  const f = 1 / fps();
  const near = a?.spot && (a.kind === "range" ? S.time >= a.start - f && S.time < a.end : Math.abs(S.time - a.time) < 0.75 * f);
  const spot = S.spot ? (Math.abs(S.spot.t - S.time) < 0.75 * f || S.selection ? S.spot : null) : near ? a.spot : null;
  mainSpot.show(spot);
  refSpot.show(S.compare && !S.spot ? spot : null);
  if (renderSpots.last !== S.spot) { renderSpots.last = S.spot; renderSpotButton(); }
}

// ====================================================================== export

/** Images annotées des endroits pointés ; sans elles, le texte garde les coordonnées. */
async function capturesFor(anns) {
  const ids = anns.filter((a) => a.spot && a.status === "a_traiter").map((a) => a.id);
  if (!ids.length) return {};
  return api.captures(S.project.id, ids).catch(() => ({}));
}

async function claudeText() {
  const v = S.version;
  const anns = S.annotations.filter((a) => a.versionId === v.id)
    .sort((a, b) => (a.kind === "range" ? a.start : a.time) - (b.kind === "range" ? b.start : b.time));
  const montages = v.kind === "cut" ? [v] : S.versions.filter((m) => m.kind === "cut" && m.derivedFrom === v.id && !m.missing);
  return { text: buildClaudeText({ project: S.project, version: v, versions: S.versions, annotations: anns, draft: v.kind === "render" ? S.draft : null, montages, captures: await capturesFor(anns), cli: S.appState.cli ?? null }), count: anns.filter((a) => a.status === "a_traiter").length };
}

async function copyForClaude() {
  if (!S.version) return;
  const { text, count } = await claudeText();
  const ok = await copyText(text);
  toast(ok ? `Copié pour Claude : ${count} demande(s) à traiter` : "Copie bloquée par le navigateur — texte affiché à la place", { action: "Voir le texte", onAction: () => showText(text) });
  if (!ok) showText(text);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const ta = Object.assign(document.createElement("textarea"), { value: text });
    ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand("copy"); } catch {}
    ta.remove(); return ok;
  }
}

function showText(text) {
  const d = $("#dialog");
  d.innerHTML = `<div class="dlg"><h3>Texte à coller dans Claude Code</h3><pre id="dlgText">${esc(text)}</pre>
    <div class="row"><button class="btn" data-close>Fermer</button><button class="btn primary" id="dlgCopy">Copier</button></div></div>`;
  d.querySelector("[data-close]").onclick = () => d.close();
  d.querySelector("#dlgCopy").onclick = async () => { toast((await copyText(text)) ? "Copié" : "Sélectionnez le texte et copiez-le manuellement"); };
  d.showModal();
}

function exportJson() {
  const data = {
    schema: "loktake/annotations@1",
    exportedAt: new Date().toISOString(),
    project: { id: S.project.id, name: S.project.name, path: S.project.path },
    currentVersionId: S.version?.id ?? null,
    versions: S.versions.map((v) => ({ id: v.id, kind: v.kind, file: v.file, missing: Boolean(v.missing), fileDate: v.fileDate,
      media: v.media && { duration: v.media.duration, fps: v.media.fps, frames: v.media.frames, width: v.media.width, height: v.media.height },
      derivedFrom: v.derivedFrom ?? null, edl: v.edl ?? null,
      timeline: v.timeline && { confidence: v.timeline.confidence, reason: v.timeline.reason } })),
    annotations: S.annotations,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: `annotations-${S.project.id}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json` });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast(`Export JSON : ${S.annotations.length} annotation(s), toutes versions`);
}

// ====================================================================== montage (coupes MP4)

function renderMontage() {
  const el = $("#panel-montage"), v = S.version;
  const cutCount = v?.kind === "render" ? (S.draft?.removed?.length ?? 0) + (S.draft?.splits?.length ?? 0) : 0;
  $("#cutCount").textContent = cutCount || "";
  if (!v) { el.innerHTML = ""; return; }
  if (v.kind === "cut") { el.innerHTML = montageReportView(v); return; }
  const d = S.draft ?? { removed: [], splits: [], impacts: [] };
  const dur = v.media.duration;
  const kept = keptSegments(d.removed, dur);
  const resDur = dur - removedTotal(d.removed);
  const derived = S.versions.filter((m) => m.kind === "cut" && m.derivedFrom === v.id && !m.missing);
  const segUnderCursor = segmentAtCursor();
  const canDelete = Boolean(S.selection || segUnderCursor);
  el.innerHTML = `<div class="montage">
    <div class="notice">Les coupes produisent un <b>nouveau fichier MP4</b> dans <code>renders/loktake-montages/</code>.
      Le rendu d'origine et le <b>code source HyperFrames ne sont pas modifiés</b>. Pour rendre une coupe définitive, transmettez-la à Claude (« Copier pour Claude »).</div>
    <div class="mrow">
      <button class="btn" data-m="split" title="S">Scinder au curseur</button>
      <button class="btn" data-m="delete" ${canDelete ? "" : "disabled"} title="Suppr">Supprimer ${S.selection ? "la sélection" : segUnderCursor ? "le segment" : "la sélection"} et raccorder</button>
    </div>
    <div class="mrow">
      <button class="btn small" data-m="undo" ${S.draft?.canUndo ? "" : "disabled"} title="Ctrl+Z">↶ Annuler</button>
      <button class="btn small" data-m="redo" ${S.draft?.canRedo ? "" : "disabled"} title="Ctrl+Maj+Z">↷ Rétablir</button>
      <button class="btn small" data-m="reset" ${d.removed.length || d.splits.length ? "" : "disabled"}>Tout rétablir</button>
    </div>
    <label class="check"><input type="checkbox" id="previewSkip" ${S.previewSkip ? "checked" : ""}/> Aperçu : sauter les passages supprimés pendant la lecture</label>
    ${d.removed.length || d.splits.length ? `<h4>Opérations (temps du rendu d'origine)</h4><ul class="mlist">
      ${d.removed.map((r) => `<li class="${S.selectedCut?.type === "removed" && Math.abs(S.selectedCut.start - r.start) < 1e-6 ? "sel" : ""}"><span class="dot" style="background:var(--red)"></span>
        <span>Supprimé <span class="t">${formatTime(r.start)} → ${formatTime(r.end)}</span> <small>(${(r.end - r.start).toFixed(2)} s)</small></span><span class="spacer"></span>
        <button class="btn small" data-m="goto" data-t="${r.start}">Voir</button><button class="btn small" data-m="restore" data-s="${r.start}" data-e="${r.end}">Restaurer</button></li>`).join("")}
      ${d.splits.map((s) => `<li class="${S.selectedCut?.type === "split" && Math.abs(S.selectedCut.t - s) < 1e-6 ? "sel" : ""}"><span class="dot" style="background:var(--blue)"></span>
        <span>Scission à <span class="t">${formatTime(s)}</span> <small>· rien n'est supprimé</small></span><span class="spacer"></span>
        <button class="btn small" data-m="goto" data-t="${s}">Voir</button><button class="btn small" data-m="unsplit" data-t="${s}">Retirer</button></li>`).join("")}
    </ul>` : `<p class="ann-empty" style="padding:8px">Aucune coupe. Sélectionnez une plage (glisser sur la timeline, ou <b>I</b>/<b>O</b>), ou scindez au curseur puis supprimez un segment.</p>`}
    <div class="msum"><span>Durée d'origine</span><b>${dur.toFixed(2)} s</b><span>Après coupe</span><b>${resDur.toFixed(2)} s</b><span>Segments conservés</span><b>${kept.length}</b></div>
    ${d.impacts?.length ? `<h4>Effets prévus (d'après la timeline HyperFrames)</h4>${checksList(d.impacts)}` : ""}
    <button class="btn primary" data-m="render" ${d.removed.length && !S.job ? "" : "disabled"}>Générer le MP4 monté</button>
    ${S.job ? `<div><div class="progress"><div style="width:${Math.round((S.job.progress ?? 0) * 100)}%"></div></div><small>${esc(S.job.phase ?? "")}…</small></div>` : ""}
    ${derived.length ? `<h4>MP4 montés depuis ce rendu</h4><ul class="mlist">${derived.map((m) => `<li><span class="dot" style="background:${m.report?.ok ? "var(--green)" : "var(--amber)"}"></span>
      <span>${esc(m.file.split("/").pop())} <small>${m.media.duration.toFixed(2)} s</small></span><span class="spacer"></span><button class="btn small" data-m="open" data-v="${esc(m.id)}">Ouvrir</button></li>`).join("")}</ul>` : ""}
  </div>`;
}

function montageReportView(v) {
  const base = S.versions.find((b) => b.id === v.derivedFrom);
  const r = v.report;
  return `<div class="montage">
    <div class="notice cut"><b>MP4 monté</b> (coupe vidéo) dérivé de <code>${esc(base?.file ?? v.derivedFrom)}</code>.<br>Le code source HyperFrames <b>n'a pas été modifié</b> : un nouveau rendu HyperFrames ne contiendra pas ces coupes tant qu'elles ne sont pas reportées dans le code.</div>
    <div class="msum"><span>Fichier</span><b style="font-size:12px">${esc(v.file)}</b><span>Durée</span><b>${(r?.durationBefore ?? base?.media?.duration ?? 0).toFixed(2)} s → ${v.media.duration.toFixed(2)} s</b><span>Supprimé</span><b>${(v.edl?.removed ?? []).map((x) => `${formatTime(x.start)}→${formatTime(x.end)}`).join(", ")}</b></div>
    <div class="mrow">
      ${base && !base.missing ? `<button class="btn small" data-m="open" data-v="${esc(base.id)}">Ouvrir l'original</button><button class="btn small" data-m="resume">Reprendre ce montage</button>` : ""}
      <button class="btn small danger" data-m="delete-version">Supprimer ce MP4 monté</button>
    </div>
    ${r ? `<h4>Vérification ${r.ok ? "✓" : "✗"} ${r.warnings ? `· ${r.warnings} point(s) d'attention` : ""}</h4>${checksList(r.checks)}
      ${(r.joints ?? []).map((j) => `<div><h4>Raccord ${j.index} · ${formatTime(j.at)} (source f${j.srcBefore} | f${j.srcAfter})</h4>
        ${j.image ? `<img class="joint-img" alt="Images autour du raccord ${j.index}" src="${api.montageFileUrl(S.project.id, j.image)}" />` : ""}
        <button class="btn small" data-m="goto" data-t="${Math.max(0, j.at - 1)}">Voir le raccord</button></div>`).join("")}` : `<p>Pas de rapport de vérification.</p>`}
  </div>`;
}

const checksList = (checks) => `<ul class="checks">${checks.map((c) => `<li class="${c.level}"><span class="i">${c.level === "ok" ? "✓" : c.level === "warn" ? "!" : "✗"}</span><span>${esc(c.label)}<small>${esc(c.detail)}</small></span></li>`).join("")}</ul>`;

function segmentAtCursor() {
  const d = S.draft; if (!d?.splits?.length || !S.version) return null;
  const edges = [0, ...d.splits, S.version.media.duration];
  for (let i = 0; i < edges.length - 1; i++) if (S.time >= edges[i] - 1e-6 && S.time < edges[i + 1] - 1e-6) return { start: edges[i], end: edges[i + 1] };
  return null;
}

async function montageOp(op) {
  const v = S.version;
  if (!v || v.kind !== "render") { toast("Les coupes se préparent sur un rendu HyperFrames d'origine.", { error: true }); return; }
  try {
    S.draft = await api.draftOp(S.project.id, v.id, op);
    if (op.type === "delete") { setSelection(null); S.selectedCut = null; }
    if (op.type === "restore" || op.type === "unsplit") S.selectedCut = null;
    updateTimeline(); renderMontage();
  } catch (e) { toast(e.message, { error: true }); }
}

async function onMontageClick(e) {
  const b = e.target.closest("[data-m]"); if (!b || b.disabled) return;
  const m = b.dataset.m;
  if (m === "split") return montageOp({ type: "split", t: S.time });
  if (m === "delete") return deleteSelectionCut();
  if (m === "undo" || m === "redo" || m === "reset") return montageOp({ type: m });
  if (m === "restore") return montageOp({ type: "restore", start: Number(b.dataset.s), end: Number(b.dataset.e) });
  if (m === "unsplit") return montageOp({ type: "unsplit", t: Number(b.dataset.t) });
  if (m === "goto") { if (!player.paused) player.pause(); return seek(Math.max(0, Number(b.dataset.t) - 0)); }
  if (m === "open") return openVersion(b.dataset.v);
  if (m === "render") return startRender();
  if (m === "resume") {
    const v = S.version;
    await openVersion(v.derivedFrom);
    await montageOp({ type: "load", edl: v.edl });
    setTab("montage");
    toast("Montage rechargé dans le brouillon (réversible avec Annuler).");
    return;
  }
  if (m === "delete-version") {
    if (!confirm(`Supprimer le fichier ${S.version.file} ?\nLe rendu d'origine n'est pas touché ; ce montage pourra être régénéré depuis son brouillon.`)) return;
    const base = S.version.derivedFrom;
    try {
      await api.deleteVersion(S.project.id, S.version.id);
      const data = await api.project(S.project.id); S.versions = data.versions; renderVersionSelect();
      await openVersion(base);
      toast("MP4 monté supprimé. Ses annotations restent dans le fichier d'annotations.");
    } catch (err) { toast(err.message, { error: true }); }
  }
}

function deleteSelectionCut() {
  const r = S.selection ?? segmentAtCursor();
  if (!r) { toast("Sélectionnez d'abord une plage (glisser sur la timeline, ou I puis O)."); return; }
  if (r.end - r.start >= duration() - 1e-6) { toast("Impossible de supprimer tout le film.", { error: true }); return; }
  return montageOp({ type: "delete", start: r.start, end: r.end });
}

async function startRender() {
  const v = S.version;
  try {
    S.job = await api.renderMontage(S.project.id, v.id);
    renderMontage();
    while (S.job && S.job.state === "running") {
      await new Promise((r) => setTimeout(r, 500));
      S.job = await api.job(S.job.id);
      renderMontage();
    }
    const job = S.job; S.job = null;
    if (job.state === "error") { renderMontage(); toast(`Échec du montage : ${job.error}`, { error: true }); return; }
    const data = await api.project(S.project.id);
    S.versions = data.versions; S.annotations = await api.annotations(S.project.id);
    renderVersionSelect();
    await openVersion(job.version.id);
    setTab("montage");
    toast(`MP4 monté créé${job.version.report?.ok ? " et vérifié" : " — voir les erreurs"} · ${job.carried} annotation(s) reportée(s)`);
  } catch (e) { S.job = null; renderMontage(); toast(e.message, { error: true }); }
}

// ====================================================================== interface

function setTab(tab) {
  S.tab = tab;
  document.querySelectorAll(".tabs button").forEach((b) => { b.classList.toggle("on", b.dataset.tab === tab); b.setAttribute("aria-selected", String(b.dataset.tab === tab)); });
  $("#panel-retours").classList.toggle("hidden", tab !== "retours");
  $("#panel-montage").classList.toggle("hidden", tab !== "montage");
  updateTimeline();
}

function bindUi() {
  $("#projectSelect").onchange = (e) => openProject(e.target.value);
  $("#versionSelect").onchange = (e) => openVersion(e.target.value);
  $("#refreshBtn").onclick = async () => {
    const cur = S.version?.id;
    S.appState = await api.state();
    const data = await api.project(S.project.id);
    S.versions = data.versions; S.annotations = await api.annotations(S.project.id);
    renderVersionSelect();
    if (cur && S.versions.some((v) => v.id === cur)) { S.version = S.versions.find((v) => v.id === cur); renderAll(); }
    toast(`${S.versions.filter((v) => !v.missing).length} version(s) trouvée(s)`);
  };
  $("#playBtn").onclick = togglePlay;
  document.querySelectorAll("[data-step]").forEach((b) => b.onclick = () => {
    const s = b.dataset.step;
    if (s.endsWith("f")) stepFrames(parseInt(s, 10));
    else { if (!player.paused) player.pause(); seek(S.time + parseInt(s, 10)); }
  });
  $("#speeds").onclick = (e) => {
    const b = e.target.closest("[data-rate]"); if (!b) return;
    S.rate = Number(b.dataset.rate); player.playbackRate = S.rate;
    document.querySelectorAll("#speeds button").forEach((x) => x.classList.toggle("on", x === b));
  };
  $("#compareBtn").onclick = toggleCompare;
  $("#cmpClose").onclick = closeCompare;
  $("#cmpMode").onclick = (e) => { const b = e.target.closest("[data-mode]"); if (b) setCompareMode(b.dataset.mode); };
  $("#cmpSide").onclick = (e) => { const b = e.target.closest("[data-side]"); if (b) { S.cmpSide = b.dataset.side; renderCompare(); } };
  $("#cmpSelect").onchange = (e) => { openCompare(S.versions.find((v) => v.id === e.target.value)); e.target.blur(); };
  $("#verdict").onclick = (e) => { const act = e.target.closest("[data-act]")?.dataset.act; if (act) onVerdict(act); };
  $("#spotBtn").onclick = () => { if (S.spot) { S.spot = null; renderSpots(); } else setPointing(!S.pointing); };
  $("#fullscreenBtn").onclick = toggleFullscreen;
  document.addEventListener("fullscreenchange", () => { if (!document.fullscreenElement) setFullscreen(false); });
  $("#loopBtn").onclick = () => { S.loop = !S.loop; $("#loopBtn").classList.toggle("on", S.loop); $("#loopBtn").setAttribute("aria-pressed", String(S.loop)); if (S.loop && !S.selection) toast("Boucle : sélectionnez une plage à lire en boucle."); };
  const scrub = $("#scrub");
  scrub.addEventListener("pointerdown", (e) => {
    const at = (ev) => { const r = scrub.getBoundingClientRect(); seek(((ev.clientX - r.left) / r.width) * duration()); };
    at(e); scrub.setPointerCapture(e.pointerId);
    const mv = (ev) => at(ev);
    scrub.addEventListener("pointermove", mv);
    scrub.addEventListener("pointerup", () => scrub.removeEventListener("pointermove", mv), { once: true });
  });
  $("#zoom").oninput = (e) => timeline.setZoom(Number(e.target.value));
  $("#zoomIn").onclick = () => timeline.setZoom(timeline.zoom + 12);
  $("#zoomOut").onclick = () => timeline.setZoom(timeline.zoom - 12);
  $("#zoomFit").onclick = () => { timeline.setZoom(0); timeline.scroller.scrollLeft = 0; };
  $("#clearSel").onclick = () => setSelection(null);
  $("#addBtn").onclick = addAnnotation;
  $("#commentInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); addAnnotation(); }
    if (e.key === "Escape") { e.target.blur(); closeComposer(); }
  });
  $("#targetChips").onclick = (e) => {
    const c = e.target.closest("[data-target]"); if (!c) return;
    const id = c.dataset.target;
    const clip = currentTargets().find((x) => x.id === id);
    const set = clip?.trackKind === "audio" ? S.targetsOn : S.targetsOff;
    set.has(id) ? set.delete(id) : set.add(id);
    renderComposerTarget.last = null; renderComposerTarget();
  };
  // La saisie se déplie quand on écrit (scènes visées, bouton) et se replie si elle est vide.
  $("#commentInput").addEventListener("focus", () => { $("#composer").classList.add("open"); $("#composer").scrollIntoView({ block: "nearest" }); });
  document.addEventListener("click", (e) => { if (e.target.isConnected && !e.target.closest("#composer")) closeComposer(); });
  $("#reposFilter").onclick = () => { S.statusFilter = "open"; renderAnnotations(); };
  $("#statusFilter").onclick = (e) => { const b = e.target.closest("[data-f]"); if (b) { S.statusFilter = b.dataset.f; renderAnnotations(); } };
  $("#allVersions").onchange = (e) => { S.allVersions = e.target.checked; renderAnnotations(); };
  $("#annList").addEventListener("click", onAnnListClick);
  $("#annList").addEventListener("change", (e) => {
    if (e.target.dataset.act === "status") patchAnnotation(e.target.closest(".ann").dataset.id, { status: e.target.value });
  });
  $("#copyClaude").onclick = copyForClaude;
  $("#exportJson").onclick = exportJson;
  document.querySelector(".tabs").onclick = (e) => { const b = e.target.closest("[data-tab]"); if (b) { setTab(b.dataset.tab); renderMontage(); } };
  $("#panel-montage").addEventListener("click", onMontageClick);
  $("#panel-montage").addEventListener("change", (e) => { if (e.target.id === "previewSkip") S.previewSkip = e.target.checked; });
  $("#banners").addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "carry") carryFromPrevious();
    if (act === "show-repos") { S.statusFilter = "repos"; setTab("retours"); renderAnnotations(); }
    if (act === "open-base") openVersion(S.version.derivedFrom);
  });
  document.addEventListener("keydown", onKey);
  window.addEventListener("beforeunload", () => saveSettingsNow());
  player.addEventListener("pause", () => saveSettingsSoon());
  requestAnimationFrame(tick);
}

function onKey(e) {
  const tag = e.target.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT" || e.target.isContentEditable) return;
  if ($("#dialog").open) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key;
  if (k === " " || k === "k" || k === "K") { e.preventDefault(); togglePlay(); }
  else if (k === "ArrowLeft") { e.preventDefault(); e.shiftKey ? (player.pause(), seek(S.time - 1)) : stepFrames(-1); }
  else if (k === "ArrowRight") { e.preventDefault(); e.shiftKey ? (player.pause(), seek(S.time + 1)) : stepFrames(1); }
  else if (k === "Home") { e.preventDefault(); seek(0); }
  else if (k === "End") { e.preventDefault(); seek(lastFrameTime()); }
  else if (k === "i" || k === "I") setSelection({ start: S.time, end: Math.max(S.time + 1 / fps(), S.selection && S.selection.end > S.time ? S.selection.end : S.time + 1 / fps()) });
  else if (k === "o" || k === "O") { const s = S.selection?.start ?? 0; const end = S.time + 1 / fps(); if (end > s) setSelection({ start: s, end }); }
  else if (k === "Escape" && S.pointing) setPointing(false);
  else if (k === "Escape" && S.fullscreen) setFullscreen(false);
  else if (k === "Escape" && S.compare) closeCompare();
  else if ((k === "c" || k === "C") && !mod) toggleCompare();
  else if ((k === "a" || k === "A") && !mod && S.compare) alternate();
  else if ((k === "p" || k === "P") && !mod) setPointing(!S.pointing);
  else if (k === "Escape") { setSelection(null); S.selectedCut = null; updateTimeline(); }
  else if (k === "ArrowUp" || k === "Enter" || k === "m" || k === "M") { e.preventDefault(); setFullscreen(false); setTab("retours"); if (!player.paused) player.pause(); $("#commentInput").focus(); }
  else if (k === "f" || k === "F") toggleFullscreen();
  else if (k === "l" || k === "L") $("#loopBtn").click();
  else if (S.tab === "montage" && (k === "s" || k === "S") && !mod) montageOp({ type: "split", t: S.time });
  else if (S.tab === "montage" && (k === "Delete" || k === "Backspace")) { e.preventDefault(); deleteSelectionCut(); }
  else if (S.tab === "montage" && mod && (k === "z" || k === "Z")) { e.preventDefault(); montageOp({ type: e.shiftKey ? "redo" : "undo" }); }
}

/**
 * Le lecteur occupe d'abord toute la page (classe .full), puis on demande le plein écran du navigateur.
 * Le volet de l'app Claude laisse cette demande sans réponse : la page pleine suffit alors.
 */
let fullscreenAsked = false;
function setFullscreen(on) {
  if (S.fullscreen === on) return;
  S.fullscreen = on;
  const stage = $("#stage"), btn = $("#fullscreenBtn");
  stage.classList.toggle("full", on);
  document.body.classList.toggle("has-full", on);
  for (const el of document.querySelectorAll(".topbar, .side, .timeline-card, .statusbar, #banners")) el.inert = on;
  btn.setAttribute("aria-label", on ? "Quitter le plein écran" : "Plein écran");
  btn.title = on ? "Quitter le plein écran (Échap)" : "Plein écran (F)";
  btn.setAttribute("aria-pressed", String(on));
  if (!on) { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); return; }
  if (fullscreenAsked || !stage.requestFullscreen) return;
  fullscreenAsked = true;
  stage.requestFullscreen()
    .then(() => { if (!S.fullscreen) return document.exitFullscreen(); })
    .catch(() => {}) // refusé : on reste en page pleine
    .finally(() => { fullscreenAsked = false; });
}
function toggleFullscreen() { setFullscreen(!S.fullscreen); }

// ====================================================================== divers

let settingsTimer = null;
function saveSettingsSoon() { clearTimeout(settingsTimer); settingsTimer = setTimeout(saveSettingsNow, 800); }
function saveSettingsNow() {
  if (!S.project || !S.version) return;
  writeHash();
  const body = JSON.stringify({ lastVersionId: S.version.id, lastTime: S.time, knownVersionIds: S.versions.map((v) => v.id) });
  navigator.sendBeacon?.(`/api/projects/${encodeURIComponent(S.project.id)}/settings`, new Blob([body], { type: "application/json" }))
    || api.saveSettings(S.project.id, JSON.parse(body)).catch(() => {});
}

function parseHash() {
  const m = /^#\/p\/([^/]+)(?:\/v\/([^/?]+))?(?:\?t=([\d.]+))?/.exec(location.hash);
  return m ? { pid: decodeURIComponent(m[1]), vid: m[2] && decodeURIComponent(m[2]), t: m[3] && Number(m[3]) } : {};
}
function writeHash() {
  if (!S.project || !S.version) return;
  history.replaceState(null, "", `#/p/${encodeURIComponent(S.project.id)}/v/${encodeURIComponent(S.version.id)}?t=${S.time.toFixed(3)}`);
}

function toast(msg, { error = false, action, onAction } = {}) {
  const t = document.createElement("div");
  t.className = `toast ${error ? "error" : ""}`;
  t.innerHTML = `<span>${esc(msg)}</span>${action ? `<button>${esc(action)}</button>` : ""}`;
  if (action) t.querySelector("button").onclick = () => { t.remove(); onAction(); };
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), action ? 7000 : 3500);
}
function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

window.__loktake = { S, player, timeline, seek, reference }; // utile au débogage et aux tests
init().catch((e) => { console.error(e); toast(e.message, { error: true }); });
