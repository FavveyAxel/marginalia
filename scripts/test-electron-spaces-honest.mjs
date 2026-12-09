// Espaces chiffrés : essai différentiel d'un usage HONNÊTE (Electron, deux versions). Rien de forgé : seuls
// des gestes ordinaires, faits par l'interface ou le store, comme une personne les fait.
//   1. Données faites par la version publiée (MARGINALIA_OLD_ROOT, bd0055e par défaut) : deux espaces
//      chiffrés P et Q ; écrits partagés dans un espace ordinaire O (A depuis P, C rangé dans P, Q et O) ;
//      E dans P et Q seulement ; B dans P, F dans Q seulement ; écrit commun X de O ajouté à P (P ouvert) ;
//      écrit commun D de O rangé dans P verrouillé ; livre K de P, avec un extrait, et une fiche commune
//      sur K rangée dans O (K devient commun en 3.62) ; carte commune de O qui désigne B (sans recopier).
//      Puis cette version : P puis Q, Q puis P, chacun seul, deux fois, verrouillages entre deux.
//      À chaque étape : aucun rangement ordinaire perdu, rien de commun devenu chiffré, rien de chiffré
//      devenu commun, aucun avertissement de modification, fichiers et titres là où ils étaient. (U1, D,
//      et X : le partage d'avant la liste « shared » ne dépend d'aucun doute sur une autre capsule.)
//   2. Les mêmes gestes avec cette version seule (D est refusé : on ne range plus dans un espace
//      verrouillé). X est ajouté à P déverrouillé depuis sa capsule (U2). E est partagé dans O pendant que
//      P est ouvert et Q verrouillé (partage gardé) : il devient commun quand les deux sont ouverts
//      ensemble, dans les deux ordres (E) — 2a : Q ouvert pendant que P l'est ; 2b : P verrouillé, Q seul,
//      puis P. Le message affiché au partage le dit.
//   3. Gestes dans la session même du chiffrement, sans verrouiller ni rouvrir d'abord : fiche commune sur un
//      livre de P rangée dans O, écrit commun de O ajouté à P, partage d'un écrit de P : le livre reste
//      chiffré (titre, extrait), aucun avertissement aux ouvertures suivantes.
//   4. Livre de P (fiche commune sur lui dans O) déplacé vers Q, chiffré aussi : par « Déplacer vers… »
//      (4a), et par les gestes du store suivis d'un arrêt aussitôt (4b) : jamais commun entre les deux,
//      aucun avertissement à la relance.
//   5. (U3) Version publiée : P verrouillé, Q ouvert, un écrit de Q rangé dans P. Cette version, P puis Q
//      et Q puis P : le rangement n'est jamais perdu (en attente tant que Q est verrouillé), il est repris
//      quand les deux sont ouverts, l'écrit reste chiffré ; aucun message n'accuse ni ne ment.
//   6. Trois espaces chiffrés : partage d'un écrit, déplacé entre espaces ordinaires (« Déplacer vers… »),
//      mis à la corbeille puis restauré ; livre d'un troisième espace ; relances dans plusieurs ordres.
//   7. Messages d'usages honnêtes qui accusaient (revue 11) : fiche commune sur un livre de P faite AVANT de
//      chiffrer P (7a) ; écrit de Q rangé aussi dans P, Q verrouillé, chiffrement de P retiré, puis Q (7b) ;
//      rangement U3 de la version publiée, chiffrement de P retiré, puis Q (7c). Aucun message n'accuse ;
//      l'espace qu'un message dit garder l'élément chiffré le garde vraiment (seul, il l'ouvre).
//   À chaque étape des sections 3 à 7 : aucun titre, extrait ni note de ce qui est chiffré dans db.json
//   (journal compris) ni dans db.json.bak.
// MARGINALIA_TEST_ONLY=1,2 : ces sections seulement. MARGINALIA_OLD_ROOT : version précédente construite
// (electron/, dist/, node_modules/) ; absent : construite ici (git archive de MARGINALIA_OLD_REF).
// Prérequis : npx vite build ; Xvfb ; git. Lancer : xvfb-run -a node scripts/test-electron-spaces-honest.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const only = String(process.env.MARGINALIA_TEST_ONLY || '').split(',').filter(Boolean);
const want = (n) => !only.length || only.includes(String(n));
let OLD = process.env.MARGINALIA_OLD_ROOT ? path.resolve(process.env.MARGINALIA_OLD_ROOT) : '';
let builtOld = '';
if ((want(1) || want(5) || want(7)) && !OLD) {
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
if ((want(1) || want(5) || want(7)) && !fs.existsSync(path.join(OLD, 'dist', 'index.html'))) {
  console.log(`ÉCHEC MARGINALIA_OLD_ROOT (${OLD}) ne désigne pas une version précédente construite (dist/index.html absent).`);
  process.exit(1);
}
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const PW = 'mot de passe honnête 5520';
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Avertissement de modification (accusation), ou fausse alerte sur le repère des générations (absent à la
// mise à jour, c'est attendu) : ne doit jamais apparaître dans un usage honnête.
const TAMPER = /quelqu’un d’autre|ne confirme pas|a pu être modifiée|repère de version est absent|vérifiez vos documents/;
// Marqueurs : « ~ » n'est pas dans l'alphabet base64 (aucune collision avec une capsule chiffrée de db.json).
const T = (x) => `HON~${x}~titre`;
const homes = [];

function profile(tag, from) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `mg-honest-${tag}-`));
  homes.push(home);
  if (from) fs.cpSync(from.home, home, { recursive: true });
  const UD = path.join(home, 'd');
  const H = { home, UD, DB: path.join(UD, 'db.json'), LIB: path.join(UD, 'library'), app: null, page: null, said: [] };
  H.launch = async (root = ROOT) => {
    H.app = await electron.launch({
      executablePath: path.join(root, 'node_modules/electron/dist/electron'),
      args: ['--no-sandbox', root],
      env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, MARGINALIA_E2E: '1', MARGINALIA_E2E_USER_DATA: UD, MARGINALIA_E2E_FAKE_SAFESTORAGE: '1', VITE_DEV_SERVER_URL: '' },
      timeout: 120000,
    });
    H.page = await H.app.firstWindow();
    await H.page.setViewportSize({ width: 1280, height: 860 }).catch(() => {});
    await H.ready();
  };
  H.ready = async () => {
    await H.page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 120000 });
    await H.page.evaluate(() => window.__store.getState().updateSettings({ tourDone: true, mascot: 'off' }));
    await H.capture();
  };
  H.quit = async () => {
    if (H.app) {
      await H.collect();
      await H.app.close().catch(() => {});
    }
    H.app = null;
  };
  H.st = (fn, arg) => H.page.evaluate(fn, arg);
  H.flush = async () => {
    await H.st(() => window.__store.getState().updateSettings({}));
    await wait(1200);
  };
  H.db = () => JSON.parse(fs.readFileSync(H.DB, 'utf8'));
  H.dbText = () => fs.readFileSync(H.DB, 'utf8');
  H.idle = async () => {
    for (let i = 0; i < 400; i++) {
      if (!(await H.st(async () => (await window.marginalia.spaces.status()).busy).catch(() => true))) return true;
      await wait(100);
    }
    return false;
  };
  // Avis affichés : relevés en continu dans la page, recueillis avant chaque remplacement du rendu.
  H.capture = () => H.st(() => { window.__said = []; window.__store.subscribe((s) => { for (const t of s.toasts) if (!window.__said.includes(t.message)) window.__said.push(t.message); }); });
  H.collect = async () => {
    const got = await H.st(() => window.__said || []).catch(() => []);
    for (const m of got) if (!H.said.includes(m)) H.said.push(m);
  };
  H.nav = (ws) => H.st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), ws);
  H.unlock = async (ws) => {
    await H.nav(ws);
    await H.page.waitForSelector('[data-testid="space-locked"]', { timeout: 15000 });
    await H.page.fill('[data-testid="space-password"]', PW);
    await H.page.click('[data-testid="space-unlock"]');
    const r = await H.page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 }).then(() => true, () => false);
    await H.idle();
    await wait(600);
    await H.flush();
    await H.idle();
    await H.collect();
    return r;
  };
  H.lock = async (ws) => {
    await H.collect();
    await H.nav(ws);
    await wait(300);
    await H.page.evaluate(() => { window.__mgOld = 1; });
    await H.page.click('[data-testid="space-lock"]');
    await H.page.waitForFunction(() => !window.__mgOld && window.__store && window.__store.getState().ready, null, { timeout: 60000 });
    await wait(600);
    await H.capture();
    await H.idle();
  };
  H.encrypt = async (ws, first) => {
    await H.page.click(`[data-ws-id="${ws}"]`, { button: 'right' });
    await H.page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
    await H.page.waitForSelector('[data-testid="space-encrypt-dialog"]');
    if (first) {
      await H.page.fill('[data-testid="space-new-password"]', PW);
      await H.page.fill('[data-testid="space-new-password2"]', PW);
      await H.page.click('[data-testid="space-encrypt-go"]');
      await H.page.waitForSelector('[data-testid="space-recovery"]');
      await H.page.check('[data-testid="space-kept"]');
      await H.page.click('[data-testid="space-encrypt-go"]');
    } else {
      const pw = await H.page.$('[data-testid="space-password"]');
      if (pw) await pw.fill(PW);
      await H.page.click('[data-testid="space-encrypt-go"]');
    }
    await H.page.waitForSelector('[data-testid="space-encrypt-dialog"]', { state: 'detached', timeout: 30000 });
    await H.flush();
    await H.flush();
    await H.idle();
  };
  /** « Retirer le chiffrement… » : rend vrai si l'espace n'est plus chiffré. */
  H.decrypt = async (ws) => {
    await H.page.click(`[data-ws-id="${ws}"]`, { button: 'right' });
    await H.page.getByRole('menuitem', { name: 'Retirer le chiffrement…' }).click();
    await H.page.waitForSelector('[data-testid="space-decrypt-dialog"]');
    await H.page.fill('[data-testid="space-decrypt-dialog"] [data-testid="space-password"]', PW);
    await H.page.click('[data-testid="space-decrypt-go"]');
    const gone = await H.page.waitForSelector('[data-testid="space-decrypt-dialog"]', { state: 'detached', timeout: 30000 }).then(() => true, () => false);
    await H.flush();
    await H.idle();
    await H.flush();
    await H.collect();
    return gone && !H.db().workspaces.find((w) => w.id === ws).encrypted;
  };
  H.fmt = (id, f = 'document.docx') => {
    try {
      const b = fs.readFileSync(path.join(H.LIB, id, f));
      return K.isLegacyFile(b) || K.isSealed(b) ? 'sealed' : 'plain';
    } catch (e) {
      return 'ERR ' + e.code;
    }
  };
  H.bookFiles = (id) => {
    const out = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else out.push(f); } };
    try { walk(path.join(H.LIB, id)); } catch {}
    return out.map((f) => { const b = fs.readFileSync(f); return K.isLegacyFile(b) || K.isSealed(b) ? 'sealed' : 'plain'; });
  };
  return H;
}

