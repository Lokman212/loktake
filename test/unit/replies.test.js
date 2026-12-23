import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { carryAnnotations, createAnnotation, listAnnotations, replyToAnnotations, updateAnnotation } from "../../server/annotations.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../bin/loktake.js");
const v = (id) => ({ id, kind: "render", file: `renders/${id}.mp4`, media: { fps: 30, duration: 10 },
  timeline: { confidence: "probable", clips: [{ id: "a", start: id === "v1" ? 2 : 3, end: id === "v1" ? 6 : 7, depth: 0 }] } });
async function project(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "loktake-reponses-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, "hyperframes.json"), "{}");
  return { id: "p", path: dir };
}

test("une réponse passe le retour « à vérifier », sans rouvrir un retour validé", async (t) => {
  const p = await project(t);
  await createAnnotation(p, v("v1"), { kind: "instant", time: 3, comment: "Plus grand" });
  await createAnnotation(p, v("v1"), { kind: "instant", time: 4, comment: "Ok", status: "valide" });
  const r = await replyToAnnotations(p, [{ id: "lt-001", text: " Titre à 84 px " }, { id: "LT-002", text: "Rien" }, { id: "LT-009", text: "?" }, { id: "LT-001", text: "" }]);
  assert.deepEqual(r.unknown, ["LT-009", "LT-001"]);
  const [a, b] = await listAnnotations(p);
  assert.deepEqual([a.status, a.reply.text, b.status], ["a_verifier", "Titre à 84 px", "valide"]);
});

test("l'endroit pointé et la réponse suivent le retour vers le nouveau rendu", async (t) => {
  const p = await project(t);
  await createAnnotation(p, v("v1"), { kind: "range", start: 3, end: 5, comment: "Ici", targets: [{ id: "a" }], spot: { x: 0.9, y: 0.2, w: 0.5, h: 0.1, t: 4 } });
  await replyToAnnotations(p, [{ id: "LT-001", text: "Fait" }]);
  const [copy] = await carryAnnotations(p, v("v1"), v("v2"));
  assert.deepEqual(copy.spot, { x: 0.9, y: 0.2, w: 0.1, h: 0.1, t: 5 }); // cadre ramené dans l'image, décalé d'1 s
  assert.equal(copy.reply.text, "Fait");
  assert.equal("spot" in await updateAnnotation(p, copy.id, { spot: null }), false);
  await assert.rejects(updateAnnotation(p, copy.id, { spot: { x: "a", y: 1 } }), /invalide/);
});

test("loktake --repondre écrit dans le projet quand aucun serveur ne tourne", async (t) => {
  const p = await project(t);
  await createAnnotation(p, v("v1"), { kind: "instant", time: 3, comment: "Plus grand" });
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, p.path, "--port", "1", "--repondre", "LT-001", "L'entrée dure 0,8 s"]);
  assert.match(stdout, /LT-001 : réponse enregistrée, à vérifier/);
  assert.equal((await listAnnotations(p))[0].reply.text, "L'entrée dure 0,8 s");
});
