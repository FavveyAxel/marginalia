// Espaces chiffrés : ce qui ne doit pas sortir de l'espace par un côté (Electron, de bout en bout).
//   1. Presse-papiers : la clé de secours copiée (« Copier ») est effacée à la fermeture de la fenêtre,
//      et après le délai (raccourci ici) ; ce qui est copié pendant qu'un espace est ouvert (bouton de
//      l'app, ou Ctrl+C) est effacé au verrouillage ; ce que l'utilisateur a copié ailleurs depuis, ou
//      copié espace fermé, est laissé.
//   2. Dictionnaire personnel : un mot ajouté en rédigeant un écrit de l'espace va dans sa capsule
//      (chiffrée), jamais dans localStorage ; il est retrouvé à la réouverture de l'espace.
//   3. Fichier d'un élément nouveau de l'espace : scellé dès sa première écriture (jamais en clair, même
//      après un arrêt brutal avant l'enregistrement de la base) ; rangé aussi dans un espace commun, il
//      redevient commun (lisible l'espace verrouillé : rien de perdu).
//   4. Mémoire de travail à plusieurs d'un espace chiffré (library/collab/memoire-*.json) : retirée du disque.
//   6. Élément nouveau réclamé par un espace, rangé dans la base commune après le verrouillage de l'espace :
//      une sortie se note dans la capsule de l'espace, ouvert ; il reste donc scellé tant que l'espace est
//      verrouillé (jamais en clair, même la clé maîtresse encore là), puis redevient commun à l'enregistrement
//      qui suit le déverrouillage, dans la même session. Après un redémarrage (plus rien ne dit, sinon la
//      base en clair, qu'il est sorti), il reste scellé, lisible avec l'espace, la personne est prévenue, et
//      l'issue annoncée (remettre dans l'espace, retirer) le rend commun. Une écriture échouée ne laisse
//      pas de propriétaire fantôme.
//   7. Transcription d'une vidéo ajoutée à l'espace (premier fichier de l'élément) : demandée scellée dès sa
//      première écriture (faux serveur des plateformes sur le port 5981, jamais le vrai réseau).
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-leaks.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import http from 'node:http';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const spacesKit = require(path.join(ROOT, 'electron/spaces.cjs'));
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-spaces-leaks-'));
const UD = path.join(home, 'donnees');
const SECRET = 'SECRET-FUITES-ZQ71';
const WORD = 'zqmotpersox';
const PASSWORD = 'mot de passe fuites 4471';
let app, page;
async function launch(extra = {}) {
  app = await electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    args: ['--no-sandbox', ROOT],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, MARGINALIA_E2E: '1', MARGINALIA_E2E_USER_DATA: UD, VITE_DEV_SERVER_URL: '', ...extra },
    timeout: 120000,
  });
  page = await app.firstWindow();
  await page.setViewportSize({ width: 1280, height: 860 }).catch(() => {});
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 120000 });
  await page.evaluate(() => window.__store.getState().updateSettings({ tourDone: true, mascot: 'off' }));
}
const quit = async () => { await app.close().catch(() => {}); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const st = (fn, arg) => page.evaluate(fn, arg);
const flush = async () => { await st(() => window.__store.getState().updateSettings({})); await wait(900); };
const clip = () => app.evaluate(({ clipboard }) => clipboard.readText());
const setClip = (t) => app.evaluate(({ clipboard }, v) => clipboard.writeText(v), t);
const waitClip = async (pred, ms = 3000) => { const t0 = Date.now(); let v; while (Date.now() - t0 < ms) { v = await clip(); if (pred(v)) return v; await wait(100); } return v; };
function allFiles(dir = UD, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!/^(Cache|Code Cache|GPUCache|DawnCache|DawnGraphiteCache|DawnWebGPUCache|blob_storage|shared_proto_db|Network|Dictionaries|Shared Dictionary|WebStorage|Crashpad|Service Worker|VideoDecodeStats)$/.test(e.name)) allFiles(f, out);
    } else out.push(f);
  }
  return out;
}
const diskHas = (needle) => allFiles().filter((f) => { try { const b = fs.readFileSync(f); return b.includes(Buffer.from(needle)) || b.includes(Buffer.from(needle, 'utf16le')); } catch { return false; } }).map((f) => path.relative(UD, f));
const libFiles = (id) => { const d = path.join(UD, 'library', id); return fs.existsSync(d) ? allFiles(d) : []; };
const plainLib = (id) => libFiles(id).filter((f) => !spacesKit.isSealed(fs.readFileSync(f))).map((f) => path.relative(UD, f));
const nav = (id) => st((wsId) => window.__store.getState().navigate({ name: 'workspace', workspaceId: wsId, groupId: null }), id);
async function unlock(wsId) {
  await nav(wsId);
  await page.waitForSelector('[data-testid="space-locked"]');
  await page.fill('[data-testid="space-password"]', PASSWORD);
  await page.click('[data-testid="space-unlock"]');
  await page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 });
}
/** Le verrouillage remplace le rendu : on attend la nouvelle page, prête, sans espace ouvert. */
async function lockSpace(wsId) {
  await nav(wsId);
  await page.waitForSelector('[data-testid="space-lock"]');
  await st(() => { window.__mgOldRenderer = 1; });
  await page.click('[data-testid="space-lock"]');
  await page.waitForFunction(() => !window.__mgOldRenderer && window.__store && window.__store.getState().ready && !window.__store.getState().unlockedSpaces.length, null, { timeout: 60000 });
}
async function openDraft(id) {
  await st((d) => window.__store.getState().navigate({ name: 'write', draftId: d }), id);
  await page.waitForFunction(() => window.__ed && window.__ed.engine() && document.querySelector('.ed-engine-in'), null, { timeout: 60000 });
  await wait(700);
}
const underlined = () => st(() => Array.from(document.querySelectorAll('.ed-engine .sd-proofing-spelling')).map((e) => e.textContent));
async function rightClickWord(word) {
  const rect = () => st((w) => {
    const el = Array.from(document.querySelectorAll('.ed-engine .sd-proofing-spelling')).find((e) => e.textContent === w);
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, word);
  if (!(await rect())) return false;
  await wait(150);
  const r = await rect();
  await page.mouse.click(r.x, r.y, { button: 'right' });
  await page.waitForSelector('.ed-spell-menu [data-spell-action="add"]', { timeout: 10000 });
  return true;
}
const caretToEnd = () => st(() => { const ed = window.__ed.engine().presentation().editor; const end = ed.state.doc.content.size - 1; ed.commands.setTextSelection({ from: end, to: end }); });

try {
  // ── Préparation : un espace chiffré « Privé » avec un écrit, un espace commun « Public » ──
  await launch();
  const seed = await st(async ({ secret, word }) => {
    const s = () => window.__store.getState();
    const pub = s().createWorkspace('Public').id;
    const prive = s().createWorkspace('Privé').id;
    s().navigate({ name: 'workspace', workspaceId: prive, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles([{ name: 'Journal.md', data: new TextEncoder().encode(`# Journal intime\n\n${secret} et ${word} dans le texte, avec une consience.\n`).buffer }]);
    const d = s().drafts[0];
    if (!s().wsItems.some((i) => i.workspaceId === prive && i.refId === d.id)) s().addToWorkspace(prive, null, 'draft', d.id);
    return { prive, pub, draft: d.id };
  }, { secret: SECRET, word: WORD });
  await flush();
  await page.click(`[data-ws-id="${seed.prive}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
  await page.waitForSelector('[data-testid="space-encrypt-dialog"]');
  await page.fill('[data-testid="space-new-password"]', PASSWORD);
  await page.fill('[data-testid="space-new-password2"]', PASSWORD);
  await page.click('[data-testid="space-encrypt-go"]');
  await page.waitForSelector('[data-testid="space-recovery"]');
  const key = await page.getAttribute('[data-testid="space-recovery"]', 'data-key');

  // ── 1a. Clé de secours copiée, puis fenêtre fermée ──
  await page.click('.sp-keybox button');
  ok((await waitClip((v) => v === key)) === key, 'clé de secours : « Copier » la met bien dans le presse-papiers');
  await page.check('[data-testid="space-kept"]');
  await page.click('[data-testid="space-encrypt-go"]');
  await page.waitForSelector('[data-testid="space-encrypt-dialog"]', { state: 'detached', timeout: 30000 });
  const afterClose = await waitClip((v) => v !== key);
  ok(afterClose !== key, 'clé de secours : effacée du presse-papiers dès la fermeture de la fenêtre', afterClose === key ? 'toujours là' : '');
  await flush();
  ok(await st(() => window.__store.getState().unlockedSpaces.length === 1), 'préparation : espace chiffré, ouvert');

  // ── 1b. Copie par un bouton de l'app, espace ouvert → effacée au verrouillage ──
  await st(() => navigator.clipboard.writeText('COPIE-ESPACE-APP-1'));
  ok((await waitClip((v) => v === 'COPIE-ESPACE-APP-1')) === 'COPIE-ESPACE-APP-1', 'copie (bouton de l’app) espace ouvert : dans le presse-papiers');
  await lockSpace(seed.prive);
  ok((await clip()) === '', 'copie faite espace ouvert : presse-papiers vidé au verrouillage', await clip());

  // ── 1c. Ctrl+C dans la page, espace ouvert → effacé au verrouillage ──
  await unlock(seed.prive);
  await st(() => {
    const d = document.createElement('div');
    d.id = 'zz-copie';
    d.textContent = 'COPIE-CLAVIER-ESPACE-2';
    d.style.cssText = 'position:fixed;top:4px;left:4px;z-index:99999;background:#fff;user-select:text';
    document.body.appendChild(d);
    const r = document.createRange();
    r.selectNodeContents(d);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  });
  await page.keyboard.press('Control+C');
  const viaKeys = await waitClip((v) => v.includes('COPIE-CLAVIER-ESPACE-2'));
  ok(viaKeys.includes('COPIE-CLAVIER-ESPACE-2'), 'Ctrl+C espace ouvert : dans le presse-papiers', viaKeys);
  await st(() => document.getElementById('zz-copie')?.remove());
  await lockSpace(seed.prive);
  ok((await clip()) === '', 'Ctrl+C espace ouvert : presse-papiers vidé au verrouillage', await clip());

  // ── 1d. Copié dans l'espace puis autre chose copié ailleurs : on n'y touche pas ──
  await unlock(seed.prive);
  await st(() => navigator.clipboard.writeText('COPIE-ESPACE-APP-3'));
  await waitClip((v) => v === 'COPIE-ESPACE-APP-3');
  await wait(300);
  await setClip('COPIE-EXTERIEURE-UTILISATEUR');
  await lockSpace(seed.prive);
  ok((await clip()) === 'COPIE-EXTERIEURE-UTILISATEUR', 'copie faite ailleurs ensuite : laissée au verrouillage', await clip());

  // ── 1e. Copié espace fermé : laissé ──
  await st(() => navigator.clipboard.writeText('COPIE-ESPACE-FERME'));
  await waitClip((v) => v === 'COPIE-ESPACE-FERME');
  await unlock(seed.prive);
  await lockSpace(seed.prive);
  ok((await clip()) === 'COPIE-ESPACE-FERME', 'copie faite espace fermé : laissée au verrouillage', await clip());

  // ── 1e bis. Copie suivie aussitôt d'un effacement (verrouillage dans la foulée) : l'empreinte en cours de
  // relevé est attendue, pas abandonnée ──
  await unlock(seed.prive);
  await setClip('COPIE-COURSE-VERROU');
  await st(async () => {
    const g = window.marginalia.clipboardGuard;
    void g.mark('space'); // pas attendu : l'effacement suit tout de suite
    await g.wipe();
  });
  ok((await clip()) === '', 'copie puis effacement aussitôt (moins de 450 ms) : presse-papiers vidé', await clip());
  // ── 1e ter. Linux : sélection primaire (clic du milieu) vidée au verrouillage d'un espace ouvert ──
  const selSupported = await app.evaluate(({ clipboard }) => process.platform === 'linux' && !!clipboard.selection);
  if (!selSupported) ok(true, 'sélection primaire : sans objet sur cette plateforme');
  else {
    await app.evaluate(({ clipboard }) => clipboard.selection.writeText('SELECTION-PRIMAIRE-ESPACE'));
    const selBefore = await app.evaluate(({ clipboard }) => clipboard.selection.readText());
    await lockSpace(seed.prive);
    const selAfter = await app.evaluate(({ clipboard }) => clipboard.selection.readText());
    ok(selBefore === 'SELECTION-PRIMAIRE-ESPACE' && selAfter === '', 'sélection primaire (Linux) : vidée au verrouillage', { selBefore, selAfter });
  }
  if (await st(() => window.__store.getState().unlockedSpaces.length)) await lockSpace(seed.prive);

  // ── 2. Dictionnaire personnel : mot ajouté dans un écrit de l'espace ──
  await unlock(seed.prive);
  await st(() => localStorage.removeItem('marginalia.ed.spell.personal'));
  await openDraft(seed.draft);
  await caretToEnd();
  await page.waitForFunction((w) => Array.from(document.querySelectorAll('.ed-engine .sd-proofing-spelling')).some((e) => e.textContent === w), WORD, { timeout: 60000 });
  ok(await rightClickWord(WORD), 'dictionnaire : menu du correcteur sur le mot de l’espace');
  await page.click('.ed-spell-menu [data-spell-action="add"]');
  await wait(400);
  const ls = await st(() => localStorage.getItem('marginalia.ed.spell.personal'));
  ok(!(ls ?? '').includes(WORD), 'dictionnaire : le mot ajouté dans un écrit de l’espace ne va pas dans localStorage', ls);
  ok(!(await underlined()).includes(WORD), 'dictionnaire : le mot n’est plus souligné');
  await flush();
  await lockSpace(seed.prive);
  await quit();
  const leaked = diskHas(WORD);
  ok(leaked.length === 0, 'dictionnaire : le mot n’est nulle part en clair sur le disque (Local Storage compris), espace verrouillé', leaked);
  await launch();
  await unlock(seed.prive);
  await openDraft(seed.draft);
  await caretToEnd();
  await page.waitForFunction(() => Array.from(document.querySelectorAll('.ed-engine .sd-proofing-spelling')).some((e) => e.textContent === 'consience'), null, { timeout: 60000 });
  ok(!(await underlined()).includes(WORD), 'dictionnaire : retrouvé à la réouverture de l’espace (gardé dans sa capsule)', await underlined());

  // ── 3. Fichier d'un élément nouveau de l'espace : jamais en clair ──
  await nav(seed.prive);
  await wait(300);
  const newId = await st(async (secret) => {
    const s = () => window.__store.getState();
    const before = new Set(s().drafts.map((d) => d.id));
    await s().importFiles([{ name: 'Nouveau.md', data: new TextEncoder().encode(`# Nouveau\n\n${secret}-NOUVEAU dans le texte.\n`).buffer }]);
    return s().drafts.find((d) => !before.has(d.id))?.id;
  }, SECRET);
  ok(!!newId && libFiles(newId).length > 0 && plainLib(newId).length === 0, 'élément nouveau de l’espace : son fichier est scellé dès sa première écriture', plainLib(newId));
  await flush();
  ok(plainLib(newId).length === 0, 'élément nouveau de l’espace : toujours scellé après l’enregistrement', plainLib(newId));
  const readable = await st(async (id) => { const b = new Uint8Array(await window.marginalia.readFile(id, 'document.docx')); return b[0] === 0x50 && b[1] === 0x4b; }, newId);
  ok(readable, 'élément nouveau de l’espace : lisible, l’espace ouvert');

  // Rangé aussi dans l'espace commun : il redevient commun (lisible l'espace verrouillé).
  const sharedId = await st(async ({ pub }) => {
    const s = () => window.__store.getState();
    const before = new Set(s().drafts.map((d) => d.id));
    await s().importFiles([{ name: 'Partage.md', data: new TextEncoder().encode('# Partagé\n\nTexte commun.\n').buffer }]);
    const id = s().drafts.find((d) => !before.has(d.id))?.id;
    s().addToWorkspace(pub, null, 'draft', id);
    return id;
  }, { pub: seed.pub });
  await flush();
  await flush();
  ok(!!sharedId && libFiles(sharedId).length > 0 && plainLib(sharedId).length === libFiles(sharedId).length, 'élément nouveau rangé aussi dans un espace commun : redevenu commun', { plain: plainLib(sharedId).length, all: libFiles(sharedId).length });

  // Arrêt brutal juste après l'import, avant l'enregistrement de la base.
  const crashId = await st(async (secret) => {
    const s = () => window.__store.getState();
    const before = new Set(s().drafts.map((d) => d.id));
    await s().importFiles([{ name: 'Coupure.md', data: new TextEncoder().encode(`# Coupure\n\n${secret}-COUPURE dans le texte.\n`).buffer }]);
    return s().drafts.find((d) => !before.has(d.id))?.id;
  }, SECRET);
  app.process().kill('SIGKILL');
  await wait(1500);
  const dbText = fs.readFileSync(path.join(UD, 'db.json'), 'utf8');
  ok(!!crashId && libFiles(crashId).length > 0, 'arrêt brutal : le fichier de l’élément importé est sur le disque', libFiles(crashId).length);
  ok(plainLib(crashId).length === 0, 'arrêt brutal avant l’enregistrement : aucun fichier en clair laissé (scellé)', plainLib(crashId));
  ok(!dbText.includes(crashId), 'arrêt brutal : la base ne cite pas l’élément (cas de l’orphelin)');
  await launch();
  const sharedRead = await st((id) => window.marginalia.readFile(id, 'document.docx').then((b) => (new Uint8Array(b)[0] === 0x50 ? 'ok' : 'illisible'), (e) => String(e && e.message)), sharedId);
  ok(sharedRead === 'ok', 'élément redevenu commun : lisible l’espace verrouillé (rien de perdu)', sharedRead);
  await unlock(seed.prive);
  ok(await st((id) => window.__store.getState().drafts.some((d) => d.id === id), seed.draft), 'après l’arrêt brutal : l’espace se rouvre, son contenu est là');
  ok(await st(async (id) => { const b = new Uint8Array(await window.marginalia.readFile(id, 'document.docx')); return b[0] === 0x50; }, newId), 'après l’arrêt brutal : l’élément nouveau (enregistré) est lisible');
  ok(plainLib(newId).length === 0 && plainLib(seed.draft).length === 0, 'les fichiers de l’espace sont toujours scellés');

  // ── 5. Panneau « Écrit » de l'éditeur : un écrit de l'espace n'est pas proposé à côté d'un écrit commun ──
  const commonId = await st(async (pub) => {
    const s = () => window.__store.getState();
    s().updateSettings({ activeWorkspaceId: pub });
    s().navigate({ name: 'library' });
    const before = new Set(s().drafts.map((d) => d.id));
    await s().importFiles([{ name: 'Commun.md', data: new TextEncoder().encode('# Commun\n\nTexte commun.\n').buffer }]);
    return s().drafts.find((d) => !before.has(d.id))?.id;
  }, seed.pub);
  await flush();
  const sideList = async (draftId) => {
    await openDraft(draftId);
    if (!(await page.isVisible('.ed-side'))) await page.keyboard.press('Control+Shift+E').catch(() => {});
    await page.waitForSelector('.ed-side', { timeout: 10000 });
    await page.click('.ed-side-tabs [data-side="draft"]');
    await page.waitForSelector('.ed-draftside .ed-bookpick', { timeout: 10000 });
    return page.$$eval('.ed-draftside .ed-bookpick-item', (els) => els.map((e) => e.getAttribute('data-draft')));
  };
  await st(() => localStorage.removeItem('marginalia.ed.side'));
  const fromCommon = await sideList(commonId);
  ok(fromCommon.includes(sharedId) && !fromCommon.includes(seed.draft) && !fromCommon.includes(newId), 'panneau « Écrit » d’un écrit commun : écrits communs seulement (pas ceux de l’espace chiffré)', fromCommon);
  const fromSpace = await sideList(seed.draft);
  ok(fromSpace.includes(newId) && fromSpace.includes(commonId), 'panneau « Écrit » d’un écrit de l’espace : écrits de l’espace et écrits communs', fromSpace);
  // Écrit de l'espace gardé dans les préférences du panneau : pas affiché à côté d'un écrit commun.
  await st((id) => localStorage.setItem('marginalia.ed.side', JSON.stringify({ content: 'draft', bookId: null, draftId: id, width: 360, half: false })), newId);
  await openDraft(commonId);
  if (!(await page.isVisible('.ed-side'))) await page.keyboard.press('Control+Shift+E').catch(() => {});
  await page.waitForSelector('.ed-draftside', { timeout: 10000 });
  ok(!(await page.$(`.ed-draftside[data-draft="${newId}"]`)) && !!(await page.$('.ed-draftside .ed-bookpick')), 'écrit de l’espace mémorisé dans le panneau : non affiché à côté d’un écrit commun');
  await st(() => localStorage.removeItem('marginalia.ed.side'));

  // ── 6. Élément réclamé par l'espace, rangé dans la base commune une fois l'espace verrouillé ──
  const docx = await st(async (id) => Array.from(new Uint8Array(await window.marginalia.readFile(id, 'document.docx'))), commonId);
  const claim = (id) => st(({ id, ws, bytes }) => window.marginalia.storeFile(id, 'document.docx', new Uint8Array(bytes).buffer, { space: ws }).then(() => 'ok', (e) => String(e && e.message)), { id, ws: seed.prive, bytes: docx });
  const putCommon = (id) => st((id) => { const now = Date.now(); window.__store.getState().insert('drafts', { id, title: 'Rangé hors de l’espace ' + id, fileName: 'document.docx', externalPath: null, wordCount: 0, template: null, createdAt: now, updatedAt: now }); }, id);
  const readDraft = (id) => st((id) => window.marginalia.readFile(id, 'document.docx').then((b) => (new Uint8Array(b)[0] === 0x50 ? 'ok' : 'illisible'), (e) => String(e && e.message)), id);
  const ownersOnDisk = () => { try { return JSON.parse(fs.readFileSync(path.join(UD, 'db.json'), 'utf8')).spaceOwners || {}; } catch { return {}; } };
  /** Verrouille un espace ; `left` espaces restent ouverts (le rendu neuf les rouvre). */
  async function lockOne(wsId, left) {
    await nav(wsId);
    await page.waitForSelector('[data-testid="space-lock"]');
    await st(() => { window.__mgOldRenderer = 1; });
    await page.click('[data-testid="space-lock"]');
    await page.waitForFunction((n) => !window.__mgOldRenderer && window.__store && window.__store.getState().ready && window.__store.getState().unlockedSpaces.length === n, left, { timeout: 60000 });
  }
  // Second espace chiffré, ouvert : la clé maîtresse reste en mémoire quand le premier se verrouille.
  const second = await st(() => window.__store.getState().createWorkspace('Second').id);
  await flush();
  await page.click(`[data-ws-id="${second}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
  await page.waitForSelector('[data-testid="space-encrypt-dialog"]');
  if (await page.$('[data-testid="space-encrypt-dialog"] [data-testid="space-password"]')) await page.fill('[data-testid="space-encrypt-dialog"] [data-testid="space-password"]', PASSWORD);
  await page.click('[data-testid="space-encrypt-go"]');
  await page.waitForSelector('[data-testid="space-encrypt-dialog"]', { state: 'detached', timeout: 30000 });
  await flush();
  ok((await st(() => window.__store.getState().unlockedSpaces.length)) === 2, 'élément réclamé : deux espaces chiffrés ouverts');
  // 6a. Clé encore là (second espace ouvert) : l'élément reste scellé tant que son espace est verrouillé,
  // puis redevient commun à l'enregistrement qui suit le déverrouillage (même session).
  const x1 = 'zzreclame1' + Date.now().toString(36);
  ok((await claim(x1)) === 'ok' && plainLib(x1).length === 0 && libFiles(x1).length === 1, 'élément réclamé par l’espace : scellé dès sa première écriture');
  await lockOne(seed.prive, 1);
  await putCommon(x1);
  await flush();
  ok(libFiles(x1).length === 1 && plainLib(x1).length === 0, 'rangé dans la base commune, son espace verrouillé (clé maîtresse encore là) : reste scellé, jamais en clair', { plain: plainLib(x1).length, owner: ownersOnDisk()[x1] || null });
  ok(/verrouillé/.test(await readDraft(x1)), '… et la lecture nomme l’espace à ouvrir', await readDraft(x1));
  await unlock(seed.prive);
  await st(() => window.__store.getState().updateSettings({}));
  await flush();
  await flush();
  ok(plainLib(x1).length === 1 && !ownersOnDisk()[x1], 'espace rouvert, enregistrement suivant : redevenu commun', { plain: plainLib(x1).length, owner: ownersOnDisk()[x1] || null });
  await lockOne(seed.prive, 1);
  await lockOne(second, 0);
  await quit();
  await launch();
  ok((await readDraft(x1)) === 'ok', 'après redémarrage : l’écrit commun est lisible sans le mot de passe', await readDraft(x1));
  // 6b. Plus aucune clé, puis redémarrage avant le déverrouillage : la sortie n'est notée nulle part
  // d'authentifié ; l'élément reste scellé (lisible avec l'espace), la personne est prévenue, l'issue marche.
  await unlock(seed.prive);
  const x2 = 'zzreclame2' + Date.now().toString(36);
  ok((await claim(x2)) === 'ok' && plainLib(x2).length === 0, 'second élément réclamé : scellé');
  await lockSpace(seed.prive);
  await putCommon(x2);
  await flush();
  await quit();
  await launch();
  await st(() => { window.__said = []; window.__store.subscribe((s) => { for (const t of s.toasts) if (!window.__said.includes(t.message)) window.__said.push(t.message); }); });
  await unlock(seed.prive);
  await flush();
  ok(plainLib(x2).length === 0 && libFiles(x2).length === 1, 'après redémarrage : la base commune seule ne le fait pas sortir, il reste scellé', { plain: plainLib(x2).length, owner: ownersOnDisk()[x2] || null });
  ok((await readDraft(x2)) === 'ok', '… lisible avec l’espace ouvert', await readDraft(x2));
  const said6 = await page.waitForFunction(() => (window.__said || []).find((m) => /reste chiffré/.test(m)), null, { timeout: 10000 }).then((h) => h.jsonValue(), () => null);
  ok(!!said6 && /remettez-le dans cet espace/.test(said6), '… la personne est prévenue, avec l’issue', said6);
  await st(({ ws, id }) => window.__store.getState().addToWorkspace(ws, null, 'draft', id), { ws: seed.prive, id: x2 });
  await flush();
  await flush();
  await st(({ ws, id }) => { const s = window.__store.getState(); for (const it of s.wsItems.filter((i) => i.workspaceId === ws && i.refId === id)) s.removeFromWorkspace(it.id); }, { ws: seed.prive, id: x2 });
  await flush();
  await flush();
  ok(plainLib(x2).length === 1 && !ownersOnDisk()[x2], 'issue : remis dans l’espace puis retiré, il redevient commun', { plain: plainLib(x2).length, owner: ownersOnDisk()[x2] || null });
  await lockSpace(seed.prive);
  await quit();
  await launch();
  ok((await readDraft(x2)) === 'ok', 'après redémarrage : lisible sans le mot de passe', await readDraft(x2));
  // 6c. Écriture échouée (dossier de l'élément impossible à créer) : pas de propriétaire fantôme.
  await unlock(seed.prive);
  const ghost = 'zzfantome' + Date.now().toString(36);
  fs.writeFileSync(path.join(UD, 'library', ghost), 'pas un dossier');
  const gr = await claim(ghost);
  await st((id) => window.__store.getState().patch('drafts', id, { title: 'Commun (après l’écriture échouée)' }), commonId); // un enregistrement suit
  await flush();
  ok(gr !== 'ok' && !(ghost in ownersOnDisk()), 'écriture échouée : l’élément n’est pas noté à l’espace', { write: gr, owner: ownersOnDisk()[ghost] || null });
  fs.rmSync(path.join(UD, 'library', ghost), { force: true });
  await lockSpace(seed.prive);
  await quit();

  // ── 1f. Clé de secours copiée, fenêtre restée ouverte : effacée après le délai (raccourci à 2,5 s) ──
  await launch({ MARGINALIA_E2E_CLIP_SECRET_MS: '2500', MARGINALIA_E2E_FAKE_SAFESTORAGE: '1' });
  await unlock(seed.prive);
  await page.click(`[data-ws-id="${seed.prive}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Mot de passe des espaces chiffrés…' }).click();
  await page.waitForSelector('[data-testid="space-password-dialog"]');
  await page.fill('[data-testid="space-current"]', PASSWORD);
  await page.click('[data-testid="space-new-recovery"]');
  await page.waitForSelector('[data-testid="space-recovery"]', { timeout: 30000 });
  const key2 = await page.getAttribute('[data-testid="space-recovery"]', 'data-key');
  await page.click('.sp-keybox button');
  ok((await waitClip((v) => v === key2)) === key2, 'nouvelle clé de secours copiée : dans le presse-papiers');
  await wait(1200);
  ok((await clip()) === key2, 'nouvelle clé de secours : encore là avant le délai');
  const gone = await waitClip((v) => v !== key2, 4000);
  ok(gone !== key2, 'nouvelle clé de secours : effacée après le délai, fenêtre encore ouverte', await page.isVisible('[data-testid="space-password-dialog"]') ? 'fenêtre ouverte' : 'fenêtre fermée');
  await page.keyboard.press('Escape');
  await page.waitForSelector('[data-testid="space-password-dialog"]', { state: 'detached', timeout: 10000 }).catch(() => {});
  // ── 1g. Clé de secours des Réglages copiée par le repli execCommand (presse-papiers web refusé), espace
  // ouvert : elle reste « clé de secours » (effacée après le délai), la copie générique ne la requalifie pas ──
  await setClip('AVANT-REPLI');
  await st(() => window.__store.getState().navigate({ name: 'settings' }));
  await page.waitForSelector('#set-encrypt [role="switch"]', { timeout: 15000 });
  await page.click('#set-encrypt [role="switch"]');
  await page.waitForSelector('.sec-dialog[data-step="intro"]');
  await page.locator('.sec-dialog .btn-primary', { hasText: 'Continuer' }).click();
  await page.waitForSelector('.sec-key[data-key]', { timeout: 20000 });
  const key3 = await page.getAttribute('.sec-key', 'data-key');
  await st(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('refusé (test)')); });
  await page.locator('.sec-key-actions button').first().click();
  ok((await waitClip((v) => v === key3)) === key3, 'Réglages, repli execCommand : la clé est copiée');
  const gone3 = await waitClip((v) => v !== key3, 5000);
  ok(gone3 !== key3 && (await page.isVisible('.sec-key[data-key]')), 'Réglages, repli execCommand, espace ouvert : clé effacée après le délai (fenêtre encore ouverte)', gone3 === key3 ? 'toujours là' : '');
  await page.locator('.sec-dialog .btn', { hasText: 'Annuler' }).first().click();
  await page.waitForSelector('.sec-key[data-key]', { state: 'detached', timeout: 10000 });
  await st(() => { delete navigator.clipboard.writeText; }); // presse-papiers web rendu
  // Fermeture de l'app : ce qui a été copié espace ouvert est effacé (journal de diagnostic).
  const diagLog = () => { try { return fs.readFileSync(path.join(UD, 'diagnostic.log'), 'utf8'); } catch { return ''; } };
  const before = (diagLog().match(/presse-papiers vidé/g) || []).length;
  await st(() => navigator.clipboard.writeText('COPIE-AVANT-FERMETURE'));
  await waitClip((v) => v === 'COPIE-AVANT-FERMETURE');
  await wait(300);
  await quit();
  const after = (diagLog().match(/presse-papiers vidé/g) || []).length;
  ok(after === before + 1, 'fermeture de l’app : le presse-papiers copié espace ouvert est vidé', { before, after });

  // ── 4. Mémoire de travail à plusieurs d'un espace chiffré, écrite par une version antérieure ──
  const collab = path.join(UD, 'library', 'collab');
  fs.mkdirSync(collab, { recursive: true });
  const memEnc = { v: 1, shareId: 'partage-chiffre', workspaceId: seed.prive, endedAt: Date.now(), peer: null, records: { 'draft:g1': `{"t":"${SECRET}-MEMOIRE"}` }, aliases: [], privateKeys: [], drafts: { g1: [`${SECRET}-MEMOIRE`] }, mtimes: {} };
  const memPub = { ...memEnc, shareId: 'partage-commun', workspaceId: seed.pub, records: {}, drafts: { g2: ['Texte commun de la mémoire'] } };
  fs.writeFileSync(path.join(collab, 'memoire-partage-chiffre.json'), JSON.stringify(memEnc));
  fs.writeFileSync(path.join(collab, 'memoire-partage-commun.json'), JSON.stringify(memPub));
  fs.writeFileSync(path.join(collab, 'index.json'), JSON.stringify(['partage-chiffre', 'partage-commun']));
  await launch();
  await page.waitForFunction(() => true);
  const readIdx = () => { try { return JSON.parse(fs.readFileSync(path.join(collab, 'index.json'), 'utf8')); } catch { return []; } };
  const t0 = Date.now();
  // Le fichier est retiré, puis l'index réécrit : on attend les deux.
  while (Date.now() - t0 < 15000 && (fs.existsSync(path.join(collab, 'memoire-partage-chiffre.json')) || readIdx().includes('partage-chiffre'))) await wait(300);
  ok(!fs.existsSync(path.join(collab, 'memoire-partage-chiffre.json')), 'mémoire de travail à plusieurs d’un espace chiffré : retirée du disque');
  ok(fs.existsSync(path.join(collab, 'memoire-partage-commun.json')), 'mémoire d’un espace commun : gardée');
  const idx = readIdx();
  ok(!idx.includes('partage-chiffre') && idx.includes('partage-commun'), 'index des mémoires mis à jour', idx);
  // 4b. Même session : l'espace commun chiffré, déchiffré (mémoire réécrite), puis rechiffré : retirée encore.
  const memPubFile = path.join(collab, 'memoire-partage-commun.json');
  const waitFile = async (want, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms && fs.existsSync(memPubFile) !== want) await wait(300); return fs.existsSync(memPubFile) === want; };
  const encryptPub = async () => {
    await page.click(`[data-ws-id="${seed.pub}"]`, { button: 'right' });
    await page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
    await page.waitForSelector('[data-testid="space-encrypt-dialog"]');
    if (await page.$('[data-testid="space-encrypt-dialog"] [data-testid="space-password"]')) await page.fill('[data-testid="space-encrypt-dialog"] [data-testid="space-password"]', PASSWORD);
    await page.click('[data-testid="space-encrypt-go"]');
    await page.waitForSelector('[data-testid="space-encrypt-dialog"]', { state: 'detached', timeout: 30000 });
    await flush();
  };
  await encryptPub();
  ok(await waitFile(false), 'espace commun chiffré : sa mémoire quitte le disque');
  await page.click(`[data-ws-id="${seed.pub}"]`, { button: 'right' });
  await page.getByRole('menuitem', { name: 'Retirer le chiffrement…' }).click();
  await page.waitForSelector('[data-testid="space-decrypt-dialog"]');
  await page.fill('[data-testid="space-decrypt-dialog"] [data-testid="space-password"]', PASSWORD);
  await page.click('[data-testid="space-decrypt-go"]');
  await page.waitForSelector('[data-testid="space-decrypt-dialog"]', { state: 'detached', timeout: 30000 });
  await st((pub) => { const s = window.__store.getState(); const d = s.drafts.find((x) => !s.wsItems.some((i) => i.refId === x.id)); if (d) s.addToWorkspace(pub, null, 'draft', d.id); }, seed.pub);
  await flush();
  ok(await waitFile(true), 'chiffrement retiré : la mémoire est réécrite sur le disque');
  await encryptPub();
  ok(await waitFile(false), 'rechiffré dans la même session : la mémoire quitte de nouveau le disque');
  await quit();

  // ── 7. Transcription d'une vidéo de l'espace : premier fichier de l'élément, scellé dès l'écriture ──
  const VPORT = 5981;
  const vserver = http.createServer((rq, res) => {
    const u = new URL(rq.url, 'http://x');
    const json = (o) => (res.writeHead(200, { 'Content-Type': 'application/json' }), res.end(JSON.stringify(o)));
    if (u.pathname === '/yt/youtubei/v1/player') { rq.resume(); return rq.on('end', () => json({ captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ baseUrl: `http://127.0.0.1:${VPORT}/yt/api/timedtext?v=ZzEspaceVid&lang=fr`, languageCode: 'fr' }] } }, videoDetails: { lengthSeconds: '60' } })); }
    if (u.pathname === '/yt/api/timedtext') return json({ events: [{ tStartMs: 0, dDurationMs: 3000, segs: [{ utf8: `${SECRET}-TRANSCRIPTION` }] }] });
    res.writeHead(404).end();
  });
  await new Promise((r, j) => vserver.once('error', j).listen(VPORT, '127.0.0.1', r));
  try {
    await launch({ MARGINALIA_E2E_VIDEO_BASE: `http://127.0.0.1:${VPORT}` });
    await unlock(seed.prive);
    // Les écritures de fichiers demandées par le rendu (identifiant, nom, espace demandé) sont notées.
    await app.evaluate(({ ipcMain }) => {
      const m = ipcMain._invokeHandlers;
      const h = m.get('marginalia:storeFile');
      globalThis.__mgStores = [];
      m.set('marginalia:storeFile', (e, ...a) => { globalThis.__mgStores.push({ id: a[0], file: a[1], space: (a[3] && a[3].space) || null }); return h(e, ...a); });
    });
    const vid = await st((ws) => {
      const s = window.__store.getState();
      const id = 'zzvideo' + Date.now().toString(36);
      const now = Date.now();
      s.insert('books', { id, title: 'Vidéo de l’espace', author: '', format: 'video', video: { provider: 'youtube', id: 'ZzEspaceVid', url: 'https://www.youtube.com/watch?v=ZzEspaceVid' }, fileName: '', originalName: '', size: 0, addedAt: now, lastOpenedAt: null, progress: 0, position: null, cover: null, edition: { publisher: 'YouTube', year: '', translator: '', place: '', pageOffset: 0 } });
      s.addToWorkspace(ws, null, 'book', id);
      s.openBook(id);
      return id;
    }, seed.prive);
    await page.waitForSelector('[data-testid="video-transcript-fetch"]', { timeout: 30000 });
    await page.click('[data-testid="video-transcript-fetch"]');
    await page.waitForFunction((id) => window.__store.getState().books.find((b) => b.id === id)?.video?.transcript, vid, { timeout: 20000 });
    const calls = await app.evaluate(() => globalThis.__mgStores);
    const tr = calls.find((c) => c.id === vid && c.file === 'transcript.json');
    ok(!!tr && tr.space === seed.prive, 'transcription d’une vidéo de l’espace : écrite scellée dès la première écriture (espace demandé)', tr || calls);
    ok(libFiles(vid).length === 1 && plainLib(vid).length === 0, 'transcription d’une vidéo de l’espace : jamais en clair sur le disque', plainLib(vid));
    await flush();
    await lockSpace(seed.prive);
    await quit();
  } finally {
    vserver.close();
  }
  const finalLeak = diskHas(SECRET);
  ok(finalLeak.length === 0, 'fin : le texte secret n’est nulle part en clair sur le disque', finalLeak);
} catch (e) {
  console.log('ÉCHEC exception — ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  await quit();
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
