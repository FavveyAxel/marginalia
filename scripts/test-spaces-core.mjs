// Espaces chiffrés, cœur (sans l'app) : chiffrement des capsules et des fichiers (electron/spaces.cjs)
// et partage de la base entre le fichier commun et les capsules (src/lib/spaces.ts).
// Lancer : npx tsx scripts/test-spaces-core.mjs
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(import.meta.url);
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const { spaceScope, splitDb, mergeCapsule, withoutCapsule, parseCapsule, capsuleHeld, evidenceKeys } = await import(path.join(ROOT, 'src/lib/spaces.ts'));
const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
};
const fails = (fn) => { try { fn(); return false; } catch { return true; } };

// ── 1. Clés et scellement ──
const { ks, sk, recoveryKey } = await K.createKeystore('mot de passe commun');
ok(K.validKeystore(ks) && !JSON.stringify(ks).includes(sk.toString('base64').slice(0, 10)), 'fichier de clés : la clé maîtresse n’y est pas en clair');
ok((await K.unlock(ks, 'mot de passe commun')).equals(sk), 'bon mot de passe : clé rendue');
ok((await K.unlock(ks, recoveryKey)).equals(sk), 'clé de secours : clé rendue');
ok((await K.unlock(ks, 'mauvais')) === null && (await K.unlock(ks, '')) === null, 'mauvais mot de passe : refusé');
const secret = 'JOURNAL-' + crypto.randomBytes(6).toString('hex');
const blob = K.sealCapsule(sk, 'ws-a', JSON.stringify({ v: 1, wsId: 'ws-a', texte: secret.repeat(50) }));
ok(!Buffer.from(blob, 'base64').includes(Buffer.from(secret)) && !blob.includes(secret), 'capsule scellée : aucun fragment du contenu');
ok(K.openCapsule(sk, 'ws-a', blob).includes(secret), 'capsule rouverte avec la clé de son espace');
ok(fails(() => K.openCapsule(sk, 'ws-b', blob)), 'capsule d’un espace : illisible avec la clé d’un autre espace');
ok(fails(() => K.openCapsule(crypto.randomBytes(32), 'ws-a', blob)), 'autre clé maîtresse : refusé');
const raw = Buffer.from(blob, 'base64');
let accepted = 0;
for (let i = 0; i < raw.length; i += 3) { const t = Buffer.from(raw); t[i] ^= 4; if (!fails(() => K.openCapsule(sk, 'ws-a', t.toString('base64')))) accepted++; }
ok(accepted === 0, 'capsule altérée (un bit, partout) : toujours refusée', accepted);
const f = K.seal(sk, 'ws-a', Buffer.from('contenu du fichier ' + secret));
ok(K.isSealed(f) && K.ownerOf(sk, f, ['ws-b', 'ws-a']) === 'ws-a' && K.ownerOf(sk, f, ['ws-b']) === null, 'fichier scellé : reconnu comme celui de son espace, pas d’un autre');
ok(K.open(sk, 'ws-a', f).toString().includes(secret) && fails(() => K.open(sk, 'ws-b', f)), 'fichier : lisible avec son espace seulement');
const g = K.seal(sk, 'ws-b', Buffer.from('autre'));
ok(fails(() => K.open(sk, 'ws-a', Buffer.concat([f.subarray(0, 16), g.subarray(16)]))), 'greffe d’un fichier d’un autre espace sous cet en-tête : refusée');
ok(!K.isSpaceId('__proto__') && !K.isSpaceId('../x') && K.isSpaceId('ws-a'), 'identifiants d’espace contrôlés');

