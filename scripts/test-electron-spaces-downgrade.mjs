// Espaces chiffrés : retour à une version précédente, puis retour à celle-ci (Electron, deux versions).
// La capsule garde l'enveloppe MGLSPC1 que les versions précédentes savent ouvrir ; génération et
// drapeaux sont DANS son contenu chiffré (champ que ces versions ignorent).
//   1. cette version chiffre un espace (fichiers MGLSPC2, capsule avec génération et FILES_V2, repère) ;
//   2. la version précédente (MARGINALIA_OLD_ROOT) l'ouvre sans « base endommagée », lit les écrits, en
//      modifie un et en ajoute un (fichier écrit par elle) ; elle réécrit la capsule sans génération ;
//   3. cette version rouvre : contenu de la version précédente intact, tous les écrits lisibles (le
//      fichier écrit par la version précédente aussi : elle écrit déjà du MGLSPC2) ; l'écart avec le
//      repère est signalé avec la bonne explication (version précédente, ou copie plus ancienne), une
//      fois ; capsule rescellée au-dessus du repère, fichiers toujours MGLSPC2 (le drapeau FILES_V2
//      n'a plus d'effet : un fichier de l'ancien format qui s'ouvre avec la clé de son espace est lu et
//      converti sur-le-champ, quel que soit ce drapeau) ;
//   4. ouverture suivante : sans avertissement ;
//   5. de nouveau la version précédente : tout se lit ;
//   6. une sortie notée dans la capsule (champ « r »), interrompue : la version précédente ouvre l'espace
//      sans « base endommagée » ; de retour ici, l'écrit sorti finit commun et lisible (issue si besoin).
// MARGINALIA_OLD_ROOT : dossier d'une version précédente construite (electron/, dist/, node_modules/).
// Absent : le test la construit lui-même (git archive de MARGINALIA_OLD_REF, bd0055e par défaut, dans un
// dossier temporaire, node_modules lié, npx vite build). Impossible à construire : ÉCHEC (jamais sauté).
// Prérequis : npx vite build ; Xvfb ; git. Lancer : xvfb-run -a node scripts/test-electron-spaces-downgrade.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
let OLD = process.env.MARGINALIA_OLD_ROOT ? path.resolve(process.env.MARGINALIA_OLD_ROOT) : '';
let builtOld = '';
if (!OLD) {
  const ref = process.env.MARGINALIA_OLD_REF || 'bd0055e';
  builtOld = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-old-'));
  try {
    const tar = path.join(builtOld, 'src.tar');
    execFileSync('git', ['archive', '-o', tar, ref], { cwd: ROOT, stdio: 'ignore' });
    execFileSync('tar', ['-xf', tar, '-C', builtOld], { stdio: 'ignore' });
    fs.rmSync(tar);
    fs.symlinkSync(fs.realpathSync(path.join(ROOT, 'node_modules')), path.join(builtOld, 'node_modules'));
    console.log(`Version précédente (${ref}) construite dans ${builtOld}…`);
    execFileSync('npx', ['vite', 'build'], { cwd: builtOld, stdio: 'ignore', timeout: 600000 });
    OLD = builtOld;
  } catch (e) {
    console.log(`ÉCHEC version précédente (${ref}) impossible à construire — ${e && e.message}`);
    fs.rmSync(builtOld, { recursive: true, force: true });
    process.exit(1);
  }
}
if (!fs.existsSync(path.join(OLD, 'dist', 'index.html'))) {
  console.log(`ÉCHEC MARGINALIA_OLD_ROOT (${OLD}) ne désigne pas une version précédente construite (dist/index.html absent).`);
  process.exit(1);
}
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-spaces-downgrade-'));
const UD = path.join(home, 'donnees');
const DB = path.join(UD, 'db.json');
const LIB = path.join(UD, 'library');
const ANCHOR = path.join(UD, 'spaces-anchor.json');
const PW = 'mot de passe des espaces 4471';
let app, page;
let appProc = null;
const procOf = (a) => (a ? appProc : null);
async function launch(root, extra = {}) {
  app = await electron.launch({
    executablePath: path.join(root, 'node_modules/electron/dist/electron'),
    args: ['--no-sandbox', root],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, MARGINALIA_E2E: '1', MARGINALIA_E2E_USER_DATA: UD, VITE_DEV_SERVER_URL: '', ...extra },
    timeout: 120000,
  });
  appProc = app.process(); // gardé : après un arrêt brutal, app.process() n'est plus utilisable
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 860 }).catch(() => {});
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 120000 });
  await page.evaluate(() => window.__store.getState().updateSettings({ tourDone: true, mascot: 'off' }));
}
const quit = async () => { if (app) await app.close().catch(() => {}); app = null; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const st = (fn, arg) => page.evaluate(fn, arg);
const flush = async () => { await st(() => window.__store.getState().updateSettings({})); await wait(1200); };
const db = () => JSON.parse(fs.readFileSync(DB, 'utf8'));
async function idle() {
  for (let i = 0; i < 300; i++) {
    if (!(await st(async () => (await window.marginalia.spaces.status()).busy))) return true;
    await wait(100);
  }
  return false;
}
async function uiUnlock(ws) {
  await st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), ws);
  await page.waitForSelector('[data-testid="space-locked"]');
  await page.fill('[data-testid="space-password"]', PW);
  await page.click('[data-testid="space-unlock"]');
  await page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 }).catch(() => {});
  return st(() => ({ open: window.__store.getState().unlockedSpaces.slice(), text: document.body.innerText.slice(0, 4000) }));
}
const readAll = (ids) => st(async (ids) => {
  const out = [];
  for (const id of ids) {
    try { const b = new Uint8Array(await window.marginalia.readFile(id, 'document.docx')); out.push(b[0] === 0x50 && b[1] === 0x4b); } catch (e) { out.push(String(e && e.message)); }
  }
  return out;
}, ids);

