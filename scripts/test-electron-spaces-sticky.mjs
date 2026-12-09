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
      ok(!!told && /reste chiffré même retiré/.test(told), `${tag} : dit à l’ouverture de P (capsule de Q illisible, ce que P contient y reste)`, told);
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