// ── 2. Appartenance et partage de la base ──
const book = (id) => ({ id, title: 'Livre ' + id });
const db = {
  version: 2,
  workspaces: [{ id: 'A', name: 'Privé', encrypted: true }, { id: 'B', name: 'Autre chiffré', encrypted: true }, { id: 'P', name: 'Normal' }],
  wsItems: [
    { id: 'i1', workspaceId: 'A', kind: 'draft', refId: 'd-secret', groupId: 'g1', order: 0 },
    { id: 'i2', workspaceId: 'A', kind: 'book', refId: 'b-secret', groupId: null, order: 1 },
    { id: 'i3', workspaceId: 'A', kind: 'book', refId: 'b-commun', groupId: null, order: 2 },
    { id: 'i4', workspaceId: 'P', kind: 'book', refId: 'b-commun', groupId: null, order: 0 },
    { id: 'i5', workspaceId: 'A', kind: 'plan', refId: 'p-secret', groupId: null, order: 3 },
    { id: 'i6', workspaceId: 'P', kind: 'draft', refId: 'd-normal', groupId: null, order: 1 },
    { id: 'i7', workspaceId: 'B', kind: 'draft', refId: 'd-b', groupId: null, order: 0 },
    { id: 'i8', workspaceId: 'A', kind: 'map', refId: 'board-s', groupId: null, order: 4 },
  ],
  groups: [{ id: 'g1', workspaceId: 'A', parentId: null, name: 'Groupe secret' }, { id: 'g2', workspaceId: 'P', parentId: null, name: 'Groupe normal' }],
  books: [book('b-secret'), book('b-commun'), book('b-libre')],
  drafts: [{ id: 'd-secret', title: 'Journal' }, { id: 'd-normal', title: 'Dissertation' }, { id: 'd-plan', title: 'Écrit du plan' }, { id: 'd-b', title: 'Écrit de B' }, { id: 'd-libre', title: 'Sans espace' }],
  plans: [{ id: 'p-secret', title: 'Plan', draftId: 'd-plan', parts: [{ id: 'n', title: '', note: '', items: [{ id: 'x', ref: { kind: 'concept', id: 'c-secret' } }], children: [] }] }],
  highlights: [
    { id: 'h1', bookId: 'b-secret', text: 'extrait secret', conceptIds: ['c-secret', 'c-partage'] },
    { id: 'h2', bookId: 'b-commun', text: 'extrait commun', conceptIds: ['c-partage'] },
  ],
  concepts: [{ id: 'c-secret', name: 'Concept secret', senses: [], links: [] }, { id: 'c-partage', name: 'Concept partagé', senses: [], links: [] }, { id: 'c-libre', name: 'Libre', senses: [], links: [] }],
  maps: { 'b-secret': { bookId: 'b-secret', nodes: [], edges: [] }, 'board-s': { id: 'board-s', kind: 'board', bookId: '', nodes: [{ id: 'n1', conceptId: 'c-secret' }], edges: [] }, 'b-commun': { bookId: 'b-commun', nodes: [], edges: [] } },
  arguments: [{ id: 'a1', bookId: 'b-secret', title: 'Arg secret' }, { id: 'a2', bookId: 'b-commun', title: 'Arg commun' }],
  studies: [{ id: 's1', bookId: 'b-secret', title: 'Fiche secrète' }],
  cards: [{ id: 'k1', bookId: 'b-secret', highlightId: 'h1', conceptId: null }, { id: 'k2', bookId: null, highlightId: null, conceptId: 'c-secret' }, { id: 'k3', bookId: 'b-commun', highlightId: 'h2', conceptId: null }],
  bookmarks: [{ id: 'm1', bookId: 'b-secret' }, { id: 'm2', bookId: 'b-commun' }],
  trash: [{ id: 't1', refId: 'd-old', bookId: null, changes: [{ col: 'wsItems', id: 'z', before: { id: 'z', workspaceId: 'A' }, after: null }], files: [{ ownerId: 'd-old', fileName: 'x.docx' }] }, { id: 't2', refId: 'x', bookId: 'b-commun', changes: [], files: [] }],
  activity: [{ id: 'e1', at: 3, refId: 'd-secret', bookId: null, title: 'Journal modifié' }, { id: 'e2', at: 2, refId: 'd-normal', bookId: null, title: 'Dissertation' }, { id: 'e3', at: 1, refId: 'h1', bookId: 'b-secret', title: 'Extrait' }],
  mapVersions: [{ id: 'v1', mapKey: 'board-s', map: { nodes: [] } }, { id: 'v2', mapKey: 'b-commun', map: { nodes: [] } }],
  settings: {},
};
const c = spaceScope(db, 'A');
const ids = (l) => l.map((x) => x.id).sort().join(',');
ok(ids(c.drafts) === 'd-plan,d-secret', 'écrits de l’espace (dont celui de son plan)', ids(c.drafts));
ok(ids(c.books) === 'b-secret', 'livre seulement dans l’espace : chiffré ; livre aussi rangé ailleurs : commun', ids(c.books));
ok(ids(c.highlights) === 'h1' && ids(c.bookmarks) === 'm1' && ids(c.arguments) === 'a1' && ids(c.studies) === 's1', 'extraits, signets, reconstructions et fiches du livre de l’espace');
ok(Object.keys(c.maps).sort().join(',') === 'b-secret,board-s' && ids(c.mapVersions) === 'v1', 'cartes de l’espace et leurs versions', Object.keys(c.maps));
ok(ids(c.concepts) === 'c-secret', 'concept utilisé seulement dans l’espace : chiffré ; concept partagé avec un livre commun : commun', ids(c.concepts));
ok(ids(c.cards) === 'k1,k2', 'cartes de révision de ce contenu', ids(c.cards));
ok(ids(c.trash) === 't1' && ids(c.activity) === 'e1,e3', 'corbeille et journal : ce qui parle de l’espace le suit', [ids(c.trash), ids(c.activity)]);
ok(ids(c.groups) === 'g1' && c.wsItems.length === 5, 'groupes et rangements de l’espace');

