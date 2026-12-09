// Espaces chiffrés : chaque fichier scellé est lié à son emplacement et à son espace (Electron).
// Espace converti (FILES_V2, d'emblée pour un espace chiffré par cette version) ; l'espace ouvert, on
// remplace sur le disque le fichier de l'écrit A par :
//   1. le fichier de l'écrit B du même espace (MGLSPC2, autre emplacement) ;
//   2. le contenu de B rescellé au format MGLSPC1 (sans emplacement) avec la bonne clé ;
//   3. la capsule de l'espace, puis la même sans génération ;
//   4. le contenu de B scellé pour un autre espace, avec l'emplacement de A ;
//   5. une ancienne version du fichier de A lui-même, MGLSPC1 ;
// chaque fois : lecture refusée, et rien n'est réécrit par-dessus. L'original remis : il se lit.
// Puis, fichier MGLSPC1 dans un espace converti (version précédente utilisée entre-temps, ou fichier
// substitué : impossible de trancher) :
//   6. sans accord (réponse « Refuser ») : refusé, le message dit comment y revenir ; rien n'est écrit ;
//   7. avec accord (« Convertir et ouvrir ») : le fichier, dans le dossier d'un élément de l'espace, est
//      converti (lié à sa place) et s'ouvre, contenu identique ;
//   8. même avec accord : un fichier de l'espace dans le dossier d'un élément COMMUN reste refusé, sans
//      question, et n'est pas réécrit.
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
    ['contenu de B rescellé en MGLSPC1 (sans emplacement)', K.seal(sk, seed.prive, plainB)],
    ['capsule de l’espace', Buffer.from(cap, 'base64')],
    ['capsule de l’espace sans génération', K.seal(sk, seed.prive, zlib.deflateRawSync(capInfo.bytes))],
    ['contenu de B scellé pour un autre espace, emplacement de A', K.seal(sk, 'autre-espace', plainB, `${seed.a}/document.docx`)],
    ['ancienne version de A, MGLSPC1', K.seal(sk, seed.prive, plainA)],
  ];
  for (const [what, bytes] of swaps) {
    fs.writeFileSync(fileA, bytes);
    const r = await read(seed.a);
    ok(!r.ok, `à la place de A : ${what} → refusé`, r.ok ? r : r.error.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    ok(fs.readFileSync(fileA).equals(bytes), `… et rien n’a été réécrit par-dessus (${what})`);
  }
  fs.writeFileSync(fileA, origA);
  const after = await read(seed.a);
  ok(after.ok && after.pk && after.n === before.n, 'original remis : A se lit de nouveau', after);
  const b = await read(seed.b);
  ok(b.ok && b.pk, 'B n’a jamais été touché : lisible', b);

  // ── 6. Fichier MGLSPC1 de A (son propre contenu) dans l'espace converti, sans accord ──
  const legacyA = K.seal(sk, seed.prive, plainA);
  fs.writeFileSync(fileA, legacyA);
  const r6 = await read(seed.a);
  ok(!r6.ok && /rouvrez l’espace/.test(r6.error), 'refusé sans accord, et le message dit comment y revenir', r6.ok ? r6 : r6.error.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  ok(fs.readFileSync(fileA).equals(legacyA), '… rien n’a été réécrit');
  await quit();

  // ── 7. Avec accord : converti sur place, ouvert ──
  await launch({ MARGINALIA_E2E_LEGACY_CONSENT: 'accept' });
  ok((await st(({ ws, pw }) => window.marginalia.spaces.unlock(ws, pw), { ws: seed.prive, pw: PW })).ok === true, 'espace rouvert');
  const r7 = await read(seed.a);
  ok(r7.ok && r7.pk && r7.n === before.n, 'avec accord : le fichier s’ouvre', r7);
  const nowA = fs.readFileSync(fileA);
  ok(K.isSealed(nowA) && !K.isLegacyFile(nowA) && K.open(sk, seed.prive, nowA, `${seed.a}/document.docx`).equals(plainA), '… converti au format lié à sa place, contenu identique');

  // ── 8. Même avec accord : fichier de l'espace dans le dossier d'un élément commun → refusé ──
  const fileC = path.join(UD, 'library', seed.c, 'document.docx');
  const origC = fs.readFileSync(fileC);
  ok(!K.isSealed(origC), 'préparation : C est commun (fichier non scellé par l’espace)');
  const foreign = K.seal(sk, seed.prive, plainB);
  fs.writeFileSync(fileC, foreign);
  const r8 = await read(seed.c);
  ok(!r8.ok, 'fichier MGLSPC1 de l’espace dans un élément commun : refusé même avec accord', r8.ok ? r8 : r8.error.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  ok(fs.readFileSync(fileC).equals(foreign), '… et pas réécrit');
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
