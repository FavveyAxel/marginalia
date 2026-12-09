// Espaces chiffrés : dossiers orphelins de la bibliothèque laissés en clair (Electron, de bout en bout).
// Avant la 3.63, un élément créé dans un espace chiffré ouvert pouvait rester en clair, cité nulle part,
// après un arrêt brutal. On reconstitue :
//   • orph1 (deux fichiers en clair, anciens) et orph4 (un fichier) : cités nulle part → mis en quarantaine,
//     scellés sur place (jamais supprimés), contenu d'origine récupérable avec la clé ;
//   • orph2 (récent), orph3 (cité seulement par une sauvegarde quotidienne), collab (dossier réservé),
//     un écrit commun et l'écrit de l'espace : jamais touchés ;
// puis :
//   1. arrêt brutal après le premier fichier scellé : l'un scellé, l'autre en clair, rien de perdu ; la
//      quarantaine note le dossier ; reprise au déverrouillage suivant ;
//   2. une base qui cite orph1 (sauvegarde restaurée à la main) : au déverrouillage, orph1 redevient commun,
//      lisible, identique à l'origine ;
//   3. une capsule qui cite orph4 : au déverrouillage, orph4 passe à l'espace (scellé avec sa clé), lisible.
// Et aussi :
//   • restes en clair d'écritures interrompues (« nom.<pid>.<hex>.tmp », plus d'une heure) : plus rien en
//     clair au lancement, dans un dossier orphelin comme dans le dossier d'un écrit de l'espace ;
//   • la quarantaine se voit (spaces.status().quarantine, avis à l'écran) ; lire un fichier en quarantaine
//     sans la clé le dit (pas « espace verrouillé ») ;
//   • sortie de quarantaine : copie abîmée sur le disque avant sa relecture → refusée, rien de perdu,
//     reprise ensuite ; un dossier cité par la corbeille de la base commune est rendu ; « Rendre
//     lisibles » (Réglages › Quarantaine chiffrée, mot de passe) sans déverrouiller d'espace ;
//   • fichier modifié entre le premier tri et son verrou (MARGINALIA_E2E_FAULT=touch) : laissé en clair,
//     intact, le dossier n'est pas noté en quarantaine ; mis en quarantaine au lancement suivant ;
//   • profil sans clés des espaces mais avec une quarantaine : « clés introuvables », nouveau mot de
//     passe refusé ; mot de passe ET clé de secours perdus : « Mettre de côté » (Réglages, case à cocher)
//     déplace les dossiers, sans rien supprimer, dans un dossier daté nommé à l'écran, et vide la liste.
// L'entretien d'après déverrouillage se fait en arrière-plan (spaces.status().busy).
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-orphans.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-spaces-orphans-'));
const UD = path.join(home, 'donnees');
const DB = path.join(UD, 'db.json');
const LIB = path.join(UD, 'library');
const QFILE = path.join(UD, 'quarantaine.json');
const PW = 'mot de passe des espaces 3390';
const Q = '#quarantaine';
const MARK = 'ORPHELIN-SECRET-ZQ71';
const AGE = { MARGINALIA_E2E_ORPHAN_AGE_MS: '600000' }; // 10 min (1 h dans l'app)
let app, page;
async function launch(extraEnv = {}) {
  app = await electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    args: ['--no-sandbox', ROOT],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, MARGINALIA_E2E: '1', MARGINALIA_E2E_USER_DATA: UD, VITE_DEV_SERVER_URL: '', ...AGE, ...extraEnv },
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
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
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
const status = () => st(() => window.marginalia.spaces.status());
const unlockApi = (ws) => st(({ ws, pw }) => window.marginalia.spaces.unlock(ws, pw), { ws, pw: PW });
const readApi = (id, f = 'document.docx') => st(async ({ id, f }) => {
  try { return { ok: true, b: Array.from(new Uint8Array(await window.marginalia.readFile(id, f))) }; } catch (e) { return { ok: false, error: String(e && e.message) }; }
}, { id, f });
const old = new Date(Date.now() - 2 * 86400000);
function plant(id, rel, text, when = old) {
  const f = path.join(LIB, id, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const buf = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from(text + ' ' + crypto.randomBytes(8).toString('hex'))]);
  fs.writeFileSync(f, buf);
  fs.utimesSync(f, when, when);
  return { f, id, rel, h: sha(buf) };
}
const headIs = (f, mark) => { const b = fs.readFileSync(f); return K.isSealed(b) && b.subarray(8, 16).equals(mark); };
const plainHas = (f) => fs.readFileSync(f).includes(Buffer.from(MARK));

