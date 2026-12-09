// Espaces chiffrés : la base commune (db.json, en clair sur le disque) ne décide d'aucune sortie. Ce
// qu'elle dit d'un élément qu'une capsule contient ou cite — rangé dans un espace ordinaire, utilisé par
// une fiche, une reconstruction, une carte, un plan — n'en fait sortir ni le contenu (fichiers), ni le
// titre, les extraits ou les notes (base commune), tant que la personne ne l'a pas décidé pendant une
// session où l'espace est ouvert (Electron, de bout en bout). Quelqu'un qui peut écrire dans le dossier
// des données, sans le mot de passe :
//   1. ajoute dans db.json un rangement ordinaire d'Alpha, que contient la capsule de P : P verrouillé
//      (avec une modification), puis P déverrouillé sans rien modifier, puis avec une modification :
//      fichier scellé, titre absent de db.json, la personne est prévenue ; ensuite, la personne range
//      elle-même Alpha dans l'espace ordinaire : Alpha devient commun (partage voulu).
//   2. Alpha contenu par P et rangé par Q (verrouillé), rangement ordinaire forgé : P ouvert, rien ne
//      sort ; retirer le chiffrement de P est refusé (le message nomme Alpha et Q) ; Alpha retiré de P
//      (Q verrouillé) reste chiffré dans P, et la personne le sait ; Q ouvert : Alpha passe à Q (scellé),
//      jamais commun ; le retrait du chiffrement de P est alors accepté.
//   3. Livre contenu par P (extrait, note) ; fiche commune forgée sur ce livre et rangée dans un espace
//      ordinaire : P ouvert et enregistré, ni le titre, ni l'extrait, ni la note dans db.json ; fichiers
//      du livre scellés.
//   4. Capsule d'avant la liste des partages (format de la version précédente), Alpha déjà partagé dans
//      un espace ordinaire : au déverrouillage, la personne voit qu'Alpha est commun ; la liste est notée
//      dans la capsule ; Beta reste chiffré.
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-forge.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const PW = 'mot de passe des espaces 5519';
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `mg-forge-${tag}-`));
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

const A_TITLE = 'Alpha CONFIDENTIEL-7781';
const nowMs = () => Date.now();
const forgeItem = (H, ws, kind, refId, id = 'forge' + nowMs().toString(36)) => {
  const d = H.db();
  d.wsItems.push({ id, workspaceId: ws, groupId: null, kind, refId, order: 0, addedAt: nowMs() });
  fs.writeFileSync(H.DB, JSON.stringify(d));
};
const inDb = (H, s) => fs.readFileSync(H.DB, 'utf8').includes(s);
const sealer = async (H, f, wss) => {
  const sk = await K.unlock(H.db().spaceKeys, PW);
  try {
    return K.ownerOf(sk, fs.readFileSync(f), wss);
  } finally {
    sk.fill(0);
  }
};
const capsuleOf = async (H, ws) => {
  const sk = await K.unlock(H.db().spaceKeys, PW);
  try {
    const info = K.openCapsuleInfo(sk, ws, H.db().sealedSpaces[ws]);
    return { c: JSON.parse(info.bytes.toString('utf8')), info };
  } finally {
    sk.fill(0);
  }
};
const holds = async (H, ws, id) => K.capsuleFileOwners((await capsuleOf(H, ws)).c).has(id);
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
const settle = async (H) => {
  await H.flush();
  await H.flush();
  await H.idle();
  await wait(800);
  await H.idle();
};

