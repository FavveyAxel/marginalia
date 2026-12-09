// Espaces chiffrés : un fichier qu'on ne peut pas lire n'arrête que son élément (Electron, de bout en bout).
// Pannes d'entrée-sortie simulées (MARGINALIA_E2E_FAULT : lecture refusée, EBUSY), pas des arrêts :
//   1. un écrit sort de l'espace alors que son fichier est illisible : l'enregistrement se fait quand même
//      (le reste est écrit), l'écrit n'a plus de propriétaire mais reste noté « à déplacer » dans la base
//      (spacePending) et son fichier reste scellé, lisible depuis l'interface ; la personne est prévenue
//      avec le titre de l'écrit ; panne passagère : l'enregistrement suivant finit le déplacement (la
//      sortie est notée dans la capsule, avec l'empreinte du fichier : la panne frappe la 2e lecture) ;
//   2. panne qui dure jusqu'à la fermeture (aucune lecture du fichier, donc aucune empreinte à noter) : au
//      lancement suivant, rien n'autorise de l'écrire en clair : il reste scellé, lisible espace ouvert, la
//      personne est prévenue avec l'issue (le remettre dans l'espace, puis l'en retirer), qui marche ;
//   3. retrait du chiffrement avec un fichier illisible : refusé AVANT toute écriture (l'espace reste
//      chiffré, la base n'a pas changé), la personne sait quel écrit bloque ; sans panne : retiré.
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-faults.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-spaces-faults-'));
const UD = path.join(home, 'donnees');
const DB = path.join(UD, 'db.json');
const LIB = path.join(UD, 'library');
const PW = 'mot de passe des espaces 6624';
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
const flush = async () => { await st(() => window.__store.getState().updateSettings({})); await wait(1200); };
const db = () => JSON.parse(fs.readFileSync(DB, 'utf8'));
async function idle() {
  for (let i = 0; i < 300; i++) {
    if (!(await st(async () => (await window.marginalia.spaces.status()).busy))) return true;
    await wait(100);
  }
  return false;
}
/** Déverrouillage par l'interface (le contenu de l'espace arrive dans le store). */
async function unlockApi(ws) {
  await st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), ws);
  await page.waitForSelector('[data-testid="space-locked"]');
  await page.fill('[data-testid="space-password"]', PW);
  await page.click('[data-testid="space-unlock"]');
  const ok = await page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 }).then(() => true, () => false);
  return { ok };
}
const read = (id) => st(async (id) => {
  try {
    const b = new Uint8Array(await window.marginalia.readFile(id, 'document.docx'));
    return { ok: true, pk: b[0] === 0x50 && b[1] === 0x4b };
  } catch (e) {
    return { ok: false, error: String(e && e.message) };
  }
}, id);
const bodyHas = (re) => st((src) => new RegExp(src).test(document.body.innerText), re.source);
const leave = (ws, id) => st(({ ws, id }) => { const s = window.__store.getState(); for (const it of s.wsItems.filter((i) => i.workspaceId === ws && i.refId === id)) s.removeFromWorkspace(it.id); }, { ws, id });

