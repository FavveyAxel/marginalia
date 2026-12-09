// Position de lecture : écrite moins souvent (≤ 20 s), sans jamais rien perdre d'autre (Electron, après npm run build).
// - une position seule n'est pas écrite tout de suite (plus de réécriture de la base toutes les 2 s) ;
//   elle l'est au plus tard ~20 s après ;
// - une modification qui n'est pas une position, faite juste après, part dans le délai normal (≤ 2 s),
//   avec la position ;
// - la position en attente part tout de suite : livre fermé (vrai lecteur), changement de vue, fenêtre
//   qui perd le focus, fenêtre cachée, verrouillage, export d'une sauvegarde, quitter, fermer la fenêtre ;
// - arrêt brutal (kill -9) : seule la dernière position peut manquer, jamais une autre modification.
// Lancer : npm run build && xvfb-run -a timeout 900 node scripts/test-electron-position-save.mjs
import { _electron as electron } from 'playwright-core';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const EXE = path.join(ROOT, 'node_modules/electron/dist/electron');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-pos-'));
const SYS_TMP = path.join(TMP, 'tmp');
fs.mkdirSync(SYS_TMP);
const UD = path.join(TMP, '.config', 'Marginalia');
const DB = path.join(UD, 'db.json');
const EPUB = path.join(ROOT, 'fixtures/discours.epub');
const PASSWORD = 'cheval agrafe batterie';

const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, timeout = 15000, step = 100) {
  const t0 = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* pas encore */
    }
    if (Date.now() - t0 > timeout) return null;
    await sleep(step);
  }
}
const readDb = () => JSON.parse(fs.readFileSync(DB, 'utf8'));
const diskBook = () => readDb().books[0];
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** Temps (ms) jusqu'à ce que la position du livre sur le disque soit `pos`, ou null après `timeout`. */
async function diskPosWithin(pos, timeout) {
  const t0 = Date.now();
  return (await waitFor(() => sameJson(diskBook().position, pos), timeout, 50)) ? Date.now() - t0 : null;
}

let app = null;
let page = null;
async function launch(args = [], { expectLock = false } = {}) {
  const env = { ...process.env, HOME: TMP, XDG_CONFIG_HOME: path.join(TMP, '.config'), TMPDIR: SYS_TMP, VITE_DEV_SERVER_URL: '', MARGINALIA_E2E: '1', MARGINALIA_E2E_FAKE_SAFESTORAGE: '1' };
  delete env.MARGINALIA_APPLE_BOOKS;
  app = await electron.launch({ executablePath: EXE, args: ['--no-sandbox', ROOT, ...args], env, timeout: 60000 });
  page = await app.firstWindow();
  await app.evaluate(({ dialog, shell }) => {
    globalThis.__dlg = { calls: [], answers: {} };
    const rec = (kind) => async (...a) => {
      const opts = a.find((x) => x && typeof x === 'object' && !x.webContents && (x.message || x.title || x.filters || x.defaultPath)) || {};
      globalThis.__dlg.calls.push({ kind, message: opts.message || opts.title || '' });
      const q = globalThis.__dlg.answers[kind];
      return q && q.length ? q.shift() : kind === 'box' ? { response: 1 } : { canceled: true, filePaths: [] };
    };
    dialog.showMessageBox = rec('box');
    dialog.showSaveDialog = rec('save');
    dialog.showOpenDialog = rec('open');
    dialog.showErrorBox = (title, content) => globalThis.__dlg.calls.push({ kind: 'error', message: `${title} : ${content}` });
    shell.showItemInFolder = () => {};
  });
  if (expectLock) await page.waitForFunction(() => !!document.querySelector('.lock-screen'), null, { timeout: 60000 });
  else await waitReady();
}
const waitReady = () => page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });
const answer = (kind, value) => app.evaluate((_e, [k, v]) => (globalThis.__dlg.answers[k] ||= []).push(v), [kind, value]);
const clickMenu = (label) =>
  app.evaluate(({ Menu }, l) => {
    const find = (items) => {
      for (const i of items) {
        if (i.label === l) return i;
        const s = i.submenu && find(i.submenu.items);
        if (s) return s;
      }
      return null;
    };
    const item = find(Menu.getApplicationMenu().items);
    if (!item || !item.enabled) return false;
    item.click();
    return true;
  }, label);
