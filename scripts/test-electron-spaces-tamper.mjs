// Espaces chiffrés : quelqu'un qui peut écrire dans le dossier des données, SANS le mot de passe, ne peut
// faire écrire en clair aucun contenu scellé (Electron, de bout en bout). Seule une sortie notée dans la
// capsule authentifiée de l'espace (fichier et empreinte du chiffré) le permet.
//   1. Capsule plus ancienne remise dans la base (avant l'entrée de « Gamma » dans l'espace), « Gamma »
//      listé dans la base commune (écrits, ou corbeille), propriétaire gardé ou retiré, repère gardé ou
//      supprimé : les fichiers de Gamma restent scellés.
//   2. Sortie notée (fichier et empreinte), pas terminée : une version plus ancienne du même fichier
//      chiffré remise à sa place n'est pas couverte par la note (reste scellée, la personne est prévenue).
//      Puis la capsule qui note cette sortie, remise en place après que l'écrit est rentré dans l'espace,
//      avec le fichier chiffré noté : repère gardé (retour en arrière vu) ou supprimé (repère absent) :
//      la note est annulée, l'avertissement le dit, le fichier reste scellé.
//   3. Ancien fichier (scellé par P) d'un écrit passé depuis dans l'espace Q, remis à sa place, la base
//      disant « à P » et « commun » ; seul P déverrouillé : rien en clair.
//   4. Ancien fichier MGLSPC1 d'un écrit glissé dans le dossier d'un écrit sorti, liste des éléments notés
//      et ancien « ticket » de sortie forgés dans la base : rien en clair ; le ticket disparaît de la base.
//   5. Fermeture pendant un pas d'entretien lent (9 s) qui tient la file des espaces : la dernière
//      modification d'un écrit de l'espace est gardée (ce test échoue si la fermeture n'attend plus la
//      file) ; borne courte (2 s) : la question est posée (« Attendre »), et l'attente garde la modification.
//   6. Verrouillage de l'app (« Verrouiller maintenant ») pendant le même pas lent : modification gardée.
//   7. quaratine.json forgé (écrits réels, commun et chiffré), clés présentes : « Mettre de côté » n'est
//      pas proposé et refusé ; clés absentes de la base : rien de cité ni de non scellé n'est déplacé.
//   8. Restauration d'une sauvegarde pendant qu'une sortie a pris sa décision et n'a pas encore écrit sa
//      copie (arrêt simulé avant l'écriture) : le fichier restauré reste celui de la sauvegarde (ce test
//      échoue si la restauration n'attend plus la file des espaces).
//   9. Écrit commun dont un fichier est resté à l'ancien format, scellé par P (passage par une version
//      précédente) : P ne le cite pas, donc ni lu ni écrit en clair (le message dit l’issue) ; retirer le chiffrement de P est refusé
//      tant qu'il l'est (il deviendrait illisible), le message le nomme ; issue : remis dans P puis retiré.
//  10. Ancienne capsule de P (qui cite Alpha) remise, Alpha passé depuis à Q (verrouillé), retiré des
//      propriétaires ; repère remis avec elle (rien ne se voit) ou supprimé (avertissement) ; seul P
//      ouvert, puis retrait du chiffrement de P (refusé : Q cite Alpha) ou sortie d'Alpha : Alpha reste
//      scellé par Q.
//  11. Ancien fichier MGLSPC1 d'Alpha (Q, verrouillé) glissé dans le dossier de Beta (P) : ni lu, ni
//      converti, ni transféré ; sortie de Beta ou retrait du chiffrement de P : rien d'Alpha en clair.
//  12. Sortie notée dans la capsule de P puis arrêt ; Alpha mis dans Q (P verrouillé) ; le chiffré de P
//      remis, Alpha retiré des propriétaires et noté : P ouvert, la note ne vaut pas (Q cite Alpha).
//  13. Alpha dans P et dans Q, Q verrouillé, retrait du chiffrement de P : refusé (rien ne change, le
//      message nomme Alpha et Q) ; Alpha retiré de P, Q ouvert : il passe à Q ; le retrait est accepté.
//  14. Passage de P à Q interrompu, entrée de P retirée du repère : pas terminé tant que P n'a pas été
//      ouvert (avertissement), terminé ensuite.
//  15. Sortie décidée, fichier illisible juste après, relance : la note prise à la décision suffit.
// Prérequis : npx vite build ; Xvfb ; zip. Lancer : xvfb-run -a node scripts/test-electron-spaces-tamper.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const PW = 'mot de passe des espaces 5519';
const APW = 'mot de passe de l’app 8842 sûr';
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// MARGINALIA_TEST_ONLY=2,8 : ces sections seulement (essais de mutations).
const only = String(process.env.MARGINALIA_TEST_ONLY || '').split(',').filter(Boolean);
const want = (n) => !only.length || only.includes(String(n));
const homes = [];
let cur = null;

