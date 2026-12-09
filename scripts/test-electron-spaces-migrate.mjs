// Espaces chiffrés : conversion des fichiers MGLSPC1 (3.59) en MGLSPC2 au déverrouillage (Electron).
// Données d'une ancienne version reconstituées : capsule MGLSPC1, fichiers MGLSPC1 (emplacement non
// authentifié), pas de repère. Puis :
//   1. arrêt brutal après l'écriture d'un fichier converti à côté de l'original (avant le renommage) ;
//   2. arrêt brutal après le renommage du 2e fichier converti (conversion à moitié faite) ;
//   3. arrêt brutal après la conversion de tous les fichiers, avant l'écriture de la base ;
//   après chaque arrêt : AUCUN fichier illisible, chacun rend exactement son contenu d'origine ;
//   4. déverrouillage normal : tout est converti, la capsule note la conversion (FILES_V2), les écrits
//      s'ouvrent dans l'app, aucun reste de fichier temporaire ;
//   5. déverrouillage suivant : rien n'est réécrit (conversion faite une seule fois) ;
//   6. pannes d'entrée-sortie qui ne sont pas des arrêts (MARGINALIA_E2E_FAULT) : lecture d'un fichier
//      refusée (EBUSY), dossier illisible, copie convertie abîmée sur le disque avant sa relecture. Aucune
//      n'est prise pour « déjà converti » : la conversion n'est PAS notée dans la capsule, les fichiers
//      restent lisibles et identiques, et tout est converti au déverrouillage suivant. (Ce test échoue si
//      l'on retire la vérification de la relecture, ou la prise en compte des erreurs de lecture.)
// La conversion se fait en arrière-plan après le déverrouillage (spaces.status().busy).
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-migrate.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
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
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-spaces-migrate-'));
const UD = path.join(home, 'donnees');
const DB = path.join(UD, 'db.json');
const LIB = path.join(UD, 'library');
const PW = 'mot de passe des espaces 5512';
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
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
function walk(dir, base = dir) {
  const out = [];
  for (const d of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) {
    const full = path.join(dir, d.name);
    if (d.isDirectory()) out.push(...walk(full, base));
    else out.push({ full, rel: path.relative(base, full).split(path.sep).join('/') });
  }
  return out;
}
/** Entretien d'après déverrouillage (en arrière-plan) terminé. */
async function idle() {
  for (let i = 0; i < 300; i++) {
    if (!(await st(async () => (await window.marginalia.spaces.status()).busy))) return true;
    await wait(100);
  }
  return false;
}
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
const unlockApi = (ws) => st(({ ws, pw }) => window.marginalia.spaces.unlock(ws, pw), { ws, pw: PW });