let seq = 0;
/** Change la position du livre comme le lecteur (position, progression, lastOpenedAt) ; renvoie la position. */
async function setPos() {
  const pos = { kind: 'html', chapter: 0, scroll: 0.001 * ++seq + 0.1 };
  await page.evaluate((p) => {
    const s = window.__store.getState();
    s.updateBook(s.books[0].id, { position: p, progress: p.scroll, lastOpenedAt: Date.now() });
  }, pos);
  return pos;
}
const setMarker = (v) => page.evaluate((x) => window.__store.getState().updateSettings({ positionMarqueur: x }), v);
const diskMarker = () => readDb().settings?.positionMarqueur;
const navigate = (name) => page.evaluate((n) => window.__store.getState().navigate({ name: n }), name);

try {
  // ── 0. Premier lancement, livre importé ──
  await launch([EPUB]);
  ok(!!(await waitFor(() => page.evaluate(() => window.__store.getState().books.length === 1), 30000)), 'livre importé');
  ok(!!(await waitFor(() => readDb().books.length === 1)), 'livre dans la base sur le disque');
  await navigate('library');
  await sleep(2500); // écritures du démarrage terminées

  // ── 1. Position seule : pas écrite tout de suite, mais au plus tard ~20 s après ──
  {
    const mtime0 = fs.statSync(DB).mtimeMs;
    const p = await setPos();
    await sleep(4000);
    ok(fs.statSync(DB).mtimeMs === mtime0 && !sameJson(diskBook().position, p), 'position seule : base non réécrite après 4 s (au lieu de ≤ 2 s)');
    // des positions qui continuent d'arriver ne repoussent pas l'écriture
    let last = p;
    for (let i = 0; i < 8; i++) {
      last = await setPos();
      await sleep(1000);
    }
    const t = await diskPosWithin(last, 15000);
    ok(t !== null, 'position seule : écrite au plus tard ~20 s après le premier changement, même si d’autres suivent', { restantMs: t });
    ok(fs.existsSync(DB + '.bak'), 'copie .bak toujours faite');
  }

  // ── 2. Modification ordinaire juste après une position : délai normal, position comprise ──
  {
    await sleep(500);
    const p = await setPos();
    await sleep(200);
    await setMarker('apres-position');
    const t0 = Date.now();
    const done = await waitFor(() => diskMarker() === 'apres-position' && sameJson(diskBook().position, p), 4000, 50);
    ok(!!done, 'modification juste après une position : écrite dans le délai normal, avec la position', { ms: Date.now() - t0 });
  }

  // ── 3. Livre fermé (vrai lecteur, vrai défilement) : position écrite tout de suite ──
  {
    await sleep(2500);
    await page.evaluate(() => window.__store.getState().openBook(window.__store.getState().books[0].id));
    ok(!!(await waitFor(() => page.evaluate(() => { const sc = document.querySelector('.html-scroll'); return !!sc && sc.scrollHeight > sc.clientHeight + 500; }), 30000)), 'lecteur ouvert');
    await sleep(2500); // écriture de l'ouverture (lastOpenedAt) passée
    const before = JSON.stringify(diskBook().position);
    const scroll = (dy) => page.evaluate((d) => (document.querySelector('.html-scroll').scrollTop += d), dy);
    for (let i = 0; i < 4; i++) {
      await scroll(250);
      await sleep(400);
    }
    await sleep(2000);
    const inStore = await page.evaluate(() => window.__store.getState().books[0].position);
    ok(!!inStore && JSON.stringify(inStore) !== before, 'défilement : nouvelle position dans le store', inStore);
    ok(!sameJson(diskBook().position, inStore), 'défilement : pas encore écrite (attente longue)');
    await scroll(250); // passe tout de suite dans le store (> 1,5 s depuis la précédente)…
    await sleep(400);
    await scroll(250); // …celle-ci reste en attente dans le lecteur (900 ms)
    await sleep(350);
    const mid = await page.evaluate(() => window.__store.getState().books[0].position);
    await navigate('library');
    await sleep(100);
    const closed = await page.evaluate(() => window.__store.getState().books[0].position);
    ok(!sameJson(closed, inStore) && !sameJson(closed, mid), 'livre fermé : la position en attente dans le lecteur rejoint le store', { inStore, mid, closed });
    const t = await diskPosWithin(closed, 2500);
    ok(t !== null, 'livre fermé : dernière position écrite tout de suite', { ms: t });
  }

  // ── 4. Changement de vue ──
  {
    await sleep(2500);
    const p = await setPos();
    await sleep(300);
    await navigate('home');
    ok((await diskPosWithin(p, 2500)) !== null, 'changement de vue : position écrite tout de suite');
  }

  // Sous xvfb (aucun gestionnaire de fenêtres), BrowserWindow.blur()/hide() ne donnent à la page ni
  // « blur » ni « visibilitychange » (vérifié) : la page reçoit donc ici les événements que Chromium lui
  // envoie quand la fenêtre perd le focus ou est réduite/cachée sur un vrai bureau.
  // ── 5. Fenêtre qui perd le focus ──
  {
    await sleep(2500);
    const p = await setPos();
    await sleep(300);
    ok(!sameJson(diskBook().position, p), 'focus : position pas encore écrite');
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    const t = await diskPosWithin(p, 2500);
    ok(t !== null, 'fenêtre qui perd le focus : position écrite tout de suite', { ms: t });
  }

  // ── 6. Fenêtre cachée (réduite) ──
  {
    await sleep(2500);
    const p = await setPos();
    await sleep(300);
    ok(!sameJson(diskBook().position, p), 'cachée : position pas encore écrite');
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const t = await diskPosWithin(p, 2500);
    ok(t !== null, 'fenêtre cachée : position écrite tout de suite', { ms: t });
    await page.evaluate(() => {
      delete document.hidden;
      document.dispatchEvent(new Event('visibilitychange'));
    });
  }

  // ── 6b. Rechargement de la page (pagehide) juste après une position ──
  {
    await sleep(2500);
    const p = await setPos();
    await sleep(300);
    ok(!sameJson(diskBook().position, p), 'rechargement : position pas encore écrite');
    await page.reload();
    await waitReady();
    const t = await diskPosWithin(p, 2000);
    const after = await page.evaluate(() => window.__store.getState().books[0].position);
    ok(t !== null && sameJson(after, p), 'rechargement : position en attente écrite avant de quitter la page', { ms: t, after });
    await navigate('library');
    // Au rechargement, Chromium envoie aussi « visibilitychange » (cachée) : « pagehide » seul, ici, pour
    // vérifier qu'il suffit (navigation sans changement de visibilité).
    await sleep(2500);
    const p2 = await setPos();
    await sleep(300);
    ok(!sameJson(diskBook().position, p2), 'pagehide : position pas encore écrite');
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
    ok((await diskPosWithin(p2, 2500)) !== null, 'pagehide : position écrite tout de suite');
  }

  // ── 6c. Écriture échouée puis position dans les 5 s : la modification n'attend pas l'écriture espacée ──
  {
    await sleep(2500);
    await app.evaluate(({ ipcMain }) => {
      globalThis.__origSave = ipcMain._invokeHandlers.get('marginalia:saveDb');
      ipcMain.removeHandler('marginalia:saveDb');
      ipcMain.handle('marginalia:saveDb', () => {
        throw new Error('disque plein (test)');
      });
    });
    const t0 = Date.now();
    await setMarker('apres-echec');
    await sleep(1000); // l'écriture de la modification a échoué
    await setPos();
    await sleep(1000);
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('marginalia:saveDb');
      ipcMain._invokeHandlers.set('marginalia:saveDb', globalThis.__origSave);
    });
    const done = await waitFor(() => diskMarker() === 'apres-echec', 15000, 100);
    const ms = Date.now() - t0;
    ok(!!done && ms < 9000, 'écriture échouée puis position : la modification est réécrite au prochain essai (≈ 5 s), pas 20 s plus tard', { ms });
    await sleep(300);
  }

  // ── 6d. Fin de session Windows (arrêt, redémarrage, déconnexion) juste après une position ──
  // Ni « close » ni before-quit n'arrivent alors (doc d'Electron) : seuls les événements de fin de session
  // de la fenêtre. Simulés ici (émis sur la fenêtre, comme le ferait Electron sous Windows).
  for (const ev of ['query-session-end', 'session-end']) {
    await sleep(2500);
    const p = await setPos();
    await sleep(300);
    ok(!sameJson(diskBook().position, p), `${ev} : position pas encore écrite`);
    await app.evaluate(({ BrowserWindow }, e) => BrowserWindow.getAllWindows()[0].emit(e, { preventDefault() {}, reasons: ['shutdown'] }), ev);
    const t = await diskPosWithin(p, 2500);
    ok(t !== null, `fin de session Windows (${ev}) : position écrite tout de suite`, { ms: t });
  }

  // ── 7. Export d'une sauvegarde complète juste après une position ──
  {
    await sleep(2500);
    const ZIP = path.join(TMP, 'export', 'Sauvegarde.zip');
    fs.mkdirSync(path.dirname(ZIP), { recursive: true });
    const p = await setPos();
    await answer('save', { canceled: false, filePath: ZIP });
    await clickMenu('Exporter une sauvegarde complète…');
    ok(!!(await waitFor(() => fs.existsSync(ZIP), 30000)), 'archive exportée');
    const zdb = JSON.parse(spawnSync('unzip', ['-p', ZIP, 'db.json'], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout || '{}');
    ok(sameJson(zdb.books?.[0]?.position, p), 'export : la position en attente est dans l’archive', zdb.books?.[0]?.position);
  }

  // ── 8. Quitter (before-quit) juste après une position ──
  {
    await sleep(2500);
    const p = await setPos();
    const exited = new Promise((r) => app.process().once('exit', r));
    await app.evaluate(({ app: a }) => a.quit());
    await Promise.race([exited, sleep(20000)]);
    app = null;
    ok(sameJson(diskBook().position, p), 'quitter : position en attente écrite');
  }

  // ── 9. Fermer la fenêtre juste après une position ──
  {
    await launch();
    await sleep(2500);
    const p = await setPos();
    await app.close();
    app = null;
    ok(sameJson(diskBook().position, p), 'fermeture de la fenêtre : position en attente écrite');
  }

  // ── 10. Arrêt brutal (kill -9) : seule la position peut manquer ──
  {
    await launch();
    await sleep(2500);
    await setMarker('avant-kill');
    ok(!!(await waitFor(() => diskMarker() === 'avant-kill', 4000)), 'kill -9 : modification ordinaire écrite en ≤ 2 s');
    const saved = diskBook().position;
    await sleep(500);
    await setPos(); // position seule, puis arrêt brutal tout de suite
    await sleep(1500);
    process.kill(app.process().pid, 'SIGKILL');
    await sleep(1000);
    app = null;
    const db = readDb();
    ok(db.settings.positionMarqueur === 'avant-kill' && sameJson(db.books[0].position, saved), 'kill -9 : seule la dernière position est perdue, le reste est sur le disque');
    // position puis modification ordinaire : les deux survivent à un arrêt brutal 2,5 s plus tard
    await launch();
    await sleep(2500);
    const p = await setPos();
    await sleep(200);
    await setMarker('apres-kill');
    await sleep(2500);
    process.kill(app.process().pid, 'SIGKILL');
    await sleep(1000);
    app = null;
    const db2 = readDb();
    ok(db2.settings.positionMarqueur === 'apres-kill' && sameJson(db2.books[0].position, p), 'kill -9 après une modification ordinaire : position et modification sur le disque');
  }

  // ── 11. Verrouillage juste après une position (chiffrement + mot de passe) ──
  {
    await launch();
    await page.evaluate(async (pw) => {
      const p = await window.marginalia.security.prepare();
      await window.marginalia.security.enable(p.token, { password: pw, touchId: false, autoLockMinutes: 15, lockOnSleep: true });
    }, PASSWORD);
    ok(!!(await waitFor(async () => {
      const s = await page.evaluate(() => window.marginalia.security.status());
      return s.migration && s.migration.to === 'encrypted' && s.migration.finished;
    }, 60000)), 'verrouillage activé (données chiffrées)');
    await page.evaluate(() => window.__store.getState().navigate({ name: 'library' }));
    await sleep(2500);
    const p = await setPos();
    ok(await clickMenu('Verrouiller maintenant'), 'Verrouiller maintenant');
    await page.waitForFunction(() => !!document.querySelector('.lock-screen'), null, { timeout: 20000 });
    await page.fill('#lock-password', PASSWORD);
    await page.click('.lock-submit');
    await waitReady();
    const after = await page.evaluate(() => window.__store.getState().books[0].position);
    ok(sameJson(after, p), 'verrouillage : position en attente enregistrée avant d’oublier la clé', after);
    await app.close();
    app = null;
  }
} catch (e) {
  ok(false, 'exception', String(e && e.stack ? e.stack : e));
} finally {
  if (app) await app.close().catch(() => {});
  fs.rmSync(TMP, { recursive: true, force: true });
}