try {
  await launch();
  const seed = await st(async () => {
    const s = () => window.__store.getState();
    const prive = s().createWorkspace('Privé').id;
    s().navigate({ name: 'workspace', workspaceId: prive, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles(['Alpha', 'Beta', 'Gamma'].map((t) => ({ name: `${t}.md`, data: new TextEncoder().encode(`# ${t}\n\nTexte ${t}.\n`).buffer })));
    const id = (t) => s().drafts.find((d) => d.title.startsWith(t)).id;
    const ids = { a: id('Alpha'), b: id('Beta'), c: id('Gamma') };
    for (const x of Object.values(ids)) if (!s().wsItems.some((i) => i.workspaceId === prive && i.refId === x)) s().addToWorkspace(prive, null, 'draft', x);
    return { prive, ...ids };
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
  const file = (id) => path.join(LIB, id, 'document.docx');
  const sealedFor = (id, ws) => { const b = fs.readFileSync(file(id)); return K.isSealed(b) && b.subarray(8, 16).equals(K.markOf(sk, ws)); };
  ok([seed.a, seed.b, seed.c].every((id) => sealedFor(id, seed.prive)), 'préparation : trois écrits scellés dans l’espace');

  // ── 1. Sortie de l'espace, fichier illisible une fois (panne passagère) ──
  // 1re lecture : l'empreinte notée dans la capsule ; 2e : la sortie elle-même, qui échoue une fois.
  await launch({ MARGINALIA_E2E_FAULT: `read:${seed.a}${path.sep}document.docx#2` });
  ok((await unlockApi(seed.prive)).ok === true, 'espace ouvert');
  await idle();
  await leave(seed.prive, seed.a);
  await st(() => window.__store.getState().createWorkspace('Travail commun après la panne'));
  await flush();
  await flush();
  ok(await bodyHas(/pas encore pu changer de place : « Alpha »\. Un de ses fichiers ne peut pas être lu pour l’instant \(EBUSY\)\. Rien n’est perdu/), 'la personne est prévenue, avec le titre de l’écrit et la vraie cause', await st(() => document.body.innerText.match(/[^\n]*changer de place[^\n]*/g)));
  ok(!(await bodyHas(/Enregistrement impossible/)), 'pas d’« Enregistrement impossible » : l’enregistrement s’est fait');
  ok(db().workspaces.some((w) => w.name === 'Travail commun après la panne'), 'le reste de l’enregistrement est sur le disque');
  ok(sealedFor(seed.a, seed.prive) && !db().spaceOwners[seed.a] && (db().spacePending || []).includes(seed.a), 'l’écrit qui n’a pas pu sortir : fichier toujours scellé, l’écrit commun et noté « en cours » dans la base (reprise après un arrêt)', { owner: db().spaceOwners[seed.a], pending: db().spacePending });
  const r1 = await read(seed.a);
  ok(r1.ok && r1.pk, 'il reste lisible pendant que l’espace est ouvert', r1);
  // Enregistrement suivant : la panne est passée, l'écrit sort.
  await st((id) => window.__store.getState().patch('drafts', id, { title: 'Beta modifié' }), seed.b);
  await flush();
  await flush();
  ok(!K.isSealed(fs.readFileSync(file(seed.a))) && !db().spaceOwners[seed.a], 'enregistrement suivant : l’écrit est sorti (commun, lisible sur le disque)');
  const r1b = await read(seed.a);
  ok(r1b.ok && r1b.pk, 'et il se lit', r1b);
  await quit();

  // ── 2. Panne qui dure jusqu'à la fermeture ──
  await launch({ MARGINALIA_E2E_FAULT: `read:${seed.b}${path.sep}document.docx` });
  ok((await unlockApi(seed.prive)).ok === true, 'espace ouvert');
  await idle();
  await leave(seed.prive, seed.b);
  await flush();
  await flush();
  ok(await bodyHas(/pas encore pu changer de place : « Beta modifié »/), 'prévenue, avec le titre', await st(() => document.body.innerText.match(/[^\n]*changer de place[^\n]*/g)));
  ok(sealedFor(seed.b, seed.prive), 'l’écrit reste scellé dans l’espace');
  await quit();
  await launch();
  await st(() => { window.__said = []; window.__store.subscribe((s) => { for (const t of s.toasts) if (!window.__said.includes(t.message)) window.__said.push(t.message); }); });
  ok((await unlockApi(seed.prive)).ok === true, 'lancement suivant, sans panne : espace ouvert');
  await idle();
  await flush();
  ok(sealedFor(seed.b, seed.prive) && !db().spaceOwners[seed.b], 'au déverrouillage : aucune empreinte notée, l’écrit reste scellé (commun)');
  const r2 = await read(seed.b);
  ok(r2.ok && r2.pk, 'et il se lit, l’espace ouvert', r2);
  const said2 = await page.waitForFunction(() => (window.__said || []).find((m) => /reste chiffré/.test(m)), null, { timeout: 10000 }).then((h) => h.jsonValue(), () => null);
  ok(!!said2 && /Beta modifié/.test(said2) && /remettez-le dans cet espace/.test(said2), 'la personne est prévenue, avec le titre et l’issue', said2);
  // L'issue : remis dans l'espace, puis retiré de nouveau (fichier lisible cette fois : sortie notée).
  await st(({ ws, id }) => window.__store.getState().addToWorkspace(ws, null, 'draft', id), { ws: seed.prive, id: seed.b });
  await flush();
  await flush();
  await leave(seed.prive, seed.b);
  await flush();
  await flush();
  await idle();
  ok(!K.isSealed(fs.readFileSync(file(seed.b))) && !db().spaceOwners[seed.b], 'issue : remis dans l’espace puis retiré, l’écrit est sorti (en clair)');
  const r2b = await read(seed.b);
  ok(r2b.ok && r2b.pk, 'et il se lit', r2b);
  await quit();

  // ── 3. Retrait du chiffrement avec un fichier illisible ──
  await launch({ MARGINALIA_E2E_FAULT: `read:${seed.c}${path.sep}document.docx` });
  ok((await unlockApi(seed.prive)).ok === true, 'espace ouvert');
  await idle();
  const dbBefore = fs.readFileSync(DB, 'utf8');
  await page.click(`[data-ws-id="${seed.prive}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Retirer le chiffrement…' }).click();
  await page.fill('[data-testid="space-decrypt-dialog"] [data-testid="space-password"]', PW);
  await page.click('[data-testid="space-decrypt-go"]');
  await page.waitForSelector('[data-testid="space-error"]', { timeout: 20000 });
  ok(await bodyHas(/n’a pas été retiré : un fichier ne peut pas être rendu lisible : « Gamma » \(EBUSY\)/), 'retrait refusé, la personne sait quel écrit bloque', await st(() => document.body.innerText.match(/[^\n]*pas été retiré[^\n]*/g)));
  await wait(500);
  ok(db().sealedSpaces && db().sealedSpaces[seed.prive] && JSON.parse(dbBefore).sealedSpaces[seed.prive] && sealedFor(seed.c, seed.prive), 'l’espace reste chiffré : capsule dans la base, écrit scellé');
  ok(!JSON.stringify(db().drafts || []).includes('Gamma'), 'rien du contenu de l’espace n’est passé en clair dans la base');
  await quit();
  await launch();
  ok((await unlockApi(seed.prive)).ok === true, 'sans panne : espace ouvert');
  await idle();
  await page.click(`[data-ws-id="${seed.prive}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Retirer le chiffrement…' }).click();
  await page.fill('[data-testid="space-decrypt-dialog"] [data-testid="space-password"]', PW);
  await page.click('[data-testid="space-decrypt-go"]');
  await page.waitForSelector('[data-testid="space-decrypt-dialog"]', { state: 'detached', timeout: 30000 });
  await flush();
  ok(!(db().sealedSpaces || {})[seed.prive] && !K.isSealed(fs.readFileSync(file(seed.c))), 'chiffrement retiré : plus de capsule, écrit en clair');
  await quit();
  sk.fill(0);
} catch (e) {
  console.log('ÉCHEC exception — ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  await quit();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
