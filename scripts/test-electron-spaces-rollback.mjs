// Espaces chiffrés : capsule plus ancienne remise à la place de la dernière (Electron, de bout en bout).
//   1. Chaque scellement de la capsule augmente sa génération (authentifiée, dans le contenu chiffré ;
//      l'enveloppe reste MGLSPC1, lisible par les versions précédentes) ; le repère spaces-anchor.json
//      (hors de la base, HMAC de la clé maîtresse) suit, après l'écriture de la base.
//   2. Une ancienne capsule remise dans db.json : au déverrouillage, avertissement visible ; la capsule est
//      rescellée au-dessus du repère (l'avertissement n'est donné qu'une fois).
//   3. Repère modifié à la main : avertissement (vérification impossible), puis repère rétabli.
//   4. Capsule sans génération (écrite par la 3.59 à 3.62), sans repère : s'ouvre, rescellée avec une
//      génération, sans avertissement ; arrêt brutal pendant ce rescellement (avant l'écriture de la base,
//      puis entre la base et le repère) : rien de perdu, la conversion reprend ou est déjà faite.
//      Avec un repère (version précédente utilisée entre-temps, ou ancienne copie) : avertissement qui dit
//      les deux possibilités, une fois.
//   5. Une restauration de sauvegarde met le repère de côté : un avertissement au déverrouillage qui suit
//      (repère absent, alors que la capsule a une génération), puis plus rien.
//   6. Base illisible, reprise automatiquement depuis db.json.bak (capsule d'une génération plus
//      ancienne) : repère mis de côté, avertissement au déverrouillage, repère refait.
//   (4, arrêt entre la base et le repère : même avertissement, une fois — indiscernable d'un repère supprimé.)
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-rollback.mjs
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
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-spaces-rollback-'));
const UD = path.join(home, 'donnees');
const DB = path.join(UD, 'db.json');
const ANCHOR = path.join(UD, 'spaces-anchor.json');
const PW = 'mot de passe des espaces 4471';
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
const anchor = () => { try { return JSON.parse(fs.readFileSync(ANCHOR, 'utf8')); } catch { return null; } };
/** Génération de la capsule écrite dans la base (ouverte avec la clé maîtresse). v2 : elle en porte une. */
let SK = null;
function capInfo(b64, ws) {
  const b = Buffer.from(b64, 'base64');
  const i = K.openCapsuleInfo(SK, ws || SEED.prive, b64);
  i.bytes.fill(0);
  return { v2: !i.legacy, gen: i.gen, flags: i.flags, envelope: b.subarray(0, 8).toString('latin1').replace(/\0/g, '') };
}
let SEED = null;
/** Lance l'app avec un arrêt brutal prévu ; rend quand le processus est mort. */
async function launchToCrash(point, action) {
  await launch({ MARGINALIA_E2E_CRASH_AT: point });
  const proc = app.process();
  const dead = new Promise((r) => (proc.exitCode !== null || proc.signalCode ? r() : proc.once('exit', r)));
  await Promise.race([action().catch(() => {}), dead]);
  await Promise.race([dead, wait(20000)]);
  const killed = proc.signalCode === 'SIGKILL';
  app = null;
  return killed;
}
/** Entretien d'après déverrouillage (en arrière-plan) terminé. */
async function idle() {
  for (let i = 0; i < 300; i++) {
    if (!(await st(async () => (await window.marginalia.spaces.status()).busy))) return true;
    await wait(100);
  }
  return false;
}
const unlockApi = (ws) => st(({ ws, pw }) => window.marginalia.spaces.unlock(ws, pw), { ws, pw: PW });

