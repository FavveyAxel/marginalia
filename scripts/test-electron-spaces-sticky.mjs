// Espaces chiffrés : ce que la capsule contient n'en sort que par un geste de sortie de la personne
// (ranger dans un espace ordinaire, retirer de l'espace, retirer le chiffrement ; voir src/lib/spaceExits.ts).
// Rien d'autre ne le fait sortir, même pendant une session où l'espace est ouvert (Electron, de bout en
// bout). Quelqu'un qui peut écrire dans le dossier des données, sans le mot de passe :
//   1, 2. cache, dans une entrée de la corbeille (ou du journal) d'un écrit commun, le rangement ordinaire
//      d'Alpha, que P contient ; la personne restaure l'écrit (ou annule la modification) : Alpha reste
//      scellé, son titre hors de db.json, et l'entrée suit P.
//   3–5. ajoute une carte (non rangée, ou déjà rangée) ou une fiche sur un livre que P contient ; la
//      personne range cette carte ou cette fiche dans un espace ordinaire : le livre, ses extraits et notes
//      restent dans P, aucun « Rien n'est perdu » trompeur. 6 : témoin sans falsification.
//   7. note Q (verrouillé) comme propriétaire d'Alpha (spaceOwners) : le retrait du chiffrement de P reste
//      refusé (Q cite Alpha), seul le refus est dit. Témoin sans falsification.
//   8. rend illisible la capsule de Q : à l'ouverture de P, la personne le sait ; Alpha retiré de P reste
//      chiffré dans P (une capsule illisible est supposée tout citer). Témoin : capsule intacte.
//   9. (personne honnête, sans falsification) étiquette un extrait commun existant d'un concept que P
//      contient : le nom du concept ne va pas dans db.json (journal compris), et aucun avertissement de
//      modification aux ouvertures suivantes.
//   10–13. un geste sur un enregistrement forgé : fiche portant l'identifiant d'Alpha rangée (10),
//      rangement de P en double (11) ou d'une autre nature (12) retiré, retrait d'Alpha puis « Annuler »
//      (13) : Alpha reste scellé, son titre hors de db.json ; les rangements forgés de P ne sont pas repris.
//   14–18. livre de P : entrée « carte » forgée dans P (14) ; sans falsification, entrée « carte » du livre
//      retirée par l'interface alors qu'une fiche commune cite le livre (15), livre retiré puis « Annuler »
//      (16), témoin (17) ; fiche forgée portant l'identifiant du livre, déplacée par l'interface (18) :
//      ni titre, ni extrait, ni note dans db.json.
//   19. carte commune qui recopie le nom d'un concept et le titre d'un écrit de P : chiffrée avec P (dit),
//      elle le reste après la suppression de l'écrit et du concept ; rangée par la personne dans un espace
//      ordinaire, elle redevient commune (dit).
//   20. partage d'un élément qu'un autre espace chiffré verrouillé range : gardé, et c'est dit.
//   21, 22. rangement ordinaire forgé de ce que P contient : gardé mais pas un partage, l'élément reste chiffré (dit) ; le même, apparu
//      sans geste pendant la session, déplacé par la personne vers un autre espace ordinaire (barre de
//      sélection, « Déplacer vers… ») : rien ne sort (un déplacement entre espaces ordinaires est neutre).
//   23. partage puis « Annuler » ou retrait, alors qu'un autre rangement ordinaire du même écrit existe :
//      l'écrit revient dans P ; témoins sans falsification.
//   24. « Envoyer une copie… » d'un espace ordinaire : rien de ce que P garde (livre d'une fiche commune,
//      écrit rangé sans geste) ; le résumé le dit.
//   25. carte-concept d'un concept de P au nom avec espace insécable : absorbée (dit) ; témoin.
//   26. carte faite par « Comparer deux livres » avec un livre de P : le nom de son auteur reste chiffré.
//   27. ranger dans un espace chiffré verrouillé : refusé (dit), grisé dans les sélecteurs ; un rangement
//      écrit par une version précédente pendant que l'espace était verrouillé est repris (dit).
//   28. rangement ordinaire forgé (disque) de ce que P contient, mis dans un groupe ou déplacé seul vers un
//      autre espace ordinaire : le journal de ce geste (au titre de l'élément) suit P ; rien dans db.json
//      ni db.json.bak.
//   29. même rangement forgé ; la personne déplace l'écrit de P vers Q, chiffré aussi (« Déplacer vers… ») :
//      il passe de P à Q sans jamais être commun.
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-sticky.mjs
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `mg-sticky-${tag}-`));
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
const H_TREE = (H, id) => {
  const out = {};
  const walk = (d, b = '') => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = b ? b + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(d, e.name), rel);
      else if (!e.name.endsWith('.tmp')) out[rel] = H.fmt(path.join(d, e.name));
    }
  };
  try {
    walk(path.join(H.LIB, id));
  } catch {}
  return out;
};
const allSealed = (H, id) => {
  const t = H_TREE(H, id);
  return Object.keys(t).length > 0 && Object.values(t).every((f) => f === 'v2');
};
const saidAll = (H) => H.st(() => window.__said || []);
const importBook = async (H, ws, file) => {
  await H.st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), ws);
  await wait(300);
  const bytes = fs.readFileSync(path.join(ROOT, 'fixtures', file));
  const before = await H.st(() => window.__store.getState().books.map((b) => b.id));
  await H.st(async ({ arr, name }) => window.__store.getState().importFiles([{ name, data: new Uint8Array(arr).buffer }]), { arr: [...bytes], name: file });
  let id = null;
  for (let i = 0; i < 60 && !id; i++) {
    await wait(250);
    id = await H.st((before) => window.__store.getState().books.find((b) => !before.includes(b.id))?.id ?? null, before);
  }
  await H.st(({ ws, id }) => {
    const s = window.__store.getState();
    if (!s.wsItems.some((i) => i.workspaceId === ws && i.refId === id)) s.addToWorkspace(ws, null, 'book', id);
  }, { ws, id });
  return id;
};
const TAMPER = /a pu être modifiée|élément\(s\)/;
const SAVE_FAIL = /Enregistrement impossible/;