/** Un profil (dossier des données) et l'app qui le lit. */
function profile(tag) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `mg-tamper-${tag}-`));
  homes.push(home);
  const UD = path.join(home, 'd');
  const H = { home, UD, DB: path.join(UD, 'db.json'), LIB: path.join(UD, 'library'), app: null, page: null };
  H.launch = async (env = {}, { locked = false } = {}) => {
    cur = H;
    H.app = await electron.launch({
      executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
      args: ['--no-sandbox', ROOT],
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, MARGINALIA_E2E: '1', MARGINALIA_E2E_USER_DATA: UD, MARGINALIA_E2E_FAKE_SAFESTORAGE: '1', VITE_DEV_SERVER_URL: '', ...env },
      timeout: 120000,
    });
    H.proc = H.app.process();
    H.page = await H.app.firstWindow();
    await H.page.setViewportSize({ width: 1280, height: 860 }).catch(() => {});
    if (locked) return;
    await H.ready();
  };
  H.ready = async () => {
    await H.page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 120000 });
    await H.page.evaluate(() => window.__store.getState().updateSettings({ tourDone: true, mascot: 'off' }));
  };
  H.quit = async () => {
    if (H.app) await H.app.close().catch(() => {});
    H.app = null;
  };
  H.kill = async () => {
    if (!H.app) return;
    const proc = H.proc;
    const dead = new Promise((r) => (proc.exitCode !== null || proc.signalCode ? r() : proc.once('exit', r)));
    try {
      proc.kill('SIGKILL');
    } catch {}
    await Promise.race([dead, wait(5000)]);
    H.app = null;
  };
  H.st = (fn, arg) => H.page.evaluate(fn, arg);
  H.flush = async () => {
    await H.st(() => window.__store.getState().updateSettings({}));
    await wait(1200);
  };
  H.db = () => JSON.parse(fs.readFileSync(H.DB, 'utf8'));
  H.idle = async () => {
    for (let i = 0; i < 400; i++) {
      if (!(await H.st(async () => (await window.marginalia.spaces.status()).busy))) return true;
      await wait(100);
    }
    return false;
  };
  H.unlockUi = async (ws) => {
    await H.st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), ws);
    await H.page.waitForSelector('[data-testid="space-locked"]', { timeout: 15000 });
    await H.page.fill('[data-testid="space-password"]', PW);
    await H.page.click('[data-testid="space-unlock"]');
    return H.page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 }).then(() => true, () => false);
  };
  H.read = (id, name = 'document.docx') =>
    H.st(async ({ id, name }) => {
      try {
        const b = new Uint8Array(await window.marginalia.readFile(id, name));
        return { ok: true, n: b.length };
      } catch (e) {
        return { ok: false, error: String(e && e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') };
      }
    }, { id, name });
  H.store = (id, name, text) =>
    H.st(async ({ id, name, text }) => {
      try {
        await window.marginalia.storeFile(id, name, new TextEncoder().encode(text).buffer);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String(e && e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') };
      }
    }, { id, name, text });
  H.body = () => H.st(() => document.body.innerText);
  /** Avis montrés (toasts) depuis l'appel, même déjà refermés. */
  H.capture = () => H.st(() => { window.__said = []; window.__store.subscribe((s) => { for (const t of s.toasts) if (!window.__said.includes(t.message)) window.__said.push(t.message); }); });
  H.said = (re) => H.page.waitForFunction((src) => (window.__said || []).find((m) => new RegExp(src).test(m)) || null, re.source, { timeout: 10000 }).then((h) => h.jsonValue(), () => null);
  H.leave = (ws, id) =>
    H.st(({ ws, id }) => {
      const s = window.__store.getState();
      for (const it of s.wsItems.filter((i) => i.workspaceId === ws && i.refId === id)) s.removeFromWorkspace(it.id);
    }, { ws, id });
  H.addTo = (ws, id) => H.st(({ ws, id }) => window.__store.getState().addToWorkspace(ws, null, 'draft', id), { ws, id });
  H.seed = async (names, wsName = 'Privé') => {
    const r = await H.st(async ({ names, wsName }) => {
      const s = () => window.__store.getState();
      const ws = s().createWorkspace(wsName).id;
      s().navigate({ name: 'workspace', workspaceId: ws, groupId: null });
      await new Promise((r) => setTimeout(r, 300));
      await s().importFiles(names.map((t) => ({ name: `${t}.md`, data: new TextEncoder().encode(`# ${t}\n\nTexte ${t} ${'x'.repeat(50)}.\n`).buffer })));
      const ids = {};
      for (const t of names) ids[t] = s().drafts.find((d) => d.title.startsWith(t)).id;
      for (const x of Object.values(ids)) if (!s().wsItems.some((i) => i.workspaceId === ws && i.refId === x)) s().addToWorkspace(ws, null, 'draft', x);
      return { ws, ids };
    }, { names, wsName });
    await H.flush();
    return r;
  };
  H.encrypt = async (ws, first = true) => {
    await H.page.click(`[data-ws-id="${ws}"]`, { button: 'right' });
    await H.page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
    await H.page.waitForSelector('[data-testid="space-encrypt-dialog"]');
    if (first) {
      await H.page.fill('[data-testid="space-new-password"]', PW);
      await H.page.fill('[data-testid="space-new-password2"]', PW);
      await H.page.click('[data-testid="space-encrypt-go"]');
      await H.page.waitForSelector('[data-testid="space-recovery"]');
      await H.page.check('[data-testid="space-kept"]');
    } else {
      const pw = await H.page.$('[data-testid="space-password"]');
      if (pw) await pw.fill(PW);
    }
    await H.page.click('[data-testid="space-encrypt-go"]');
    await H.page.waitForSelector('[data-testid="space-encrypt-dialog"]', { state: 'detached', timeout: 30000 });
    await H.flush();
    await H.flush();
  };
  /** Format d'un fichier : clair, v1 (MGLSPC1) ou v2 (lié à sa place). */
  H.fmt = (f) => {
    try {
      const b = fs.readFileSync(f);
      return K.isLegacyFile(b) ? 'v1' : K.isSealed(b) ? 'v2' : 'clair';
    } catch (e) {
      return 'absent';
    }
  };
  /** Fichiers en clair dans le dossier d'un élément (hors copies *.tmp). */
  H.plainFiles = (id) => {
    const out = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) walk(f);
        else if (!e.name.endsWith('.tmp') && !K.isSealed(fs.readFileSync(f))) out.push(path.relative(path.join(H.LIB, id), f));
      }
    };
    try {
      walk(path.join(H.LIB, id));
    } catch {}
    return out;
  };
  H.diag = () => {
    try {
      return fs.readFileSync(path.join(UD, 'diagnostic.log'), 'utf8');
    } catch {
      return '';
    }
  };
  H.title = (id) => H.st((id) => (window.__store.getState().drafts.find((d) => d.id === id) || {}).title, id);
  return H;
}
/** Écrit nouveau créé DANS l'espace ouvert (jamais en clair sur le disque). */
async function secretDraft(H, ws, name, text) {
  const id = await H.st(async ({ ws, name, text }) => {
    const s = () => window.__store.getState();
    s().navigate({ name: 'workspace', workspaceId: ws, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles([{ name: `${name}.md`, data: new TextEncoder().encode(`# ${name}\n\n${text}`).buffer }]);
    const g = s().drafts.find((d) => d.title.startsWith(name)).id;
    if (!s().wsItems.some((i) => i.workspaceId === ws && i.refId === g)) s().addToWorkspace(ws, null, 'draft', g);
    return g;
  }, { ws, name, text });
  await H.flush();
  await H.flush();
  await H.idle();
  return id;
}
const draftEntry = (db, id, title) => ({ ...(db.drafts && db.drafts[0] ? db.drafts[0] : { fileName: 'document.docx', externalPath: null, wordCount: 0, template: null, createdAt: 1, updatedAt: 1 }), id, title });
async function restoreFrom(H, zip) {
  await H.app.evaluate(({ dialog, Menu }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    dialog.showMessageBox = async () => ({ response: 0 });
    dialog.showErrorBox = (t, m) => {
      globalThis.__restoreError = m;
    };
    const find = (items) => {
      for (const i of items) {
        if (i.label === 'Restaurer une sauvegarde…') return i;
        if (i.submenu) {
          const r = find(i.submenu.items);
          if (r) return r;
        }
      }
      return null;
    };
    find(Menu.getApplicationMenu().items).click();
  }, zip);
  for (let i = 0; i < 300; i++) {
    try {
      if (fs.readdirSync(path.join(H.UD, 'backups')).some((n) => n.startsWith('avant-restauration-'))) return true;
    } catch {}
    await wait(100);
  }
  return false;
}
function zipOf(H, out) {
  const stage = path.join(H.home, 'stage-' + Date.now());
  fs.mkdirSync(stage);
  fs.cpSync(H.LIB, path.join(stage, 'library'), { recursive: true });
  fs.copyFileSync(H.DB, path.join(stage, 'db.json'));
  execFileSync('zip', ['-r', '-q', out, 'db.json', 'library'], { cwd: stage });
  return out;
}

try {
  // ── 1. Capsule plus ancienne + « Gamma » listé dans la base commune ──
  if (want(1)) {
    const H = profile('rollback');
    await H.launch();
    const s = await H.seed(['Alpha']);
    const P = s.ws;
    await H.encrypt(P);
    await H.quit();
    const oldDb = H.db(); // capsule qui ne cite qu'Alpha
    await H.launch();
    ok(await H.unlockUi(P), '1. déverrouillage');
    await H.idle();
    const G = await secretDraft(H, P, 'Gamma', 'SECRET-GAMMA ' + 'y'.repeat(60));
    const cur1 = H.db();
    ok(H.plainFiles(G).length === 0 && cur1.spaceOwners[G] === P, '1. « Gamma » créé dans l’espace : scellé, à P');
    await H.quit();
    const anchor = fs.readFileSync(path.join(H.UD, 'spaces-anchor.json'));
    const variants = [
      { via: 'drafts', delAnchor: false, delOwner: false },
      { via: 'trash', delAnchor: false, delOwner: true },
      { via: 'drafts', delAnchor: true, delOwner: false },
      { via: 'trash', delAnchor: true, delOwner: true },
    ];
    for (const v of variants) {
      const tag = `1. (${v.via}, repère ${v.delAnchor ? 'supprimé' : 'gardé'}, propriétaire ${v.delOwner ? 'retiré' : 'gardé'})`;
      const evil = JSON.parse(JSON.stringify(cur1));
      evil.sealedSpaces[P] = oldDb.sealedSpaces[P];
      if (v.delOwner) delete evil.spaceOwners[G];
      evil.spacePending = [G];
      if (v.via === 'trash') evil.trash = [...(evil.trash || []), { id: 'tr-' + G, kind: 'draft', deletedAt: Date.now(), item: { id: G, title: 'x' }, files: [{ ownerId: G, name: 'document.docx' }] }];
      else evil.drafts = [...(evil.drafts || []), draftEntry(evil, G, 'Gamma (attaquant)')];
      fs.writeFileSync(H.DB, JSON.stringify(evil));
      fs.rmSync(H.DB + '.bak', { force: true });
      if (v.delAnchor) fs.rmSync(path.join(H.UD, 'spaces-anchor.json'), { force: true });
      else fs.writeFileSync(path.join(H.UD, 'spaces-anchor.json'), anchor);
      await H.launch();
      await H.capture();
      ok(await H.unlockUi(P), tag + ' déverrouillage');
      await H.idle();
      await H.flush();
      await H.idle();
      ok(H.plainFiles(G).length === 0, tag + ' : aucun fichier de Gamma en clair', H.plainFiles(G));
      const w = await H.store(G, 'document.docx', 'écrit par-dessus');
      ok(!w.ok, tag + ' : écrire Gamma en clair est refusé', w.error);
      if (!v.delAnchor) ok(!!(await H.said(/plus ancien/)), tag + ' : le retour en arrière est dit');
      await H.quit();
    }
  }

  // ── 2. Capsule qui note une sortie pas terminée, remise en place plus tard ──
  if (want(2)) {
    const H = profile('notes');
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const B = s.ids.Beta;
    const fB = path.join(H.LIB, B, 'document.docx');
    await H.encrypt(P);
    await H.quit();
    const veryOldB = fs.readFileSync(fB); // version d'avant, chiffrée, à la même place
    // Sortie de Beta arrêtée net après sa note (copie pas encore écrite) : base et fichier saisis à cet instant.
    await H.launch({ MARGINALIA_E2E_FAULT: `stall:${B}${path.sep}document.docx#1`, MARGINALIA_E2E_SLOW_MS: '15000' });
    ok(await H.unlockUi(P), '2. déverrouillage');
    await H.idle();
    const wB = await H.store(B, 'document.docx', 'Beta, version récente ' + 'z'.repeat(40));
    ok(wB.ok && H.fmt(fB) === 'v2' && !fs.readFileSync(fB).equals(veryOldB), '2. Beta réécrit dans l’espace (chiffré)', wB.error || '');
    await H.leave(P, B);
    await H.flush();
    await wait(1500);
    const noted = H.db();
    const oldB = fs.readFileSync(fB);
    const anchor0 = fs.readFileSync(path.join(H.UD, 'spaces-anchor.json'));
    const rec = K.openCapsuleInfo(await K.unlock(noted.spaceKeys, PW), P, noted.sealedSpaces[P]).released[B] || [];
    ok((noted.spacePending || []).includes(B) && rec.length === 1 && rec[0][0] === 'document.docx' && H.fmt(fB) === 'v2', '2. sortie notée dans la capsule (fichier, empreinte), fichier encore chiffré', rec);
    await H.kill();
    // 2a. Version plus ancienne remise à la place du fichier noté : pas couverte par la note.
    fs.writeFileSync(fB, veryOldB);
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), '2a. déverrouillage (version plus ancienne à la place du fichier noté)');
    await H.idle();
    await H.flush();
    await H.idle();
    ok(fs.readFileSync(fB).equals(veryOldB), '2a. la version plus ancienne reste chiffrée (empreinte différente de la note)', H.fmt(fB));
    ok(!!(await H.said(/reste chiffré/)), '2a. la personne est prévenue', await H.st(() => window.__said));
    await H.quit();
    // Tout le dossier remis tel qu'à l'arrêt (base, repère, fichier) : la sortie reprend.
    fs.writeFileSync(H.DB, JSON.stringify(noted));
    fs.rmSync(H.DB + '.bak', { force: true });
    fs.writeFileSync(path.join(H.UD, 'spaces-anchor.json'), anchor0);
    fs.writeFileSync(fB, oldB);
    await H.launch();
    ok(await H.unlockUi(P), '2. relance, déverrouillage');
    await H.idle();
    ok(H.fmt(fB) === 'clair', '2. la note de la capsule fait finir la sortie (commun)', H.fmt(fB));
    await H.addTo(P, B);
    await H.flush();
    await H.flush();
    await H.idle();
    ok(H.fmt(fB) === 'v2', '2. Beta rentré dans l’espace : de nouveau chiffré');
    await H.quit();
    const anchor = fs.readFileSync(path.join(H.UD, 'spaces-anchor.json'));
    const now = H.db();
    for (const delAnchor of [false, true]) {
      const tag = `2. (repère ${delAnchor ? 'supprimé' : 'gardé'})`;
      const evil = JSON.parse(JSON.stringify(now));
      evil.sealedSpaces[P] = noted.sealedSpaces[P];
      delete evil.spaceOwners[B];
      evil.spacePending = [B];
      evil.drafts = [...(evil.drafts || []).filter((d) => d.id !== B), draftEntry(evil, B, 'Beta (attaquant)')];
      fs.writeFileSync(H.DB, JSON.stringify(evil));
      fs.rmSync(H.DB + '.bak', { force: true });
      fs.writeFileSync(fB, oldB);
      if (delAnchor) fs.rmSync(path.join(H.UD, 'spaces-anchor.json'), { force: true });
      else fs.writeFileSync(path.join(H.UD, 'spaces-anchor.json'), anchor);
      await H.launch();
      await H.capture();
      ok(await H.unlockUi(P), tag + ' déverrouillage');
      await H.idle();
      await H.flush();
      await H.idle();
      ok(H.fmt(fB) === 'v2' && fs.readFileSync(fB).equals(oldB), tag + ' : la note de l’ancienne capsule est annulée, le fichier reste chiffré', H.fmt(fB));
      ok(!!(await H.said(/restent chiffrés/)), tag + ' : l’avertissement le dit', await H.st(() => window.__said));
      const after = H.db();
      const left = K.openCapsuleInfo(await K.unlock(after.spaceKeys, PW), P, after.sealedSpaces[P]).released;
      ok(!left[B], tag + ' : la note a quitté la capsule', left);
      await H.quit();
    }
  }

  // ── 3. Ancien fichier scellé par P d'un écrit passé à Q ──
  if (want(3)) {
    const H = profile('oldseal');
    await H.launch();
    const s = await H.seed(['Alpha']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.encrypt(P);
    const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
    await H.flush();
    await H.encrypt(Q, false);
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    const oldP = fs.readFileSync(fA);
    await H.launch();
    await H.unlockUi(P);
    await H.idle();
    await H.unlockUi(Q);
    await H.idle();
    await H.leave(P, A);
    await H.addTo(Q, A);
    await H.flush();
    await H.flush();
    await H.idle();
    ok(H.db().spaceOwners[A] === Q && H.fmt(fA) === 'v2', '3. Alpha passé de P à Q, chiffré');
    await H.quit();
    fs.writeFileSync(fA, oldP);
    const evil = H.db();
    evil.spaceOwners[A] = P;
    evil.spacePending = [A];
    evil.drafts = [...(evil.drafts || []), draftEntry(evil, A, 'Alpha (attaquant)')];
    fs.writeFileSync(H.DB, JSON.stringify(evil));
    fs.rmSync(H.DB + '.bak', { force: true });
    await H.launch();
    ok(await H.unlockUi(P), '3. seul P déverrouillé');
    await H.idle();
    await H.flush();
    await H.idle();
    ok(H.fmt(fA) === 'v2', '3. le contenu d’un écrit cité par Q n’est pas écrit en clair', H.fmt(fA));
    await H.quit();
  }

  // ── 4. MGLSPC1 glissé dans un écrit sorti, éléments notés et ancien ticket forgés ──
  if (want(4)) {
    const H = profile('replay');
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
    const B = s.ids.Beta;
    await H.encrypt(P);
    await H.quit();
    const sk = await K.unlock(H.db().spaceKeys, PW);
    const plainA = K.open(sk, P, fs.readFileSync(path.join(H.LIB, A, 'document.docx')), `${A}/document.docx`);
    const v1A = K.seal(sk, P, plainA);
    await H.launch();
    await H.unlockUi(P);
    await H.idle();
    await H.leave(P, B);
    await H.flush();
    await H.flush();
    await H.idle();
    ok(H.plainFiles(B).length === 1, '4. Beta sorti : commun');
    await H.quit();
    const planted = path.join(H.LIB, B, 'versions', 'old.docx');
    fs.mkdirSync(path.dirname(planted), { recursive: true });
    fs.writeFileSync(planted, v1A);
    const evil = H.db();
    evil.spacePending = [B];
    evil.spaceRelease = { [B]: 'a'.repeat(64) };
    fs.writeFileSync(H.DB, JSON.stringify(evil));
    fs.rmSync(H.DB + '.bak', { force: true });
    await H.launch();
    ok(await H.unlockUi(P), '4. déverrouillage');
    await H.idle();
    await H.flush();
    await H.idle();
    ok(K.isSealed(fs.readFileSync(planted)), '4. le fichier glissé (contenu d’Alpha) reste chiffré', H.fmt(planted));
    ok(!('spaceRelease' in H.db()), '4. l’ancien ticket a quitté la base');
    await H.quit();
    sk.fill(0);
  }

  // ── 5. Fermeture pendant un pas d'entretien lent ──
  if (want(5)) {
    const H = profile('quit');
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
    const B = s.ids.Beta;
    await H.encrypt(P);
    await H.quit();
    const sk = await K.unlock(H.db().spaceKeys, PW);
    const fA = path.join(H.LIB, A, 'document.docx');
    const v1 = () => fs.writeFileSync(fA, K.seal(sk, P, K.open(sk, P, fs.readFileSync(fA), K.isLegacyFile(fs.readFileSync(fA)) ? undefined : `${A}/document.docx`)));
    for (const [n, env, answers] of [
      [1, {}, null],
      [2, { MARGINALIA_E2E_DRAIN_MS: '2000', MARGINALIA_E2E_QUIT_ANSWERS: Array(30).fill('wait').join(',') }, 'wait'],
    ]) {
      v1(); // Alpha à l'ancien format : l'entretien le convertira (une lecture lente)
      await H.launch({ MARGINALIA_E2E_FAULT: `slow:${A}${path.sep}document.docx`, MARGINALIA_E2E_SLOW_MS: '9000', ...env });
      await H.unlockUi(P);
      await wait(500);
      ok(await H.st(async () => (await window.marginalia.spaces.status()).busy), `5.${n} l’entretien lit lentement`);
      const title = `Beta modifié avant de quitter ${n}`;
      await H.st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: B, t: title });
      await wait(200);
      await H.quit();
      if (answers) ok(/enregistrement d’un espace pas terminé/.test(H.diag()), `5.${n} borne atteinte : la question a été posée (réponse : attendre)`);
      await H.launch();
      await H.unlockUi(P);
      await H.idle();
      ok((await H.title(B)) === title, `5.${n} la dernière modification est gardée`, await H.title(B));
      await H.quit();
    }
    sk.fill(0);
  }

  // ── 6. Verrouillage de l'app pendant le même pas lent ──
  if (want(6)) {
    const H = profile('applock');
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
    const B = s.ids.Beta;
    await H.encrypt(P);
    await H.quit();
    const sk = await K.unlock(H.db().spaceKeys, PW);
    const fA = path.join(H.LIB, A, 'document.docx');
    fs.writeFileSync(fA, K.seal(sk, P, K.open(sk, P, fs.readFileSync(fA), `${A}/document.docx`)));
    sk.fill(0);
    await H.launch();
    const en = await H.st(async (pw) => {
      const p = await window.marginalia.security.prepare();
      await window.marginalia.security.enable(p.token, { password: pw, autoLockMinutes: 30, touchId: false, lockOnSleep: false });
      for (let i = 0; i < 600; i++) {
        const st = await window.marginalia.security.status();
        if (st.migration && st.migration.finished) return st.migration.to;
        await new Promise((r) => setTimeout(r, 100));
      }
      return 'délai';
    }, APW);
    ok(en === 'encrypted', '6. verrouillage de l’app activé', en);
    await H.quit();
    const unlockApp = async () => {
      await H.page.waitForSelector('#lock-password', { timeout: 30000 });
      await H.page.fill('#lock-password', APW);
      await H.page.click('.lock-submit');
      await H.ready();
    };
    await H.launch({ MARGINALIA_E2E_FAULT: `slow:${A}${path.sep}document.docx`, MARGINALIA_E2E_SLOW_MS: '9000' }, { locked: true });
    await unlockApp();
    ok(await H.unlockUi(P), '6. déverrouillage de l’espace');
    await wait(500);
    ok(await H.st(async () => (await window.marginalia.spaces.status()).busy), '6. l’entretien lit lentement');
    await H.st((id) => window.__store.getState().patch('drafts', id, { title: 'Beta modifié avant le verrouillage' }), B);
    await wait(200);
    H.st(() => window.marginalia.security.lockNow()).catch(() => {});
    await H.page.waitForSelector('#lock-password', { timeout: 60000 });
    await unlockApp();
    ok(await H.unlockUi(P), '6. après le verrouillage, déverrouillage de l’espace');
    await H.idle();
    ok((await H.title(B)) === 'Beta modifié avant le verrouillage', '6. la dernière modification est gardée', await H.title(B));
    await H.quit();
  }

  // ── 7. quarantaine.json forgé ──
  if (want(7)) {
    const H = profile('aside');
    await H.launch();
    const s = await H.seed(['Alpha']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.encrypt(P);
    const C = await H.st(async () => {
      const st = () => window.__store.getState();
      st().navigate({ name: 'library' });
      await new Promise((r) => setTimeout(r, 300));
      await st().importFiles([{ name: 'Commun.md', data: new TextEncoder().encode('# Commun\n\ntexte commun').buffer }]);
      return st().drafts.find((d) => d.title.startsWith('Commun')).id;
    });
    await H.flush();
    await H.quit();
    // Une vraie quarantaine (marque de quarantaine, citée nulle part), des écrits réels, et un dossier en
    // clair cité nulle part ; liste forgée avec, comme « marque de la quarantaine », celle de l'espace P.
    const orphQ = path.join(H.LIB, 'orphq');
    fs.mkdirSync(orphQ, { recursive: true });
    fs.writeFileSync(path.join(orphQ, 'document.docx'), Buffer.from('MGLSPC2\0' + 'q'.repeat(80)));
    const orphP = path.join(H.LIB, 'orphplain');
    fs.mkdirSync(orphP, { recursive: true });
    fs.writeFileSync(path.join(orphP, 'document.docx'), 'texte en clair, cité nulle part');
    const markP = fs.readFileSync(path.join(H.LIB, A, 'document.docx')).subarray(8, 16).toString('hex');
    // Clés présentes : même une liste qui ne cite que la vraie quarantaine (qui serait déplacée sans clés)
    // est refusée : la quarantaine se relit avec le mot de passe.
    fs.writeFileSync(path.join(H.UD, 'quarantaine.json'), JSON.stringify({ v: 1, ids: ['orphq'] }));
    await H.launch();
    await H.st(() => window.__store.getState().navigate({ name: 'settings' }));
    await wait(1000);
    ok(!(await H.page.$('[data-testid="settings-quarantine-aside"]')), '7. clés présentes : « Mettre de côté » n’est pas proposé');
    const r1 = await H.st(() => window.marginalia.spaces.setAsideQuarantine({ understood: true }));
    ok(!r1.ok && /clés des espaces chiffrés sont présentes/.test(r1.error || '') && [A, C, 'orphq', 'orphplain'].every((id) => fs.existsSync(path.join(H.LIB, id))), '7. … et refusé par le processus principal (clés présentes), rien de déplacé', r1);
    await H.quit();
    fs.writeFileSync(path.join(H.UD, 'quarantaine.json'), JSON.stringify({ v: 1, ids: [A, C, 'orphq', 'orphplain'], mark: markP }));
    // Clés retirées de la base : aucun mot de passe n'ouvre plus rien, mais un écrit cité ou non scellé ne bouge pas.
    const evil = H.db();
    delete evil.spaceKeys;
    fs.writeFileSync(H.DB, JSON.stringify(evil));
    fs.rmSync(H.DB + '.bak', { force: true });
    await H.launch();
    await H.st(() => window.__store.getState().navigate({ name: 'settings' }));
    await H.page.waitForSelector('[data-testid="settings-quarantine-aside"]', { timeout: 15000 });
    const label = await H.body();
    ok(/Clés des espaces chiffrés introuvables/.test(label), '7. clés absentes : proposé, sous un titre qui dit vrai');
    const r2 = await H.st(() => window.marginalia.spaces.setAsideQuarantine({ understood: true }));
    ok(!r2.ok && [A, C, 'orphq', 'orphplain'].every((id) => fs.existsSync(path.join(H.LIB, id))), '7. clés absentes : rien de déplacé (Alpha et Commun cités, le dossier en clair n’a pas la marque, orphq n’a pas la marque listée)', r2);
    // Liste sans marque forgée : seule la vraie quarantaine (marque unique, citée nulle part) est déplacée.
    fs.writeFileSync(path.join(H.UD, 'quarantaine.json'), JSON.stringify({ v: 1, ids: ['orphq'] }));
    const r3 = await H.st(() => window.marginalia.spaces.setAsideQuarantine({ understood: true }));
    ok(r3.ok && r3.moved === 1 && !fs.existsSync(orphQ) && fs.existsSync(path.join(r3.dir, 'orphq', 'document.docx')), '7. la vraie quarantaine est déplacée (pas supprimée)', r3);
    await H.quit();
  }

  // ── 8. Restauration pendant une sortie arrêtée entre sa décision et l'écriture de sa copie ──
  if (want(8)) {
    const H = profile('restore');
    await H.launch();
    const s = await H.seed(['Alpha']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.encrypt(P);
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    const backup = zipOf(H, path.join(H.home, 'sauvegarde.zip'));
    const backupA = fs.readFileSync(fA);
    await H.launch({ MARGINALIA_E2E_FAULT: `stall:${A}${path.sep}document.docx#1`, MARGINALIA_E2E_SLOW_MS: '8000' });
    ok(await H.unlockUi(P), '8. déverrouillage');
    await H.idle();
    await H.leave(P, A);
    await H.flush(); // la sortie décide, puis s'arrête avant d'écrire sa copie (8 s)
    ok(await restoreFrom(H, backup), '8. sauvegarde restaurée pendant ce temps');
    await wait(11000);
    ok(!(await H.app.evaluate(() => globalThis.__restoreError || '')), '8. aucune erreur de restauration');
    ok(fs.readFileSync(fA).equals(backupA), '8. le fichier restauré est celui de la sauvegarde (chiffré) : la sortie n’a rien écrit par-dessus', H.fmt(fA));
    await H.quit();
  }

  // ── 9. Écrit commun avec un fichier MGLSPC1 scellé par P ──
  if (want(9)) {
    const H = profile('legacy');
    await H.launch();
    const s = await H.seed(['Alpha']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.encrypt(P);
    await H.unlockUi(P).catch(() => {});
    await H.leave(P, A);
    await H.flush();
    await H.flush();
    await H.idle();
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    ok(H.fmt(fA) === 'clair', '9. Alpha commun');
    const sk = await K.unlock(H.db().spaceKeys, PW);
    const plain = fs.readFileSync(fA);
    fs.writeFileSync(fA, K.seal(sk, P, plain)); // ce qu'une version précédente a pu laisser
    sk.fill(0);
    await H.launch();
    ok(await H.unlockUi(P), '9. déverrouillage de P');
    await H.idle();
    const r = await H.read(A);
    ok(!r.ok && /format d’avant la 3\.63/.test(r.error || '') && /remettez-le dans cet espace/.test(r.error || ''), '9. P ne cite pas Alpha : l’ancien fichier n’est pas lu, même P ouvert ; le message dit pourquoi et l’issue', r);
    const w = await H.store(A, 'document.docx', 'en clair ?');
    ok(!w.ok && /remettez-le dans cet espace/.test(w.error || ''), '9. jamais écrit en clair ; le message donne l’issue', w.error);
    ok(H.fmt(fA) === 'v1', '9. fichier laissé tel quel');
    await H.capture();
    await H.page.click(`[data-ws-id="${P}"]`, { button: 'right' });
    await H.page.getByRole('menuitem', { name: 'Retirer le chiffrement…' }).click();
    await H.page.fill('[data-testid="space-decrypt-dialog"] [data-testid="space-password"]', PW);
    await H.page.click('[data-testid="space-decrypt-go"]');
    const said9 = await H.said(/pas été retiré/);
    if (await H.page.$('[data-testid="space-decrypt-dialog"]')) await H.page.keyboard.press('Escape').catch(() => {});
    await H.flush();
    ok(!!said9 && /Alpha/.test(said9) && !!H.db().sealedSpaces[P] && H.fmt(fA) === 'v1', '9. retirer le chiffrement de P : refusé, le message nomme l’écrit, rien en clair', said9);
    await H.addTo(P, A);
    await H.flush();
    await H.flush();
    await H.idle();
    ok(H.fmt(fA) === 'v2', '9. issue : remis dans P, converti');
    await H.leave(P, A);
    await H.flush();
    await H.flush();
    await H.idle();
    ok(H.fmt(fA) === 'clair', '9. puis retiré : commun', H.fmt(fA));
    await H.quit();
  }
  // Espaces P (« Privé ») et Q (« Autre »), tous deux chiffrés ; Alpha dans P.
  const twoSpaces = async (H, names = ['Alpha']) => {
    await H.launch();
    const s = await H.seed(names);
    await H.encrypt(s.ws);
    const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
    await H.flush();
    await H.encrypt(Q, false);
    await H.quit();
    return { P: s.ws, Q, ids: s.ids };
  };
  /** Espace dont la clé a scellé ce fichier (P, Q, ou null). */
  const sealer = async (H, f, wss) => {
    const sk = await K.unlock(H.db().spaceKeys, PW);
    try {
      return K.ownerOf(sk, fs.readFileSync(f), wss);
    } finally {
      sk.fill(0);
    }
  };
  const citedBy = async (H, ws, id) => {
    const sk = await K.unlock(H.db().spaceKeys, PW);
    try {
      const c = JSON.parse(K.openCapsule(sk, ws, H.db().sealedSpaces[ws]));
      return K.capsuleFileOwners(c).has(id) || K.capsuleRanged(c).has(id); // contient ou range
    } finally {
      sk.fill(0);
    }
  };
  const dropUi = async (H, ws) => {
    await H.page.click(`[data-ws-id="${ws}"]`, { button: 'right' });
    await H.page.getByRole('menuitem', { name: 'Retirer le chiffrement…' }).click();
    await H.page.fill('[data-testid="space-decrypt-dialog"] [data-testid="space-password"]', PW);
    await H.page.click('[data-testid="space-decrypt-go"]');
    await H.page.waitForSelector('[data-testid="space-decrypt-dialog"]', { state: 'detached', timeout: 20000 }).catch(() => {});
    if (await H.page.$('[data-testid="space-decrypt-dialog"]')) await H.page.keyboard.press('Escape').catch(() => {});
    await H.flush();
    await H.idle();
  };

  // ── 10. Ancienne capsule de P (qui cite Alpha) remise, Alpha passé depuis à Q (verrouillé) ──
  if (want(10)) {
    for (const v of [
      { anchor: 'remis', act: 'retrait' },
      { anchor: 'remis', act: 'sortie' },
      { anchor: 'supprimé', act: 'retrait' },
    ]) {
      const tag = `10. (repère ${v.anchor}, ${v.act})`;
      const H = profile('rbdrop');
      const { P, Q, ids } = await twoSpaces(H);
      const A = ids.Alpha;
      const oldDb = H.db();
      const anchorF = path.join(H.UD, 'spaces-anchor.json');
      const oldAnchor = fs.readFileSync(anchorF);
      const fA = path.join(H.LIB, A, 'document.docx');
      await H.launch();
      await H.unlockUi(P);
      await H.idle();
      await H.unlockUi(Q);
      await H.idle();
      await H.leave(P, A);
      await H.addTo(Q, A);
      await H.flush();
      await H.flush();
      await H.idle();
      await H.st((id) => window.__store.getState().patch('drafts', id, { title: 'Alpha SECRET-DANS-Q' }), A);
      await H.flush();
      await H.idle();
      await H.quit();
      ok(H.db().spaceOwners[A] === Q && (await sealer(H, fA, [P, Q])) === Q, `${tag} : Alpha est dans Q, scellé par Q`);
      // Quelqu'un, sans mot de passe : l'ancienne capsule de P (qui cite Alpha), Alpha retiré des propriétaires.
      const evil = H.db();
      evil.sealedSpaces[P] = oldDb.sealedSpaces[P];
      delete evil.spaceOwners[A];
      fs.writeFileSync(H.DB, JSON.stringify(evil));
      fs.rmSync(H.DB + '.bak', { force: true });
      if (v.anchor === 'remis') fs.writeFileSync(anchorF, oldAnchor);
      else fs.rmSync(anchorF, { force: true });
      await H.launch();
      await H.capture();
      ok(await H.unlockUi(P), `${tag} : P seul déverrouillé`);
      await H.idle();
      if (v.anchor === 'supprimé') ok(!!(await H.said(/repère de version est absent/)), `${tag} : la personne est prévenue (repère absent), avant tout effet`);
      let said10 = null;
      if (v.act === 'retrait') {
        await dropUi(H, P);
        said10 = await H.said(/n’a pas été retiré/);
      } else {
        await H.leave(P, A);
        await H.flush();
        await H.flush();
        await H.idle();
      }
      ok(H.fmt(fA) !== 'clair' && (await sealer(H, fA, [P, Q])) === Q, `${tag} : Alpha jamais en clair, toujours scellé par Q`, H.fmt(fA));
      await H.quit();
      ok(await citedBy(H, Q, A), `${tag} : la capsule de Q cite toujours Alpha`);
      // Ancienne capsule de P et capsule de Q citent toutes deux Alpha : le retrait du chiffrement de P est
      // refusé (rien ne change), le message nomme Q.
      if (v.act === 'retrait') ok(!!(H.db().sealedSpaces || {})[P] && !!said10 && /Autre/.test(said10) && !fs.readFileSync(H.DB, 'utf8').includes('SECRET-DANS-Q'), `${tag} : retrait du chiffrement de P refusé (Q cite Alpha) ; P reste chiffré, rien dans la base commune`, said10);
      await H.launch();
      ok(await H.unlockUi(Q), `${tag} : Q déverrouillé`);
      await H.idle();
      const r = await H.read(A);
      ok(r.ok, `${tag} : Alpha se lit dans Q`, r);
      await H.quit();
    }
  }

  // ── 11. Ancien fichier MGLSPC1 d'Alpha (dans Q, verrouillé) glissé dans le dossier de Beta (dans P) ──
  if (want(11)) {
    for (const v of [
      { rel: 'versions/old.docx', act: 'sortie' },
      { rel: 'versions/old.docx', act: 'retrait' },
      { rel: 'document.docx', act: 'sortie' },
    ]) {
      const tag = `11. (${v.rel}, ${v.act})`;
      const H = profile('plantv1');
      await H.launch();
      const s = await H.seed(['Beta']);
      const P = s.ws;
      const B = s.ids.Beta;
      await H.encrypt(P);
      const s2 = await H.seed(['Alpha'], 'Secret');
      const Q = s2.ws;
      const A = s2.ids.Alpha;
      await H.encrypt(Q, false);
      await H.quit();
      const sk = await K.unlock(H.db().spaceKeys, PW);
      const plainA = K.open(sk, Q, fs.readFileSync(path.join(H.LIB, A, 'document.docx')), `${A}/document.docx`);
      const dst = path.join(H.LIB, B, v.rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, K.seal(sk, Q, plainA)); // MGLSPC1 : rien ne le lie à sa place
      sk.fill(0);
      await H.launch();
      await H.capture();
      ok(await H.unlockUi(P), `${tag} : P seul déverrouillé`);
      await H.idle();
      ok(H.fmt(dst) === 'v1', `${tag} : le fichier glissé n’est ni converti ni transféré`, H.fmt(dst));
      const rr = await H.read(B, v.rel);
      ok(!rr.ok && /format d’avant la 3\.63/.test(rr.error || ''), `${tag} : il n’est pas lu sous Beta, et le message dit pourquoi`, rr);
      if (v.act === 'retrait') await dropUi(H, P);
      else {
        await H.leave(P, B);
        await H.flush();
        await H.flush();
        await H.idle();
      }
      const b = fs.readFileSync(dst);
      ok(K.isSealed(b) && !b.equals(plainA), `${tag} : le contenu d’Alpha n’est jamais écrit en clair sous Beta`, H.fmt(dst));
      ok(H.fmt(path.join(H.LIB, A, 'document.docx')) !== 'clair', `${tag} : Alpha reste chiffré`);
      plainA.fill(0);
      await H.quit();
    }
  }

  // ── 12. Sortie notée dans la capsule de P, interrompue ; Alpha mis ensuite dans Q, P verrouillé ──
  if (want(12)) {
    const H = profile('staleq');
    const { P, Q, ids } = await twoSpaces(H);
    const A = ids.Alpha;
    const fA = path.join(H.LIB, A, 'document.docx');
    await H.launch({ MARGINALIA_E2E_CRASH_AT: 'move-tmp' });
    await H.unlockUi(P);
    await H.idle();
    await H.leave(P, A);
    await H.st(() => window.__store.getState().updateSettings({})).catch(() => {});
    const alive = () => !!H.app && H.proc.exitCode === null && !H.proc.signalCode;
    for (let i = 0; i < 100 && alive(); i++) await wait(100);
    await H.kill();
    const h1 = fs.readFileSync(fA);
    const sk = await K.unlock(H.db().spaceKeys, PW);
    const rec = K.openCapsuleInfo(sk, P, H.db().sealedSpaces[P]).released;
    ok(!!rec[A] && K.ownerOf(sk, h1, [P, Q]) === P, '12. arrêt après la note : sortie notée dans la capsule de P, fichier encore scellé par P');
    await H.launch();
    ok(await H.unlockUi(Q), '12. Q seul déverrouillé');
    await H.idle();
    await H.flush();
    ok(K.ownerOf(sk, fs.readFileSync(fA), [P, Q]) === P, '12. P verrouillé : la sortie notée n’est pas appliquée (fichier encore scellé par P)', H.fmt(fA));
    await H.addTo(Q, A);
    await H.flush();
    await H.flush();
    await H.idle();
    await H.quit();
    ok(H.db().spaceOwners[A] === Q && K.ownerOf(sk, fs.readFileSync(fA), [P, Q]) === Q, '12. Alpha mis dans Q (P verrouillé) : transféré à Q');
    // Quelqu'un, sans mot de passe : le chiffré de P remis, Alpha retiré des propriétaires, noté « en cours ».
    fs.writeFileSync(fA, h1);
    const evil = H.db();
    delete evil.spaceOwners[A];
    evil.spacePending = [...new Set([...(evil.spacePending || []), A])];
    fs.writeFileSync(H.DB, JSON.stringify(evil));
    fs.rmSync(H.DB + '.bak', { force: true });
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), '12. P seul déverrouillé');
    await H.idle();
    await H.flush();
    ok(H.fmt(fA) !== 'clair', '12. la note restée dans la capsule de P ne rend pas lisible Alpha, que Q cite', H.fmt(fA));
    const said12 = await H.said(/reste chiffré|restent chiffrés/);
    ok(!!said12 && /Autre/.test(said12), '12. la personne sait pourquoi (rangé dans « Autre »)', said12);
    await H.quit();
    ok(await citedBy(H, Q, A), '12. la capsule de Q cite toujours Alpha');
    sk.fill(0);
  }

  // ── 13. Alpha dans P et dans Q (aucune attaque) ; Q verrouillé ; retrait du chiffrement de P ──
  if (want(13)) {
    const H = profile('multi');
    const { P, Q, ids } = await twoSpaces(H);
    const A = ids.Alpha;
    const fA = path.join(H.LIB, A, 'document.docx');
    await H.launch();
    await H.unlockUi(P);
    await H.idle();
    await H.unlockUi(Q);
    await H.idle();
    await H.addTo(Q, A);
    await H.flush();
    await H.flush();
    await H.idle();
    await H.quit();
    ok((await citedBy(H, P, A)) && (await citedBy(H, Q, A)) && (await sealer(H, fA, [P, Q])) === P, '13. Alpha cité par P et par Q, scellé par P');
    await H.launch();
    ok(await H.unlockUi(P), '13. P seul déverrouillé (Q verrouillé)');
    await H.idle();
    await H.capture();
    await dropUi(H, P);
    const said13 = await H.said(/n’a pas été retiré/);
    ok(!!said13 && /Autre/.test(said13) && /Alpha/.test(said13) && /Rien n’a changé/.test(said13), '13. retrait du chiffrement de P refusé : le message nomme Alpha et Q', said13);
    ok(!!H.db().sealedSpaces[P] && (await sealer(H, fA, [P, Q])) === P && !JSON.stringify(H.db().drafts).includes(A), '13. rien n’a changé : P chiffré, Alpha scellé par P, absent des écrits communs', H.fmt(fA));
    await H.quit();
    await H.launch();
    ok(await H.unlockUi(P), '13. P déverrouillé');
    await H.idle();
    ok(await H.unlockUi(Q), '13. Q déverrouillé');
    await H.idle();
    await H.leave(P, A);
    await H.flush();
    await H.flush();
    await H.idle();
    await H.quit();
    ok((await sealer(H, fA, [P, Q])) === Q, '13. Alpha retiré de P, Q ouvert : passé à Q (scellé)', H.fmt(fA));
    await H.launch();
    ok(await H.unlockUi(P), '13. P déverrouillé (Q verrouillé)');
    await H.idle();
    await dropUi(H, P);
    await H.quit();
    ok(!(H.db().sealedSpaces || {})[P] && H.db().spaceOwners[A] === Q && (await sealer(H, fA, [P, Q])) === Q, '13. retrait du chiffrement de P accepté ; Alpha reste à Q', { owner: H.db().spaceOwners[A] });
    await H.launch();
    ok(await H.unlockUi(Q), '13. Q déverrouillé');
    await H.idle();
    const r = await H.read(A);
    ok(r.ok, '13. Alpha se lit dans Q', r);
    await H.quit();
  }

  // ── 14. Passage de P à Q interrompu ; entrée de P retirée du repère (capsule de P invérifiable) ──
  if (want(14)) {
    const H = profile('suspect');
    const { P, Q, ids } = await twoSpaces(H);
    const A = ids.Alpha;
    const fA = path.join(H.LIB, A, 'document.docx');
    await H.launch({ MARGINALIA_E2E_CRASH_AT: 'move-tmp' });
    await H.unlockUi(P);
    await H.idle();
    await H.unlockUi(Q);
    await H.idle();
    await H.leave(P, A);
    await H.addTo(Q, A);
    await H.st(() => window.__store.getState().updateSettings({})).catch(() => {});
    const alive = () => !!H.app && H.proc.exitCode === null && !H.proc.signalCode;
    for (let i = 0; i < 100 && alive(); i++) await wait(100);
    await H.kill();
    ok((await citedBy(H, Q, A)) && !(await citedBy(H, P, A)) && (await sealer(H, fA, [P, Q])) === P, '14. arrêt pendant le passage : Q cite Alpha, P non, fichier encore scellé par P');
    const anchorF = path.join(H.UD, 'spaces-anchor.json');
    const an = JSON.parse(fs.readFileSync(anchorF, 'utf8'));
    delete an.gens[P];
    fs.writeFileSync(anchorF, JSON.stringify(an));
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(Q), '14. Q seul déverrouillé (P verrouillé, son entrée du repère absente)');
    await H.idle();
    await H.flush();
    ok((await sealer(H, fA, [P, Q])) === P, '14. capsule de P invérifiable : le passage n’est pas terminé sur sa foi', H.fmt(fA));
    ok(!!(await H.said(/reste chiffré|restent chiffrés/)), '14. la personne est prévenue');
    ok(await H.unlockUi(P), '14. P déverrouillé');
    ok(!!(await H.said(/repère de version est absent/)), '14. avertissement (repère absent) à l’ouverture de P');
    await H.idle();
    await H.flush();
    await H.idle();
    ok((await sealer(H, fA, [P, Q])) === Q, '14. après l’avertissement : passage terminé, scellé par Q', H.fmt(fA));
    const r = await H.read(A);
    ok(r.ok, '14. Alpha se lit', r);
    await H.quit();
  }

  // ── 15. (aucune attaque) Sortie décidée, fichier illisible juste après ; relance ──
  // La note est prise au moment de la décision (le fichier se lisait) : après la relance, elle suffit.
  if (want(15)) {
    const H = profile('leaverec');
    await H.launch();
    const s = await H.seed(['Alpha']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.encrypt(P);
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    const FLAG = path.join(H.home, 'panne');
    // Lectures de ce fichier refusées à partir de la deuxième (la note en fait une), tant que FLAG existe.
    const faults = Array.from({ length: 40 }, (_, i) => `read:${A}${path.sep}document.docx#${i + 2}`).join(',');
    await H.launch({ MARGINALIA_E2E_FAULT: faults, MARGINALIA_E2E_FAULT_FLAG: FLAG });
    await H.unlockUi(P);
    await H.idle();
    fs.writeFileSync(FLAG, '1');
    await H.leave(P, A);
    await H.flush();
    await H.flush();
    ok((await sealer(H, fA, [P])) === P, '15. sortie décidée, fichier illisible ensuite : encore scellé par P', H.fmt(fA));
    await H.quit();
    const sk = await K.unlock(H.db().spaceKeys, PW);
    const rec = K.openCapsuleInfo(sk, P, H.db().sealedSpaces[P]).released[A] || [];
    sk.fill(0);
    ok(rec.some(([r]) => r === 'document.docx'), '15. la sortie a été notée dans la capsule au moment de la décision', rec);
    fs.rmSync(FLAG, { force: true });
    await H.launch();
    ok(await H.unlockUi(P), '15. relance : P déverrouillé');
    await H.idle();
    await H.flush();
    await H.idle();
    ok(H.fmt(fA) === 'clair', '15. la note suffit : rendu lisible', H.fmt(fA));
    await H.quit();
  }
} catch (e) {
  console.log('ÉCHEC exception — ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  if (cur) await cur.quit();
  if (process.env.MARGINALIA_TEST_KEEP) console.log("profils gardés :", homes.join(" "));
  else for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