try {
  // ── Préparation : un écrit dans « Privé », chiffré par l'interface ──
  await launch();
  const seed = await st(async () => {
    const s = () => window.__store.getState();
    const prive = s().createWorkspace('Privé').id;
    s().navigate({ name: 'workspace', workspaceId: prive, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles([{ name: 'Journal.md', data: new TextEncoder().encode('# Journal\n\nTexte du journal.\n').buffer }]);
    const d = s().drafts[0];
    if (!s().wsItems.some((i) => i.workspaceId === prive && i.refId === d.id)) s().addToWorkspace(prive, null, 'draft', d.id);
    return { prive, draft: d.id };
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
  SEED = seed;
  SK = await K.unlock(db().spaceKeys, PW);

  // ── 1. Générations croissantes, repère qui suit ──
  const rename = async (t) => { await st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: seed.draft, t }); await flush(); await flush(); };
  await rename('Version-ANCIENNE');
  const g1 = capInfo(db().sealedSpaces[seed.prive]);
  const oldBlob = db().sealedSpaces[seed.prive];
  await rename('Version-RECENTE');
  const g2 = capInfo(db().sealedSpaces[seed.prive]);
  ok(g1.v2 && g2.v2 && g2.gen > g1.gen, 'capsule avec génération, qui croît à chaque scellement', { g1, g2 });
  ok(g2.envelope === 'MGLSPC1', 'enveloppe de la capsule : MGLSPC1, celle que les versions précédentes savent ouvrir', g2.envelope);
  const a2 = anchor();
  ok(a2 && a2.gens && a2.gens[seed.prive] && a2.gens[seed.prive].n === g2.gen && /^[0-9a-f]{64}$/.test(a2.gens[seed.prive].mac), 'repère hors de la base : dernière génération écrite, avec son HMAC', a2);
  ok(!JSON.stringify(a2).includes('Version-RECENTE'), 'le repère ne contient aucun contenu');
  await quit();

  // ── 2. Ancienne capsule remise dans la base ──
  const j = db();
  j.sealedSpaces[seed.prive] = oldBlob;
  fs.writeFileSync(DB, JSON.stringify(j));
  await launch();
  const r1 = await unlockApi(seed.prive);
  ok(r1.ok === true && /plus ancien/.test(r1.warning || ''), 'capsule plus ancienne que le repère : ouverte, avec un avertissement', r1.ok ? r1.warning : r1);
  ok(r1.ok && r1.capsule.includes('Version-ANCIENNE') && !r1.capsule.includes('Version-RECENTE'), 'le contenu ouvert est bien l’ancien (rien n’est inventé)');
  const toast = await page.waitForFunction(() => document.body.innerText.includes('plus ancien que la dernière version'), null, { timeout: 10000 }).then(() => true, () => false);
  ok(toast, 'avertissement affiché à l’écran');
  await idle();
  const g3 = capInfo(db().sealedSpaces[seed.prive]);
  ok(g3.v2 && g3.gen > g2.gen && anchor().gens[seed.prive].n === g3.gen, 'capsule rescellée au-dessus du repère, repère à jour', { g3, repere: anchor().gens[seed.prive].n });
  await quit();
  await launch();
  const r2 = await unlockApi(seed.prive);
  ok(r2.ok === true && !r2.warning, 'déverrouillage suivant : plus d’avertissement', r2.warning || '');
  await quit();

  // ── 3. Repère modifié à la main ──
  const a = anchor();
  a.gens[seed.prive].n += 50; // génération gonflée, HMAC d'origine
  fs.writeFileSync(ANCHOR, JSON.stringify(a));
  await launch();
  const r3 = await unlockApi(seed.prive);
  ok(r3.ok === true && /repère/.test(r3.warning || ''), 'repère altéré : contenu ouvert, avertissement (vérification impossible)', r3.ok ? r3.warning : r3);
  await idle();
  const g4 = capInfo(db().sealedSpaces[seed.prive]);
  ok(anchor().gens[seed.prive].n === g4.gen, 'repère rétabli d’après la capsule écrite', { repere: anchor().gens[seed.prive].n, capsule: g4.gen });
  await quit();
  await launch();
  const r4 = await unlockApi(seed.prive);
  ok(r4.ok === true && !r4.warning, 'ensuite : plus d’avertissement', r4.warning || '');
  await quit();

  // ── 4. Capsule à l'ancien format (MGLSPC1), arrêts brutaux pendant sa conversion ──
  const sk = SK;
  const toLegacy = () => {
    const d = db();
    const info = K.openCapsuleInfo(sk, seed.prive, d.sealedSpaces[seed.prive]);
    d.sealedSpaces[seed.prive] = K.seal(sk, seed.prive, zlib.deflateRawSync(info.bytes)).toString('base64');
    fs.writeFileSync(DB, JSON.stringify(d));
    fs.rmSync(ANCHOR, { force: true });
    return info.bytes.toString('utf8');
  };
  const legacyJson = toLegacy();
  ok(!capInfo(db().sealedSpaces[seed.prive]).v2, 'préparation : capsule sans génération, pas de repère');
  const k1 = await launchToCrash('capsule-reseal', () => unlockApi(seed.prive));
  ok(k1, 'arrêt brutal après le rescellement, avant l’écriture de la base');
  ok(!capInfo(db().sealedSpaces[seed.prive]).v2 && K.openCapsule(sk, seed.prive, db().sealedSpaces[seed.prive]) === legacyJson, 'base intacte : ancienne capsule, toujours lisible');
  const k2 = await launchToCrash('capsule-anchor', () => unlockApi(seed.prive));
  ok(k2, 'arrêt brutal après l’écriture de la base, avant le repère');
  const g5 = capInfo(db().sealedSpaces[seed.prive]);
  ok(g5.v2 && K.openCapsule(sk, seed.prive, db().sealedSpaces[seed.prive]) === legacyJson, 'base : capsule rescellée avec une génération, même contenu', g5);
  await launch();
  const r5 = await unlockApi(seed.prive);
  // Base écrite, repère pas encore : rien ne distingue cet arrêt d'un repère supprimé (capsule avec une
  // génération, sans repère) ; l'avertissement le dit, une fois, et le repère est posé.
  ok(r5.ok === true && /repère de version est absent/.test(r5.warning || '') && r5.capsule === legacyJson, 'reprise : ouverte, contenu identique ; avertissement (repère absent), comme pour un repère supprimé', r5.warning || '');
  await idle();
  ok(anchor() && anchor().gens[seed.prive].n === capInfo(db().sealedSpaces[seed.prive]).gen, 'repère posé après la conversion');
  // Une capsule MGLSPC2 (format des fichiers) n'est jamais acceptée comme capsule.
  ok((() => { try { K.openCapsuleInfo(sk, seed.prive, K.seal(sk, seed.prive, zlib.deflateRawSync(Buffer.from('{}')), `${seed.draft}/document.docx`).toString('base64')); return false; } catch { return true; } })(), 'un fichier scellé (MGLSPC2) n’est pas accepté comme capsule');
  await quit();
  // Capsule sans génération ALORS qu'un repère existe (une version précédente l'a réécrite, ou une copie
  // d'avant la 3.63 a été remise) : impossible de trancher, l'avertissement le dit.
  {
    const d = db();
    const info = K.openCapsuleInfo(sk, seed.prive, d.sealedSpaces[seed.prive]);
    d.sealedSpaces[seed.prive] = K.seal(sk, seed.prive, zlib.deflateRawSync(info.bytes)).toString('base64');
    fs.writeFileSync(DB, JSON.stringify(d));
  }
  ok(anchor() && anchor().gens[seed.prive].n > 0, 'préparation : capsule sans génération, repère présent');
  await launch();
  const r5b = await unlockApi(seed.prive);
  ok(r5b.ok === true && /version précédente de Marginalia/.test(r5b.warning || '') && /copie plus ancienne/.test(r5b.warning || ''), 'capsule sans génération avec un repère : ouverte, avertissement qui dit les deux causes possibles', r5b.ok ? r5b.warning : r5b);
  await idle();
  ok(capInfo(db().sealedSpaces[seed.prive]).gen > 0 && anchor().gens[seed.prive].n === capInfo(db().sealedSpaces[seed.prive]).gen, 'rescellée au-dessus du repère');
  await quit();
  await launch();
  const r5c = await unlockApi(seed.prive);
  ok(r5c.ok === true && !r5c.warning, 'ensuite : plus d’avertissement', r5c.warning || '');
  await quit();

  // ── 5. Restauration d'une sauvegarde : repère mis de côté, pas de faux avertissement ──
  await launch();
  const before = await unlockApi(seed.prive);
  ok(before.ok, 'espace ouvert avant la restauration');
  const backupFile = path.join(home, 'sauvegarde.json');
  fs.writeFileSync(backupFile, JSON.stringify({ ...db(), sealedSpaces: { ...db().sealedSpaces, [seed.prive]: oldBlob } }));
  await app.evaluate(({ dialog, Menu }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    dialog.showMessageBox = async () => ({ response: 0 });
    dialog.showErrorBox = (t, m) => { globalThis.__restoreError = m; };
    const find = (items) => { for (const i of items) { if (i.label === 'Restaurer une sauvegarde…') return i; if (i.submenu) { const r = find(i.submenu.items); if (r) return r; } } return null; };
    find(Menu.getApplicationMenu().items).click();
  }, backupFile);
  const moved = await (async () => { for (let i = 0; i < 100; i++) { if (!fs.existsSync(ANCHOR)) return true; await wait(200); } return false; })();
  await wait(1500);
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });
  ok(moved && fs.readdirSync(path.join(UD, 'backups')).some((n) => n.startsWith('avant-restauration-') && fs.existsSync(path.join(UD, 'backups', n, 'spaces-anchor.json'))), 'restauration : repère mis de côté avec l’état précédent', await app.evaluate(() => globalThis.__restoreError || ''));
  const r6 = await unlockApi(seed.prive);
  ok(r6.ok === true && /restauration d’une sauvegarde/.test(r6.warning || '') && r6.capsule.includes('Version-ANCIENNE'), 'après la restauration : capsule de la sauvegarde ouverte ; avertissement qui nomme la restauration', r6.ok ? r6.warning || '' : r6);
  await idle();
  await quit();
  await launch();
  const r6b = await unlockApi(seed.prive);
  ok(r6b.ok === true && !r6b.warning, 'ensuite : plus d’avertissement', r6b.warning || '');
  await quit();
  // Deux enregistrements de l'espace, ouvert par l'interface : la copie .bak garde l'avant-dernier.
  await launch();
  await st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), seed.prive);
  await page.waitForSelector('[data-testid="space-locked"]');
  await page.fill('[data-testid="space-password"]', PW);
  await page.click('[data-testid="space-unlock"]');
  await page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 });
  await idle();
  await rename('Version-6a');
  await rename('Version-6b');
  await quit();

  // ── 6. Base illisible : reprise automatique depuis db.json.bak (copie de l'écriture précédente) ──
  const bak = JSON.parse(fs.readFileSync(DB + '.bak', 'utf8'));
  const genBak = capInfo(bak.sealedSpaces[seed.prive]).gen;
  const genAnchor = anchor().gens[seed.prive].n;
  ok(genBak < genAnchor, 'préparation : la copie .bak porte une génération plus ancienne que le repère', { genBak, genAnchor });
  fs.writeFileSync(DB, '{"base coupée par un arrêt');
  await launch();
  await page.waitForFunction(() => document.body.innerText.includes('restaurée automatiquement'), null, { timeout: 15000 }).catch(() => {});
  const asideAnchor = fs.readdirSync(UD).some((n) => n.startsWith('spaces-anchor.json.avant-reprise-'));
  ok(asideAnchor && !fs.existsSync(ANCHOR), 'reprise depuis .bak : repère mis de côté (gardé, renommé)', fs.readdirSync(UD));
  const r7 = await unlockApi(seed.prive);
  // La copie .bak porte une capsule plus ancienne que le repère : c'est un retour en arrière, que rien ne
  // distingue d'une copie remise par quelqu'un ; l'avertissement le dit, une fois.
  ok(r7.ok === true && /repère de version est absent/.test(r7.warning || ''), 'déverrouillage après la reprise automatique : ouvert, avertissement (repère mis de côté)', r7.ok ? r7.warning || '' : r7);
  await idle();
  ok(anchor() && anchor().gens[seed.prive].n === capInfo(db().sealedSpaces[seed.prive]).gen, 'repère refait d’après la capsule écrite');
  sk.fill(0);
  await quit();
} catch (e) {
  console.log('ÉCHEC exception — ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  await quit();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