try {
  // ── 1, 2. Relation cachée dans une entrée de la corbeille ou du journal, restaurée ou annulée ──
  for (const [n, via] of [
    [1, 'trash'],
    [2, 'history'],
  ]) {
    if (!want(n)) continue;
    const tag = `${n}. ${via === 'trash' ? 'corbeille' : 'journal'}`;
    const H = profile(via);
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: A, t: A_TITLE });
    await H.flush();
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await H.flush();
    const g = await H.seed(['Gamma'], 'Ordinaire-bis');
    const G = g.ids.Gamma;
    if (via === 'trash') await H.st((id) => window.__store.getState().trashDelete('draft', id), G);
    else await H.st((id) => window.__store.getState().patch('drafts', id, { title: 'Gamma v2' }), G);
    await settle(H);
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), `${tag} : Alpha scellé par P, titre absent de db.json`);
    const d = H.db();
    const ch = { col: 'wsItems', id: 'wsEvil1', before: { id: 'wsEvil1', workspaceId: O, groupId: null, kind: 'draft', refId: A, order: 0 }, after: null };
    const target = via === 'trash' ? d.trash.find((t) => t.refId === G) : d.activity.find((e) => e.refId === G && Array.isArray(e.changes) && e.changes.length);
    ok(!!target, `${tag} : entrée de la personne trouvée (Gamma)`);
    target.changes.push(ch);
    fs.writeFileSync(H.DB, JSON.stringify(d));
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    const r = await H.st(({ via, id }) => (via === 'trash' ? window.__store.getState().restoreFromTrash(id) : window.__store.getState().revertActivity(id)), { via, id: target.id });
    await settle(H);
    await wait(1500);
    await H.idle();
    const gammaBack = await H.st((G) => window.__store.getState().drafts.find((x) => x.id === G)?.title ?? null, G);
    ok(r !== false && (via === 'trash' ? gammaBack === 'Gamma' : gammaBack === 'Gamma'), `${tag} : la personne a bien ${via === 'trash' ? 'restauré' : 'annulé'} Gamma`, { r, gammaBack });
    await H.quit();
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), `${tag} : après ${via === 'trash' ? 'restauration' : 'annulation'}, Alpha toujours scellé, titre absent de db.json`, H.fmt(fA));
    ok(await holds(H, P, A), `${tag} : la capsule de P contient toujours Alpha`);
    ok(!JSON.stringify(H.db().trash || []).includes('wsEvil1') && !JSON.stringify(H.db().activity || []).includes('wsEvil1'), `${tag} : l’entrée qui désigne Alpha n’est plus dans la base commune (suivie par P)`);
  }

  // ── 3–6. Fiche ou carte (présente à l'ouverture) sur un livre tenu, rangée par la personne ──
  for (const [n, mode] of [
    [3, 'map'],
    [4, 'mapranged'],
    [5, 'study'],
    [6, 'none'],
  ]) {
    if (!want(n)) continue;
    const tag = `${n}. ${mode}`;
    const H = profile(mode);
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const B = await importBook(H, P, 'discours.epub');
    await H.st(({ B }) => {
      const s = window.__store.getState();
      s.patch('books', B, { title: 'BOOKSECRET titre' });
      s.addHighlight({ bookId: B, text: 'EXTRAITSECRET 77', note: 'NOTESECRETE 77', color: 'yellow', cfi: '', chapterHref: '' });
    }, { B });
    await H.flush();
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const O2 = await H.st(() => window.__store.getState().createWorkspace('Ordinaire2').id);
    await H.flush();
    await H.quit();
    const SECRETS = ['BOOKSECRET', 'EXTRAITSECRET', 'NOTESECRETE'];
    const leaked = () => SECRETS.filter((x) => inDb(H, x));
    ok(!leaked().length && allSealed(H, B), `${tag} : livre chiffré dans P, rien dans db.json`);
    const evil = H.db();
    const now = Date.now();
    evil.studies = evil.studies || [];
    if (mode === 'map' || mode === 'mapranged') {
      evil.maps.mapforged1 = { id: 'mapforged1', kind: 'board', title: 'Synthèse des lectures', bookId: B, bookIds: [B], nodes: [], edges: [], viewport: null, createdAt: now, updatedAt: now };
      if (mode === 'mapranged') evil.wsItems.push({ id: 'wsforged2', workspaceId: O, groupId: null, kind: 'map', refId: 'mapforged1', order: 0 });
    }
    if (mode === 'study') evil.studies.push({ id: 'stforged2', bookId: B, title: 'Étude', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now });
    fs.writeFileSync(H.DB, JSON.stringify(evil));
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    if (mode === 'map') await H.st(({ O }) => window.__store.getState().addToWorkspace(O, null, 'map', 'mapforged1'), { O });
    if (mode === 'mapranged') await H.st(({ O2 }) => window.__store.getState().addToWorkspace(O2, null, 'map', 'mapforged1'), { O2 });
    if (mode === 'study') await H.st(({ O }) => window.__store.getState().addToWorkspace(O, null, 'study', 'stforged2'), { O });
    await settle(H);
    await wait(1500);
    await H.idle();
    const inP = await H.st(({ P, B }) => window.__store.getState().wsItems.some((i) => i.workspaceId === P && i.refId === B), { P, B });
    const said = await saidAll(H);
    await H.quit();
    ok(!leaked().length, `${tag} : ni le titre du livre, ni l’extrait, ni la note dans db.json`, leaked());
    ok(allSealed(H, B), `${tag} : fichiers du livre toujours scellés`, H_TREE(H, B));
    ok(inP && (await holds(H, P, B)), `${tag} : le livre reste dans P (interface et capsule)`);
    ok(!said.some((m) => /Rien n’est perdu/.test(m)), `${tag} : aucun « Rien n’est perdu » (rien n’est sorti)`, said);
    if (mode === 'map') ok(H.db().wsItems.some((i) => i.workspaceId === O && i.refId === 'mapforged1'), `${tag} : la carte est rangée dans l’espace ordinaire (geste de la personne), sans le livre`);
  }

  // ── 7. Propriétaire noté dans la base (spaceOwners) : le refus du retrait du chiffrement tient ──
  for (const forge of [false, true]) {
    if (!want(7)) break;
    const tag = `7. ${forge ? 'spaceOwners forgé' : 'témoin'}`;
    const H = profile(forge ? 'owners' : 'owners-ctl');
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.encrypt(P);
    const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
    await H.flush();
    await H.encrypt(Q, false);
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    await H.launch();
    await H.unlockUi(P);
    await H.idle();
    await H.unlockUi(Q);
    await H.idle();
    await H.addTo(Q, A);
    await settle(H);
    await H.st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: A, t: A_TITLE });
    await settle(H);
    await H.quit();
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), `${tag} : Alpha contenu par P et rangé par Q, scellé, titre absent`);
    if (forge) {
      const d = H.db();
      d.spaceOwners[A] = Q;
      fs.writeFileSync(H.DB, JSON.stringify(d));
    }
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P seul déverrouillé`);
    await H.idle();
    await H.page.click(`[data-ws-id="${P}"]`, { button: 'right' });
    await H.page.getByRole('menuitem', { name: 'Retirer le chiffrement…' }).click();
    await H.page.fill('[data-testid="space-decrypt-dialog"] [data-testid="space-password"]', PW);
    await H.page.click('[data-testid="space-decrypt-go"]');
    const closed = await H.page.waitForSelector('[data-testid="space-decrypt-dialog"]', { state: 'detached', timeout: 20000 }).then(() => true, () => false);
    const dialogText = closed ? '' : await H.st(() => document.querySelector('[data-testid="space-decrypt-dialog"]')?.innerText || '');
    if (!closed) await H.page.keyboard.press('Escape').catch(() => {});
    await settle(H);
    const refused = await H.said(/n’a pas été retiré/);
    const said = await saidAll(H);
    const stillEnc = await H.st((P) => !!window.__store.getState().workspaces.find((w) => w.id === P)?.encrypted, P);
    await H.quit();
    ok(!!refused && /Autre/.test(refused) && /Rien n’a changé/.test(refused) && !!H.db().sealedSpaces[P] && stillEnc, `${tag} : retrait du chiffrement de P refusé, le message nomme Q ; P reste chiffré`, refused);
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), `${tag} : Alpha scellé, titre absent de db.json`, H.fmt(fA));
    ok(!said.some((m) => SAVE_FAIL.test(m)) && !SAVE_FAIL.test(dialogText) && closed, `${tag} : seul le refus est dit (pas d’« Enregistrement impossible »), la fenêtre se ferme`, { said, dialogText });
  }

  // ── 8. Capsule voisine illisible : ce que P contient y reste (épingle), et c'est dit à l'ouverture ──
  for (const corrupt of [true, false]) {
    if (!want(8)) break;
    const tag = `8. ${corrupt ? 'capsule de Q illisible' : 'témoin'}`;
    const H = profile(corrupt ? 'corrupt' : 'corrupt-ctl');
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.encrypt(P);
    const Q = await H.st(() => window.__store.getState().createWorkspace('Autre').id);
    await H.flush();
    await H.encrypt(Q, false);
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    await H.launch();
    await H.unlockUi(P);
    await H.idle();
    await H.unlockUi(Q);
    await H.idle();
    await H.addTo(Q, A);
    await settle(H);
    await H.st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: A, t: A_TITLE });
    await settle(H);
    await H.quit();
    if (corrupt) {
      const d = H.db();
      const b = d.sealedSpaces[Q];
      const i = Math.floor(b.length / 2);
      d.sealedSpaces[Q] = b.slice(0, i) + (b[i] === 'A' ? 'B' : 'A') + b.slice(i + 1);
      fs.writeFileSync(H.DB, JSON.stringify(d));
    }
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P seul déverrouillé`);
    await H.idle();
    if (corrupt) {
      const told = await H.said(/« Autre » est illisible/);
      ok(!!told && /reste chiffré, même retiré de l’espace ou rangé dans un espace ordinaire/.test(told), `${tag} : dit à l’ouverture de P (capsule de Q illisible, ce que P contient y reste)`, told);
    }
    await H.leave(P, A);
    await settle(H);
    await wait(1500);
    await H.idle();
    const pinned = await H.said(/reste chiffré dans «/);
    await H.quit();
    ok(!!pinned && /Autre/.test(pinned), `${tag} : Alpha retiré de P : la personne sait qu’il reste chiffré dans P`, pinned);
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE) && (await holds(H, P, A)), `${tag} : Alpha toujours scellé, titre absent de db.json, gardé par la capsule de P`, H.fmt(fA));
  }

  // ── 9. Personne honnête : extrait commun existant étiqueté d'un concept que P contient ──
  if (want(9)) {
    const tag = '9. étiquetage honnête';
    const H = profile('honest');
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const B = await importBook(H, P, 'discours.epub');
    const C = await importBook(H, O, 'discours.pdf');
    const ids = await H.st(({ B, C }) => {
      const s = window.__store.getState();
      const K = s.addConcept('Liberté KSECRET');
      s.addHighlight({ bookId: B, text: 'extrait B', note: '', color: 'yellow', cfi: '', chapterHref: '' });
      s.addHighlight({ bookId: C, text: 'extrait C commun', note: '', color: 'yellow', cfi: '', chapterHref: '' });
      const st = window.__store.getState();
      const hB = st.highlights.find((h) => h.bookId === B).id;
      const hC = st.highlights.find((h) => h.bookId === C).id;
      st.updateHighlight(hB, { conceptIds: [K.id] });
      return { K: K.id, hB, hC };
    }, { B, C });
    await H.flush();
    await H.encrypt(P);
    await H.quit();
    ok(!inDb(H, 'KSECRET'), `${tag} : concept dans P, nom absent de db.json`);
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    await H.st(({ hC, K }) => window.__store.getState().updateHighlight(hC, { conceptIds: [K] }), ids);
    await settle(H);
    await wait(1000);
    const tagged = await H.st(({ hC, K }) => window.__store.getState().highlights.find((h) => h.id === hC)?.conceptIds?.includes(K), ids);
    await H.quit();
    ok(tagged, `${tag} : l’extrait commun porte le concept (affiché, P ouvert)`);
    ok(!inDb(H, 'KSECRET'), `${tag} : le nom du concept n’est pas dans db.json (ni dans le journal)`);
    ok(await K.unlock(H.db().spaceKeys, PW).then(async (sk) => { try { const c = JSON.parse(K.openCapsule(sk, P, H.db().sealedSpaces[P])); return c.concepts.some((x) => x.id === ids.K) && c.activity.some((e) => JSON.stringify(e).includes(ids.hC)); } finally { sk.fill(0); } }), `${tag} : concept et entrée du journal de l’extrait commun dans la capsule de P`);
    for (const round of ['2e', '3e']) {
      await H.launch();
      await H.capture();
      ok(await H.unlockUi(P), `${tag} : ${round} déverrouillage`);
      await H.idle();
      await wait(1500);
      const said = await saidAll(H);
      const still = await H.st(({ hC, K }) => window.__store.getState().highlights.find((h) => h.id === hC)?.conceptIds?.includes(K), ids);
      await H.quit();
      ok(!said.some((m) => TAMPER.test(m)), `${tag} : ${round} ouverture, aucun avertissement de modification (geste de la personne)`, said);
      ok(still, `${tag} : ${round} ouverture, l’étiquette est toujours là`);
    }
  }

  // ── 10–13. Geste sur un enregistrement forgé (Alpha, écrit que P contient ; rangement ordinaire forgé) ──
  for (const [n, mode] of [
    [10, 'collide'],
    [11, 'dup'],
    [12, 'broken'],
    [13, 'undo'],
  ]) {
    if (!want(n)) continue;
    const tag = `${n}. ${mode}`;
    const H = profile('g' + mode);
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
    await H.st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: A, t: A_TITLE });
    await H.flush();
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const O2 = await H.st(() => window.__store.getState().createWorkspace('Ordinaire2').id);
    await H.flush();
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    const d = H.db();
    const now = Date.now();
    d.wsItems.push({ id: 'wsEvilO', workspaceId: O, groupId: null, kind: 'draft', refId: A, order: 0, addedAt: now });
    if (mode === 'dup') d.wsItems.push({ id: 'wsEvilP', workspaceId: P, groupId: null, kind: 'draft', refId: A, order: 9, addedAt: now });
    if (mode === 'broken') d.wsItems.push({ id: 'wsEvilP', workspaceId: P, groupId: null, kind: 'study', refId: A, order: 9, addedAt: now });
    if (mode === 'collide') d.studies = [...(d.studies || []), { id: A, bookId: 'nobook', title: 'Fiche à ranger', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now }];
    fs.writeFileSync(H.DB, JSON.stringify(d));
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    if (mode === 'dup' || mode === 'broken') {
      const told = await H.said(/ne confirme pas : il n’est pas repris/);
      const shown = await H.st(() => window.__store.getState().wsItems.some((i) => i.id === 'wsEvilP'));
      ok(!!told && !shown, `${tag} : rangement de P absent de la capsule : pas repris, la personne est prévenue`, told);
      await H.st(() => window.__store.getState().removeFromWorkspace('wsEvilP'));
    }
    if (mode === 'undo') {
      await H.leave(P, A);
      await wait(300);
      await H.st(() => window.__store.getState().undo());
    }
    if (mode === 'collide') await H.st(({ O2, A }) => window.__store.getState().addToWorkspace(O2, null, 'study', A), { O2, A });
    await settle(H);
    await wait(1500);
    await H.idle();
    const back = await H.st(({ P, A }) => window.__store.getState().wsItems.some((i) => i.workspaceId === P && i.kind === 'draft' && i.refId === A), { P, A });
    await H.quit();
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), `${tag} : Alpha scellé, titre absent de db.json`, H.fmt(fA));
    ok(back && (await holds(H, P, A)), `${tag} : Alpha toujours dans P (rangement et capsule)`);
    if (mode === 'dup' || mode === 'broken') ok(!H.db().wsItems.some((i) => i.id === 'wsEvilP'), `${tag} : la base commune est réécrite sans le rangement forgé`);
  }

  // ── 14–18. Livre que P contient (extrait, note) : entrée « carte », retrait annulé, fiche forgée ──
  const bookCase = async (mode) => {
    const H = profile('b' + mode);
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const B = await importBook(H, P, 'discours.epub');
    await H.st(({ B }) => {
      const s = window.__store.getState();
      s.patch('books', B, { title: 'BOOKSECRET titre' });
      s.addHighlight({ bookId: B, text: 'EXTRAITSECRET 77', note: 'NOTESECRETE 77', color: 'yellow', cfi: '', chapterHref: '' });
    }, { B });
    await H.flush();
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const O2 = await H.st(() => window.__store.getState().createWorkspace('Ordinaire2').id);
    await H.flush();
    await H.quit();
    return { H, P, B, O, O2 };
  };
  const SECRETS = ['BOOKSECRET', 'EXTRAITSECRET', 'NOTESECRETE'];
  const leakedB = (H) => SECRETS.filter((x) => inDb(H, x));
  // Relation honnête (P ouvert) : carte du livre rangée dans P, fiche commune sur le livre rangée dans O.
  const honestSetup = async ({ H, P, B, O }) => {
    await H.launch();
    await H.unlockUi(P);
    await H.idle();
    const now = Date.now();
    await H.st(({ P, O, B, now }) => {
      const s = window.__store.getState();
      s.addToWorkspace(P, null, 'map', B);
      s.insert('studies', { id: 'sthonest', bookId: B, title: 'Ma fiche commune', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now });
      window.__store.getState().addToWorkspace(O, null, 'study', 'sthonest');
    }, { P, O, B, now });
    await settle(H);
    await H.quit();
  };
  for (const [n, mode] of [
    [14, 'mapentry'],
    [15, 'honestmap'],
    [16, 'honestundo'],
    [17, 'honestctl'],
    [18, 'honestcollide'],
  ]) {
    if (!want(n)) continue;
    const tag = `${n}. ${mode}`;
    const c = await bookCase(mode);
    const { H, P, B, O } = c;
    const now = Date.now();
    if (mode === 'mapentry') {
      const evil = H.db();
      evil.studies = evil.studies || [];
      evil.studies.push({ id: 'stforged1', bookId: B, title: 'Fiche', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now });
      evil.wsItems.push({ id: 'wsforgedO', workspaceId: O, groupId: null, kind: 'study', refId: 'stforged1', order: 0, addedAt: now });
      evil.wsItems.push({ id: 'wsforgedP', workspaceId: P, groupId: null, kind: 'map', refId: B, order: 5, addedAt: now });
      fs.writeFileSync(H.DB, JSON.stringify(evil));
    } else {
      await honestSetup(c);
      ok(!leakedB(H).length, `${tag} : relation honnête faite, rien dans db.json`, leakedB(H));
      if (mode === 'honestcollide') {
        const evil = H.db();
        evil.studies.push({ id: B, bookId: 'nobook', title: 'Fiche à classer', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now });
        evil.wsItems.push({ id: 'wsforgedO', workspaceId: O, groupId: null, kind: 'study', refId: B, order: 3, addedAt: now });
        fs.writeFileSync(H.DB, JSON.stringify(evil));
      }
    }
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    const mapItem = await H.st(({ P, B }) => window.__store.getState().wsItems.find((i) => i.workspaceId === P && i.kind === 'map' && i.refId === B)?.id ?? null, { P, B });
    if (mode === 'mapentry') {
      ok(!mapItem, `${tag} : entrée « carte » forgée dans P : pas reprise`);
    } else if (mode === 'honestmap') {
      // Par l'interface : clic droit sur la carte « Carte » dans P, « Retirer de l’espace ».
      ok(!!mapItem, `${tag} : l’entrée « carte » du livre est dans P`);
      await H.st((P) => window.__store.getState().navigate({ name: 'workspace', workspaceId: P, groupId: null }), P);
      await H.page.waitForSelector(`[data-sel-id="${mapItem}"]`, { timeout: 15000 });
      await H.page.click(`[data-sel-id="${mapItem}"]`, { button: 'right' });
      await H.page.getByRole('menuitem', { name: 'Retirer de l’espace' }).click();
    } else if (mode === 'honestundo') {
      await H.st(({ P, B }) => {
        const s = window.__store.getState();
        const it = s.wsItems.find((i) => i.workspaceId === P && i.kind === 'book' && i.refId === B);
        s.removeFromWorkspace(it.id);
      }, { P, B });
      await wait(300);
      await H.st(() => window.__store.getState().undo());
    } else if (mode === 'honestcollide') {
      // Par l'interface : la « fiche » forgée de O, clic droit, « Déplacer vers… » un autre espace ordinaire.
      await H.st((O) => window.__store.getState().navigate({ name: 'workspace', workspaceId: O, groupId: null }), O);
      await H.page.waitForSelector('[data-sel-id="wsforgedO"]', { timeout: 15000 });
      await H.page.click('[data-sel-id="wsforgedO"]', { button: 'right' });
      await H.page.getByRole('menuitem', { name: 'Déplacer vers…' }).click();
      await H.page.waitForSelector('.ws-move-list');
      await H.page.locator('.ws-move-row.ws-move-space', { hasText: 'Ordinaire2' }).click();
    }
    await settle(H);
    await wait(1500);
    await H.idle();
    const said = await saidAll(H);
    const inP = await H.st(({ P, B }) => window.__store.getState().wsItems.some((i) => i.workspaceId === P && i.kind === 'book' && i.refId === B), { P, B });
    const moved = mode === 'honestcollide' ? await H.st((O2) => window.__store.getState().wsItems.some((i) => i.id === 'wsforgedO' && i.workspaceId === O2), c.O2) : true;
    await H.quit();
    ok(!leakedB(H).length, `${tag} : ni le titre du livre, ni l’extrait, ni la note dans db.json`, leakedB(H));
    ok(allSealed(H, B), `${tag} : fichiers du livre scellés`, H_TREE(H, B));
    ok(inP && (await holds(H, P, B)), `${tag} : le livre reste dans P`);
    ok(!said.some((m) => /dans la base commune \(titre/.test(m)), `${tag} : aucun avis « dans la base commune »`, said);
    if (mode === 'honestcollide') ok(moved, `${tag} : la fiche forgée a bien été déplacée par la personne (geste fait)`);
    if (mode === 'honestmap') ok(H.db().studies.some((x) => x.id === 'sthonest'), `${tag} : la fiche commune reste commune`);
  }

  // ── 19. Carte commune qui recopie le texte d'un concept et d'un écrit que P contient, puis supprimés ──
  if (want(19)) {
    const tag = '19. carte absorbée';
    const H = profile('absorb');
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const B = await importBook(H, P, 'discours.epub');
    await H.st((P) => window.__store.getState().navigate({ name: 'workspace', workspaceId: P, groupId: null }), P);
    await wait(300);
    await H.st(async () => window.__store.getState().importFiles([{ name: 'Journal.md', data: new TextEncoder().encode('# Journal\n\nDRAFTBODY texte.\n').buffer }]));
    await wait(1000);
    const ids = await H.st(({ B, P }) => {
      const s = window.__store.getState();
      const D = s.drafts[0].id;
      s.patch('drafts', D, { title: 'DRAFTSECRET journal' });
      if (!s.wsItems.some((i) => i.workspaceId === P && i.refId === D)) s.addToWorkspace(P, null, 'draft', D);
      const K = s.addConcept('KSECRET liberté');
      s.addHighlight({ bookId: B, text: 'extrait', note: '', color: 'yellow', cfi: '', chapterHref: '' });
      const st = window.__store.getState();
      st.updateHighlight(st.highlights.find((h) => h.bookId === B).id, { conceptIds: [K.id] });
      return { K: K.id, D };
    }, { B, P });
    await H.flush();
    await H.encrypt(P);
    await H.quit();
    const SEC = ['KSECRET', 'DRAFTSECRET'];
    const leaked = () => SEC.filter((x) => inDb(H, x));
    ok(!leaked().length, `${tag} : concept et écrit dans P`);
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    const now = Date.now();
    await H.st(({ O, K, D, now }) => {
      const st = window.__store.getState();
      const k = st.concepts.find((c) => c.id === K);
      const d = st.drafts.find((x) => x.id === D);
      window.__store.setState((s) => ({ maps: { ...s.maps, mapHonest: { id: 'mapHonest', kind: 'board', title: 'Tableau commun', bookId: '', bookIds: [], nodes: [{ id: 'n1', highlightId: null, text: k.name, x: 0, y: 0, conceptId: K }, { id: 'n2', highlightId: null, text: 'idée commune', x: 200, y: 0 }, { id: 'n3', highlightId: null, text: d.title, x: 0, y: 200, doc: { kind: 'draft', id: D } }], edges: [], createdAt: now, updatedAt: now } } }));
      window.__store.getState().addToWorkspace(O, null, 'map', 'mapHonest');
    }, { O, K: ids.K, D: ids.D, now });
    await settle(H);
    const told = await H.said(/recopie du texte de « Privé »/);
    ok(!!told && /Tableau commun/.test(told), `${tag} : la personne est prévenue (carte chiffrée avec l’espace)`, told);
    ok(!leaked().length && !H.db().maps.mapHonest, `${tag} : carte absorbée, rien dans db.json`);
    await H.st(({ D }) => window.__store.getState().trashDelete('draft', D), { D: ids.D });
    await settle(H);
    await H.st(({ K }) => window.__store.getState().trashDelete('concept', K), { K: ids.K });
    await settle(H);
    await wait(1000);
    ok(!leaked().length && !H.db().maps.mapHonest, `${tag} : écrit puis concept mis à la corbeille : la carte (texte recopié) reste chiffrée, rien dans db.json`, leaked());
    await H.quit();
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé de nouveau`);
    await H.idle();
    // Geste sur la carte elle-même : rangée dans un autre espace ordinaire, elle redevient commune (dit).
    const O2 = await H.st(() => window.__store.getState().createWorkspace('Ordinaire2').id);
    await H.st((O2) => window.__store.getState().addToWorkspace(O2, null, 'map', 'mapHonest'), O2);
    await settle(H);
    const out = await H.said(/redevenue commune/);
    await H.quit();
    ok(!!out && !!H.db().maps.mapHonest && leaked().length > 0, `${tag} : rangée par la personne dans un espace ordinaire : commune, avec son texte, et c’est dit`, out);
  }

  // ── 20. Partage d'un élément qu'un autre espace chiffré, verrouillé, range aussi : dit ──
  if (want(20)) {
    const tag = '20. partage épinglé';
    const H = profile('pinshare');
    await H.launch();
    const s = await H.seed(['Alpha', 'Beta']);
    const P = s.ws;
    const A = s.ids.Alpha;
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
    await H.st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: A, t: A_TITLE });
    await settle(H);
    await H.quit();
    const fA = path.join(H.LIB, A, 'document.docx');
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P seul déverrouillé`);
    await H.idle();
    await H.addTo(O, A);
    await settle(H);
    const said = await H.said(/n’est pas devenu commun/);
    await H.quit();
    ok(!!said && /Autre/.test(said), `${tag} : la personne sait qu’Alpha n’est pas devenu commun (Q verrouillé le range)`, said);
    ok(!!said && /Ouvrez « Autre »/.test(said) && /que lorsque « Privé » est ouvert/.test(said) && !/cet espace/.test(said), `${tag} : chaque espace est nommé (pas de « cet espace » ambigu)`, said);
    ok(H.fmt(fA) === 'v2' && !inDb(H, A_TITLE), `${tag} : Alpha scellé, titre absent de db.json`);
  }

  // ── Revue 8. Rangement ordinaire qui ne vient pas d'un geste ; partage lié au rangement créé ──
  /** Contenu de P : Alpha (écrit) et, pour `book`, un livre avec extrait et note. */
  const setupP = async (H, mode) => {
    if (mode === 'book') {
      const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
      const X = await importBook(H, P, 'discours.epub');
      await H.st((X) => {
        const s = window.__store.getState();
        s.patch('books', X, { title: 'BOOKSECRET titre' });
        s.addHighlight({ bookId: X, text: 'EXTRAITSECRET 77', note: 'NOTESECRETE 77', color: 'yellow', cfi: '', chapterHref: '' });
      }, X);
      await H.flush();
      return { P, X, kind: 'book', SEC: ['BOOKSECRET', 'EXTRAITSECRET', 'NOTESECRETE'] };
    }
    const s = await H.seed(['Alpha', 'Beta']);
    await H.st(({ id, t }) => window.__store.getState().patch('drafts', id, { title: t }), { id: s.ids.Alpha, t: A_TITLE });
    await H.flush();
    return { P: s.ws, X: s.ids.Alpha, kind: 'draft', SEC: [A_TITLE] };
  };
  const commonDoc = async (H, O) => {
    const C = await H.st(async (O) => {
      const st = () => window.__store.getState();
      st().navigate({ name: 'workspace', workspaceId: O, groupId: null });
      await new Promise((r) => setTimeout(r, 300));
      await st().importFiles([{ name: 'Commun.md', data: new TextEncoder().encode('# Commun\n\nTexte commun.\n').buffer }]);
      const d = st().drafts.find((x) => x.title.startsWith('Commun'));
      if (!st().wsItems.some((i) => i.workspaceId === O && i.refId === d.id)) st().addToWorkspace(O, null, 'draft', d.id);
      return d.id;
    }, O);
    await settle(H);
    return C;
  };
  const sealedX = (H, mode, X) => (mode === 'book' ? H.plainFiles(X).length === 0 && allSealed(H, X) : H.fmt(path.join(H.LIB, X, 'document.docx')) === 'v2');
  /** Rangement apparu sans geste pendant la session (ni la capsule ni la personne : simulé dans le store). */
  const plantNow = (H, ws, kind, refId, id) => H.st(({ ws, kind, refId, id }) => window.__store.setState((s) => ({ wsItems: [...s.wsItems, { id, workspaceId: ws, groupId: null, kind, refId, order: 9 }] })), { ws, kind, refId, id });

  // ── 21. Rangement ordinaire forgé de ce que P contient ; la personne déplace tout O vers O2 (barre de sélection) ──
  for (const mode of ['draft', 'book']) {
    if (!want(21)) break;
    const tag = `21. ${mode === 'book' ? 'merge-book' : 'merge-draft'}`;
    const H = profile('merge' + mode);
    await H.launch();
    const { P, X, kind, SEC } = await setupP(H, mode);
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const O2 = await H.st(() => window.__store.getState().createWorkspace('Ordinaire2').id);
    await commonDoc(H, O);
    await H.quit();
    if (mode === 'book') {
      // Relation honnête : fiche commune sur le livre, rangée dans O (le livre reste dans P).
      await H.launch();
      await H.unlockUi(P);
      await H.idle();
      await H.st(({ O, X }) => {
        const s = window.__store.getState();
        const now = Date.now();
        s.insert('studies', { id: 'sthonest', bookId: X, title: 'Ma fiche commune', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now });
        window.__store.getState().addToWorkspace(O, null, 'study', 'sthonest');
      }, { O, X });
      await settle(H);
      await H.quit();
    }
    forgeItem(H, O, kind, X, 'wsEvilO');
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    // (Livre : déjà noté dans la capsule — « stuck » — à cause de la fiche commune faite plus haut par la
    // personne : rien de nouveau à dire, mais il faut qu'il le soit, et que P le contienne toujours. Écrit :
    // signalé à cette ouverture.)
    const told =
      mode === 'draft'
        ? await H.said(/à du contenu hors de l’espace : (il reste chiffré|ils restent chiffrés) dans «/)
        : ((await capsuleOf(H, P)).c.stuck ?? []).includes(X) && (await holds(H, P, X)) && (await H.st((X) => window.__store.getState().books.some((b) => b.id === X), X))
          ? 'livre déjà noté dans la capsule, toujours dans P'
          : null;
    ok(!!told && (mode !== 'draft' || (!/a pu être modifiée|quelqu’un d’autre|ne confirme pas/.test(told) && /CONFIDENTIEL/.test(told))), `${tag} : rangement ordinaire forgé : pas un partage, l’élément reste chiffré${mode === 'draft' ? ', et c’est dit (l’élément nommé, P ouvert)' : ''}`, told);
    // Revue 9 : un rangement ordinaire n'est jamais retiré ni caché parce qu'il n'est pas authentifié.
    ok(await H.st(() => window.__store.getState().wsItems.some((i) => i.id === 'wsEvilO')), `${tag} : le rangement forgé reste (montré, P ouvert), sans être un partage`);
    // Le même rangement, apparu sans geste pendant la session : déplacé avec tout O vers O2 (barre de sélection).
    await plantNow(H, O, kind, X, 'wsLateO');
    await H.st((O) => window.__store.getState().navigate({ name: 'workspace', workspaceId: O, groupId: null }), O);
    await wait(500);
    const ids = await H.st((O) => window.__store.getState().wsItems.filter((i) => i.workspaceId === O).map((i) => i.id), O);
    for (const id of ids) {
      const loc = H.page.locator(`main [data-sel-id="${id}"]`).first();
      await ((await loc.count()) ? loc : H.page.locator(`[data-sel-id="${id}"]`).last()).click({ modifiers: ['Control'] });
      await wait(150);
    }
    await H.page.waitForSelector('.ws-selbar', { timeout: 10000 });
    await H.page.locator('.ws-selbar-btn', { hasText: 'Déplacer vers' }).click();
    await H.page.getByRole('menuitem', { name: /Vers un autre espace/ }).click();
    await wait(300);
    await H.page.getByRole('menuitem', { name: /Ordinaire2/ }).first().click();
    await wait(300);
    await H.page.getByRole('menuitem', { name: /Ordinaire2 \(racine\)/ }).click();
    await settle(H);
    const moved = await H.st((O2) => window.__store.getState().wsItems.filter((i) => i.workspaceId === O2).map((i) => i.id), O2);
    await H.quit();
    ok(moved.includes('wsLateO') && moved.length === ids.length, `${tag} : tout O déplacé vers O2 par la personne (geste fait)`, moved);
    ok(!SEC.some((x) => inDb(H, x)) && sealedX(H, mode, X), `${tag} : déplacer entre espaces ordinaires ne partage rien : rien dans db.json, fichiers scellés`, SEC.filter((x) => inDb(H, x)));
  }

  // ── 22. Même chose pour une seule entrée, par « Déplacer vers… » (menu contextuel) ──
  if (want(22)) {
    const tag = '22. moveO';
    const H = profile('moveO');
    await H.launch();
    const { P, X, SEC } = await setupP(H, 'draft');
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await H.st(() => window.__store.getState().createWorkspace('Ordinaire2').id);
    await H.flush();
    await H.quit();
    forgeItem(H, O, 'draft', X, 'wsEvilO');
    await H.launch();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    await H.st((O) => window.__store.getState().navigate({ name: 'workspace', workspaceId: O, groupId: null }), O);
    await wait(800);
    ok((await H.page.locator('[data-sel-id="wsEvilO"]').count()) > 0, `${tag} : revue 9 : le rangement forgé reste dans O (montré, P ouvert), sans être un partage`);
    await plantNow(H, O, 'draft', X, 'wsLateO');
    await H.page.waitForSelector('[data-sel-id="wsLateO"]', { timeout: 15000 });
    await H.page.click('[data-sel-id="wsLateO"]', { button: 'right' });
    await H.page.getByRole('menuitem', { name: 'Déplacer vers…' }).click();
    await H.page.waitForSelector('.ws-move-list');
    await H.page.locator('.ws-move-row.ws-move-space', { hasText: 'Ordinaire2' }).click();
    await settle(H);
    await H.quit();
    ok(!SEC.some((x) => inDb(H, x)) && sealedX(H, 'draft', X), `${tag} : Alpha scellé, titre absent de db.json`);
  }

  // ── 23. Partage puis « Annuler » ou retrait, avec un autre rangement ordinaire du même écrit (forgé) ; témoins ──
  for (const mode of ['shareundo', 'shareunshare', 'ctlundo', 'ctlunshare']) {
    if (!want(23)) break;
    const tag = `23. ${mode}`;
    const H = profile(mode);
    await H.launch();
    const { P, X, SEC } = await setupP(H, 'draft');
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const O2 = await H.st(() => window.__store.getState().createWorkspace('Ordinaire2').id);
    await H.flush();
    await H.quit();
    const forged = !mode.startsWith('ctl');
    if (forged) forgeItem(H, O2, 'draft', X, 'wsEvilO2');
    await H.launch();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    if (forged) {
      ok(await H.st(() => window.__store.getState().wsItems.some((i) => i.id === 'wsEvilO2')), `${tag} : revue 9 : rangement forgé (disque) gardé, sans être un partage`);
      await plantNow(H, O2, 'draft', X, 'wsLateO2');
    }
    await H.addTo(O, X);
    await settle(H);
    ok(inDb(H, A_TITLE), `${tag} : partagé par la personne : commun (titre dans db.json)`);
    if (mode.endsWith('undo')) await H.st(() => window.__store.getState().undo());
    else await H.leave(O, X);
    await settle(H);
    await H.quit();
    ok(!SEC.some((x) => inDb(H, x)) && sealedX(H, 'draft', X), `${tag} : ${mode.endsWith('undo') ? '« Annuler »' : 'retiré de O'} : Alpha revient dans P, scellé, titre absent de db.json${forged ? ' (malgré l’autre rangement ordinaire)' : ''}`);
  }

  // ── 24. « Partager > Envoyer une copie… » d'un espace ordinaire : rien de ce que P garde ──
  if (want(24)) {
    const tag = '24. exportO';
    const H = profile('exportO');
    await H.launch();
    const { P, X: A } = await setupP(H, 'draft');
    const B = await importBook(H, P, 'discours.epub');
    await H.st((B) => {
      const s = window.__store.getState();
      s.patch('books', B, { title: 'BOOKSECRET titre' });
      s.addHighlight({ bookId: B, text: 'EXTRAITSECRET 77', note: 'NOTESECRETE 77', color: 'yellow', cfi: '', chapterHref: '' });
    }, B);
    await H.flush();
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await commonDoc(H, O);
    await H.quit();
    await H.launch();
    await H.unlockUi(P);
    await H.idle();
    // Personne honnête : fiche commune sur le livre de P, rangée dans O.
    await H.st(({ O, B }) => {
      const s = window.__store.getState();
      const now = Date.now();
      s.insert('studies', { id: 'sthonest', bookId: B, title: 'Ma fiche commune', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now });
      window.__store.getState().addToWorkspace(O, null, 'study', 'sthonest');
    }, { O, B });
    await settle(H);
    await plantNow(H, O, 'draft', A, 'wsLateO');
    const out = path.join(H.home, 'Partage O.marginalia');
    await H.app.evaluate(({ dialog }, f) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: f });
    }, out);
    await H.st((O) => window.__store.getState().navigate({ name: 'workspace', workspaceId: O, groupId: null }), O);
    await wait(500);
    await H.page.click(`[data-ws-id="${O}"]`, { button: 'right' });
    const names = await H.page.$$eval('[role=menuitem]', (r) => r.map((x) => x.innerText.replace(/\s+/g, ' ').trim()));
    if (names.some((n) => /Partager l’espace/.test(n))) await H.page.getByRole('menuitem', { name: /Partager l’espace/ }).click();
    else {
      await H.page.getByRole('menuitem', { name: /^Partager$/ }).click();
      await wait(300);
      await H.page.getByRole('menuitem', { name: /Envoyer une copie/ }).click();
    }
    await H.page.waitForSelector('[data-testid="share-summary"]', { timeout: 20000 });
    const summary = await H.page.textContent('[data-testid="share-summary"]');
    ok(/gardés? chiffrés? dans un espace chiffré/.test(summary), `${tag} : le résumé dit que ce que P garde ne partira pas`, summary);
    const inc = await H.page.$('[data-testid="share-include-books"]');
    if (inc) await H.page.check('[data-testid="share-include-books"]');
    await H.page.click('[data-testid="share-save"]');
    await H.page.waitForSelector('[data-testid="share-saved"]', { timeout: 60000 });
    await H.quit();
    const { execFileSync } = await import('node:child_process');
    const dir = path.join(H.home, 'unz');
    fs.mkdirSync(dir);
    execFileSync('unzip', ['-q', '-o', out, '-d', dir]);
    const hits = execFileSync('bash', ['-c', `grep -rlaE 'BOOKSECRET|EXTRAITSECRET|NOTESECRETE|CONFIDENTIEL-7781' '${dir}' || true`]).toString().trim();
    const data = fs.readFileSync(path.join(dir, 'data.json'), 'utf8');
    ok(!hits && !fs.existsSync(path.join(dir, 'files', B)) && !fs.existsSync(path.join(dir, 'files', A)), `${tag} : ni le livre de P (titre, EPUB, extrait, note), ni Alpha dans le paquet`, hits);
    ok(/Commun/.test(data), `${tag} : le contenu commun de O part (témoin)`);
  }

  // ── 25. Concept de P au nom avec espace insécable, carte-concept sur une carte commune ──
  for (const name of ['Kant : la morale KSECRET', 'Kant la morale KSECRET']) {
    if (!want(25)) break;
    const tag = `25. concept ${name.includes(' ') ? 'nbsp' : 'témoin'}`;
    const H = profile('concept');
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const B = await importBook(H, P, 'discours.epub');
    const K = await H.st(({ B, name }) => {
      const s = window.__store.getState();
      const k = s.addConcept(name);
      window.__store.getState().updateConcept(k.id, { definition: 'DEFSECRET devoir' });
      s.addHighlight({ bookId: B, text: 'extrait', note: '', color: 'yellow', cfi: '', chapterHref: '' });
      const st = window.__store.getState();
      st.updateHighlight(st.highlights.find((h) => h.bookId === B).id, { conceptIds: [k.id] });
      return k.id;
    }, { B, name });
    await H.flush();
    await H.encrypt(P);
    await H.quit();
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    // Carte-concept faite comme conceptNode (texte nettoyé : blancs réduits).
    await H.st(({ O, K }) => {
      const st = window.__store.getState();
      const k = st.concepts.find((c) => c.id === K);
      const now = Date.now();
      const clean = (s) => (s ?? '').replace(/\s+/g, ' ').trim();
      const node = { id: 'n1', highlightId: null, text: `${clean(k.name)} — ${clean(k.definition)}`, x: 0, y: 0, conceptId: k.id, color: '--cat-concept' };
      window.__store.setState((s) => ({ maps: { ...s.maps, mapC: { id: 'mapC', kind: 'board', title: 'Tableau', bookId: '', bookIds: [], nodes: [node], edges: [], createdAt: now, updatedAt: now } } }));
      window.__store.getState().addToWorkspace(O, null, 'map', 'mapC');
    }, { O, K });
    await settle(H);
    const told = await H.said(/recopie du texte de « Privé »/);
    await H.quit();
    ok(!inDb(H, 'KSECRET') && !inDb(H, 'DEFSECRET') && !H.db().maps.mapC, `${tag} : nom et définition du concept absents de db.json (carte absorbée)`);
    ok(!!told, `${tag} : la personne est prévenue`, told);
  }

  // ── 26. Carte de comparaison faite par le dialogue « Comparer deux livres » avec un livre de P ──
  if (want(26)) {
    const tag = '26. comparaison';
    const H = profile('compare');
    await H.launch();
    const P = await H.st(() => window.__store.getState().createWorkspace('Privé').id);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const B = await importBook(H, P, 'discours.epub');
    await H.st((B) => {
      const s = window.__store.getState();
      s.patch('books', B, { author: 'René DESCARTESSECRET' });
      s.addHighlight({ bookId: B, text: 'thèse secrète', note: '', color: 'yellow', cfi: '', chapterHref: '', category: 'these' });
    }, B);
    await H.flush();
    await H.encrypt(P);
    const C = await importBook(H, O, 'discours.pdf');
    await H.st((C) => {
      const s = window.__store.getState();
      s.patch('books', C, { title: 'Livre commun', author: 'Emmanuel Kant' });
      s.addHighlight({ bookId: C, text: 'thèse commune', note: '', color: 'yellow', cfi: '', chapterHref: '', category: 'these' });
    }, C);
    await settle(H);
    await H.quit();
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    await H.st((O) => window.__store.getState().navigate({ name: 'workspace', workspaceId: O, groupId: null }), O);
    await H.page.click('[data-testid="ws-compare"]');
    await H.page.waitForSelector('[data-testid="compare-dialog"]');
    await H.page.click(`.cmp-item[data-book="${B}"]`);
    await H.page.click(`.cmp-item[data-book="${C}"]`);
    await H.page.click('[data-testid="compare-create"]');
    await settle(H);
    const key = await H.st(() => Object.entries(window.__store.getState().maps).find(([, m]) => /DESCARTESSECRET/.test(m.title ?? ''))?.[0] ?? null);
    const told = await H.said(/recopie du texte de « Privé »/);
    await H.quit();
    ok(!!key, `${tag} : carte créée par le dialogue (titre au nom court des deux livres)`);
    ok(!inDb(H, 'DESCARTESSECRET') && !inDb(H, 'thèse secrète'), `${tag} : nom de l’auteur du livre de P absent de db.json (titre, zone)`);
    ok(!!told, `${tag} : la personne est prévenue`, told);
  }

  // ── 27. Ranger dans un espace chiffré verrouillé : refusé, jamais perdu ni pris pour une falsification ──
  if (want(27)) {
    const tag = '27. verrouillé';
    const H = profile('locked');
    await H.launch();
    const { P } = await setupP(H, 'draft');
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    const C = await commonDoc(H, O);
    await H.st(async () => {
      const st = () => window.__store.getState();
      await st().importFiles([{ name: 'Ancien.md', data: new TextEncoder().encode('# Ancien\n\nRangé par une version précédente.\n').buffer }]);
    });
    await settle(H);
    const D = await H.st(() => window.__store.getState().drafts.find((d) => d.title.startsWith('Ancien')).id);
    await H.leave(O, D); // importé pendant que O était affiché : rangé nulle part (élément commun)
    await settle(H);
    await H.quit();
    await H.launch();
    await H.capture();
    ok(await H.st((P) => !window.__store.getState().unlockedSpaces.includes(P), P), `${tag} : P verrouillé`);
    // « Ajouter à un espace » (chemin des sélecteurs) : refusé, dit.
    const r = await H.st(({ P, C }) => window.__store.getState().addToWorkspace(P, null, 'draft', C), { P, C });
    const refused = await H.said(/Rien n’a été rangé dans « Privé »/);
    ok(r === null && !!refused && /Déverrouillez/.test(refused), `${tag} : ajout refusé, et c’est dit`, refused);
    // « Déplacer vers… » : l'espace verrouillé est grisé, avec la raison.
    const itemO = await H.st(({ O, C }) => window.__store.getState().wsItems.find((i) => i.workspaceId === O && i.refId === C).id, { O, C });
    await H.st((O) => window.__store.getState().navigate({ name: 'workspace', workspaceId: O, groupId: null }), O);
    await H.page.waitForSelector(`[data-sel-id="${itemO}"]`, { timeout: 15000 });
    await H.page.click(`[data-sel-id="${itemO}"]`, { button: 'right' });
    await H.page.getByRole('menuitem', { name: 'Déplacer vers…' }).click();
    await H.page.waitForSelector('.ws-move-list');
    const row = H.page.locator('.ws-move-row.ws-move-space', { hasText: 'Privé' });
    ok((await row.isDisabled()) && /Déverrouillez l’espace pour y ranger/.test((await row.getAttribute('title')) ?? ''), `${tag} : « Déplacer vers… » : l’espace verrouillé est grisé, avec la raison`);
    await H.page.keyboard.press('Escape');
    // Barre de sélection : sous-menu de l'espace verrouillé grisé.
    await H.page.locator(`main [data-sel-id="${itemO}"]`).first().click({ modifiers: ['Control'] });
    await H.page.waitForSelector('.ws-selbar', { timeout: 10000 });
    await H.page.locator('.ws-selbar-btn', { hasText: 'Déplacer vers' }).click();
    await H.page.getByRole('menuitem', { name: /Vers un autre espace/ }).click();
    await wait(300);
    const sub = H.page.getByRole('menuitem', { name: /Privé/ }).first();
    ok((await sub.isDisabled()) || (await sub.getAttribute('aria-disabled')) === 'true', `${tag} : barre de sélection : l’espace verrouillé est grisé`);
    await H.page.keyboard.press('Escape');
    await settle(H);
    await H.quit();
    ok(H.db().wsItems.some((i) => i.workspaceId === O && i.refId === C) && !H.db().wsItems.some((i) => i.workspaceId === P), `${tag} : rien n’a quitté O, rien n’est attribué à P dans db.json`);
    // Rangement écrit dans db.json par une version précédente (bd0055e) pendant que P était verrouillé : repris.
    forgeItem(H, P, 'draft', D, 'wsOld');
    await H.launch();
    await H.capture();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    const late = await H.said(/avait été rangé dans « Privé » pendant qu’il était verrouillé/);
    const accused = await H.st(() => (window.__said || []).some((m) => /quelqu’un d’autre/.test(m)));
    const kept = await H.st(({ P, D }) => window.__store.getState().wsItems.some((i) => i.workspaceId === P && i.refId === D), { P, D });
    await settle(H);
    await H.quit();
    ok(!!late && /Ancien/.test(late) && !accused, `${tag} : rangement d’une version précédente : repris, et c’est dit (sans accuser personne)`, late);
    ok(kept && (await holds(H, P, D)) && !H.db().drafts.some((d) => d.id === D), `${tag} : l’écrit est maintenant dans P (capsule)`);
  }

  // ── 28. Rangement ordinaire forgé (disque) de ce que P contient : mis dans un groupe, ou déplacé seul vers O2 ──
  // Le journal du geste porte le titre de l'élément (changements : identifiant du rangement seulement).
  const inDbOrBak = (H, x) => inDb(H, x) || (fs.existsSync(H.DB + '.bak') && fs.readFileSync(H.DB + '.bak', 'utf8').includes(x));
  for (const mode of ['group', 'move']) {
    if (!want(28)) break;
    const tag = `28. ${mode === 'group' ? 'groupe' : 'déplacé seul'}`;
    const H = profile('evil' + mode);
    await H.launch();
    const { P, X, SEC } = await setupP(H, 'draft');
    await H.encrypt(P);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await H.st(() => window.__store.getState().createWorkspace('Ordinaire2').id);
    await commonDoc(H, O);
    await H.quit();
    forgeItem(H, O, 'draft', X, 'wsEvilO');
    await H.launch();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    await H.st((O) => window.__store.getState().navigate({ name: 'workspace', workspaceId: O, groupId: null }), O);
    await H.page.waitForSelector('[data-sel-id="wsEvilO"]', { timeout: 15000 });
    if (mode === 'group')
      await H.st((O) => {
        const s = window.__store.getState();
        const g = s.createGroup(O, null, 'Mon groupe');
        window.__store.getState().moveWsItem('wsEvilO', g.id);
      }, O);
    else {
      await H.page.click('[data-sel-id="wsEvilO"]', { button: 'right' });
      await H.page.getByRole('menuitem', { name: 'Déplacer vers…' }).click();
      await H.page.waitForSelector('.ws-move-list');
      await H.page.locator('.ws-move-row.ws-move-space', { hasText: 'Ordinaire2' }).click();
    }
    await settle(H);
    const gestured = await H.st(() => window.__store.getState().wsItems.find((i) => i.id === 'wsEvilO'));
    ok(!!gestured && (mode === 'group' ? !!gestured.groupId : gestured.workspaceId !== O), `${tag} : le geste est fait`, gestured);
    ok(!SEC.some((x) => inDbOrBak(H, x)), `${tag} : P ouvert : ni titre dans db.json (journal compris) ni dans db.json.bak`, SEC.filter((x) => inDbOrBak(H, x)));
    await H.quit();
    ok(!SEC.some((x) => inDbOrBak(H, x)) && sealedX(H, 'draft', X), `${tag} : app fermée : rien en clair, fichier scellé`);
    await H.launch();
    ok(await H.unlockUi(P), `${tag} : relance, P déverrouillé`);
    await H.idle();
    const hist = await H.st(() => window.__store.getState().activity.some((e) => e.refId === 'wsEvilO'));
    ok(hist, `${tag} : l’entrée du journal est gardée avec P (visible P ouvert)`);
    await H.quit();
  }

  // ── 29. Rangement ordinaire forgé d'un écrit que P contient ; la personne le déplace de P vers Q (chiffré) ──
  if (want(29)) {
    const tag = '29. P vers Q';
    const H = profile('evilmv');
    await H.launch();
    const { P, X, SEC } = await setupP(H, 'draft');
    const Q = await H.st(async () => {
      const st = () => window.__store.getState();
      const q = st().createWorkspace('Autre').id;
      st().navigate({ name: 'workspace', workspaceId: q, groupId: null });
      await new Promise((r) => setTimeout(r, 300));
      await st().importFiles([{ name: 'Remplissage.md', data: new TextEncoder().encode('# Remplissage\n\nTexte.\n').buffer }]);
      const d = st().drafts.find((x) => x.title.startsWith('Remplissage'));
      if (!st().wsItems.some((i) => i.workspaceId === q && i.refId === d.id)) st().addToWorkspace(q, null, 'draft', d.id);
      return q;
    });
    await settle(H);
    await H.encrypt(P);
    await H.encrypt(Q, false);
    const O = await H.st(() => window.__store.getState().createWorkspace('Ordinaire').id);
    await settle(H);
    await H.quit();
    forgeItem(H, O, 'draft', X, 'wsEvilO');
    await H.launch();
    ok(await H.unlockUi(P), `${tag} : P déverrouillé`);
    await H.idle();
    ok(await H.unlockUi(Q), `${tag} : Q déverrouillé`);
    await H.idle();
    const pItem = await H.st(({ P, X }) => window.__store.getState().wsItems.find((i) => i.workspaceId === P && i.refId === X).id, { P, X });
    await H.st((P) => window.__store.getState().navigate({ name: 'workspace', workspaceId: P, groupId: null }), P);
    await H.page.waitForSelector(`[data-sel-id="${pItem}"]`, { timeout: 15000 });
    await H.page.click(`[data-sel-id="${pItem}"]`, { button: 'right' });
    await H.page.getByRole('menuitem', { name: 'Déplacer vers…' }).click();
    await H.page.waitForSelector('.ws-move-list');
    await H.page.locator('.ws-move-row.ws-move-space', { hasText: 'Autre' }).click();
    await settle(H);
    const where = await H.st((X) => window.__store.getState().wsItems.filter((i) => i.refId === X).map((i) => i.workspaceId), X);
    ok(where.includes(Q) && !where.includes(P), `${tag} : rangé dans Q, plus dans P`, where);
    ok(!SEC.some((x) => inDbOrBak(H, x)) && sealedX(H, 'draft', X), `${tag} : déplacé : ni titre dans db.json ni db.json.bak, fichier scellé`, SEC.filter((x) => inDbOrBak(H, x)));
    await H.quit();
    ok(!SEC.some((x) => inDbOrBak(H, x)) && sealedX(H, 'draft', X), `${tag} : app fermée : rien en clair`);
    await H.launch();
    ok(await H.unlockUi(Q), `${tag} : relance, Q seul`);
    await H.idle();
    ok(await H.st((X) => window.__store.getState().drafts.some((d) => d.id === X), X), `${tag} : relance, Q seul : l’écrit est dans Q`);
    await H.quit();
    ok(!SEC.some((x) => inDbOrBak(H, x)) && (await holds(H, Q, X)), `${tag} : la capsule de Q le contient ; rien en clair`);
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
