// Espaces chiffrés : cadenas « Élément chiffré » (src/features/spaces/LockedRef.tsx, règle dans
// src/lib/lockedRefs.ts). Des éléments d'un espace ordinaire citent des éléments que la capsule de P
// contient : une fiche (son livre), une carte libre (un extrait, un écrit, un livre), un argument (son
// livre, l'extrait d'une prémisse), un plan (son écrit, un concept, un extrait), un extrait commun (un
// concept), et un rangement de l'espace ordinaire (un écrit de P ; ajouté à la main dans db.json, comme
// le ferait une copie de la base). Pour chaque surface (Electron, de bout en bout) :
//   - P verrouillé : le cadenas est là ; ni titre, ni extrait, ni nom de concept dans la page ni dans
//     db.json ; un clic ouvre l'écran de déverrouillage de P ;
//   - P déverrouillé : l'élément réel est affiché, plus de cadenas ;
//   - P reverrouillé : le cadenas revient ;
//   - un écrit commun supprimé (dans la corbeille, ou effacé définitivement) cité par une carte, et un
//     rangement forgé vers un écrit qui n'existe pas : aucun cadenas ;
//   - l'affichage verrouillé ne change rien dans db.json (capsule de P, liste des fichiers, éléments qui
//     citent).
// Prérequis : npx vite build ; Xvfb. Lancer : xvfb-run -a node scripts/test-electron-spaces-placeholder.mjs
// MARGINALIA_TEST_SHOTS=<dossier> : captures (échelle 2) de quelques surfaces, verrouillées et ouvertes.
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PW = 'mot de passe des espaces 7731';
const SHOTS = process.env.MARGINALIA_TEST_SHOTS || '';
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRETS = ['BOOKSECRET-PH', 'EXTRAITSECRET-PH', 'KSECRET-PH', 'DRAFTSECRET-PH'];

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-ph-'));
const UD = path.join(home, 'd');
const DB = path.join(UD, 'db.json');
const H = { app: null, page: null };
const launch = async () => {
  H.app = await electron.launch({
    executablePath: path.join(ROOT, 'node_modules/electron/dist/electron'),
    args: ['--no-sandbox', ROOT],
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, MARGINALIA_E2E: '1', MARGINALIA_E2E_USER_DATA: UD, MARGINALIA_E2E_FAKE_SAFESTORAGE: '1', VITE_DEV_SERVER_URL: '' },
    timeout: 120000,
  });
  H.page = await H.app.firstWindow();
  await H.page.setViewportSize({ width: 1280, height: 860 }).catch(() => {});
  await H.page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 120000 });
  await H.page.evaluate(() => window.__store.getState().updateSettings({ tourDone: true, mascot: 'off' }));
};
const quit = async () => {
  if (H.app) await H.app.close().catch(() => {});
  H.app = null;
};
const st = (fn, arg) => H.page.evaluate(fn, arg);
const flush = async () => {
  await st(() => window.__store.getState().updateSettings({}));
  await wait(1200);
};
const idle = async () => {
  for (let i = 0; i < 400; i++) {
    if (!(await st(async () => (await window.marginalia.spaces.status()).busy))) return true;
    await wait(100);
  }
  return false;
};
const settle = async () => {
  await flush();
  await flush();
  await idle();
  await wait(800);
  await idle();
};
const db = () => JSON.parse(fs.readFileSync(DB, 'utf8'));
const dbLeaks = () => {
  const t = fs.readFileSync(DB, 'utf8');
  return SECRETS.filter((x) => t.includes(x));
};
const domLeaks = () => st((S) => S.filter((x) => document.documentElement.outerHTML.includes(x)), SECRETS);
const go = async (route, sel) => {
  await st((r) => window.__store.getState().navigate(r), route);
  if (sel) await H.page.waitForSelector(sel, { timeout: 20000 }).catch(() => {});
  await wait(700);
};
const count = (sel) => st((s) => document.querySelectorAll(s).length, sel);
const text = (sel) => st((s) => document.querySelector(s)?.innerText ?? null, sel);
const shot = async (name) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await st(() => { const s = window.__store.getState(); for (const t of s.toasts) s.dismissToast(t.id); });
  await wait(400);
  const f = path.join(SHOTS, `${name}.png`);
  // Échelle 2 (écran Retina) : l'option de ligne de commande ne suffit pas sous Xvfb.
  const cdp = await H.page.context().newCDPSession(H.page).catch(() => null);
  if (cdp) {
    const vp = await st(() => ({ w: window.innerWidth, h: window.innerHeight }));
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: vp.w, height: vp.h, deviceScaleFactor: 2, mobile: false }).catch(() => {});
    await wait(500);
  }
  const raw = cdp ? await cdp.send('Page.captureScreenshot', { format: 'png' }).catch(() => null) : null;
  if (raw?.data) fs.writeFileSync(f, Buffer.from(raw.data, 'base64'));
  else await H.page.screenshot({ path: f });
  if (cdp) await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
  if (cdp) await cdp.detach().catch(() => {});
  console.log('     capture : ' + f);
};
const unlockUi = async (ws) => {
  await st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), ws);
  await H.page.waitForSelector('[data-testid="space-locked"]', { timeout: 15000 });
  await H.page.fill('[data-testid="space-password"]', PW);
  await H.page.click('[data-testid="space-unlock"]');
  return H.page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 }).then(() => true, () => false);
};
const lockUi = async (ws) => {
  await go({ name: 'workspace', workspaceId: ws, groupId: null }, '[data-testid="space-lock"]');
  await st(() => { window.__mgOldRenderer = 1; });
  await H.page.click('[data-testid="space-lock"]');
  await H.page.waitForFunction(() => !window.__mgOldRenderer && window.__store && window.__store.getState().ready, null, { timeout: 60000 });
  await wait(500);
};
const importBook = async (ws, file) => {
  await st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), ws);
  await wait(300);
  const bytes = fs.readFileSync(path.join(ROOT, 'fixtures', file));
  const before = await st(() => window.__store.getState().books.map((b) => b.id));
  await st(async ({ arr, name }) => window.__store.getState().importFiles([{ name, data: new Uint8Array(arr).buffer }]), { arr: [...bytes], name: file });
  let id = null;
  for (let i = 0; i < 60 && !id; i++) {
    await wait(250);
    id = await st((before) => window.__store.getState().books.find((b) => !before.includes(b.id))?.id ?? null, before);
  }
  await st(({ ws, id }) => {
    const s = window.__store.getState();
    if (!s.wsItems.some((i) => i.workspaceId === ws && i.refId === id)) s.addToWorkspace(ws, null, 'book', id);
  }, { ws, id });
  return id;
};
const importDraft = (ws, name) =>
  st(async ({ ws, name }) => {
    const s = () => window.__store.getState();
    s().navigate({ name: 'workspace', workspaceId: ws, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    const before = new Set(s().drafts.map((d) => d.id));
    await s().importFiles([{ name: `${name}.md`, data: new TextEncoder().encode(`# ${name}\n\nTexte ${name} ${'x'.repeat(40)}.\n`).buffer }]);
    const d = s().drafts.find((x) => !before.has(x.id));
    if (!s().wsItems.some((i) => i.workspaceId === ws && i.refId === d.id)) s().addToWorkspace(ws, null, 'draft', d.id);
    return d.id;
  }, { ws, name });

let ids = {};
const M = 'board-placeholder1';

/** Toutes les surfaces, P verrouillé : cadenas présents, aucun secret dans la page. */
async function checkLocked(tag, { click = false, shots = false } = {}) {
  const { P, O, B, D, E, E2, A, PL, S } = ids;
  // Espace ordinaire : rangement d'un écrit de P, fiche dont le livre est dans P ; rien pour l'écrit fantôme.
  await go({ name: 'workspace', workspaceId: O, groupId: null }, '.ws-grid');
  const grid = await count('.ws-grid [data-testid="locked-ref"][data-ref-kind="draft"]');
  const studyMark = await count(`.ws-card.kind-study [data-testid="locked-ref"][data-ref-kind="book"]`);
  const treeRow = await count('[role="treeitem"][data-testid="locked-ref"][data-ref-kind="draft"]');
  ok(grid === 1, `${tag} : liste de l’espace ordinaire, un cadenas pour l’écrit de P (aucun pour l’écrit qui n’existe pas)`, grid);
  ok(studyMark === 1, `${tag} : carte de la fiche, cadenas à la place du titre du livre`, studyMark);
  ok(treeRow === 1, `${tag} : barre latérale, un cadenas pour l’écrit de P`, treeRow);
  ok(!(await domLeaks()).length, `${tag} : liste, aucun secret dans la page`, await domLeaks());
  if (shots) await shot('liste-verrouillee');

  // Carte libre : extrait, écrit et livre de P ; écrits communs supprimés.
  await go({ name: 'board', boardId: M }, '.react-flow__node');
  await wait(800);
  ok((await count('[data-testid="map-locked-extract"] [data-testid="locked-ref"]')) === 1, `${tag} : carte, extrait de P : cadenas`);
  ok((await count(`[data-doc="draft:${D}"] [data-testid="locked-ref"]`)) === 1, `${tag} : carte, carte-document de l’écrit de P : cadenas`);
  ok((await count(`[data-doc="book:${B}"] [data-testid="locked-ref"]`)) === 1, `${tag} : carte, carte-document du livre de P : cadenas`);
  const eTxt = await text(`[data-doc="draft:${E}"]`);
  const e2Txt = await text(`[data-doc="draft:${E2}"]`);
  ok(/Document supprimé/.test(eTxt || '') && (await count(`[data-doc="draft:${E}"] [data-testid="locked-ref"]`)) === 0, `${tag} : écrit commun dans la corbeille : « Document supprimé », pas de cadenas`, eTxt);
  ok(/Document supprimé/.test(e2Txt || '') && (await count(`[data-doc="draft:${E2}"] [data-testid="locked-ref"]`)) === 0, `${tag} : écrit commun effacé définitivement : « Document supprimé », pas de cadenas`, e2Txt);
  ok(!(await domLeaks()).length, `${tag} : carte, aucun secret dans la page`, await domLeaks());
  if (shots) await shot('carte-verrouillee');
  if (click) {
    await H.page.click(`[data-doc="draft:${D}"] [data-testid="locked-ref"]`);
    const prompt = await H.page.waitForSelector('[data-testid="space-locked"]', { timeout: 10000 }).then(() => true, () => false);
    const route = await st(() => window.__store.getState().route);
    ok(prompt && route.name === 'workspace' && route.workspaceId === P, `${tag} : clic sur le cadenas : écran de déverrouillage de P`, route);
  }

  // Argument : livre source et extrait d'une prémisse.
  await go({ name: 'arguments', argumentId: A }, '[data-testid="arg-editor"]');
  ok((await count('.arg-book [data-testid="locked-ref"][data-ref-kind="book"]')) === 1 && (await count('#arg-book-sel')) === 0, `${tag} : argument, livre source : cadenas (pas de choix « Aucun livre »)`);
  ok((await count('.arg-step [data-testid="locked-ref"][data-ref-kind="highlight"]')) === 1, `${tag} : argument, extrait de la prémisse : cadenas`);
  ok((await count(`[data-arg="${A}"] [data-testid="locked-ref"]`)) === 1, `${tag} : liste des arguments : cadenas à la place du livre`);
  ok(!(await domLeaks()).length, `${tag} : argument, aucun secret dans la page`, await domLeaks());

  // Plan : écrit rattaché, concept et extrait.
  await go({ name: 'plans', planId: PL }, '.plan-doc');
  ok((await count('[data-testid="plan-linked-locked"] [data-testid="locked-ref"]')) === 1 && (await count('[data-testid="plan-send"]')) === 0, `${tag} : plan, écrit rattaché : cadenas (ni « Créer l’écrit » ni « Rattacher »)`);
  const items = await st(() => [...document.querySelectorAll('.plan-item [data-testid="locked-ref"]')].map((e) => e.getAttribute('data-ref-kind')).sort());
  ok(JSON.stringify(items) === '["concept","highlight"]' && !/Élément supprimé/.test((await text('.plan-doc')) || ''), `${tag} : plan, concept et extrait de P : cadenas, pas « supprimé »`, items);
  ok(!(await domLeaks()).length, `${tag} : plan, aucun secret dans la page`, await domLeaks());
  if (shots) await shot('plan-verrouille');
  await go({ name: 'plans', planId: null }, `[data-pid="${PL}"]`);
  ok((await count(`[data-pid="${PL}"] [data-testid="locked-ref"]`)) === 1, `${tag} : liste des plans : « Lié à » un cadenas`);

  // Extrait commun étiqueté d'un concept de P.
  await go({ name: 'extracts' }, '.ax-concepts');
  ok((await count('.ax-concepts [data-testid="locked-ref"][data-ref-kind="concept"]')) === 1, `${tag} : page des extraits, concept de P : cadenas`);
  ok(!(await domLeaks()).length, `${tag} : extraits, aucun secret dans la page`, await domLeaks());

  // Lecteur et éditeur ouverts sur un élément de P (fiche, carte-document « Ouvrir »).
  await go({ name: 'reader', bookId: B, tab: 'lecture', splitBookId: null }, '[data-testid="locked-ref-panel"]');
  ok((await count('[data-testid="locked-ref-panel"]')) === 1 && !/Document introuvable/.test(await st(() => document.body.innerText)), `${tag} : lecteur sur le livre de P : cadenas, pas « introuvable »`);
  await go({ name: 'write', draftId: D }, '[data-testid="locked-ref-panel"]');
  ok((await count('[data-testid="locked-ref-panel"]')) === 1, `${tag} : éditeur sur l’écrit de P : cadenas`);
  ok(!(await domLeaks()).length, `${tag} : lecteur et éditeur, aucun secret dans la page`, await domLeaks());
  void S;
}

/** P ouvert : les éléments réels, plus aucun cadenas. */
async function checkUnlocked(tag, { shots = false } = {}) {
  const { O, B, D, E, A, PL } = ids;
  await go({ name: 'workspace', workspaceId: O, groupId: null }, '.ws-grid');
  const body = await st(() => document.querySelector('.ws-grid')?.innerText ?? '');
  ok((await count('.ws-grid [data-testid="locked-ref"]')) === 0 && body.includes('DRAFTSECRET-PH') && body.includes('BOOKSECRET-PH'), `${tag} : liste de l’espace ordinaire : l’écrit et le livre de la fiche affichés, aucun cadenas`);
  if (shots) await shot('liste-ouverte');
  await go({ name: 'board', boardId: M }, '.react-flow__node');
  await wait(800);
  ok((await count('.react-flow [data-testid="locked-ref"]')) === 0, `${tag} : carte : aucun cadenas`);
  ok(/DRAFTSECRET-PH/.test((await text(`[data-doc="draft:${D}"]`)) || '') && /BOOKSECRET-PH/.test((await text(`[data-doc="book:${B}"]`)) || ''), `${tag} : carte : écrit et livre de P affichés`);
  ok(/EXTRAITSECRET-PH/.test((await text('.react-flow')) || ''), `${tag} : carte : extrait de P affiché`);
  ok(/Document supprimé/.test((await text(`[data-doc="draft:${E}"]`)) || ''), `${tag} : carte : l’écrit supprimé reste « Document supprimé »`);
  if (shots) await shot('carte-ouverte');
  await go({ name: 'arguments', argumentId: A }, '[data-testid="arg-editor"]');
  ok((await count('[data-testid="arg-editor"] [data-testid="locked-ref"]')) === 0 && (await st(() => document.querySelector('#arg-book-sel')?.value)) === B && (await count('.arg-src')) === 1, `${tag} : argument : livre source choisi, extrait de la prémisse affiché`);
  await go({ name: 'plans', planId: PL }, '.plan-doc');
  ok((await count('.plan-doc [data-testid="locked-ref"]')) === 0 && /DRAFTSECRET-PH/.test((await text('[data-testid="plan-linked"]')) || ''), `${tag} : plan : « Lié à l’écrit » avec son titre, aucun cadenas`);
  const planTxt = (await text('.plan-doc')) || '';
  ok(planTxt.includes('KSECRET-PH') && planTxt.includes('EXTRAITSECRET-PH'), `${tag} : plan : concept et extrait affichés`);
  if (shots) await shot('plan-ouvert');
  await go({ name: 'extracts' }, '.ax-concepts');
  ok((await count('.ax-concepts [data-testid="locked-ref"]')) === 0 && /KSECRET-PH/.test((await text('.ax-concepts')) || ''), `${tag} : page des extraits : nom du concept affiché`);
  await go({ name: 'reader', bookId: B, tab: 'lecture', splitBookId: null });
  ok((await count('[data-testid="locked-ref-panel"]')) === 0, `${tag} : lecteur : le livre s’ouvre, pas de cadenas`);
}

try {
  // ── Préparation : P (livre, extrait, concept, écrit), espace ordinaire O ──
  await launch();
  const P = await st(() => window.__store.getState().createWorkspace('Privé').id);
  const B = await importBook(P, 'discours.epub');
  const D = await importDraft(P, 'Alpha');
  const pre = await st(({ B, D }) => {
    const s = window.__store.getState();
    s.patch('books', B, { title: 'BOOKSECRET-PH titre' });
    s.patch('drafts', D, { title: 'DRAFTSECRET-PH titre' });
    const K = s.addConcept('KSECRET-PH nom');
    s.addHighlight({ bookId: B, text: 'EXTRAITSECRET-PH passage', note: '', color: 'yellow', cfi: '', chapterHref: '' });
    const hB = window.__store.getState().highlights.find((h) => h.bookId === B).id;
    window.__store.getState().updateHighlight(hB, { conceptIds: [K.id] });
    return { K: K.id, hB };
  }, { B, D });
  const O = await st(() => window.__store.getState().createWorkspace('Cours').id);
  const C = await importBook(O, 'discours.pdf');
  const E = await importDraft(O, 'Efface');
  const E2 = await importDraft(O, 'Purge');
  const hC = await st((C) => {
    window.__store.getState().addHighlight({ bookId: C, text: 'extrait commun du cours', note: '', color: 'yellow', cfi: '', chapterHref: '' });
    return window.__store.getState().highlights.find((h) => h.bookId === C).id;
  }, C);
  await flush();
  // Chiffrer P.
  await H.page.click(`[data-ws-id="${P}"]`, { button: 'right' });
  await H.page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
  await H.page.waitForSelector('[data-testid="space-encrypt-dialog"]');
  await H.page.fill('[data-testid="space-new-password"]', PW);
  await H.page.fill('[data-testid="space-new-password2"]', PW);
  await H.page.click('[data-testid="space-encrypt-go"]');
  await H.page.waitForSelector('[data-testid="space-recovery"]');
  await H.page.check('[data-testid="space-kept"]');
  await H.page.click('[data-testid="space-encrypt-go"]');
  await H.page.waitForSelector('[data-testid="space-encrypt-dialog"]', { state: 'detached', timeout: 30000 });
  await settle();
  await quit();
  ok(!dbLeaks().length, 'préparation : P chiffré, rien de P dans db.json', dbLeaks());
  ok(db().spaceOwners?.[B] === P && db().spaceOwners?.[D] === P, 'préparation : la base attribue le livre et l’écrit à P (spaceOwners)', db().spaceOwners);

  // ── P ouvert : la personne fait citer des éléments de P par des éléments de O ──
  await launch();
  ok(await unlockUi(P), 'préparation : P déverrouillé');
  await idle();
  const made = await st(({ O, B, D, E, E2, K, hB, hC, M }) => {
    const s = () => window.__store.getState();
    const now = Date.now();
    const id = () => Math.random().toString(36).slice(2, 10);
    s().updateHighlight(hC, { conceptIds: [K] });
    const S = { id: 'stph' + id(), bookId: B, title: 'Fiche ordinaire', probleme: '', these: '', enjeu: '', movements: [], createdAt: now, updatedAt: now };
    s().insert('studies', S);
    s().addToWorkspace(O, null, 'study', S.id);
    const A = { id: 'argph' + id(), title: 'Argument ordinaire', bookId: B, premises: [{ id: id(), text: 'prémisse ordinaire', highlightId: hB, implicit: false }], conclusion: { id: id(), text: 'conclusion ordinaire', highlightId: null, implicit: false }, comment: '', createdAt: now, updatedAt: now };
    s().insert('arguments', A);
    s().addToWorkspace(O, null, 'argument', A.id);
    const node = (n, extra) => ({ id: 'n' + n, highlightId: null, text: '', x: 60 + (n % 3) * 330, y: 60 + Math.floor(n / 3) * 260, ...extra });
    s().setMap(M, {
      id: M, kind: 'board', bookId: '', title: 'Carte du cours', bookIds: [], zones: [], viewport: null, createdAt: now, updatedAt: now, edges: [],
      nodes: [node(0, { highlightId: hB }), node(1, { doc: { kind: 'draft', id: D } }), node(2, { doc: { kind: 'book', id: B } }), node(3, { doc: { kind: 'draft', id: E } }), node(4, { doc: { kind: 'draft', id: E2 } }), node(5, { text: 'Une idée du cours' })],
    });
    s().addToWorkspace(O, null, 'map', M);
    const PL = { id: 'planph' + id(), title: 'Plan du cours', sujet: 'Plan du cours', definitions: '', problematique: '', conclusion: '', draftId: D, createdAt: now, updatedAt: now,
      parts: [{ id: id(), title: 'Première partie', note: '', items: [{ id: id(), ref: { kind: 'concept', id: K } }, { id: id(), ref: { kind: 'highlight', id: hB } }], children: [] }] };
    s().insert('plans', PL);
    s().addToWorkspace(O, null, 'plan', PL.id);
    s().trashDelete('draft', E, { silent: true });
    const t2 = s().trashDelete('draft', E2, { silent: true });
    return { S: S.id, A: A.id, PL: PL.id, t2: t2 && t2.id };
  }, { O, B, D, E, E2, K: pre.K, hB: pre.hB, hC, M });
  await st((t2) => window.__store.getState().purgeTrash([t2]), made.t2);
  await settle();
  await quit();
  ids = { P, O, B, D, E, E2, C, hC, ...pre, ...made };
  ok(!dbLeaks().length, 'préparation : les éléments de O citent ceux de P, rien de P dans db.json', dbLeaks());
  // Rangement de O vers l'écrit de P, et vers un écrit qui n'existe pas (base copiée ou modifiée).
  {
    const d = db();
    d.wsItems.push({ id: 'wsph-held', workspaceId: O, groupId: null, kind: 'draft', refId: D, order: 50, addedAt: Date.now() });
    d.wsItems.push({ id: 'wsph-ghost', workspaceId: O, groupId: null, kind: 'draft', refId: 'ghostdraftph1', order: 51, addedAt: Date.now() });
    fs.writeFileSync(DB, JSON.stringify(d));
  }
  const d0 = db();
  ok(d0.studies.some((x) => x.id === made.S && x.bookId === B) && !d0.books.some((b) => b.id === B) && !d0.drafts.some((x) => x.id === D) && !d0.concepts.some((c) => c.id === pre.K) && !d0.highlights.some((h) => h.id === pre.hB), 'préparation : la fiche commune cite le livre de P, absent de db.json (comme l’écrit, le concept, l’extrait)');
  const heldSnap = (d) => JSON.stringify({ capsule: d.sealedSpaces?.[P], owners: d.spaceOwners, study: d.studies.find((x) => x.id === made.S), arg: d.arguments.find((x) => x.id === made.A), plan: d.plans.find((x) => x.id === made.PL), map: d.maps[M] && { nodes: d.maps[M].nodes, edges: d.maps[M].edges } /* la vue d'une carte note son cadrage en l'ouvrant : sans rapport avec le cadenas */, hC: d.highlights.find((h) => h.id === hC), ws: d.wsItems.filter((i) => i.workspaceId === O) });
  const snap0 = heldSnap(d0);
  const diff = (a, b) => { const x = JSON.parse(a); const y = JSON.parse(b); return Object.keys(x).filter((k) => JSON.stringify(x[k]) !== JSON.stringify(y[k])).map((k) => ({ k, avant: x[k], après: y[k] })); };

  // ── 1. P verrouillé ──
  await launch();
  await checkLocked('1. verrouillé', { click: true, shots: true });
  await wait(1500);
  await quit();
  ok(heldSnap(db()) === snap0, '1. verrouillé : db.json inchangé pour la capsule de P, la liste des fichiers et les éléments qui citent (affichage seulement)', diff(snap0, heldSnap(db())));
  ok(!dbLeaks().length, '1. verrouillé : rien de P dans db.json', dbLeaks());

  // ── 2. P déverrouillé, puis 3. reverrouillé ──
  await launch();
  ok(await unlockUi(P), '2. P déverrouillé');
  await idle();
  await checkUnlocked('2. déverrouillé', { shots: true });
  await lockUi(P);
  ok((await st(() => window.__store.getState().unlockedSpaces.length)) === 0, '3. P reverrouillé (rendu neuf)');
  await checkLocked('3. reverrouillé');
  await wait(1000);
  await quit();
  ok(!dbLeaks().length, '3. après ouverture et reverrouillage : rien de P dans db.json', dbLeaks());
  const d3 = db();
  ok(d3.spaceOwners?.[B] === P && d3.spaceOwners?.[D] === P && typeof d3.sealedSpaces?.[P] === 'string', '3. le livre et l’écrit restent à P');
  const refsOnly = (j) => { const o = JSON.parse(j); delete o.capsule; return JSON.stringify(o); };
  ok(refsOnly(heldSnap(d3)) === refsOnly(snap0), '3. après ouverture et reverrouillage : liste des fichiers et éléments qui citent inchangés (la capsule, elle, suit ce que P contient)', diff(refsOnly(snap0), refsOnly(heldSnap(d3))));
} catch (e) {
  console.log('ÉCHEC exception — ' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
} finally {
  await quit();
  if (process.env.MARGINALIA_TEST_KEEP) console.log('profil gardé :', home);
  else fs.rmSync(home, { recursive: true, force: true });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
process.exit(process.exitCode || 0);