/** Écrits (titres T(x)) importés dans l'espace `ws`, rangés là ; rend { nom : id }. */
const importDrafts = (H, ws, names) =>
  H.st(async ({ ws, names, titles }) => {
    const s = () => window.__store.getState();
    s().navigate({ name: 'workspace', workspaceId: ws, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    const before = new Set(s().drafts.map((d) => d.id));
    await s().importFiles(names.map((n) => ({ name: `hon-${n}.md`, data: new TextEncoder().encode(`# hon-${n}\n\nTexte ${n} ${'h'.repeat(40)}.\n`).buffer })));
    const out = {};
    for (const [i, n] of names.entries()) {
      const d = s().drafts.find((x) => !before.has(x.id) && x.title.includes(`hon-${n}`));
      out[n] = d.id;
      s().patch('drafts', d.id, { title: titles[i] });
      if (!s().wsItems.some((it) => it.workspaceId === ws && it.refId === d.id)) s().addToWorkspace(ws, null, 'draft', d.id);
    }
    return out;
  }, { ws, names, titles: names.map(T) });
const importBook = async (H, ws) => {
  await H.nav(ws);
  await wait(300);
  const bytes = fs.readFileSync(path.join(ROOT, 'fixtures', 'discours.epub'));
  const before = await H.st(() => window.__store.getState().books.map((b) => b.id));
  await H.st(async ({ arr }) => window.__store.getState().importFiles([{ name: 'discours.epub', data: new Uint8Array(arr).buffer }]), { arr: [...bytes] });
  let id = null;
  for (let i = 0; i < 80 && !id; i++) {
    await wait(250);
    id = await H.st((before) => window.__store.getState().books.find((b) => !before.includes(b.id))?.id ?? null, before);
  }
  await H.st(({ ws, id, t }) => {
    const s = window.__store.getState();
    if (!s.wsItems.some((i) => i.workspaceId === ws && i.refId === id)) s.addToWorkspace(ws, null, 'book', id);
    s.patch('books', id, { title: t });
  }, { ws, id, t: T('K') });
  return id;
};
const addTo = (H, ws, kind, id) => H.st(({ ws, kind, id }) => window.__store.getState().addToWorkspace(ws, null, kind, id), { ws, kind, id });

/** État lu sur le disque : ce qui est commun, rangé dans O, et le format des fichiers. */
function diskState(H, ids, O) {
  const d = H.db();
  const text = H.dbText();
  const common = new Set([...d.drafts.map((x) => x.id), ...d.books.map((x) => x.id)]);
  const inO = d.wsItems.filter((i) => i.workspaceId === O).map((i) => `${i.kind}:${i.refId}`).sort();
  const files = {};
  const titles = {};
  for (const [n, id] of Object.entries(ids)) {
    files[n] = n === 'K' ? (H.bookFiles(id).every((x) => x === 'plain') ? 'plain' : H.bookFiles(id).every((x) => x === 'sealed') ? 'sealed' : 'mixed') : H.fmt(id);
    titles[n] = text.includes(T(n));
  }
  return { common, inO, files, titles };
}
/** Invariants d'un usage honnête, par rapport à l'état de référence `base`. */
function invariants(H, tag, ids, O, base, labels = {}) {
  const now = diskState(H, ids, O);
  const name = (n) => `${n}${labels[n] ? ` (${labels[n]})` : ''}`;
  const lostO = base.inO.filter((x) => !now.inO.includes(x));
  ok(!lostO.length, `${tag} : aucun rangement de O perdu`, { lostO: lostO.map((x) => Object.entries(ids).find(([, v]) => x.endsWith(':' + v))?.[0] ?? x) });
  for (const n of Object.keys(ids)) {
    const wasCommon = base.common.has(ids[n]);
    const isCommon = now.common.has(ids[n]);
    const same = now.titles[n] === base.titles[n] && now.files[n] === base.files[n];
    if (wasCommon) ok(isCommon && same, `${tag} : ${name(n)} était commun : toujours commun (titre et fichiers comme avant)`, { common: isCommon, title: now.titles[n], file: now.files[n], before: [base.titles[n], base.files[n]] });
    else ok(!isCommon && same, `${tag} : ${name(n)} était chiffré : toujours chiffré (ni titre ni fichier en clair)`, { common: isCommon, title: now.titles[n], file: now.files[n], before: [base.titles[n], base.files[n]] });
  }
  const acc = H.said.filter((m) => TAMPER.test(m));
  ok(!acc.length, `${tag} : aucun avertissement de modification`, acc.map((m) => m.slice(0, 160)));
}

/** Rien de ce qui est chiffré (`secrets`) dans db.json (journal compris) ni dans db.json.bak. */
function noLeak(H, tag, secrets) {
  const read = (f) => {
    try {
      return fs.readFileSync(f, 'utf8');
    } catch {
      return '';
    }
  };
  const db = read(H.DB);
  const bak = read(H.DB + '.bak');
  const hit = secrets.filter((x) => db.includes(x) || bak.includes(x));
  const where = hit.map((x) => {
    const paths = [];
    const walk = (v, p) => {
      if (typeof v === 'string') {
        if (v.includes(x)) paths.push(p);
      } else if (v && typeof v === 'object') for (const [k, w] of Object.entries(v)) walk(w, p + '.' + k);
    };
    try {
      walk(JSON.parse(db), 'db');
    } catch {}
    try {
      walk(JSON.parse(bak), 'bak');
    } catch {}
    return [x, paths.slice(0, 4)];
  });
  return ok(!hit.length, `${tag} : rien de chiffré dans db.json (journal compris) ni db.json.bak`, where);
}
const noTamper = (H, tag) => {
  const acc = H.said.filter((m) => TAMPER.test(m));
  return ok(!acc.length, `${tag} : aucun avertissement de modification`, acc.map((m) => m.slice(0, 200)));
};
/** « Déplacer vers… » (menu contextuel) du rangement `itemId` affiché dans `fromWs`, vers l'espace nommé `dest`. */
async function moveUi(H, fromWs, itemId, dest) {
  await H.nav(fromWs);
  await H.page.waitForSelector(`[data-sel-id="${itemId}"]`, { timeout: 15000 });
  await H.page.click(`[data-sel-id="${itemId}"]`, { button: 'right' });
  await H.page.getByRole('menuitem', { name: 'Déplacer vers…' }).click();
  await H.page.waitForSelector('.ws-move-list');
  await H.page.locator('.ws-move-row.ws-move-space', { hasText: dest }).first().click();
  await wait(500);
  await H.flush();
  await H.idle();
  await H.flush();
}
/** Espace qu'un message dit garder l'élément chiffré (« contenu par l’espace chiffré « X » » ou « reste chiffré dans « X » »). */
const namedHolders = (msg) => [...String(msg).matchAll(/(?:contenus? par l’espace chiffré|restent? chiffrés? dans) « ([^»]+) »/g)].map((m) => m[1]);
const readable = (H, id) => H.st((id) => window.__store.getState().drafts.some((d) => d.id === id) || window.__store.getState().books.some((d) => d.id === id), id);
const itemOf = (H, ws, id) => H.st(({ ws, id }) => window.__store.getState().wsItems.find((i) => i.workspaceId === ws && i.refId === id)?.id ?? null, { ws, id });
const newStudy = (H, O, K, id) =>
  H.st(({ O, K, id }) => {
    const s = window.__store.getState();
    const now = Date.now();
    s.insert('studies', { id, bookId: K, title: 'Fiche commune', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now });
    window.__store.getState().addToWorkspace(O, null, 'study', id);
  }, { O, K, id });

try {
  // ══ 1. Données de la version publiée, puis cette version, dans tous les ordres ══
  if (want(1)) {
    const H = profile('old');
    await H.launch(OLD);
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const ids = { ...(await importDrafts(H, P, ['A', 'B', 'C', 'E'])) };
    Object.assign(ids, await importDrafts(H, Q, ['F']));
    Object.assign(ids, await importDrafts(H, O, ['X', 'D']));
    for (const n of ['C', 'E']) await addTo(H, Q, 'draft', ids[n]);
    ids.K = await importBook(H, P);
    await H.st((K) => window.__store.getState().addHighlight({ bookId: K, text: 'HON~extrait~K', note: '', color: 'yellow', cfi: '', chapterHref: '' }), ids.K);
    await H.flush();
    await H.encrypt(P, true);
    await H.encrypt(Q, false);
    // P et Q ouverts : A et C partagés dans O ; X (commun, dans O) ajouté à P ; fiche commune sur K rangée
    // dans O ; carte commune de O qui désigne B (sans recopier son titre).
    await addTo(H, O, 'draft', ids.A);
    await addTo(H, O, 'draft', ids.C);
    await addTo(H, P, 'draft', ids.X);
    await H.st(({ O, K, B }) => {
      const s = window.__store.getState();
      const now = Date.now();
      s.insert('studies', { id: 'honstudy1', bookId: K, title: 'Fiche commune', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now });
      s.addToWorkspace(O, null, 'study', 'honstudy1');
      s.setMap('honmap1', { kind: 'board', bookId: '', title: 'Carte commune', nodes: [{ id: 'n1', doc: { kind: 'draft', id: B }, text: '', x: 0, y: 0 }], edges: [] });
      s.addToWorkspace(O, null, 'map', 'honmap1');
    }, { O, K: ids.K, B: ids.B });
    await H.flush();
    await H.flush();
    await H.idle();
    // P verrouillé : D (commun, dans O) rangé dans P (la 3.62 l'accepte).
    await H.lock(P);
    await addTo(H, P, 'draft', ids.D);
    await H.flush();
    await H.idle();
    await H.quit();
    const base = diskState(H, ids, O);
    const want1 = { A: true, C: true, X: true, D: true, K: true, B: false, E: false, F: false };
    ok(Object.entries(want1).every(([n, c]) => base.common.has(ids[n]) === c), '1. version publiée : A, C, X, D, K communs ; B, E, F chiffrés (référence)', Object.fromEntries(Object.keys(want1).map((n) => [n, base.common.has(ids[n])])));
    ok(Object.keys(want1).every((n) => base.titles[n] === want1[n] && base.files[n] === (want1[n] ? 'plain' : 'sealed')), '1. version publiée : titres et fichiers des communs en clair, des chiffrés scellés (référence)', { titles: base.titles, files: base.files });
    ok(['draft:' + ids.A, 'draft:' + ids.C, 'draft:' + ids.X, 'draft:' + ids.D, 'study:honstudy1', 'map:honmap1'].every((x) => base.inO.includes(x)), '1. version publiée : A, C, X, D, la fiche et la carte rangés dans O (référence)');
    ok(!fs.existsSync(path.join(H.UD, 'spaces-anchor.json')), '1. version publiée : pas de repère des générations (état attendu à la mise à jour)');
    const labels = { A: 'U1', C: 'U1', X: 'U1/U2', D: 'D', K: 'U1' };
    // Cette version : P puis Q (Q verrouillé à l'ouverture de P : capsule sans repère).
    await H.launch();
    ok(await H.unlock(P), '1. cette version : P déverrouillé (Q verrouillé)');
    invariants(H, '1. P seul (1re ouverture)', ids, O, base, labels);
    ok(await H.unlock(Q), '1. Q déverrouillé, P ouvert');
    invariants(H, '1. P et Q ouverts', ids, O, base, labels);
    await H.lock(P);
    await H.lock(Q);
    invariants(H, '1. tout verrouillé', ids, O, base, labels);
    // Q puis P.
    ok(await H.unlock(Q), '1. Q déverrouillé seul');
    invariants(H, '1. Q seul', ids, O, base, labels);
    ok(await H.unlock(P), '1. P déverrouillé, Q ouvert');
    invariants(H, '1. Q puis P', ids, O, base, labels);
    await H.lock(Q);
    invariants(H, '1. P seul après Q', ids, O, base, labels);
    await H.lock(P);
    await H.quit();
    // Relance : chacun seul, deux fois.
    await H.launch();
    for (const round of [1, 2]) {
      ok(await H.unlock(P), `1. relance, tour ${round} : P seul`);
      invariants(H, `1. relance, tour ${round}, P seul`, ids, O, base, labels);
      await H.lock(P);
      ok(await H.unlock(Q), `1. relance, tour ${round} : Q seul`);
      invariants(H, `1. relance, tour ${round}, Q seul`, ids, O, base, labels);
      await H.lock(Q);
    }
    const late = H.said.find((m) => /pendant qu’il était verrouillé/.test(m));
    ok(!!late && /reste commun/.test(late) && !TAMPER.test(late), '1. (D) le rangement fait dans P verrouillé est repris, et le message dit qu’il reste commun', late);
    await H.quit();
  }

  // ══ 2. Les mêmes gestes avec cette version seule ══
  if (want(2)) {
    const H = profile('new');
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const ids = { ...(await importDrafts(H, P, ['A', 'B', 'C', 'E'])) };
    Object.assign(ids, await importDrafts(H, Q, ['F']));
    Object.assign(ids, await importDrafts(H, O, ['X']));
    for (const n of ['C', 'E']) await addTo(H, Q, 'draft', ids[n]);
    await H.flush();
    await H.encrypt(P, true);
    await H.encrypt(Q, false);
    await addTo(H, O, 'draft', ids.A);
    await addTo(H, O, 'draft', ids.C);
    await H.flush();
    await H.idle();
    // (U2) P déverrouillé depuis sa capsule, puis X (commun, dans O) ajouté à P.
    await H.lock(P);
    ok(await H.unlock(P), '2. P déverrouillé depuis sa capsule (Q ouvert)');
    await addTo(H, P, 'draft', ids.X);
    await H.flush();
    await H.idle();
    // (E) Q verrouillé, P ouvert : E (dans P et Q) partagé dans O.
    await H.lock(Q);
    await addTo(H, O, 'draft', ids.E);
    await H.flush();
    await H.idle();
    await H.collect();
    const pinMsg = H.said.find((m) => /n’est pas devenu commun/.test(m));
    ok(!!pinMsg && /Ouvrez « Autre » pendant que « Privé » est ouvert : il deviendra commun/.test(pinMsg), '2. (E) partage gardé : le message dit quand il deviendra commun', pinMsg);
    await H.lock(P);
    await H.quit();
    const base = diskState(H, ids, O);
    const want2 = { A: true, C: true, X: true, B: false, E: false, F: false };
    ok(Object.entries(want2).every(([n, c]) => base.common.has(ids[n]) === c), '2. référence : A, C, X communs ; B, F chiffrés ; E chiffré tant que P et Q ne sont pas ouverts ensemble', Object.fromEntries(Object.keys(want2).map((n) => [n, base.common.has(ids[n])])));
    ok(Object.keys(want2).every((n) => base.titles[n] === want2[n] && base.files[n] === (want2[n] ? 'plain' : 'sealed')), '2. référence : titres et fichiers des communs en clair, des chiffrés scellés', { titles: base.titles, files: base.files });
    const after = { ...base, common: new Set([...base.common, ids.E]), titles: { ...base.titles, E: true }, files: { ...base.files, E: 'plain' } };
    const labels = { A: 'partage', C: 'partage', X: 'U2', E: 'E' };
    // 2a : P ouvert, puis Q.
    const Ha = profile('new-a', H);
    await Ha.launch();
    ok(await Ha.unlock(P), '2a. P déverrouillé');
    invariants(Ha, '2a. P seul', ids, O, base, labels);
    ok(await Ha.unlock(Q), '2a. Q déverrouillé, P ouvert');
    invariants(Ha, '2a. P et Q ouverts : E devenu commun', ids, O, after, labels);
    await Ha.lock(P);
    await Ha.lock(Q);
    for (const w of [Q, P]) {
      ok(await Ha.unlock(w), `2a. ${w === P ? 'P' : 'Q'} seul`);
      invariants(Ha, `2a. ensuite, ${w === P ? 'P' : 'Q'} seul`, ids, O, after, labels);
      await Ha.lock(w);
    }
    await Ha.quit();
    // 2b : Q seul (P verrouillé), puis P.
    const Hb = profile('new-b', H);
    await Hb.launch();
    ok(await Hb.unlock(Q), '2b. Q déverrouillé seul');
    invariants(Hb, '2b. Q seul : E reste chiffré (P le garde)', ids, O, base, labels);
    ok(await Hb.unlock(P), '2b. P déverrouillé, Q ouvert');
    invariants(Hb, '2b. Q puis P : E devenu commun', ids, O, after, labels);
    await Hb.lock(Q);
    await Hb.lock(P);
    for (const w of [P, Q]) {
      ok(await Hb.unlock(w), `2b. ${w === P ? 'P' : 'Q'} seul`);
      invariants(Hb, `2b. ensuite, ${w === P ? 'P' : 'Q'} seul`, ids, O, after, labels);
      await Hb.lock(w);
    }
    await Hb.quit();
  }

  // ══ 3. Gestes dans la session même du chiffrement (sans verrouiller ni rouvrir d'abord) ══
  if (want(3)) {
    const H = profile('encsession');
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const ids = { ...(await importDrafts(H, P, ['A', 'B'])) };
    Object.assign(ids, await importDrafts(H, Q, ['F']));
    Object.assign(ids, await importDrafts(H, O, ['X']));
    ids.K = await importBook(H, P);
    await H.st((K) => window.__store.getState().addHighlight({ bookId: K, text: 'HON~extrait~K3', note: 'HON~note~K3', color: 'yellow', cfi: '', chapterHref: '' }), ids.K);
    await H.flush();
    await H.encrypt(P, true);
    await H.encrypt(Q, false);
    const SEC = [T('B'), T('K'), T('F'), 'HON~extrait~K3', 'HON~note~K3'];
    noLeak(H, '3. P et Q viennent d’être chiffrés', SEC);
    // Session du chiffrement : fiche commune sur K rangée dans O ; X (commun) ajouté à P ; A partagé dans O.
    await newStudy(H, O, ids.K, 'honstudy3');
    await addTo(H, P, 'draft', ids.X);
    await addTo(H, O, 'draft', ids.A);
    await H.flush();
    await H.idle();
    await H.flush();
    await H.collect();
    noLeak(H, '3. session du chiffrement : fiche commune sur K, X ajouté à P, A partagé', SEC);
    const d3 = H.db();
    ok(d3.studies.some((x) => x.id === 'honstudy3') && !d3.books.some((b) => b.id === ids.K) && H.bookFiles(ids.K).every((x) => x === 'sealed'), '3. la fiche est commune ; le livre K reste chiffré (fiche commune sur lui), fichiers scellés');
    ok([ids.A, ids.X].every((id) => d3.drafts.some((x) => x.id === id)) && H.fmt(ids.A) === 'plain' && H.fmt(ids.X) === 'plain', '3. A (partagé) et X (commun ajouté à P) sont communs');
    const told = H.said.find((m) => /base commune \(titre, notes/.test(m) && m.includes(T('K')));
    ok(!told, '3. aucun message « dans la base commune » pour K (il n’y passe pas)', told);
    noTamper(H, '3. session du chiffrement');
    const base = diskState(H, ids, O);
    await H.lock(P);
    noLeak(H, '3. P verrouillé', SEC);
    ok(await H.unlock(P), '3. P rouvert');
    invariants(H, '3. P rouvert', ids, O, base);
    noLeak(H, '3. P rouvert', SEC);
    await H.lock(P);
    await H.lock(Q);
    await H.quit();
    await H.launch();
    for (const w of [Q, P]) ok(await H.unlock(w), `3. relance : ${w === P ? 'P' : 'Q'} déverrouillé`);
    invariants(H, '3. relance, Q puis P', ids, O, base);
    noLeak(H, '3. relance, Q puis P', SEC);
    await H.quit();
  }

  // ══ 4. Livre déplacé d'un espace chiffré à un autre ══
  if (want(4)) {
    for (const via of ['ui', 'quit']) {
      const tag = `4${via === 'ui' ? 'a' : 'b'}`;
      const H = profile('move' + via);
      await H.launch();
      const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
      const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
      const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
      const ids = { ...(await importDrafts(H, P, ['B'])) };
      Object.assign(ids, await importDrafts(H, Q, ['F']));
      ids.K = await importBook(H, P);
      await H.st((K) => window.__store.getState().addHighlight({ bookId: K, text: 'HON~extrait~K4', note: 'HON~note~K4', color: 'yellow', cfi: '', chapterHref: '' }), ids.K);
      await H.flush();
      await H.encrypt(P, true);
      await H.encrypt(Q, false);
      const SEC = [T('B'), T('K'), T('F'), 'HON~extrait~K4', 'HON~note~K4'];
      // Session ordinaire (déverrouillé depuis la capsule) : fiche commune sur K rangée dans O.
      await H.lock(P);
      ok(await H.unlock(P), `${tag}. P déverrouillé (Q ouvert)`);
      await newStudy(H, O, ids.K, 'honstudy4');
      await H.flush();
      await H.idle();
      noLeak(H, `${tag}. fiche commune sur K (dans P)`, SEC);
      const base = diskState(H, ids, O);
      const pItem = await itemOf(H, P, ids.K);
      if (via === 'ui') await moveUi(H, P, pItem, 'Autre');
      else {
        await H.st(({ P, Q, K }) => {
          const s = window.__store.getState();
          s.addToWorkspace(Q, null, 'book', K);
          const it = s.wsItems.find((i) => i.workspaceId === P && i.refId === K);
          window.__store.getState().removeFromWorkspace(it.id);
        }, { P, Q, K: ids.K });
        await wait(300);
        await H.flush();
        await H.idle();
      }
      const where = await H.st((K) => window.__store.getState().wsItems.filter((i) => i.refId === K).map((i) => i.workspaceId), ids.K);
      ok(where.length === 1 && where[0] === Q, `${tag}. K rangé dans Q seulement`, where);
      await H.collect();
      const told = H.said.find((m) => /base commune \(titre, notes/.test(m) && m.includes(T('K')));
      ok(!told, `${tag}. aucun message « dans la base commune » pour K (il ne passe pas par elle)`, told);
      noLeak(H, `${tag}. K déplacé de P vers Q`, SEC);
      ok(H.bookFiles(ids.K).every((x) => x === 'sealed'), `${tag}. fichiers de K scellés`);
      if (via === 'quit') {
        await H.quit();
        noLeak(H, `${tag}. arrêt aussitôt après le déplacement`, SEC);
        await H.launch();
        ok(await H.unlock(Q), `${tag}. relance : Q déverrouillé seul`);
        ok(await H.st((K) => window.__store.getState().books.some((b) => b.id === K), ids.K), `${tag}. relance, Q seul : K est dans Q`);
        noLeak(H, `${tag}. relance, Q seul`, SEC);
        ok(await H.unlock(P), `${tag}. relance : P déverrouillé aussi`);
      } else {
        await H.lock(P);
        noLeak(H, `${tag}. P verrouillé`, SEC);
        await H.lock(Q);
        ok(await H.unlock(Q), `${tag}. Q déverrouillé seul`);
        ok(await H.st((K) => window.__store.getState().books.some((b) => b.id === K), ids.K), `${tag}. Q seul : K est dans Q`);
      }
      invariants(H, `${tag}. après le déplacement`, ids, O, base);
      noLeak(H, `${tag}. après le déplacement`, SEC);
      await H.quit();
    }
  }

  // ══ 5. (U3) Rangement fait par la version publiée, dans P verrouillé, d'un écrit de Q ouvert ══
  if (want(5)) {
    const H0 = profile('u3');
    await H0.launch(OLD);
    const P = await H0.st(() => window.__store.getState().createWorkspace('Privé').id);
    const Q = await H0.st(() => window.__store.getState().createWorkspace('Autre').id);
    const O = await H0.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const ids = { ...(await importDrafts(H0, P, ['B'])) };
    Object.assign(ids, await importDrafts(H0, Q, ['Y']));
    await H0.flush();
    await H0.encrypt(P, true);
    await H0.encrypt(Q, false);
    await H0.lock(P);
    await addTo(H0, P, 'draft', ids.Y);
    await H0.flush();
    await H0.idle();
    await H0.lock(Q);
    await H0.quit();
    const pY = H0.db().wsItems.filter((i) => i.workspaceId === P && i.refId === ids.Y);
    ok(pY.length === 1, '5. version publiée : l’écrit Y de Q rangé dans P verrouillé (référence)');
    const SEC = [T('B'), T('Y')];
    // (La version publiée écrit le titre de Y dans le journal de db.json en le rangeant dans P verrouillé :
    // cette version le range avec l'élément dès l'ouverture. Référence : rien en clair.)
    const oldLeak = SEC.filter((x) => H0.dbText().includes(x));
    console.log(`     5. version publiée : en clair dans db.json : ${JSON.stringify(oldLeak)}`);
    const base0 = diskState(H0, ids, O);
    const base = { ...base0, titles: { ...base0.titles, B: false, Y: false } };
    ok(!base.common.has(ids.B) && !base.common.has(ids.Y) && H0.fmt(ids.B) === 'sealed' && H0.fmt(ids.Y) === 'sealed', '5. version publiée : B et Y chiffrés (référence)');
    const pRanged = (H) => H.st(({ P, Y }) => window.__store.getState().wsItems.some((i) => i.workspaceId === P && i.refId === Y), { P, Y: ids.Y });
    const inDisk = (H) => H.db().wsItems.some((i) => i.workspaceId === P && i.refId === ids.Y);
    for (const order of [['P', 'Q'], ['Q', 'P']]) {
      const tag = `5. ${order.join(' puis ')}`;
      const H = profile('u3' + order.join(''), H0);
      await H.launch();
      const [first, second] = order.map((n) => (n === 'P' ? P : Q));
      ok(await H.unlock(first), `${tag} : ${order[0]} déverrouillé`);
      if (first === P) {
        ok(inDisk(H) && !(await pRanged(H)), `${tag} : Q verrouillé : le rangement de Y est gardé en attente (dans db.json, pas montré)`, { disk: inDisk(H) });
        const msg = H.said.find((m) => /en attente/.test(m));
        ok(!!msg && !TAMPER.test(msg), `${tag} : le message dit qu’il est gardé en attente, sans accuser`, msg);
      }
      noLeak(H, `${tag} : ${order[0]} seul`, SEC);
      ok(await H.unlock(second), `${tag} : ${order[1]} déverrouillé aussi`);
      ok(await pRanged(H), `${tag} : les deux ouverts : Y rangé dans P (repris)`);
      const late = H.said.find((m) => /pendant qu’il était verrouillé/.test(m) && m.includes(T('Y')));
      ok(!!late && /reste chiffré/.test(late) && !/reste commun|rien n’est chiffré/.test(late) && !TAMPER.test(late), `${tag} : le message dit qu’il est repris et reste chiffré (contenu par Q)`, late);
      noLeak(H, `${tag} : les deux ouverts`, SEC);
      invariants(H, `${tag} : les deux ouverts`, ids, O, base);
      await H.lock(P);
      await H.lock(Q);
      noLeak(H, `${tag} : tout verrouillé`, SEC);
      await H.quit();
      // Revue 11 (B2) : l'espace que le message nomme garde vraiment Y (seul ouvert, il le lit).
      const named = namedHolders(late || '');
      ok(named.length === 1 && ['Privé', 'Autre'].includes(named[0]), `${tag} : le message nomme un seul espace qui garde Y`, named);
      if (named.length === 1) {
        await H.launch();
        const hw = named[0] === 'Privé' ? P : Q;
        ok(await H.unlock(hw), `${tag} : relance, « ${named[0]} » seul (nommé par le message)`);
        ok(await readable(H, ids.Y), `${tag} : « ${named[0]} » seul ouvre Y : le message disait vrai`);
        await H.lock(hw);
        await H.quit();
      }
      // Relance : P seul, puis Q seul, puis les deux : le rangement est toujours là.
      await H.launch();
      ok(await H.unlock(P), `${tag} : relance, P seul`);
      ok((await pRanged(H)) || inDisk(H), `${tag} : relance, P seul : le rangement de Y est toujours là`);
      await H.lock(P);
      ok(await H.unlock(Q), `${tag} : relance, Q seul`);
      ok(await H.unlock(P), `${tag} : relance, Q puis P`);
      ok(await pRanged(H), `${tag} : relance, Q puis P : Y rangé dans P`);
      invariants(H, `${tag} : relance`, ids, O, base);
      noLeak(H, `${tag} : relance`, SEC);
      await H.quit();
    }
  }

  // ══ 7. Revue 11 : usages honnêtes qui recevaient un message accusateur ══
  if (want(7)) {
    // Aucun message accusateur ; tout espace nommé comme gardant l'élément chiffré est ouvert et le lit.
    const honestSaid = async (H, tag) => {
      await H.collect();
      noTamper(H, tag);
      for (const m of H.said) {
        for (const n of namedHolders(m)) {
          const open = await H.st((n) => { const s = window.__store.getState(); const w = s.workspaces.find((x) => x.name === n); return !!w && (!w.encrypted || s.unlockedSpaces.includes(w.id)); }, n);
          ok(open, `${tag} : l’espace nommé par le message (« ${n} ») est ouvert`, m.slice(0, 200));
        }
      }
    };
    // 7a. Fiche commune sur le livre K de P faite avant de chiffrer P.
    {
      const tag = '7a. fiche commune avant le chiffrement';
      const H = profile('r11a');
      await H.launch();
      const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
      const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
      const Kid = await importBook(H, P);
      await H.st((K) => window.__store.getState().addHighlight({ bookId: K, text: 'HON~extrait~K7', note: 'HON~note~K7', color: 'yellow', cfi: '', chapterHref: '' }), Kid);
      await newStudy(H, O, Kid, 'honstudy7');
      await H.flush();
      await H.capture();
      await H.encrypt(P, true);
      await H.idle();
      await H.flush();
      await honestSaid(H, `${tag} : juste après le chiffrement`);
      const SEC = [T('K'), 'HON~extrait~K7', 'HON~note~K7'];
      noLeak(H, `${tag} : P chiffré`, SEC);
      await H.lock(P);
      noLeak(H, `${tag} : P verrouillé`, SEC);
      await H.quit();
      await H.launch();
      ok(await H.unlock(P), `${tag} : relance, P déverrouillé`);
      ok((await readable(H, Kid)) && (await H.st(() => window.__store.getState().studies.some((x) => x.id === 'honstudy7'))), `${tag} : livre et fiche toujours là`);
      await honestSaid(H, `${tag} : relance`);
      noLeak(H, `${tag} : relance`, SEC);
      await H.quit();
    }
    // 7b. Écrit Y de Q rangé aussi dans P (les deux ouverts) ; Q verrouillé ; chiffrement de P retiré ; Q ensuite.
    {
      const tag = '7b. chiffrement retiré, puis Q';
      const H = profile('r11b');
      await H.launch();
      const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
      await wait(30);
      const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
      const ids = { ...(await importDrafts(H, Q, ['Y'])) };
      Object.assign(ids, await importDrafts(H, P, ['B']));
      await H.flush();
      await H.encrypt(P, true);
      await H.encrypt(Q, false);
      await addTo(H, P, 'draft', ids.Y);
      await H.flush();
      await H.idle();
      await H.lock(Q);
      const done = await H.decrypt(P);
      ok(done, `${tag} : chiffrement de P retiré (Q verrouillé)`, { order: Q < P });
      noLeak(H, `${tag} : P déchiffré`, [T('Y')]);
      await H.quit();
      await H.launch();
      await H.capture();
      ok(await H.unlock(Q), `${tag} : relance, Q déverrouillé`);
      ok(await readable(H, ids.Y), `${tag} : Y lisible avec Q`);
      await honestSaid(H, tag);
      noLeak(H, `${tag} : Q ouvert`, [T('Y')]);
      await H.lock(Q);
      noLeak(H, `${tag} : Q verrouillé`, [T('Y')]);
      await H.quit();
    }
    // 7c. Rangement U3 (version publiée), puis cette version : P, chiffrement de P retiré, relance, Q.
    {
      const tag = '7c. U3, chiffrement de P retiré, puis Q';
      const H = profile('r11c');
      await H.launch(OLD);
      const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
      const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
      const ids = { ...(await importDrafts(H, P, ['B'])) };
      Object.assign(ids, await importDrafts(H, Q, ['Y']));
      await H.flush();
      await H.encrypt(P, true);
      await H.encrypt(Q, false);
      await H.lock(P);
      await addTo(H, P, 'draft', ids.Y);
      await H.flush();
      await H.idle();
      await H.lock(Q);
      await H.quit();
      await H.launch();
      ok(await H.unlock(P), `${tag} : P déverrouillé`);
      ok(await H.decrypt(P), `${tag} : chiffrement de P retiré`);
      await H.quit();
      await H.launch();
      await H.capture();
      ok(await H.unlock(Q), `${tag} : relance, Q déverrouillé`);
      ok(await readable(H, ids.Y), `${tag} : Y lisible avec Q`);
      await honestSaid(H, tag);
      noLeak(H, `${tag} : Q ouvert`, [T('Y')]);
      await H.lock(Q);
      noLeak(H, `${tag} : Q verrouillé`, [T('Y')]);
      await H.quit();
    }
  }

  // ══ 6. Trois espaces chiffrés ; partage déplacé, mis à la corbeille, restauré ══
  if (want(6)) {
    const H = profile('three');
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
    const R = await H.st(() => window.__store.getState().createWorkspace('Troisième').id);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await H.st(() => window.__store.getState().createWorkspace('Ordinaire2'));
    const ids = { ...(await importDrafts(H, P, ['S', 'B'])) };
    Object.assign(ids, await importDrafts(H, Q, ['F']));
    Object.assign(ids, await importDrafts(H, R, ['G']));
    ids.K = await importBook(H, R);
    await H.st((K) => window.__store.getState().addHighlight({ bookId: K, text: 'HON~extrait~K6', note: 'HON~note~K6', color: 'yellow', cfi: '', chapterHref: '' }), ids.K);
    await H.flush();
    await H.encrypt(P, true);
    await H.encrypt(Q, false);
    await H.encrypt(R, false);
    const SEC = [T('B'), T('F'), T('G'), T('K'), 'HON~extrait~K6', 'HON~note~K6'];
    noLeak(H, '6. trois espaces chiffrés', SEC);
    for (const w of [P, Q, R]) await H.lock(w);
    for (const w of [P, Q, R]) ok(await H.unlock(w), `6. ${w === P ? 'P' : w === Q ? 'Q' : 'R'} déverrouillé`);
    // S (de P) partagé dans O, puis son rangement déplacé vers O2, puis S mis à la corbeille et restauré.
    await addTo(H, O, 'draft', ids.S);
    await H.flush();
    await H.idle();
    noLeak(H, '6. S partagé dans O', SEC);
    await moveUi(H, O, await itemOf(H, O, ids.S), 'Ordinaire2');
    noLeak(H, '6. rangement de S déplacé vers O2', SEC);
    const entry = await H.st((id) => window.__store.getState().trashDelete('draft', id)?.id ?? null, ids.S);
    await H.flush();
    await H.idle();
    noLeak(H, '6. S à la corbeille', SEC);
    if (entry) await H.st((e) => window.__store.getState().restoreFromTrash(e), entry);
    await H.flush();
    await H.idle();
    const sNow = await H.st((id) => window.__store.getState().drafts.some((d) => d.id === id), ids.S);
    ok(!!entry && sNow, '6. S mis à la corbeille puis restauré', { entry, sNow });
    noLeak(H, '6. S restauré', SEC);
    await H.collect();
    noTamper(H, '6. session');
    for (const w of [P, Q, R]) await H.lock(w);
    const base = diskState(H, ids, O);
    ok(base.common.has(ids.S) && base.titles.S && H.fmt(ids.S) === 'plain' && ['B', 'F', 'G', 'K'].every((n) => !base.common.has(ids[n]) && !base.titles[n]), '6. tout verrouillé : S commun (partagé, restauré) ; B, F, G, K chiffrés', { common: Object.keys(ids).filter((n) => base.common.has(ids[n])), titles: base.titles });
    await H.quit();
    for (const order of [[P, Q, R], [R, Q, P], [Q], [R], [P]]) {
      const tag = `6. relance, ${order.map((w) => (w === P ? 'P' : w === Q ? 'Q' : 'R')).join(', ')}`;
      await H.launch();
      for (const w of order) ok(await H.unlock(w), `${tag} : déverrouillé`);
      invariants(H, tag, ids, O, base);
      noLeak(H, tag, SEC);
      await H.quit();
    }
  }
} catch (e) {
  ok(false, 'exception', String((e && e.stack) || e).slice(0, 1500));
} finally {
  for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
  if (builtOld) fs.rmSync(builtOld, { recursive: true, force: true });
}
if (process.exitCode) console.log('\nDes vérifications ont échoué.');
else console.log('\nToutes les vérifications sont passées.');