const { main, capsules } = splitDb(db, ['A']);
const mainText = JSON.stringify(main);
ok(!/Journal|extrait secret|Concept secret|Arg secret|Fiche secrète|Groupe secret|b-secret|d-secret/.test(mainText), 'base commune : plus rien du contenu de l’espace', mainText.match(/Journal|extrait secret|Concept secret|Arg secret|Fiche secrète|Groupe secret|b-secret|d-secret/g));
ok(/Privé/.test(mainText) && /Dissertation/.test(mainText) && /Écrit de B/.test(mainText) && /Sans espace/.test(mainText), 'base commune : le nom de l’espace et tout le reste y sont');
ok(main.books === db.books ? false : main.settings === db.settings && main.workspaces === db.workspaces, 'collections non touchées : mêmes références (pas de réécriture inutile)');

// Aller-retour : verrouiller puis déverrouiller rend exactement les mêmes données.
const back = mergeCapsule(main, parseCapsule(JSON.stringify(capsules.A), 'A'));
const norm = (d) => JSON.stringify(Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Array.isArray(v) ? [...v].sort((a, b) => String(a.id).localeCompare(String(b.id))) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort()) : v])));
ok(norm(back) === norm(db), 'verrouiller puis déverrouiller : aucune donnée perdue ni ajoutée');
const again = splitDb(back, ['A']);
ok(JSON.stringify(again.capsules.A) !== '' && norm(again.main) === norm(main) && norm(again.capsules.A) === norm(capsules.A), 'nouvel enregistrement après déverrouillage : même partage (stable)');
// Deux espaces chiffrés ouverts ensemble : rien ne revient en clair.
const two = splitDb(db, ['A', 'B']);
ok(!/Journal|Écrit de B/.test(JSON.stringify(two.main)) && ids(two.capsules.B.drafts) === 'd-b', 'deux espaces chiffrés ouverts : chacun garde son contenu, rien en clair');
// B verrouillé (absent du store) : le partage de A ne change pas.
const bLocked = withoutCapsule(db, spaceScope(db, 'B'));
ok(norm(splitDb(bLocked, ['A']).capsules.A) === norm(capsules.A), 'un autre espace verrouillé ne change pas ce qui appartient à celui-ci');
// Capsule piégée.
ok(parseCapsule('{"v":1,"wsId":"X"}', 'A') === null && parseCapsule('[]', 'A') === null && parseCapsule('{', 'A') === null, 'capsule d’un autre espace ou mal formée : refusée');
const evil = parseCapsule(JSON.stringify({ v: 1, wsId: 'A', wsItems: [{ id: 'e', workspaceId: 'P', kind: 'draft', refId: 'd-normal' }], groups: [{ id: 'g', workspaceId: 'P' }], maps: { __proto__: { nodes: [] } }, books: [null, 3, { id: 5 }] }), 'A');
ok(evil.wsItems.length === 0 && evil.groups.length === 0 && evil.books.length === 0 && {}.nodes === undefined, 'capsule piégée : rien d’étranger à l’espace, pas de pollution de prototype');