try {
  // ── Préparation : un écrit commun, un écrit dans « Privé » chiffré ──
  await launch();
  const seed = await st(async () => {
    const s = () => window.__store.getState();
    await s().importFiles([{ name: 'Commun.md', data: new TextEncoder().encode('# Commun\n\nTexte commun.\n').buffer }]);
    const common = s().drafts[0].id;
    const prive = s().createWorkspace('Privé').id;
    s().navigate({ name: 'workspace', workspaceId: prive, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles([{ name: 'Journal.md', data: new TextEncoder().encode('# Journal\n\nTexte du journal.\n').buffer }]);
    const d = s().drafts.find((x) => x.id !== common);
    if (!s().wsItems.some((i) => i.workspaceId === prive && i.refId === d.id)) s().addToWorkspace(prive, null, 'draft', d.id);
    return { prive, draft: d.id, common };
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

  // ── Dossiers plantés ──
  const o1a = plant('orph1', 'document.docx', MARK + ' un');
  const o1b = plant('orph1', 'versions/2025-01-01.docx', MARK + ' un-version');
  const o4 = plant('orph4', 'document.docx', MARK + ' quatre');
  const o2 = plant('orph2', 'document.docx', MARK + ' deux (récent)', new Date());
  const o3 = plant('orph3', 'document.docx', MARK + ' trois (sauvegarde)');
  const oc = plant('collab', 'memoire-x.json', MARK + ' collab');
  const daily = path.join(UD, 'backups', 'quotidienne-2026-12-01.json');
  fs.mkdirSync(path.dirname(daily), { recursive: true });
  fs.writeFileSync(daily, JSON.stringify({ ...db(), drafts: [...db().drafts, { ...db().drafts[0], id: 'orph3', title: 'Ancien' }] }));
  const commonFile = path.join(LIB, seed.common, 'document.docx');
  const commonHash = sha(fs.readFileSync(commonFile));
  const untouched = () => [o2, o3, oc].every((o) => sha(fs.readFileSync(o.f)) === o.h) && sha(fs.readFileSync(commonFile)) === commonHash;
  const sk = await K.unlock(db().spaceKeys, PW);
  const qmark = K.markOf(sk, Q);
  const recovers = (o) => { const b = fs.readFileSync(o.f); try { return sha(K.open(sk, Q, b, `${o.id}/${o.rel}`)) === o.h; } catch { return false; } };

  // ── Sans déverrouillage : rien ne bouge (clé absente) ──
  await launch();
  await wait(1500);
  ok(plainHas(o1a.f) && plainHas(o4.f) && !fs.existsSync(QFILE), 'espace verrouillé : aucun balayage (la clé n’est pas là)');
  await quit();

  // ── 1. Arrêt brutal après le premier fichier scellé ──
  ok(await launchToCrash('orphan-sealed', () => unlockApi(seed.prive)), 'arrêt brutal après le premier fichier mis en quarantaine');
  const q1 = [o1a, o1b, o4].filter((o) => headIs(o.f, qmark));
  const p1 = [o1a, o1b, o4].filter((o) => sha(fs.readFileSync(o.f)) === o.h);
  ok(q1.length === 1 && p1.length === 2, 'après l’arrêt : un fichier scellé, les autres intacts en clair', { scellés: q1.map((o) => o.rel), clairs: p1.length });
  ok(q1.every(recovers), 'le fichier scellé rend exactement son contenu d’origine (clé maîtresse)');
  ok(JSON.parse(fs.readFileSync(QFILE, 'utf8')).ids.includes(q1[0].id), 'la quarantaine note le dossier avant d’y sceller quoi que ce soit');
  ok(untouched(), 'dossiers récents, cités par une sauvegarde, réservés, écrit commun : intacts');

  // Restes en clair d'écritures interrompues : dans orph1, et dans le dossier de l'écrit de l'espace.
  const t1 = plant('orph1', 'document.docx.4242.0a1b2c3d.tmp', MARK + ' reste-orphelin');
  const t2 = plant(seed.draft, 'document.docx.4242.0d1e2f3a.tmp', MARK + ' reste-espace');

  // ── Reprise : balayage complet ──
  await launch();
  const r1 = await unlockApi(seed.prive);
  ok(r1.ok === true, 'déverrouillage');
  ok(await idle(), 'entretien d’après déverrouillage terminé');
  ok([o1a, o1b, o4].every((o) => headIs(o.f, qmark) && !plainHas(o.f)), 'orph1 et orph4 : tous leurs fichiers scellés, plus rien en clair');
  ok([o1a, o1b, o4].every(recovers), 'contenu d’origine récupérable, octet pour octet');
  ok(fs.existsSync(path.join(LIB, 'orph1')) && fs.existsSync(path.join(LIB, 'orph4')), 'aucun dossier supprimé');
  ok(Math.abs(fs.statSync(o1a.f).mtimeMs - old.getTime()) < 2000, 'date du fichier conservée');
  ok(untouched(), 'dossiers récents, cités par une sauvegarde, réservés, écrit commun : toujours intacts');
  ok(JSON.stringify(JSON.parse(fs.readFileSync(QFILE, 'utf8')).ids) === JSON.stringify(['orph1', 'orph4']), 'quarantaine : orph1 et orph4', fs.readFileSync(QFILE, 'utf8'));
  const spaceRead = await readApi(seed.draft);
  const commonRead = await readApi(seed.common);
  ok(spaceRead.ok && commonRead.ok, 'l’écrit de l’espace et l’écrit commun se lisent');
  const tmpLeft = fs.readdirSync(path.join(LIB, 'orph1'), { recursive: true }).filter((n) => String(n).endsWith('.tmp'));
  ok(tmpLeft.length === 0, 'aucun fichier temporaire laissé', tmpLeft);
  const leftPlain = [t1, t2].filter((t) => fs.existsSync(t.f) && plainHas(t.f));
  ok(leftPlain.length === 0, 'restes d’écriture en clair (dossier orphelin, dossier d’un écrit de l’espace) : plus rien en clair', leftPlain.map((t) => t.rel));
  const st1 = await status();
  ok(st1.quarantine === 2 && !st1.keysLost, 'la quarantaine se voit : spaces.status().quarantine', st1);
  ok(await page.waitForFunction(() => document.body.innerText.includes('quarantaine chiffrée'), null, { timeout: 10000 }).then(() => true, () => false), 'avis à l’écran : dossiers mis en quarantaine');
  await quit();

  // ── 2. Une base qui cite orph1 : rendu commun ──
  {
    const d = db();
    d.drafts.push({ ...d.drafts.find((x) => x.id === seed.common), id: 'orph1', title: 'Orphelin retrouvé' });
    fs.writeFileSync(DB, JSON.stringify(d));
  }
  await launch();
  const before = await readApi('orph1');
  ok(!before.ok && /quarantaine chiffrée/.test(before.error || '') && !/verrouillé :/.test(before.error || ''), 'cité par la base, clé absente : pas encore lisible, et le message dit pourquoi', (before.error || '').replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  await quit();
  // Copie rendue abîmée sur le disque avant sa relecture : sortie refusée, rien de perdu.
  await launch({ MARGINALIA_E2E_FAULT: `tmpflip:${path.sep}orph1${path.sep}` });
  ok((await unlockApi(seed.prive)).ok, 'déverrouillage (copie abîmée simulée)');
  ok(await idle(), 'entretien terminé');
  ok([o1a, o1b].every((o) => headIs(o.f, qmark) && recovers(o)), 'relecture fausse : les fichiers restent en quarantaine, intacts');
  ok(JSON.parse(fs.readFileSync(QFILE, 'utf8')).ids.includes('orph1'), 'orph1 toujours noté en quarantaine');
  ok(fs.readdirSync(path.join(LIB, 'orph1'), { recursive: true }).every((n) => !String(n).endsWith('.mglr.tmp')), 'aucune copie abîmée laissée');
  await quit();
  await launch();
  ok((await unlockApi(seed.prive)).ok, 'déverrouillage');
  ok(await idle(), 'entretien terminé');
  const back = await readApi('orph1');
  ok(back.ok && sha(Buffer.from(back.b)) === o1a.h, 'orph1 rendu commun : lisible, identique à l’origine');
  ok(sha(fs.readFileSync(o1a.f)) === o1a.h && sha(fs.readFileSync(o1b.f)) === o1b.h, 'sur le disque : ses deux fichiers d’origine, en clair (comme tout écrit commun)');
  ok(JSON.stringify(JSON.parse(fs.readFileSync(QFILE, 'utf8')).ids) === JSON.stringify(['orph4']), 'orph1 a quitté la quarantaine');
  await quit();

  // ── 3. Une capsule qui cite orph4 : passé à l'espace ──
  {
    const d = db();
    const info = K.openCapsuleInfo(sk, seed.prive, d.sealedSpaces[seed.prive]);
    const c = JSON.parse(info.bytes.toString('utf8'));
    c.drafts.push({ ...c.drafts.find((x) => x.id === seed.draft), id: 'orph4', title: 'Orphelin de l’espace' });
    d.sealedSpaces[seed.prive] = K.sealCapsule(sk, seed.prive, JSON.stringify(c), { gen: info.gen + 1, flags: info.flags });
    fs.writeFileSync(DB, JSON.stringify(d));
  }
  await launch();
  const u3 = await unlockApi(seed.prive);
  ok(u3.ok && !u3.warning && u3.capsule.includes('Orphelin de l’espace'), 'capsule qui cite orph4 : ouverte');
  ok(await idle(), 'entretien terminé');
  const r4 = await readApi('orph4');
  ok(r4.ok && sha(Buffer.from(r4.b)) === o4.h, 'orph4 passé à l’espace : lisible, identique à l’origine');
  ok(headIs(o4.f, K.markOf(sk, seed.prive)) && !plainHas(o4.f), 'sur le disque : scellé avec la clé de l’espace, jamais en clair');
  ok(!fs.existsSync(QFILE), 'quarantaine vide : fichier retiré');
  await quit();

  // ── 4. Cité par la corbeille de la base commune : rendu ──
  const o5 = plant('orph5', 'document.docx', MARK + ' cinq');
  const o6 = plant('orph6', 'document.docx', MARK + ' six');
  await launch();
  ok((await unlockApi(seed.prive)).ok, 'déverrouillage (orph5, orph6 mis en quarantaine)');
  ok(await idle(), 'entretien terminé');
  ok(headIs(o5.f, qmark) && headIs(o6.f, qmark), 'orph5 et orph6 en quarantaine');
  await quit();
  {
    const d = db();
    d.trash = [...(d.trash || []), { id: 't-orph5', kind: 'draft', refId: 'orph5', title: 'Orphelin dans la corbeille', detail: '', bookId: null, deletedAt: Date.now(), changes: [], files: [{ ownerId: 'orph5', fileName: 'document.docx' }] }];
    d.drafts.push({ ...d.drafts.find((x) => x.id === seed.common), id: 'orph6', title: 'Orphelin six' });
    fs.writeFileSync(DB, JSON.stringify(d));
  }
  await launch();
  ok((await unlockApi(seed.prive)).ok, 'déverrouillage');
  ok(await idle(), 'entretien terminé');
  ok(sha(fs.readFileSync(o5.f)) === o5.h, 'cité par la corbeille commune : rendu commun, identique à l’origine');
  await quit();

  // ── 5. « Rendre lisibles » sans déverrouiller d'espace ──
  // (orph6, cité par la base, a été rendu au déverrouillage ci-dessus ; on en remet un en quarantaine.)
  const o7 = plant('orph7', 'document.docx', MARK + ' sept');
  await launch();
  ok((await unlockApi(seed.prive)).ok, 'déverrouillage (orph7 mis en quarantaine)');
  ok(await idle(), 'entretien terminé');
  await quit();
  ok(headIs(o7.f, qmark), 'orph7 en quarantaine');
  {
    const d = db();
    d.drafts.push({ ...d.drafts.find((x) => x.id === seed.common), id: 'orph7', title: 'Orphelin sept' });
    fs.writeFileSync(DB, JSON.stringify(d));
  }
  await launch();
  const bad = await st(() => window.marginalia.spaces.recover('pas le bon mot de passe'));
  ok(bad.ok === false, 'mauvais mot de passe : refusé');
  // Par l'écran Réglages (seul chemin quand plus aucun espace chiffré n'a de menu).
  await st(() => window.__store.getState().navigate({ name: 'settings' }));
  await page.waitForSelector('[data-testid="settings-quarantine"]', { timeout: 15000 });
  ok(/Un dossier en quarantaine/.test(await page.textContent('[data-testid="settings-quarantine"]')), 'Réglages : la quarantaine se voit');
  await page.click('[data-testid="settings-quarantine-open"]');
  await page.waitForSelector('[data-testid="space-quarantine"]', { timeout: 15000 });
  await page.fill('[data-testid="space-current"]', PW);
  await page.click('[data-testid="space-quarantine-go"]');
  const recToast = await page
    .waitForFunction(() => document.body.innerText.match(/\d+ fichier\(s\) rendu\(s\) lisible\(s\)[^\n]*/), null, { timeout: 15000 })
    .then((h) => h.jsonValue())
    .catch(() => null);
  ok(!!recToast, '« Rendre lisibles » depuis les Réglages, avec le mot de passe : fichiers rendus', recToast && recToast[0]);
  ok((await status()).quarantine === 0, 'quarantaine vide ensuite');
  const r7 = await readApi('orph7');
  ok(r7.ok && sha(Buffer.from(r7.b)) === o7.h, 'orph7 lisible, identique à l’origine, sans avoir ouvert d’espace');
  const st5 = await status();
  ok(st5.unlocked.length === 0, 'aucun espace ouvert pour autant', st5.unlocked);
  await quit();

  // ── 5 bis. Fichier modifié entre le premier tri et son verrou : laissé tel quel ──
  // (Ce test échoue si l'on retire la seconde vérification de l'âge, sous le verrou.)
  const o8 = plant('orph8', 'document.docx', MARK + ' huit');
  await launch({ MARGINALIA_E2E_FAULT: `touch:${path.sep}orph8${path.sep}` });
  ok((await unlockApi(seed.prive)).ok, 'déverrouillage (orph8 modifié pendant le balayage)');
  ok(await idle(), 'entretien terminé');
  ok(plainHas(o8.f) && !headIs(o8.f, qmark), 'fichier modifié entre-temps : pas scellé, laissé en clair');
  ok(!fs.existsSync(QFILE) || !JSON.parse(fs.readFileSync(QFILE, 'utf8')).ids.includes('orph8'), 'le dossier n’est pas noté en quarantaine', fs.existsSync(QFILE) ? fs.readFileSync(QFILE, 'utf8') : '');
  ok((await status()).quarantine === 0, 'aucune quarantaine annoncée');
  await quit();
  fs.utimesSync(o8.f, old, old);
  await launch();
  ok((await unlockApi(seed.prive)).ok, 'déverrouillage suivant, sans panne');
  ok(await idle(), 'entretien terminé');
  ok(headIs(o8.f, qmark) && recovers(o8), 'orph8 mis en quarantaine, contenu d’origine récupérable');
  await quit();

  // ── 6. Profil sans clés des espaces, avec une quarantaine : nouveau mot de passe refusé ──
  const UD2 = path.join(home, 'donnees2');
  fs.mkdirSync(path.join(UD2, 'library', 'orph9'), { recursive: true });
  fs.writeFileSync(path.join(UD2, 'library', 'orph9', 'document.docx'), Buffer.from('MGLSPC2\0' + 'x'.repeat(80)));
  fs.writeFileSync(path.join(UD2, 'quarantaine.json'), JSON.stringify({ v: 1, ids: ['orph9'] }));
  await launch({ MARGINALIA_E2E_USER_DATA: UD2 });
  const st6 = await status();
  ok(st6.keysLost === true && st6.quarantine === 1, 'quarantaine sans clés : présentée comme des clés introuvables', st6);
  const setup = await st(() => window.marginalia.spaces.setup('un tout nouveau mot de passe 77'));
  ok(setup.ok === false && /introuvables/.test(setup.error || ''), 'choisir un nouveau mot de passe : refusé (la quarantaine deviendrait illisible)', setup);
  // Mot de passe et clé de secours perdus : sortie délibérée, confirmée, sans suppression.
  const q9 = fs.readFileSync(path.join(UD2, 'library', 'orph9', 'document.docx'));
  await st(() => window.__store.getState().navigate({ name: 'settings' }));
  await page.waitForSelector('[data-testid="settings-quarantine-aside"]', { timeout: 15000 });
  await page.click('[data-testid="settings-quarantine-aside"]');
  await page.waitForSelector('[data-testid="settings-quarantine-aside-confirm"]');
  ok(await page.isDisabled('[data-testid="settings-quarantine-aside-go"]'), 'mettre de côté : impossible sans cocher la case');
  ok(fs.existsSync(path.join(UD2, 'library', 'orph9')), 'rien ne bouge avant la confirmation');
  await page.check('[data-testid="settings-quarantine-aside-understood"]');
  await page.click('[data-testid="settings-quarantine-aside-go"]');
  const asideToast = await page
    .waitForFunction(() => document.body.innerText.match(/déplacés dans : [^\n]*/), null, { timeout: 15000 })
    .then((h) => h.jsonValue())
    .catch(() => null);
  ok(!!asideToast, 'la personne voit où les dossiers sont allés', asideToast && asideToast[0]);
  const asideDirs = fs.readdirSync(UD2).filter((n) => n.startsWith('quarantaine-mise-de-cote-'));
  ok(asideDirs.length === 1 && !!asideToast && asideToast[0].includes(asideDirs[0]), 'un dossier daté, celui que le message nomme', asideDirs);
  const moved = asideDirs.length ? path.join(UD2, asideDirs[0], 'orph9', 'document.docx') : '';
  ok(!!moved && fs.existsSync(moved) && fs.readFileSync(moved).equals(q9), 'le dossier y est, octet pour octet (rien de supprimé)');
  ok(!fs.existsSync(path.join(UD2, 'library', 'orph9')) && !fs.existsSync(path.join(UD2, 'quarantaine.json')), 'bibliothèque et liste de quarantaine vidées');
  const st7 = await status();
  ok(st7.quarantine === 0 && !st7.keysLost, 'plus de quarantaine ni de « clés introuvables »', st7);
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