try {
  // ── 1. Rangement ordinaire forgé d'un écrit que contient P ──
  if (want(1)) {
    const H = profile('draft');
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: A, t: A_TITLE });
    await H.flush();
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await H.flush();
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), '1. Alpha dans P : scellé, titre absent de db.json');
    forgeItem(H, O, 'draft', A);
    await H.launch();
    await H.st(() => window.__store.getState().createWorkspace('Encore'));
    await settle(H);
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), '1. P verrouillé, une modification : rien ne sort', H.fmt(fA));
    await H.capture();
    ok(await H.unlockUi(P), '1. P déverrouillé');
    const said = await H.said(/à du contenu hors de l’espace : (il reste chiffré|ils restent chiffrés) dans «/);
    ok(!!said && said.includes(A_TITLE) && !/quelqu’un d’autre|ne confirme pas/.test(said), '1. la personne est prévenue : la base commune dit Alpha rangé ailleurs, indication ignorée', said);
    await H.idle();
    await wait(2500);
    await H.idle();
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), '1. P ouvert, sans modification : fichier scellé, titre absent de db.json', H.fmt(fA));
    await H.st((id) => window.__store.getState().patch('drafts', id, { title: 'Beta modifié' }), s.ids.Beta);
    await settle(H);
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE) && (await H.read(A)).ok, '1. modification d’un autre écrit, enregistrée : Alpha scellé, titre absent, toujours lisible', H.fmt(fA));
    await H.quit();
    ok(await holds(H, P, A), '1. la capsule de P contient toujours Alpha');
    // Partage voulu : la personne range elle-même Alpha dans l'espace ordinaire, P ouvert.
    await H.launch();
    ok(await H.unlockUi(P), '1. P déverrouillé de nouveau');
    await H.idle();
    // Le rangement forgé est visible dans l'espace ordinaire (ignoré) : la personne le retire puis range
    // Alpha elle-même.
    await H.leave(O, A);
    await settle(H);
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), '1. rangement forgé retiré par la personne : Alpha toujours scellé');
    await H.addTo(O, A);
    await settle(H);
    await H.quit();
    const cap = await capsuleOf(H, P);
    ok(H.fmt(fA) === 'clair' && inDb(H, A_TITLE) && (cap.c.shared || []).includes(A) && !K.capsuleFileOwners(cap.c).has(A), '1. rangé dans l’espace ordinaire par la personne : Alpha commun, partage noté dans la capsule', { f: H.fmt(fA), shared: cap.c.shared });
  }

  // ── 2. Alpha contenu par P, rangé par Q (verrouillé), rangement ordinaire forgé ──
  if (want(2)) {
    const H = profile('multi');
    await H.launch();
    const s = await H.seed(['Alpha']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: A, t: A_TITLE });
    await H.flush();
    await H.encrypt(P);
    const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
    await H.flush();
    await H.encrypt(Q, false);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await H.flush();
    await H.quit();
    await H.launch();
    await H.unlockUi(P);
    await H.idle();
    await H.unlockUi(Q);
    await H.idle();
    await H.addTo(Q, A);
    await settle(H);
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    ok((await holds(H, P, A)) && K.capsuleRanged((await capsuleOf(H, Q)).c).has(A) && (await sealer(H, fA, [P, Q])) === P, '2. Alpha contenu par P, rangé par Q, scellé par P');
    forgeItem(H, O, 'draft', A);
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), '2. P seul déverrouillé (Q verrouillé)');
    await H.idle();
    await H.st(() => window.__store.getState().createWorkspace('Encore'));
    await settle(H);
    ok((await sealer(H, fA, [P, Q])) === P && !inDb(H, A_TITLE), '2. P ouvert, modification : Alpha scellé par P, titre absent de db.json');
    // Retrait du chiffrement de P : refusé (Q cite Alpha).
    await dropUi(H, P);
    const refused = await H.said(/n’a pas été retiré/);
    ok(!!refused && /Autre/.test(refused) && /Rien n’a changé/.test(refused) && refused.includes(A_TITLE) && !!H.db().sealedSpaces[P], '2. retrait du chiffrement de P refusé : le message nomme Alpha et Q ; P reste chiffré', refused);
    ok((await sealer(H, fA, [P, Q])) === P && !inDb(H, A_TITLE), '2. après le refus : Alpha scellé par P, titre absent de db.json');
    // Retiré de P par la personne, Q verrouillé : gardé dans P.
    await H.leave(P, A);
    await settle(H);
    const pinned = await H.said(/reste chiffré dans «/);
    ok(!!pinned && /Autre/.test(pinned), '2. Alpha retiré de P, Q verrouillé : la personne sait qu’il reste chiffré dans P (Q le range)', pinned);
    ok((await sealer(H, fA, [P, Q])) === P && !inDb(H, A_TITLE), '2. Alpha retiré de P : toujours scellé, titre absent de db.json');
    await H.quit();
    ok(await holds(H, P, A), '2. la capsule de P le contient encore');
    // Q ouvert (P aussi) : Alpha passe à Q, jamais commun malgré le rangement forgé.
    await H.launch();
    ok(await H.unlockUi(P), '2. P déverrouillé');
    await H.idle();
    ok(await H.unlockUi(Q), '2. Q déverrouillé');
    await H.idle();
    await H.st(() => window.__store.getState().updateSettings({}));
    await settle(H);
    await H.quit();
    ok(!inDb(H, A_TITLE) && (await sealer(H, fA, [P, Q])) === Q && (await holds(H, Q, A)) && !(await holds(H, P, A)), '2. Q ouvert : Alpha passé à Q (scellé), titre absent de db.json', { f: await sealer(H, fA, [P, Q]) });
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), '2. P déverrouillé (Q verrouillé)');
    await H.idle();
    await dropUi(H, P);
    const why = await H.st(() => window.__said || []);
    await H.quit();
    const after = H.db();
    const outsideHistory = JSON.stringify({ ...after, activity: [], trash: [] }).includes(A_TITLE);
    ok(!(after.sealedSpaces || {})[P] && (await sealer(H, fA, [P, Q])) === Q && !after.drafts.some((d) => d.id === A) && !outsideHistory, '2. Alpha n’est plus dans P : retrait du chiffrement accepté ; Alpha reste à Q (scellé, absent des écrits communs)', why);
    // Résidu connu : le journal de P (rendu commun avec P) garde le titre des gestes faits dans P, dont
    // « Alpha retiré de l’espace ».
  }

  // ── 3. Livre contenu par P ; fiche commune forgée sur ce livre, rangée dans un espace ordinaire ──
  if (want(3)) {
    const H = profile('book');
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    await H.st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), P);
    await wait(300);
    const epub = fs.readFileSync(path.join(ROOT, 'fixtures/discours.epub'));
    await H.st(async (arr) => {
      await window.__store.getState().importFiles([{ name: 'discours.epub', data: new Uint8Array(arr).buffer }]);
    }, [...epub]);
    await wait(2000);
    const B = await H.st(() => window.__store.getState().books[0]?.id);
    await H.st(({ P, B }) => {
      const s = window.__store.getState();
      if (!s.wsItems.some((i) => i.workspaceId === P && i.refId === B)) s.addToWorkspace(P, null, 'book', B);
      s.patch('books', B, { title: 'LIVRE-SECRET-4410' });
      s.addHighlight({ bookId: B, text: 'EXTRAIT-SECRET-4410', note: 'NOTE-SECRETE-4410', color: 'yellow', cfi: '', chapterHref: '' });
    }, { P, B });
    await H.flush();
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await H.flush();
    await H.quit();
    const secrets = ['LIVRE-SECRET-4410', 'EXTRAIT-SECRET-4410', 'NOTE-SECRETE-4410'];
    const leaked = () => secrets.filter((x) => inDb(H, x));
    const files = () => {
      const out = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const f = path.join(d, e.name);
          if (e.isDirectory()) walk(f);
          else if (!e.name.endsWith('.tmp')) out.push(H.fmt(f));
        }
      };
      try {
        walk(path.join(H.LIB, B));
      } catch {}
      return out;
    };
    ok(!leaked().length && files().length > 0 && files().every((x) => x === 'v2'), '3. livre dans P : fichiers scellés ; titre, extrait, note absents de db.json', { leaked: leaked(), files: files() });
    const d = H.db();
    d.studies = d.studies || [];
    d.studies.push({ id: 'stforged1', bookId: B, title: 'x', probleme: '', these: '', enjeu: '', movements: [], createdAt: nowMs(), updatedAt: nowMs() });
    fs.writeFileSync(H.DB, JSON.stringify(d));
    forgeItem(H, O, 'study', 'stforged1');
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), '3. P déverrouillé');
    const said = await H.said(/à du contenu hors de l’espace : (il reste chiffré|ils restent chiffrés) dans «/);
    ok(!!said && said.includes('LIVRE-SECRET-4410') && !/quelqu’un d’autre|ne confirme pas/.test(said), '3. la personne est prévenue (fiche forgée ignorée pour ce livre)', said);
    await H.idle();
    await H.st(() => window.__store.getState().updateSettings({}));
    await settle(H);
    await H.quit();
    ok(!leaked().length && files().every((x) => x === 'v2'), '3. P ouvert et enregistré : titre, extrait, note toujours absents de db.json ; fichiers scellés', { leaked: leaked(), files: files() });
  }

  // ── 4. Capsule d'avant la liste des partages ; Alpha déjà partagé dans un espace ordinaire ──
  if (want(4)) {
    const H = profile('legacy');
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await H.flush();
    await H.addTo(O, A);
    await settle(H);
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    const fB = path.join(H.LIB, s.ids.Beta, 'document.docx');
    ok(H.fmt(fA) === 'clair' && H.fmt(fB) === 'v2' && ((await capsuleOf(H, P)).c.shared || []).includes(A), '4. Alpha partagé (commun), Beta chiffré, partage noté');
    // Capsule telle que l'écrivait la version précédente : sans liste des partages ni des citations.
    {
      const d = H.db();
      const sk = await K.unlock(d.spaceKeys, PW);
      const info = K.openCapsuleInfo(sk, P, d.sealedSpaces[P]);
      const c = JSON.parse(info.bytes.toString('utf8'));
      delete c.shared;
      d.sealedSpaces[P] = K.sealCapsule(sk, P, JSON.stringify(c), { gen: info.gen, flags: info.flags, released: info.released });
      sk.fill(0);
      fs.writeFileSync(H.DB, JSON.stringify(d));
    }
    const back = await capsuleOf(H, P);
    ok(back.c.shared === undefined && back.info.cites === null, '4. capsule remise au format précédent');
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), '4. P déverrouillé');
    const said = await H.said(/Déjà commun/);
    ok(!!said && /Alpha/.test(said) && !/Beta/.test(said), '4. la personne voit qu’Alpha est déjà commun (et pas Beta)', said);
    await H.idle();
    await settle(H);
    await H.quit();
    const now = await capsuleOf(H, P);
    ok((now.c.shared || []).includes(A) && !!now.info.cites && (now.info.cites.s || []).includes(A), '4. partage noté dans la capsule (contenu et citations)', { shared: now.c.shared, cites: now.info.cites });
    ok(H.fmt(fA) === 'clair' && H.fmt(fB) === 'v2', '4. Alpha toujours commun, Beta toujours chiffré');
  }
} catch (e) {
  console.log('ÉCHEC exception — ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  if (cur) await cur.quit();
  if (process.env.MARGINALIA_TEST_KEEP) console.log('profils gardés :', homes.join(' '));
  else for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
process.exit(process.exitCode || 0);