// ── 3. Garde : la base commune (en clair) ne fait sortir de l'espace rien que la capsule contenait ──
// P (chiffré) contient un écrit, un livre (extrait, fiche, reconstruction, carte), un plan et son écrit,
// un concept. Chaque relation que le partage consulte est forgée dans la base commune, une à la fois :
// présente à l'ouverture (indice ignoré, l'élément reste dans P) ; créée pendant la session (geste de la
// personne : l'élément devient commun, partage voulu).
{
  const P = 'wsP';
  const clean = {
    version: 2,
    workspaces: [{ id: P, name: 'Privé', encrypted: true }, { id: 'wsQ', name: 'Autre chiffré', encrypted: true }, { id: 'wsO', name: 'Ordinaire' }],
    wsItems: [
      { id: 'pi1', workspaceId: P, kind: 'draft', refId: 'dA', groupId: null, order: 0 },
      { id: 'pi2', workspaceId: P, kind: 'book', refId: 'bB', groupId: null, order: 1 },
      { id: 'pi3', workspaceId: P, kind: 'plan', refId: 'pP', groupId: null, order: 2 },
      { id: 'pi4', workspaceId: P, kind: 'draft', refId: 'dR', groupId: null, order: 3 },
      { id: 'oi1', workspaceId: 'wsO', kind: 'draft', refId: 'dR', groupId: null, order: 0 },
    ],
    groups: [],
    books: [{ id: 'bB', title: 'Livre secret' }, { id: 'bX', title: 'Livre commun' }],
    drafts: [{ id: 'dA', title: 'Journal secret' }, { id: 'dPlan', title: 'Écrit du plan secret' }, { id: 'dR', title: 'Partagé' }],
    plans: [{ id: 'pP', title: 'Plan secret', draftId: 'dPlan', parts: [] }],
    highlights: [{ id: 'hB', bookId: 'bB', text: 'note secrète', conceptIds: ['cX'] }],
    concepts: [{ id: 'cX', name: 'Concept secret', senses: [], links: [] }],
    maps: { bB: { bookId: 'bB', nodes: [], edges: [] } },
    arguments: [{ id: 'aB', bookId: 'bB', title: 'Arg secret' }],
    studies: [{ id: 'sB', bookId: 'bB', title: 'Fiche secrète' }],
    cards: [], bookmarks: [], trash: [], activity: [], mapVersions: [], settings: {},
  };
  const capP = spaceScope(clean, P);
  const held = capsuleHeld(capP);
  ok(['dA', 'bB', 'pP', 'dPlan', 'hB', 'cX', 'aB', 'sB'].every((x) => held.has(x)) && !held.has('dR'), 'capsule de P : contenu de référence', [...held]);
  ok(JSON.stringify(capP.shared) === '["dR"]', 'liste « shared » : rangé dans P et dans un espace ordinaire, non contenu', capP.shared);
  // Relations forgées : [nom, ajout à la base, élément qui sortirait]
  const w = (id, kind, refId) => (d) => d.wsItems.push({ id, workspaceId: 'wsO', kind, refId, groupId: null, order: 9 });
  const forged = [
    ['rangement ordinaire d’un écrit (draft)', w('f1', 'draft', 'dA'), 'dA'],
    ['rangement ordinaire d’un livre (book)', w('f2', 'book', 'bB'), 'bB'],
    ['rangement ordinaire du plan (plan)', w('f3', 'plan', 'pP'), 'pP'],
    ['rangement ordinaire de la fiche (study)', w('f4', 'study', 'sB'), 'sB'],
    ['rangement ordinaire de la reconstruction (argument)', w('f5', 'argument', 'aB'), 'aB'],
    ['rangement ordinaire de la carte du livre (map)', w('f6', 'map', 'bB'), 'bB'],
    ['fiche commune forgée sur le livre (study → book)', (d) => { d.studies.push({ id: 'sF', bookId: 'bB', title: 'x' }); w('f7', 'study', 'sF')(d); }, 'bB'],
    ['reconstruction forgée sur le livre (argument → book)', (d) => { d.arguments.push({ id: 'aF', bookId: 'bB', title: 'x' }); w('f8', 'argument', 'aF')(d); }, 'bB'],
    ['carte forgée sur le livre (map → book)', (d) => { d.maps.mF = { kind: 'board', bookId: 'bB', nodes: [], edges: [] }; w('f9', 'map', 'mF')(d); }, 'bB'],
    ['plan commun forgé sur l’écrit du plan (plan → draft)', (d) => d.plans.push({ id: 'pF', title: 'x', draftId: 'dPlan', parts: [] }), 'dPlan'],
    ['extrait commun forgé sur le concept (highlight → concept)', (d) => d.highlights.push({ id: 'hF', bookId: 'bX', text: 'x', conceptIds: ['cX'] }), 'cX'],
    ['carte commune forgée sur le concept (map → concept)', (d) => { d.maps.mC = { kind: 'board', bookId: '', nodes: [{ id: 'n', conceptId: 'cX' }], edges: [] }; }, 'cX'],
    ['plan commun forgé sur le concept (plan → concept)', (d) => d.plans.push({ id: 'pC', title: 'x', parts: [{ id: 'n', title: '', note: '', items: [{ id: 'x', ref: { kind: 'concept', id: 'cX' } }], children: [] }] }), 'cX'],
  ];
  const inCap = (c, id) => capsuleHeld(c).has(id);
  for (const [name, add, target] of forged) {
    const db2 = structuredClone(clean);
    add(db2);
    const bare = spaceScope(db2, P, { ids: new Set(), entries: new Set() });
    // Ouverture : la base forgée était déjà là.
    const atOpen = spaceScope(db2, P, { ids: new Set(), entries: new Set(), guard: { held, base: evidenceKeys(db2), alsoIn: {}, open: new Set([P]) } });
    // Pendant la session : la même relation créée après l'ouverture (base = la base propre).
    const inSession = spaceScope(db2, P, { ids: new Set(), entries: new Set(), guard: { held, base: evidenceKeys(clean), alsoIn: {}, open: new Set([P]) } });
    ok(!inCap(bare, target), `${name} : sans garde, ${target} sortirait (test significatif)`);
    ok(inCap(atOpen, target) && norm(atOpen) === norm({ ...capP, wsItems: atOpen.wsItems }), `${name} : présente à l’ouverture, ignorée — ${target} reste dans P, capsule inchangée`);
    ok(!inCap(inSession, target), `${name} : créée pendant la session, ${target} devient commun (partage voulu)`);
  }
  // Rangement ordinaire d'un écrit contenu, créé pendant la session : noté dans « shared ».
  {
    const db2 = structuredClone(clean);
    w('s1', 'draft', 'dA')(db2);
    const c2 = spaceScope(db2, P, { ids: new Set(), entries: new Set(), guard: { held, base: evidenceKeys(clean), alsoIn: {}, open: new Set([P]) } });
    ok(!inCap(c2, 'dA') && c2.shared.includes('dA'), 'partage pendant la session : l’écrit quitte la capsule et la liste « shared » le note', c2.shared);
    const c3 = spaceScope(db2, P, { ids: new Set(), entries: new Set(), guard: { held, base: evidenceKeys(db2), alsoIn: {}, open: new Set([P]) } });
    ok(inCap(c3, 'dA') && !c3.shared.includes('dA'), 'même rangement présent à l’ouverture : ni sortie, ni « shared »', c3.shared);
  }
  // Élément qu'un autre espace chiffré cite (alsoIn) : ajouté à `held` par l'interface (store.spaceOpened).
  {
    const db2 = structuredClone(clean);
    db2.wsItems.push({ id: 'f10', workspaceId: 'wsO', kind: 'draft', refId: 'dR2', groupId: null, order: 9 }, { id: 'pi9', workspaceId: P, kind: 'draft', refId: 'dR2', groupId: null, order: 9 });
    db2.drafts.push({ id: 'dR2', title: 'Tenu par Q' });
    const g = { held: new Set([...held, 'dR2']), base: evidenceKeys(db2), alsoIn: { dR2: ['wsQ'] }, open: new Set([P, 'wsQ']) };
    const c2 = spaceScope(db2, P, { ids: new Set(), entries: new Set(), guard: g });
    ok(!c2.shared.includes('dR2'), 'élément cité par un autre espace chiffré, rangement ordinaire présent à l’ouverture : jamais noté « shared »', c2.shared);
  }
  // Épingle : retiré de P alors que Q (verrouillé) le cite : reste dans P ; Q ouvert : la place se décide là-bas.
  {
    const db2 = structuredClone(clean);
    db2.wsItems = db2.wsItems.filter((i) => i.id !== 'pi1');
    const locked = spaceScope(db2, P, { ids: new Set(), entries: new Set(), guard: { held, base: evidenceKeys(clean), alsoIn: { dA: ['wsQ'] }, open: new Set([P]) } });
    const opened = spaceScope(db2, P, { ids: new Set(), entries: new Set(), guard: { held, base: evidenceKeys(clean), alsoIn: { dA: ['wsQ'] }, open: new Set([P, 'wsQ']) } });
    ok(inCap(locked, 'dA'), 'retiré de P, cité par Q verrouillé : reste chiffré dans P');
    ok(!inCap(opened, 'dA'), 'retiré de P, Q ouvert : P ne le garde plus (Q le prend s’il le range)');
  }
  // Liste des citations scellée avec la capsule (« c ») : relue sans le contenu ; capsule sans liste : null.
  {
    const cites = K.capsuleCitesOf(capP);
    const b = K.sealCapsule(sk, P, JSON.stringify(capP), { gen: 2, cites });
    const o = K.openCapsuleInfo(sk, P, b);
    ok(JSON.stringify(o.cites) === JSON.stringify(cites) && o.cites.h.includes('dA') && o.cites.r.includes('dR') && JSON.stringify(o.cites.s) === '["dR"]', 'capsule : citations authentifiées (contient, range, partagés) relues', o.cites);
    ok(K.openCapsuleInfo(sk, P, K.sealCapsule(sk, P, JSON.stringify(capP), { gen: 2 })).cites === null, 'capsule sans liste des citations : null (le processus des secrets la calcule depuis le contenu)');
    const old = { ...capP };
    delete old.shared;
    ok(K.capsuleCitesOf(old).s === undefined, 'capsule d’avant la liste « shared » : aucun partage reconnu (elle cite tout ce qu’elle range)');
    ok(JSON.parse(K.openCapsule(sk, P, b)).shared[0] === 'dR' && !('__mgl' in JSON.parse(K.openCapsule(sk, P, b))), 'contenu rendu sans les métadonnées');
  }
}

// Dictionnaire d'un espace : ce que addSpaceWord garde, parseCapsule le relit (aucun mot perdu en route).
{
  const store = await import(path.join(ROOT, 'src/lib/store.ts'));
  store.spaceOpened('ws-mots', null);
  const words = ['court', 'm'.repeat(100), 'l'.repeat(101), 'x'.repeat(5000)];
  for (const w of words) store.addSpaceWord('ws-mots', w);
  const kept = store.openSpaceWords();
  const back = parseCapsule(JSON.stringify({ v: 1, wsId: 'ws-mots', dictionary: kept }), 'ws-mots');
  ok(kept.includes('court') && kept.includes('m'.repeat(100)), 'dictionnaire d’un espace : mots ajoutés', kept.map((w) => w.length));
  ok(back && back.dictionary.length === kept.length && kept.every((w) => back.dictionary.includes(w)), 'dictionnaire d’un espace : tout mot gardé à l’ajout est relu de la capsule', { ajout: kept.map((w) => w.length), relu: back && back.dictionary.map((w) => w.length) });
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
process.exit(process.exitCode || 0);
