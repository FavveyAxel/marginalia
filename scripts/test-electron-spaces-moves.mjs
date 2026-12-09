// Espaces chiffrés : déplacements d'écrits entre espaces et vers le commun (Electron, de bout en bout).
// Une seule règle : chaque écrit a une place voulue (espace, ou commun), décidée par les capsules ; ses
// fichiers sont lus là où ils sont (d'après leur en-tête), et déplacés un par un (écrit à côté, fsync,
// relu, vérifié, renommé) ; les écrits dont les fichiers ne sont pas encore à leur place sont notés dans la
// base (spacePending) et repris à chaque enregistrement et à chaque déverrouillage.
//   1. arrêt brutal au milieu d'un transfert P → Q (un fichier passé, l'autre pas) : rien de perdu ; rien
//      d'ouvert, le message nomme l'espace à déverrouiller (« Autre », la place de l'écrit) ; Q ouvert
//      (P toujours verrouillé : la clé maîtresse ouvre les deux) : les deux fichiers se lisent et le
//      transfert reprend de lui-même (ce test échoue si l'on retire la reprise au déverrouillage) ;
//   2. sortie vers le commun d'un écrit à deux fichiers, l'un à l'ancien format et illisible pendant
//      l'enregistrement, puis fermeture : la sortie est notée DANS la capsule de l'espace (fichier et
//      empreinte du chiffré), pour le fichier lu seulement ; après la relance, le fichier qui n'a pas pu
//      être noté reste chiffré (ancien format, d'un écrit que l'espace ne cite plus : pas lu, même l'espace
//      ouvert ; la personne est prévenue), jamais rendu lisible sur
//      la foi de la base ; l'issue annoncée (remettre dans l'espace, retirer de nouveau) le rend commun ;
//   3. panne passagère pendant une sortie : la personne est prévenue avec le titre de l'écrit, et
//      l'enregistrement suivant finit la sortie, sans déverrouillage ni relance (ce test échoue si l'on
//      retire la reprise à l'enregistrement) ;
//   4. liste des propriétaires modifiée dans la base (écrit cité par la capsule de P, retiré de la liste) :
//      une écriture n'est jamais faite en clair, ni espace verrouillé (refusée) ni ouvert (scellée) ;
//   5. écrit en route vers Q, bloqué (fichier illisible), puis retrait du chiffrement de Q : refusé, le
//      message nomme l'écrit, rien n'est perdu ; panne finie : retrait fait, l'écrit est lisible ;
//   6. restauration d'une sauvegarde pendant que l'entretien lit (lentement) un fichier à déplacer, puis
//      (6 bis) pendant une conversion dont chaque lecture dure 25 s, plus que ce que la restauration
//      accorde au rendu et aux enregistrements en attente : le fichier restauré reste celui de la
//      sauvegarde, la base restaurée n'est pas réécrite. (Ici, une lecture lente échoue d'elle-même après
//      la restauration ; le cas où l'attente de la file des espaces est indispensable, un pas arrêté APRÈS
//      sa décision et avant d'écrire sa copie, est dans test-electron-spaces-tamper.mjs.)
// Prérequis : npx vite build ; Xvfb ; zip. Lancer : xvfb-run -a node scripts/test-electron-spaces-moves.mjs
import { _electron as electron } from 'playwright-core';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
  return c;
};
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-spaces-moves-'));
const UD = path.join(home, 'donnees');
const DB = path.join(UD, 'db.json');
const LIB = path.join(UD, 'library');
const FLAG = path.join(home, 'PANNE');
const PW = 'mot de passe des espaces 7731';
const V = 'versions/1700000000000-v.docx';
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
const flush = async () => { await st(() => window.__store.getState().updateSettings({})); await wait(1200); };
const db = () => JSON.parse(fs.readFileSync(DB, 'utf8'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
async function idle() {
  for (let i = 0; i < 300; i++) {
    if (!(await st(async () => (await window.marginalia.spaces.status()).busy))) return true;
    await wait(100);
  }
  return false;
}
async function unlockUi(ws) {
  await st((id) => window.__store.getState().navigate({ name: 'workspace', workspaceId: id, groupId: null }), ws);
  await page.waitForSelector('[data-testid="space-locked"]', { timeout: 15000 });
  await page.fill('[data-testid="space-password"]', PW);
  await page.click('[data-testid="space-unlock"]');
  return page.waitForSelector('[data-testid="space-bar"]', { timeout: 30000 }).then(() => true, () => false);
}
const read = (id, name = 'document.docx') => st(async ({ id, name }) => {
  try {
    const b = new Uint8Array(await window.marginalia.readFile(id, name));
    return { ok: true, b: Array.from(b) };
  } catch (e) {
    return { ok: false, error: String(e && e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') };
  }
}, { id, name });
const store = (id, text) => st(async ({ id, text }) => {
  try {
    await window.marginalia.storeFile(id, 'document.docx', new TextEncoder().encode(text).buffer);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e && e.message).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') };
  }
}, { id, text });
const bodyText = () => st(() => document.body.innerText);
const leave = (ws, id) => st(({ ws, id }) => { const s = window.__store.getState(); for (const it of s.wsItems.filter((i) => i.workspaceId === ws && i.refId === id)) s.removeFromWorkspace(it.id); }, { ws, id });
const addTo = (ws, id) => st(({ ws, id }) => window.__store.getState().addToWorkspace(ws, null, 'draft', id), { ws, id });
const rename = (id, title) => st(({ id, title }) => window.__store.getState().patch('drafts', id, { title }), { id, title });

try {
  // ── Préparation : « Alpha » et « Beta » dans « Privé » (P), un second espace « Autre » (Q), tous deux chiffrés ──
  await launch();
  const seed = await st(async () => {
    const s = () => window.__store.getState();
    const P = s().createWorkspace('Privé').id;
    s().navigate({ name: 'workspace', workspaceId: P, groupId: null });
    await new Promise((r) => setTimeout(r, 300));
    await s().importFiles(['Alpha', 'Beta'].map((t) => ({ name: `${t}.md`, data: new TextEncoder().encode(`# ${t}\n\nTexte ${t}.\n`).buffer })));
    const A = s().drafts.find((d) => d.title.startsWith('Alpha')).id;
    const B = s().drafts.find((d) => d.title.startsWith('Beta')).id;
    for (const x of [A, B]) if (!s().wsItems.some((i) => i.workspaceId === P && i.refId === x)) s().addToWorkspace(P, null, 'draft', x);
    const Q = s().createWorkspace('Autre').id;
    return { P, Q, A, B };
  });
  const { P, Q, A, B } = seed;
  await flush();
  for (const [ws, first] of [[P, true], [Q, false]]) {
    await page.click(`[data-ws-id="${ws}"]`, { button: 'right' });
    await page.getByRole('menuitem', { name: 'Chiffrer cet espace…' }).click();
    await page.waitForSelector('[data-testid="space-encrypt-dialog"]');
    if (first) {
      await page.fill('[data-testid="space-new-password"]', PW);
      await page.fill('[data-testid="space-new-password2"]', PW);
      await page.click('[data-testid="space-encrypt-go"]');
      await page.waitForSelector('[data-testid="space-recovery"]');
      await page.check('[data-testid="space-kept"]');
    } else {
      const pw = await page.$('[data-testid="space-password"]');
      if (pw) await pw.fill(PW);
    }
    await page.click('[data-testid="space-encrypt-go"]');
    await page.waitForSelector('[data-testid="space-encrypt-dialog"]', { state: 'detached', timeout: 30000 });
    await flush();
    await flush();
  }
  await quit();
  ok(!!db().sealedSpaces[P] && !!db().sealedSpaces[Q], 'préparation : deux espaces chiffrés');
  const sk = await K.unlock(db().spaceKeys, PW);
  const mP = K.markOf(sk, P);
  const mQ = K.markOf(sk, Q);
  const fA = path.join(LIB, A, 'document.docx');
  const fV = path.join(LIB, A, V);
  const fB = path.join(LIB, B, 'document.docx');
  const plainA = K.open(sk, P, fs.readFileSync(fA), `${A}/document.docx`);
  const plainB = K.open(sk, P, fs.readFileSync(fB), `${B}/document.docx`);
  const plainV = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('version ancienne d’Alpha ' + crypto.randomBytes(8).toString('hex'))]);
  fs.mkdirSync(path.dirname(fV), { recursive: true });
  fs.writeFileSync(fV, K.seal(sk, P, plainV, `${A}/${V}`));
  const where = (f) => {
    const b = fs.readFileSync(f);
    if (!K.isSealed(b)) return 'clair';
    const m = b.subarray(8, 16);
    return (m.equals(mP) ? 'P' : m.equals(mQ) ? 'Q' : '?') + (K.isLegacyFile(b) ? '1' : '');
  };
  const content = (f, rel, id = A) => {
    const b = fs.readFileSync(f);
    if (!K.isSealed(b)) return sha(b);
    const ws = b.subarray(8, 16).equals(mP) ? P : Q;
    try { return sha(K.open(sk, ws, b, K.isLegacyFile(b) ? undefined : `${id}/${rel}`)); } catch { return 'illisible'; }
  };
  const intactA = () => content(fA, 'document.docx') === sha(plainA) && content(fV, V) === sha(plainV);
  const noTmp = (id) => fs.readdirSync(path.join(LIB, id), { recursive: true }).filter((n) => String(n).endsWith('.tmp'));

  // ── 1. Arrêt brutal au milieu d'un transfert P → Q ──
  await launch({ MARGINALIA_E2E_CRASH_AT: 'move-done#1' });
  {
    const proc = app.process();
    const dead = new Promise((r) => (proc.exitCode !== null || proc.signalCode ? r() : proc.once('exit', r)));
    await Promise.race([
      (async () => {
        ok(await unlockUi(P), '1. déverrouillage de P');
        await idle();
        ok(await unlockUi(Q), '1. déverrouillage de Q');
        await idle();
        await leave(P, A);
        await addTo(Q, A);
        await flush();
        await flush();
      })().catch(() => {}),
      dead,
    ]);
    await Promise.race([dead, wait(20000)]);
    ok(proc.signalCode === 'SIGKILL', '1. arrêt brutal après le premier fichier transféré');
    app = null;
  }
  const w1 = [where(fA), where(fV)].sort().join('+');
  ok(w1 === 'P+Q', '1. après l’arrêt : un fichier chiffré par Q, l’autre encore par P', w1);
  ok(intactA(), '1. les deux fichiers s’ouvrent, contenu d’origine');
  ok(db().spaceOwners[A] === Q && (db().spacePending || []).includes(A), '1. la base dit : place voulue Q, écrit noté à déplacer', { owner: db().spaceOwners[A], pending: db().spacePending });
  const stillP = where(fA) === 'P' ? 'document.docx' : V;
  await launch();
  const rP = await read(A, stillP);
  ok(!rP.ok && /« Autre »/.test(rP.error || ''), '1. relance, rien d’ouvert : le message nomme l’espace à déverrouiller', rP.error);
  ok(await unlockUi(Q), '1. Q seul déverrouillé');
  ok(await idle(), '1. entretien terminé');
  ok(where(fA) === 'Q' && where(fV) === 'Q' && intactA(), '1. transfert repris de lui-même : les deux fichiers chiffrés par Q, contenu d’origine', [where(fA), where(fV)]);
  ok(!(await st(() => window.marginalia.spaces.status())).unlocked.includes(P), '1. sans avoir déverrouillé P');
  ok(noTmp(A).length === 0, '1. aucune copie laissée', noTmp(A));
  await flush();
  ok(!(db().spacePending || []).includes(A), '1. l’écrit n’est plus noté à déplacer');
  const r1a = await read(A);
  const r1v = await read(A, V);
  ok(r1a.ok && r1v.ok && sha(Buffer.from(r1a.b)) === sha(plainA) && sha(Buffer.from(r1v.b)) === sha(plainV), '1. lisible depuis l’interface, identique');
  await quit();

  // ── 2. Sortie vers le commun interrompue, décision gardée d'une session à l'autre ──
  fs.writeFileSync(fV, K.seal(sk, Q, plainV)); // ancien format (MGLSPC1), comme un dossier de la 3.59
  fs.writeFileSync(FLAG, '1');
  const FAULT_V = { MARGINALIA_E2E_FAULT: `read:${A}${path.sep}versions${path.sep}`, MARGINALIA_E2E_FAULT_FLAG: FLAG };
  await launch(FAULT_V);
  ok(await unlockUi(Q), '2. déverrouillage de Q (fichier de version illisible)');
  ok(await idle(), '2. entretien terminé');
  ok(where(fV) === 'Q1', '2. le fichier de version est resté à l’ancien format', where(fV));
  await leave(Q, A);
  await flush();
  await flush();
  ok(where(fA) === 'clair' && where(fV) === 'Q1', '2. sortie : le document est en clair, la version (illisible) encore chiffrée', [where(fA), where(fV)]);
  const d2 = db();
  const rel2 = K.openCapsuleInfo(sk, Q, d2.sealedSpaces[Q]).released[A] || [];
  ok(!d2.spaceOwners?.[A] && (d2.spacePending || []).includes(A) && !('spaceRelease' in d2), '2. la base garde l’écrit noté, sans aucune décision en clair', { pending: d2.spacePending });
  ok(rel2.length === 0 || !rel2.some(([r]) => r === V), '2. la capsule de Q ne note pas la version (illisible au moment de la sortie)', rel2);
  await quit();
  fs.rmSync(FLAG);
  await launch();
  const r2 = await read(A, V);
  ok(!r2.ok && /déverrouillez/.test(r2.error || ''), '2. relance, rien de déverrouillé : la version dit quoi faire', r2.error);
  ok(await unlockUi(Q), '2. déverrouillage de Q');
  ok(await idle(), '2. entretien terminé');
  ok(where(fV) === 'Q1' && intactA(), '2. sortie non notée : la version reste chiffrée, jamais rendue lisible sur la foi de la base', where(fV));
  const r2b = await read(A, V);
  // Ancien fichier MGLSPC1 (rien ne le lie à sa place) d'un écrit que la capsule de Q ne cite plus : pas
  // lu, même Q ouvert (il pourrait venir d'un autre écrit) ; le message donne l'issue.
  ok(!r2b.ok && /format d’avant la 3\.63/.test(r2b.error || '') && /remettez-le dans cet espace/.test(r2b.error || ''), '2. Q ouvert : ancien fichier d’un écrit que Q ne cite plus, pas lu ; le message dit pourquoi et l’issue', r2b.error);
  const said2 = await page.waitForFunction(() => /reste chiffré[^\n]*/.exec(document.body.innerText), null, { timeout: 10000 }).then((h) => h.jsonValue(), () => null);
  ok(!!said2 && /remettez-le dans cet espace/.test(await bodyText()), '2. la personne est prévenue, avec l’issue', said2 && said2[0]);
  const w2 = await store(A, 'texte écrit en clair ?');
  ok(!w2.ok && /encore chiffré/.test(w2.error || ''), '2. écrire en clair dans cet écrit : refusé tant qu’un fichier reste chiffré', w2.error);
  await flush();
  ok(!(db().spacePending || []).includes(A), '2. l’écrit n’est plus noté (rien ne l’autorisera plus)');
  // Issue : remis dans Q, puis retiré de nouveau (sortie notée, tous les fichiers lus cette fois).
  await addTo(Q, A);
  await flush();
  await flush();
  ok(await idle(), '2. remis dans Q');
  await leave(Q, A);
  await flush();
  await flush();
  ok(await idle(), '2. retiré de nouveau');
  ok(where(fA) === 'clair' && where(fV) === 'clair' && intactA(), '2. issue : les deux fichiers en clair, contenu d’origine', [where(fA), where(fV)]);
  await flush();
  ok(!(db().spacePending || []).includes(A), '2. plus rien de noté');
  ok(!(K.openCapsuleInfo(sk, Q, db().sealedSpaces[Q]).released[A]), '2. la note de sortie a quitté la capsule de Q');
  ok((await read(A, V)).ok, '2. lisible depuis l’interface');
  await quit();

  // ── 3. Panne passagère pendant une sortie : l'enregistrement suivant la finit ──
  fs.writeFileSync(FLAG, '1');
  const FAULT_B = { MARGINALIA_E2E_FAULT: `read:${B}${path.sep}document.docx`, MARGINALIA_E2E_FAULT_FLAG: FLAG };
  await launch(FAULT_B);
  ok(await unlockUi(P), '3. déverrouillage de P');
  ok(await idle(), '3. entretien terminé');
  await leave(P, B);
  await flush();
  await flush();
  ok(where(fB) === 'P', '3. sortie de « Beta » avec un fichier illisible : il reste chiffré, rien de perdu', where(fB));
  ok((db().spacePending || []).includes(B) && !db().spaceOwners?.[B], '3. l’écrit est commun dans la base, noté à déplacer');
  const t3 = await bodyText();
  ok(/pas encore pu changer de place : « Beta »/.test(t3), '3. la personne est prévenue, avec le titre de l’écrit', (t3.match(/[^\n]*changer de place[^\n]*/) || [''])[0]);
  fs.rmSync(FLAG);
  await rename(A, 'Alpha modifié');
  await flush();
  await flush();
  ok(where(fB) === 'clair' && sha(fs.readFileSync(fB)) === sha(plainB), '3. l’enregistrement suivant finit la sortie : en clair, contenu d’origine', where(fB));
  ok(!(db().spacePending || []).includes(B), '3. plus noté');
  await quit();

  // ── 4. Liste des propriétaires modifiée dans la base : jamais d'écriture en clair ──
  await launch();
  ok(await unlockUi(P), '4. déverrouillage de P');
  await addTo(P, A);
  await flush();
  await flush();
  ok(await idle(), '4. entretien terminé');
  ok(where(fA) === 'P' && where(fV) === 'P', '4. « Alpha » rentré dans P : ses fichiers chiffrés par P', [where(fA), where(fV)]);
  await quit();
  {
    const d = db();
    delete d.spaceOwners[A];
    if (Array.isArray(d.spacePending)) d.spacePending = d.spacePending.filter((x) => x !== A);
    fs.writeFileSync(DB, JSON.stringify(d));
  }
  const MARK4 = 'SECRET-MOVES-4 ' + crypto.randomBytes(6).toString('hex');
  await launch();
  const s4a = await store(A, MARK4);
  ok(!s4a.ok, '4. P verrouillé : l’écriture est refusée', s4a.error);
  ok(where(fA) === 'P' && !fs.readFileSync(fA).includes(Buffer.from(MARK4)), '4. le fichier reste chiffré par P, rien en clair');
  ok(await unlockUi(P), '4. déverrouillage de P (sa capsule cite « Alpha »)');
  ok(await idle(), '4. entretien terminé');
  const s4b = await store(A, MARK4);
  ok(s4b.ok && where(fA) === 'P' && !fs.readFileSync(fA).includes(Buffer.from(MARK4)), '4. P ouvert : écriture faite, scellée par P, jamais en clair', s4b.error || where(fA));
  await flush();
  ok(db().spaceOwners[A] === P, '4. la liste des propriétaires est réparée');
  await quit();
  const plainA4 = Buffer.from(MARK4);

  // ── 5. Écrit en route vers Q, bloqué, puis retrait du chiffrement de Q ──
  fs.writeFileSync(FLAG, '1');
  const FAULT_A = { MARGINALIA_E2E_FAULT: `read:${A}${path.sep}document.docx`, MARGINALIA_E2E_FAULT_FLAG: FLAG };
  await launch(FAULT_A);
  ok(await unlockUi(P), '5. déverrouillage de P');
  ok(await unlockUi(Q), '5. déverrouillage de Q');
  ok(await idle(), '5. entretien terminé');
  await leave(P, A);
  await addTo(Q, A);
  await flush();
  await flush();
  ok(where(fA) === 'P' && db().spaceOwners[A] === Q, '5. « Alpha » en route vers Q, son document encore chiffré par P (illisible)', where(fA));
  const decrypt = async () => {
    await page.click(`[data-ws-id="${Q}"]`, { button: 'right' });
    await page.getByRole('menuitem', { name: 'Retirer le chiffrement…' }).click();
    await page.fill('[data-testid="space-decrypt-dialog"] [data-testid="space-password"]', PW);
    await page.click('[data-testid="space-decrypt-go"]');
    // Fermé (retiré), ou avis de refus à l'écran (relevé tout de suite : les avis s'effacent).
    const seen = await page
      .waitForFunction(() => !document.querySelector('[data-testid="space-decrypt-dialog"]') || /pas été retiré/.test(document.body.innerText), null, { timeout: 30000 })
      .then(() => st(() => document.body.innerText), () => '');
    const closed = !(await page.$('[data-testid="space-decrypt-dialog"]'));
    if (!closed) await page.keyboard.press('Escape').catch(() => {});
    await flush();
    return seen;
  };
  const t5 = await decrypt();
  ok(!!db().sealedSpaces[Q], '5. retrait du chiffrement de Q refusé : Q reste chiffré');
  ok(/n’a pas été retiré : un fichier ne peut pas être rendu lisible : « Alpha modifié » \(EBUSY\)/.test(t5), '5. le message nomme l’écrit', (t5.match(/[^\n]*(retiré|retirer)[^\n]*/g) || []).join(' | '));
  ok(where(fA) === 'P' && content(fA, 'document.docx') === sha(plainA4), '5. rien de perdu : le fichier est intact, chiffré par P');
  fs.rmSync(FLAG);
  ok((await read(A)).ok, '5. panne finie : « Alpha » se lit');
  await page.keyboard.press('Escape').catch(() => {});
  await decrypt();
  ok(!db().sealedSpaces?.[Q], '5. second essai : chiffrement de Q retiré');
  ok(where(fA) === 'clair' && where(fV) === 'clair' && sha(fs.readFileSync(fA)) === sha(plainA4), '5. « Alpha » en clair, contenu identique', [where(fA), where(fV)]);
  const r5 = await read(A);
  ok(r5.ok && sha(Buffer.from(r5.b)) === sha(plainA4), '5. lisible depuis l’interface');
  await quit();

  // ── 6. Restauration pendant une étape lente de l'entretien ──
  await launch();
  ok(await unlockUi(P), '6. déverrouillage de P');
  await leave(Q, A); // « Autre » n'est plus chiffré : « Alpha » y était resté
  await addTo(P, A);
  await flush();
  await flush();
  ok(await idle(), '6. entretien terminé');
  ok(where(fA) === 'P', '6. « Alpha » dans P', { disque: where(fA), owner: db().spaceOwners?.[A], pending: db().spacePending, ws: await st((A) => window.__store.getState().wsItems.filter((i) => i.refId === A).map((i) => i.workspaceId), A) });
  await quit();
  const backupFile = path.join(home, 'sauvegarde.zip');
  const stage = path.join(home, 'stage');
  fs.mkdirSync(stage, { recursive: true });
  fs.cpSync(LIB, path.join(stage, 'library'), { recursive: true });
  fs.copyFileSync(DB, path.join(stage, 'db.json'));
  execFileSync('zip', ['-r', '-q', backupFile, 'db.json', 'library'], { cwd: stage });
  const backupA = fs.readFileSync(fA);
  // « Alpha » sort de P avec un fichier illisible : noté, à finir au prochain déverrouillage.
  fs.writeFileSync(FLAG, '1');
  await launch(FAULT_A);
  ok(await unlockUi(P), '6. déverrouillage de P');
  await idle();
  await leave(P, A);
  await flush();
  await flush();
  ok(where(fA) === 'P' && (db().spacePending || []).includes(A), '6. sortie de « Alpha » notée, fichier encore chiffré');
  await quit();
  fs.rmSync(FLAG);
  await launch({ MARGINALIA_E2E_FAULT: `slow:${A}${path.sep}document.docx` });
  ok(await unlockUi(P), '6. déverrouillage : l’entretien reprend la sortie et lit lentement le fichier');
  await wait(300);
  ok(await st(async () => (await window.marginalia.spaces.status()).busy), '6. l’entretien est en cours');
  await app.evaluate(({ dialog, Menu }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    dialog.showMessageBox = async () => ({ response: 0 });
    dialog.showErrorBox = (t, m) => { globalThis.__restoreError = m; };
    const find = (items) => { for (const i of items) { if (i.label === 'Restaurer une sauvegarde…') return i; if (i.submenu) { const r = find(i.submenu.items); if (r) return r; } } return null; };
    find(Menu.getApplicationMenu().items).click();
  }, backupFile);
  let restored = false;
  for (let i = 0; i < 200 && !restored; i++) {
    try { restored = fs.readdirSync(path.join(UD, 'backups')).some((n) => n.startsWith('avant-restauration-')); } catch {}
    if (!restored) await wait(100);
  }
  ok(restored, '6. sauvegarde restaurée');
  await wait(9000); // l'étape lente de l'entretien (deux lectures de 3 s) a largement eu le temps de finir
  ok(!(await app.evaluate(() => globalThis.__restoreError || '')), '6. aucune erreur de restauration');
  ok(fs.readFileSync(fA).equals(backupA), '6. le fichier restauré est celui de la sauvegarde, chiffré par P (l’entretien n’a rien écrit dans la bibliothèque restaurée)', where(fA));
  ok(db().spaceOwners?.[A] === P && !(db().spacePending || []).includes(A), '6. la base restaurée n’a pas été réécrite par l’entretien');
  await quit();

  // ── 6 bis. Restauration pendant une longue étape de conversion ──
  // Fichiers à l'ancien format, convertis en arrière-plan, chaque lecture ralentie de 25 s : plus que ce
  // que la restauration accorde au rendu et aux enregistrements en attente (3 s + 15 s). La sauvegarde a
  // un autre contenu que le disque : un fichier converti écrit dans la bibliothèque restaurée se verrait.
  await launch();
  ok(await unlockUi(P), '6 bis. déverrouillage de P');
  await addTo(P, B);
  await flush();
  await flush();
  ok(await idle(), '6 bis. entretien terminé');
  await quit();
  const files6 = [[A, fA, 'document.docx'], [A, fV, V], [B, fB, 'document.docx']];
  ok(files6.every(([, f]) => where(f) === 'P'), '6 bis. « Alpha » (deux fichiers) et « Beta » dans P', files6.map(([, f]) => where(f)));
  for (const n of [2, 3, 4]) {
    const rel = `versions/170000000000${n}-v.docx`;
    const f = path.join(LIB, A, rel);
    fs.writeFileSync(f, K.seal(sk, P, Buffer.from(`PK version ${n} ` + crypto.randomBytes(8).toString('hex')), `${A}/${rel}`));
    files6.push([A, f, rel]);
  }
  const backup6 = path.join(home, 'sauvegarde-6bis.zip');
  const stage6 = path.join(home, 'stage-6bis');
  fs.mkdirSync(stage6, { recursive: true });
  fs.cpSync(LIB, path.join(stage6, 'library'), { recursive: true });
  fs.copyFileSync(DB, path.join(stage6, 'db.json'));
  const wantPlain = new Map();
  for (const [id, f, rel] of files6) {
    const now = K.open(sk, P, fs.readFileSync(f), `${id}/${rel}`);
    const inBackup = Buffer.concat([now, Buffer.from(' — contenu de la sauvegarde')]);
    wantPlain.set(f, sha(inBackup));
    fs.writeFileSync(path.join(stage6, 'library', path.relative(LIB, f)), K.seal(sk, P, inBackup)); // ancien format
    fs.writeFileSync(f, K.seal(sk, P, now)); // ancien format, contenu actuel
  }
  execFileSync('zip', ['-r', '-q', backup6, 'db.json', 'library'], { cwd: stage6 });
  const plainOf = (f, id, rel) => {
    const b = fs.readFileSync(f);
    if (!K.isSealed(b)) return 'clair:' + sha(b);
    try { return sha(K.open(sk, P, b, K.isLegacyFile(b) ? undefined : `${id}/${rel}`)); } catch { return 'illisible'; }
  };
  await launch({ MARGINALIA_E2E_FAULT: `slow:${path.sep}library${path.sep}`, MARGINALIA_E2E_SLOW_MS: '25000' });
  const aside0 = new Set(fs.readdirSync(path.join(UD, 'backups')));
  ok(await unlockUi(P), '6 bis. déverrouillage : conversion lente en arrière-plan');
  await wait(1000);
  ok(await st(async () => (await window.marginalia.spaces.status()).busy), '6 bis. la conversion est en cours');
  await app.evaluate(({ dialog, Menu }, f) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    dialog.showMessageBox = async () => ({ response: 0 });
    dialog.showErrorBox = (t, m) => { globalThis.__restoreError = m; };
    const find = (items) => { for (const i of items) { if (i.label === 'Restaurer une sauvegarde…') return i; if (i.submenu) { const r = find(i.submenu.items); if (r) return r; } } return null; };
    find(Menu.getApplicationMenu().items).click();
  }, backup6);
  let restored6 = false;
  for (let i = 0; i < 1500 && !restored6; i++) {
    try { restored6 = fs.readdirSync(path.join(UD, 'backups')).some((n) => n.startsWith('avant-restauration-') && !aside0.has(n)); } catch {}
    if (!restored6) await wait(100);
  }
  ok(restored6, '6 bis. sauvegarde restaurée');
  await wait(60000); // lectures lentes (deux de 25 s) de l'étape en cours : le temps de finir
  ok(!(await app.evaluate(() => globalThis.__restoreError || '')), '6 bis. aucune erreur de restauration');
  const got6 = files6.map(([id, f, rel]) => plainOf(f, id, rel) === wantPlain.get(f));
  ok(got6.every(Boolean), '6 bis. chaque fichier restauré a le contenu de la sauvegarde (aucune conversion de l’ancienne bibliothèque écrite dedans)', got6);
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