try {
  // ── 1. Cette version chiffre un espace ──
  await launch(ROOT);
  const seed = await st(async () => {
    const s = () => window.__store.getState();
    const prive = s().createWorkspace('Privé').id;
    s().navigate({ name: 'workspace', workspaceId: prive, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles(['Un', 'Deux'].map((t) => ({ name: `${t}.md`, data: new TextEncoder().encode(`# ${t}\n\nTexte ${t}.\n`).buffer })));
    const ids = s().drafts.map((d) => d.id);
    for (const id of ids) if (!s().wsItems.some((i) => i.workspaceId === prive && i.refId === id)) s().addToWorkspace(prive, null, 'draft', id);
    return { prive, drafts: ids };
  });
  await flush();
  await page.click(`[data-ws-id="${seed.prive}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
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
  const info = () => { const i = K.openCapsuleInfo(sk, seed.prive, db().sealedSpaces[seed.prive]); const j = i.bytes.toString('utf8'); i.bytes.fill(0); return { gen: i.gen, flags: i.flags, legacy: i.legacy, json: j }; };
  const i1 = info();
  ok(!i1.legacy && (i1.flags & K.FILES_V2) && fs.existsSync(ANCHOR), 'cette version : capsule avec génération et FILES_V2, repère posé', { gen: i1.gen, flags: i1.flags });
  const fmt = (id) => { const b = fs.readFileSync(path.join(LIB, id, 'document.docx')); return K.isLegacyFile(b) ? 'v1' : K.isSealed(b) ? 'v2' : 'clair'; };

  // ── 2. Version précédente ──
  await launch(OLD);
  const u2 = await uiUnlock(seed.prive);
  ok(u2.open.includes(seed.prive) && !/endommagée|illisible/.test(u2.text), 'version précédente : espace ouvert, sans « base endommagée »', u2.open.includes(seed.prive) ? '' : u2.text.slice(0, 300));
  const r2 = await readAll(seed.drafts);
  ok(r2.every((x) => x === true), 'version précédente : les écrits se lisent', r2);
  const added = await st(async ({ id, ws }) => {
    const s = () => window.__store.getState();
    s().patch('drafts', id, { title: 'Modifié par la version précédente' });
    const before = new Set(s().drafts.map((d) => d.id));
    await s().importFiles([{ name: 'Trois.md', data: new TextEncoder().encode('# Trois\n\nÉcrit par la version précédente.\n').buffer }]);
    const n = s().drafts.find((d) => !before.has(d.id)).id;
    if (!s().wsItems.some((i) => i.workspaceId === ws && i.refId === n)) s().addToWorkspace(ws, null, 'draft', n);
    return n;
  }, { id: seed.drafts[0], ws: seed.prive });
  await flush();
  await flush();
  await quit();
  const i2 = info();
  ok(i2.json.includes('Modifié par la version précédente'), 'version précédente : sa modification est dans la capsule');
  ok(fmt(added) === 'v2' && seed.drafts.every((id) => fmt(id) === 'v2'), 'fichiers sur le disque : tous MGLSPC2 (la version précédente n’écrit pas l’ancien format)', [added, ...seed.drafts].map(fmt));
  ok(i2.legacy, 'la version précédente a réécrit la capsule sans génération (attendu : elle ignore ce champ)', { legacy: i2.legacy });

  // ── 3. Retour à cette version ──
  await launch(ROOT);
  const u3 = await st(({ ws, pw }) => window.marginalia.spaces.unlock(ws, pw), { ws: seed.prive, pw: PW });
  ok(u3.ok === true && u3.capsule.includes('Modifié par la version précédente'), 'cette version rouvre : contenu de la version précédente intact', u3.ok ? '' : u3);
  ok(/version précédente de Marginalia/.test(u3.warning || ''), 'écart avec le repère signalé, avec la bonne explication', u3.warning || '(aucun avertissement)');
  ok(!/base endommagée/.test(u3.warning || ''), 'pas de fausse alarme « base endommagée »');
  ok(await idle(), 'entretien d’après déverrouillage terminé');
  const r3 = await readAll([...seed.drafts, added]);
  ok(r3.every((x) => x === true), 'tous les écrits se lisent, celui écrit par la version précédente aussi', r3);
  const i3 = info();
  ok(!i3.legacy && i3.gen > i1.gen && JSON.parse(fs.readFileSync(ANCHOR, 'utf8')).gens[seed.prive].n === i3.gen, 'capsule rescellée au-dessus du repère, repère à jour', { gen: i3.gen, flags: i3.flags });
  ok(fmt(added) === 'v2' && seed.drafts.every((id) => fmt(id) === 'v2'), 'fichiers toujours MGLSPC2', [added, ...seed.drafts].map(fmt));
  await quit();

  // ── 4. Ouverture suivante ──
  await launch(ROOT);
  const u4 = await st(({ ws, pw }) => window.marginalia.spaces.unlock(ws, pw), { ws: seed.prive, pw: PW });
  ok(u4.ok === true && !u4.warning, 'ouverture suivante : sans avertissement', u4.warning || '');
  await quit();

  // ── 5. Et de nouveau la version précédente : toujours lisible ──
  await launch(OLD);
  const u5 = await uiUnlock(seed.prive);
  ok(u5.open.includes(seed.prive), 'version précédente, deuxième fois : espace ouvert');
  const r5 = await readAll([...seed.drafts, added]);
  ok(r5.every((x) => x === true), 'version précédente : tous les écrits se lisent', r5);
  await quit();

  // ── 6. Capsule qui porte une sortie notée (champ « r »), puis la version précédente ──
  const d2 = seed.drafts[1];
  await launch(ROOT, { MARGINALIA_E2E_CRASH_AT: 'move-tmp' });
  await uiUnlock(seed.prive);
  await idle();
  await st(({ ws, id }) => {
    const s = window.__store.getState();
    for (const it of s.wsItems.filter((i) => i.workspaceId === ws && i.refId === id)) s.removeFromWorkspace(it.id);
  }, { ws: seed.prive, id: d2 });
  await st(() => window.__store.getState().updateSettings({})).catch(() => {});
  const proc6 = procOf(app);
  for (let i = 0; i < 100 && proc6 && proc6.exitCode === null && !proc6.signalCode; i++) await wait(100);
  try { if (proc6) proc6.kill('SIGKILL'); } catch {}
  app = null;
  const raw6 = K.openCapsuleInfo(sk, seed.prive, db().sealedSpaces[seed.prive]);
  raw6.bytes.fill(0);
  ok(!!raw6.released[d2] && fmt(d2) === 'v2', 'cette version : sortie notée dans la capsule (champ r), arrêt avant que le fichier ne soit rendu', { r: Object.keys(raw6.released) });
  await launch(OLD);
  const u6 = await uiUnlock(seed.prive);
  ok(u6.open.includes(seed.prive) && !/endommagée|illisible/.test(u6.text), 'version précédente : la capsule qui porte « r » s’ouvre, sans « base endommagée »', u6.open.includes(seed.prive) ? '' : u6.text.slice(0, 300));
  const r6 = await readAll([seed.drafts[0], added]);
  ok(r6.every((x) => x === true), 'version précédente : les écrits de l’espace se lisent', r6);
  await flush();
  await quit();
  await launch(ROOT);
  const u7 = await uiUnlock(seed.prive);
  ok(u7.open.includes(seed.prive) && !/endommagée/.test(u7.text), 'retour à cette version : espace ouvert', u7.open.includes(seed.prive) ? '' : u7.text.slice(0, 300));
  await idle();
  await flush();
  // La version précédente a réécrit la capsule sans « r » : la note est perdue ; l'écrit sorti reste
  // scellé (ou elle l'a rendu elle-même). Issue : remis dans l'espace, puis retiré.
  if (fmt(d2) !== 'clair') {
    await st(({ ws, id }) => window.__store.getState().addToWorkspace(ws, null, 'draft', id), { ws: seed.prive, id: d2 });
    await flush();
    await flush();
    await idle();
    await st(({ ws, id }) => {
      const s = window.__store.getState();
      for (const it of s.wsItems.filter((i) => i.workspaceId === ws && i.refId === id)) s.removeFromWorkspace(it.id);
    }, { ws: seed.prive, id: d2 });
    await flush();
    await flush();
    await idle();
  }
  const r7 = await readAll([d2]);
  ok(fmt(d2) === 'clair' && r7[0] === true, 'l’écrit sorti finit commun et lisible (issue si besoin)', { fmt: fmt(d2), r7 });
  await quit();
  sk.fill(0);
} catch (e) {
  console.log('ÉCHEC exception — ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  await quit();
  fs.rmSync(home, { recursive: true, force: true });
  if (builtOld) fs.rmSync(builtOld, { recursive: true, force: true });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
