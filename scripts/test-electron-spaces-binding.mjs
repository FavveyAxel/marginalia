// Espaces chiffrés : chaque fichier scellé est lié à son emplacement et à son espace (Electron).
// L'espace ouvert, on remplace sur le disque le fichier de l'écrit A par :
//   1. le fichier de l'écrit B du même espace (MGLSPC2, autre emplacement) ;
//   2. la capsule de l'espace, puis la même sans génération (même enveloppe qu'un fichier MGLSPC1) ;
//   3. le contenu de B scellé pour un autre espace, avec l'emplacement de A ;
// chaque fois : lecture refusée, et rien n'est réécrit par-dessus. L'original remis : il se lit.
// Fichiers MGLSPC1 (ancien format, sans emplacement), qui s'ouvrent avec la clé de l'espace :
//   4. dans le dossier d'un élément de l'espace (version précédente utilisée entre-temps, dossier remis
//      d'une copie) : lu, et converti aussitôt au format lié à sa place, sans question, contenu identique.
//      Risque résiduel accepté (et vérifié tel quel ici) : un AUTRE texte du même espace, à l'ancien
//      format, mis à cette place par quelqu'un qui a accès au disque, serait lu et converti de même ;
//   5. dans le dossier d'un élément COMMUN (pas en cours de déplacement ; par exemple après un passage
//      par une version précédente) : la capsule de l'espace ne cite pas cet élément, et rien ne lie un tel
//      fichier à sa place : pas lu (même l'espace ouvert ; le message dit pourquoi et l'issue), jamais
//      réécrit, jamais mis en clair, et rien n'est écrit en clair dans ce dossier tant qu'il y est ;
//      l'espace verrouillé, la lecture dit de le déverrouiller. Issue : remettre l'élément dans l'espace.
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-binding.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-spaces-binding-'));
const UD = path.join(home, 'donnees');
const DB = path.join(UD, 'db.json');
const PW = 'mot de passe des espaces 8823';
let app, page;
async function launch(extraEnv = {}) {
  app = await electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    args: ['--no-sandbox', ROOT],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, MARGINALIA_E2E: '1', MARGINALIA_E2E_USER_DATA: UD, VITE_DEV_SERVER_URL: '', ...extraEnv },
    timeout: 120000,
  });
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 860 }).catch(() => {});
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 120000 });
  await page.evaluate(() => window.__store.getState().updateSettings({ tourDone: true, mascot: 'off' }));
}
const quit = async () => { if (app) await app.close().catch(() => {}); app = null; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const st = (fn, arg) => page.evaluate(fn, arg);
const flush = async () => { await st(() => window.__store.getState().updateSettings({})); await wait(900); };
const db = () => JSON.parse(fs.readFileSync(DB, 'utf8'));
/** Entretien en arrière-plan terminé (fichier remis à sa place après une lecture). */
async function idle() {
  for (let i = 0; i < 300; i++) {
    if (!(await st(async () => (await window.marginalia.spaces.status()).busy))) return true;
    await wait(100);
  }
  return false;
}
const read = (id) => st(async (id) => {
  try {
    const b = new Uint8Array(await window.marginalia.readFile(id, 'document.docx'));
    return { ok: true, pk: b[0] === 0x50 && b[1] === 0x4b, n: b.length };
  } catch (e) {
    return { ok: false, error: String(e && e.message) };
  }
}, id);

try {
  await launch();
  const seed = await st(async () => {
    const s = () => window.__store.getState();
    const prive = s().createWorkspace('Privé').id;
    s().navigate({ name: 'workspace', workspaceId: prive, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles(['A', 'B', 'C'].map((t) => ({ name: `${t}.md`, data: new TextEncoder().encode(`# ${t}\n\nTexte ${t}.\n`).buffer })));
    const byTitle = (t) => s().drafts.find((d) => d.title === t || d.title.startsWith(t)).id;
    const [a, b, c] = ['A', 'B', 'C'].map(byTitle);
    for (const id of [a, b]) if (!s().wsItems.some((i) => i.workspaceId === prive && i.refId === id)) s().addToWorkspace(prive, null, 'draft', id);
    for (const it of s().wsItems.filter((i) => i.workspaceId === prive && i.refId === c)) s().removeFromWorkspace(it.id); // C : commun
    return { prive, a, b, c };
  });
  await flush();
  await page.click(`[data-ws-id="${seed.prive}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
  await page.waitForSelector('[data-testid="space-encrypt-dialog"]');
  await page.fill('[data-testid="space-new-password"]', PW);
  await page.fill('[data-testid="space-new-password2"]', PW);
  await page.click('[data-testid="space-encrypt-go"]');
  await page.waitForSelector('[data-testid="space-recovery"]');
  await page.check('[data-testid="space-kept"]');
  await page.click('[data-testid="space-encrypt-go"]');
  await page.waitForSelector('[data-testid="space-encrypt-dialog"]', { state: 'detached', timeout: 30000 });
  await flush();
  await flush();
  await quit();

  const sk = await K.unlock(db().spaceKeys, PW);
  const fileA = path.join(UD, 'library', seed.a, 'document.docx');
  const fileB = path.join(UD, 'library', seed.b, 'document.docx');
  const origA = fs.readFileSync(fileA);
  const origB = fs.readFileSync(fileB);
  const cap = db().sealedSpaces[seed.prive];
  const flags = K.openCapsuleInfo(sk, seed.prive, cap).flags;
  ok(K.isSealed(origA) && !K.isLegacyFile(origA) && (flags & K.FILES_V2) === K.FILES_V2, 'espace chiffré par cette version : fichiers MGLSPC2, capsule FILES_V2');
  const plainA = K.open(sk, seed.prive, origA, `${seed.a}/document.docx`);
  const plainB = K.open(sk, seed.prive, origB, `${seed.b}/document.docx`);
  const capInfo = K.openCapsuleInfo(sk, seed.prive, db().sealedSpaces[seed.prive]);

  await launch();
  const u = await st(({ ws, pw }) => window.marginalia.spaces.unlock(ws, pw), { ws: seed.prive, pw: PW });
  ok(u.ok === true, 'espace ouvert');
  const before = await read(seed.a);
  ok(before.ok && before.pk, 'écrit A lisible', before);

  const swaps = [
    ['fichier de B (autre emplacement, même espace)', origB],
    ['capsule de l’espace', Buffer.from(cap, 'base64')],
    ['capsule de l’espace sans génération', K.seal(sk, seed.prive, zlib.deflateRawSync(capInfo.bytes))],
    ['contenu de B scellé pour un autre espace, emplacement de A', K.seal(sk, 'autre-espace', plainB, `${seed.a}/document.docx`)],
  ];
  for (const [what, bytes] of swaps) {
    fs.writeFileSync(fileA, bytes);
    const r = await read(seed.a);
    ok(!r.ok, `à la place de A : ${what} → refusé`, r.ok ? r : r.error.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    await idle();
    ok(fs.readFileSync(fileA).equals(bytes), `… et rien n’a été réécrit par-dessus (${what})`);
  }
  fs.writeFileSync(fileA, origA);
  const after = await read(seed.a);
  ok(after.ok && after.pk && after.n === before.n, 'original remis : A se lit de nouveau', after);
  const b = await read(seed.b);
  ok(b.ok && b.pk, 'B n’a jamais été touché : lisible', b);

  // ── 4. MGLSPC1 dans le dossier d'un élément de l'espace : lu, converti aussitôt, sans question ──
  const legacyA = K.seal(sk, seed.prive, plainA);
  fs.writeFileSync(fileA, legacyA);
  const r4 = await read(seed.a);
  ok(r4.ok && r4.pk && r4.n === before.n, 'ancienne version de A, MGLSPC1 : lue', r4);
  ok(await idle(), 'conversion faite en arrière-plan');
  const nowA = fs.readFileSync(fileA);
  ok(K.isSealed(nowA) && !K.isLegacyFile(nowA) && K.open(sk, seed.prive, nowA, `${seed.a}/document.docx`).equals(plainA), '… convertie au format lié à sa place, contenu identique');
  // Risque résiduel accepté : un autre texte du même espace, MGLSPC1, à la place de A.
  fs.writeFileSync(fileA, K.seal(sk, seed.prive, plainB));
  const r4b = await read(seed.a);
  ok(r4b.ok && r4b.n === plainB.length, 'risque accepté : contenu de B en MGLSPC1 à la place de A est lu (rien ne lie l’ancien format à sa place)', r4b);
  await idle();
  const swapped = fs.readFileSync(fileA);
  ok(K.isSealed(swapped) && !K.isLegacyFile(swapped) && swapped.subarray(8, 16).equals(K.markOf(sk, seed.prive)), '… et converti, toujours scellé pour l’espace (jamais en clair)');
  fs.writeFileSync(fileA, origA);
  await quit();

  // ── 5. MGLSPC1 de l'espace dans le dossier d'un élément commun : refusé, jamais en clair ──
  await launch();
  ok((await st(({ ws, pw }) => window.marginalia.spaces.unlock(ws, pw), { ws: seed.prive, pw: PW })).ok === true, 'espace rouvert');
  await idle();
  const fileC = path.join(UD, 'library', seed.c, 'document.docx');
  const origC = fs.readFileSync(fileC);
  ok(!K.isSealed(origC), 'préparation : C est commun (fichier non scellé par l’espace)');
  const foreign = K.seal(sk, seed.prive, plainB);
  fs.writeFileSync(fileC, foreign);
  const r5 = await read(seed.c);
  ok(!r5.ok && /format d’avant la 3\.63/.test(r5.error || '') && /remettez-le dans cet espace/.test(r5.error || ''), 'fichier MGLSPC1 de l’espace dans un élément commun (que la capsule ne cite pas) : pas lu, même l’espace ouvert ; le message dit pourquoi et l’issue', r5);
  const w5 = await st(async (id) => {
    try {
      await window.marginalia.storeFile(id, 'apercu.txt', new TextEncoder().encode('tiré du fichier chiffré').buffer);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e && e.message) };
    }
  }, seed.c);
  ok(!w5.ok && /encore chiffré/.test(w5.error || ''), '… rien n’est écrit en clair dans ce dossier', w5.error);
  await st(() => window.__store.getState().createWorkspace('Un enregistrement de plus'));
  await flush();
  await flush();
  await idle();
  ok(fs.readFileSync(fileC).equals(foreign), '… pas réécrit, pas mis en clair (après un enregistrement et l’entretien)');
  ok(!fs.existsSync(path.join(UD, 'library', seed.c, 'apercu.txt')), '… aucun fichier en clair ajouté');
  await quit();
  await launch();
  const r5b = await read(seed.c);
  ok(!r5b.ok && /déverrouillez/.test(r5b.error || ''), 'espace verrouillé : la lecture dit quoi faire (déverrouiller)', r5b.error);
  ok(fs.readFileSync(fileC).equals(foreign), '… toujours pas réécrit');
  fs.writeFileSync(fileC, origC);
  await quit();
  capInfo.bytes.fill(0);
  sk.fill(0);
} catch (e) {
  console.log('ÉCHEC exception — ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  await quit();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