try {
  // ── Préparation : trois écrits dans « Privé », chiffré par l'interface ──
  await launch();
  const seed = await st(async () => {
    const s = () => window.__store.getState();
    const prive = s().createWorkspace('Privé').id;
    s().navigate({ name: 'workspace', workspaceId: prive, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    const files = ['Un', 'Deux', 'Trois'].map((t) => ({ name: `${t}.md`, data: new TextEncoder().encode(`# ${t}\n\nTexte ${t} de l’espace.\n`).buffer }));
    await s().importFiles(files);
    const ids = s().drafts.map((d) => d.id);
    for (const id of ids) if (!s().wsItems.some((i) => i.workspaceId === prive && i.refId === id)) s().addToWorkspace(prive, null, 'draft', id);
    return { prive, drafts: ids };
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

  // ── Données d'une ancienne version : capsule et fichiers MGLSPC1, pas de repère ──
  const sk = await K.unlock(db().spaceKeys, PW);
  const owned = Object.entries(db().spaceOwners).filter(([, ws]) => ws === seed.prive).map(([id]) => id);
  const plain = new Map(); // chemin → empreinte du contenu en clair
  const toLegacy = () => {
    for (const id of owned) {
      for (const f of walk(path.join(LIB, id))) {
        const buf = fs.readFileSync(f.full);
        const legacy = K.isLegacyFile(buf);
        const p = K.open(sk, seed.prive, buf, legacy ? undefined : `${id}/${f.rel}`);
        plain.set(f.full, { id, rel: f.rel, h: sha(p) });
        fs.writeFileSync(f.full, K.seal(sk, seed.prive, p)); // MGLSPC1 : sans emplacement
      }
    }
    const d = db();
    const info = K.openCapsuleInfo(sk, seed.prive, d.sealedSpaces[seed.prive]);
    d.sealedSpaces[seed.prive] = K.seal(sk, seed.prive, zlib.deflateRawSync(info.bytes)).toString('base64');
    fs.writeFileSync(DB, JSON.stringify(d));
    fs.rmSync(path.join(UD, 'spaces-anchor.json'), { force: true });
  };
  toLegacy();
  ok(plain.size >= 3 && [...plain.keys()].every((f) => K.isLegacyFile(fs.readFileSync(f))), 'préparation : fichiers de l’espace au format MGLSPC1', plain.size);

  /** État des fichiers : chacun lisible (v1 ou v2 avec son emplacement) et identique à l'origine ? */
  const check = () => {
    const r = { v1: 0, v2: 0, bad: [] };
    for (const [full, { id, rel, h }] of plain) {
      const buf = fs.readFileSync(full);
      try {
        const legacy = K.isLegacyFile(buf);
        const p = K.open(sk, seed.prive, buf, legacy ? undefined : `${id}/${rel}`);
        if (sha(p) !== h) r.bad.push(rel + ' (contenu)');
        legacy ? r.v1++ : r.v2++;
      } catch (e) {
        r.bad.push(rel + ' (' + e.message + ')');
      }
    }
    return r;
  };
  const tmps = () => owned.flatMap((id) => walk(path.join(LIB, id))).filter((f) => f.rel.endsWith('.tmp')).map((f) => f.rel);
  /** La capsule écrite note-t-elle la conversion des fichiers (FILES_V2) ? */
  const capV2 = () => {
    const i = K.openCapsuleInfo(sk, seed.prive, db().sealedSpaces[seed.prive]);
    i.bytes.fill(0);
    return (i.flags & K.FILES_V2) === K.FILES_V2;
  };

  // ── 1. Arrêt avant le renommage ──
  ok(await launchToCrash('file-upgrade-tmp', () => unlockApi(seed.prive)), 'arrêt brutal : version convertie écrite à côté, avant le renommage');
  let c = check();
  ok(c.bad.length === 0 && c.v1 === plain.size, 'après l’arrêt : tous les fichiers lisibles, originaux intacts', c);
  ok(!capV2(), 'capsule : conversion des fichiers pas notée');
  ok(tmps().length === 1 && tmps()[0].endsWith('.mgl2.tmp'), 'l’arrêt a bien eu lieu avec la version convertie à côté de l’original', tmps());

  // ── 2. Arrêt au milieu ──
  ok(await launchToCrash('file-upgrade-renamed#2', () => unlockApi(seed.prive)), 'arrêt brutal après la conversion du 2e fichier');
  c = check();
  ok(c.bad.length === 0 && c.v2 === 2 && c.v1 === plain.size - 2, 'après l’arrêt : deux fichiers convertis, les autres d’origine, tous lisibles et identiques', c);
  ok(tmps().length === 0, 'reste de l’arrêt précédent (fichier .tmp) retiré à la reprise', tmps());

  // ── 3. Arrêt après les fichiers, avant la base ──
  ok(await launchToCrash('capsule-reseal', () => unlockApi(seed.prive)), 'arrêt brutal : fichiers convertis, capsule pas encore écrite');
  c = check();
  ok(c.bad.length === 0 && c.v2 === plain.size, 'après l’arrêt : tous les fichiers convertis, lisibles et identiques', c);
  ok(!capV2(), 'base inchangée : la conversion n’y est pas encore notée');

  // ── 4. Déverrouillage normal, par l'interface ──
  await launch();
  await st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), seed.prive);
  await page.waitForSelector('[data-testid="space-locked"]');
  await page.fill('[data-testid="space-password"]', PW);
  await page.click('[data-testid="space-unlock"]');
  await page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 });
  ok(await idle(), 'entretien d’après déverrouillage terminé (en arrière-plan)');
  c = check();
  ok(c.bad.length === 0 && c.v2 === plain.size, 'conversion terminée : tous les fichiers au format MGLSPC2, identiques', c);
  ok(capV2(), 'capsule : conversion des fichiers notée (FILES_V2)');
  ok(tmps().length === 0, 'aucun fichier temporaire laissé', tmps());
  const reads = await st(async (ids) => {
    const out = [];
    for (const id of ids) { const b = new Uint8Array(await window.marginalia.readFile(id, 'document.docx')); out.push(b[0] === 0x50 && b[1] === 0x4b); }
    return out;
  }, seed.drafts);
  ok(reads.length === 3 && reads.every(Boolean), 'les trois écrits s’ouvrent dans l’app', reads);
  const titles = await st((ids) => ids.map((id) => window.__store.getState().drafts.find((d) => d.id === id)?.title || null), seed.drafts);
  ok(titles.every(Boolean), 'leur contenu de l’espace est là', titles);
  await quit();

  // ── 5. Une seule fois ──
  const snap = new Map([...plain.keys()].map((f) => [f, sha(fs.readFileSync(f))]));
  const capBefore = db().sealedSpaces[seed.prive];
  await launch();
  const r = await unlockApi(seed.prive);
  ok(r.ok === true && !r.warning, 'déverrouillage suivant : sans avertissement');
  await idle();
  ok([...snap].every(([f, h]) => sha(fs.readFileSync(f)) === h), 'déverrouillage suivant : aucun fichier réécrit');
  ok(db().sealedSpaces[seed.prive] === capBefore, 'déverrouillage suivant : capsule inchangée');
  await quit();

  // ── 6. Pannes d'entrée-sortie (pas des arrêts) pendant la conversion, une à la fois ──
  toLegacy();
  const [i0, i1, i2] = owned;
  const f0 = path.join(LIB, i0, 'document.docx');
  const sep = path.sep;
  const v1of = (id) => [...plain].filter(([, x]) => x.id === id).every(([full]) => K.isLegacyFile(fs.readFileSync(full)));
  const faults = [
    [`read:${i0}${sep}document.docx`, i0, 'fichier qu’on n’a pas pu lire (EBUSY)'],
    [`list:${sep}${i1}`, i1, 'dossier qu’on n’a pas pu lister'],
    [`tmpflip:${i2}${sep}`, i2, 'copie convertie abîmée sur le disque avant sa relecture'],
  ];
  for (const [fault, id, what] of faults) {
    await launch({ MARGINALIA_E2E_FAULT: fault });
    const u6 = await unlockApi(seed.prive);
    ok(u6.ok === true && (await idle()), `${what} : déverrouillage, entretien terminé`, u6.ok ? '' : u6);
    c = check();
    ok(c.bad.length === 0, `${what} : tous les fichiers lisibles, chacun identique à l’origine`, c);
    ok(v1of(id), `${what} : ce fichier est resté à l’ancien format, intact`);
    ok(!capV2(), `${what} : conversion PAS notée dans la capsule (sinon ce fichier serait refusé pour de bon)`);
    ok(tmps().length === 0, `${what} : aucune copie laissée`, tmps());
    const r6 = await st(async (id) => { try { const b = new Uint8Array(await window.marginalia.readFile(id, 'document.docx')); return b[0] === 0x50 && b[1] === 0x4b; } catch (e) { return String(e.message); } }, id);
    ok(r6 === true, `${what} : l’écrit s’ouvre dans l’app pendant la même session`, r6);
    await quit();
    toLegacy(); // les autres fichiers ont été convertis : tout remis à l'ancien format pour la panne suivante
  }
  await launch();
  ok((await unlockApi(seed.prive)).ok === true, 'déverrouillage suivant, sans panne');
  ok(await idle(), 'entretien terminé');
  c = check();
  ok(c.bad.length === 0 && c.v2 === plain.size, 'reprise : tous les fichiers convertis, identiques', c);
  ok(capV2(), 'reprise : conversion notée dans la capsule');
  ok(K.isSealed(fs.readFileSync(f0)) && !K.isLegacyFile(fs.readFileSync(f0)), 'le fichier d’abord illisible est converti');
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
