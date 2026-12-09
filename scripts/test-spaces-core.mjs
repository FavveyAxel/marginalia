// Espaces chiffrés, cœur (sans l'app) : chiffrement des capsules et des fichiers (electron/spaces.cjs)
// et partage de la base entre le fichier commun et les capsules (src/lib/spaces.ts).
// Lancer : npx tsx scripts/test-spaces-core.mjs
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(import.meta.url);
const K = require(path.join(ROOT, 'electron/spaces.cjs'));
const { spaceScope, splitDb, mergeCapsule, withoutCapsule, parseCapsule, capsuleHeld, capsuleHeldKeys, foreignEntries, lateEntries, copiesText, pinnedOf } = await import(path.join(ROOT, 'src/lib/spaces.ts'));
const X = await import(path.join(ROOT, 'src/lib/spaceExits.ts'));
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

// ── 3. Tenu par la capsule : rien n'en sort sans geste de sortie de la personne ──
// P (chiffré) contient un écrit, un livre (extrait, fiche, reconstruction, carte), un plan et son écrit,
// un concept. Chaque relation que le partage consulte est ajoutée à la base commune, une à la fois :
// qu'elle y soit à l'ouverture (forgée) ou qu'elle apparaisse pendant la session (corbeille, « Annuler »,
// geste sur un AUTRE élément), l'élément reste dans P. Seul un geste de sortie sur CET élément (ranger
// dans un espace ordinaire, retirer de l'espace) le fait sortir, avec ce qui lui appartient.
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
    highlights: [{ id: 'hB', bookId: 'bB', text: 'note secrète', note: 'NOTE', conceptIds: ['cX'] }],
    concepts: [{ id: 'cX', name: 'Concept secret', senses: [], links: [] }],
    maps: { bB: { bookId: 'bB', nodes: [], edges: [] } },
    arguments: [{ id: 'aB', bookId: 'bB', title: 'Arg secret' }],
    studies: [{ id: 'sB', bookId: 'bB', title: 'Fiche secrète' }],
    cards: [{ id: 'kB', bookId: 'bB', highlightId: 'hB', conceptId: null }], bookmarks: [], trash: [], activity: [], mapVersions: [], settings: {},
  };
  const capP = spaceScope(clean, P);
  const held = capsuleHeld(capP);
  ok(['dA', 'bB', 'pP', 'dPlan', 'hB', 'cX', 'aB', 'sB', 'kB'].every((x) => held.has(x)) && !held.has('dR'), 'capsule de P : contenu de référence', [...held]);
  ok(JSON.stringify(capP.shared) === '["dR"]', 'sans mémoire d’espace : « shared » d’après les rangements', capP.shared);
  const heldK = capsuleHeldKeys(capP);
  ok(heldK.has('draft:dA') && heldK.has('book:bB') && heldK.has('map:bB') && heldK.has('study:sB') && !heldK.has('study:bB'), 'éléments tenus, par nature (« draft:dA », « book:bB »…)', [...heldK]);
  const ex = (shares = [], removals = [], entries = [], released = []) => () => ({ shares: new Map(shares), removals: new Map(removals), entries: new Set(entries), released: new Set(released) });
  const none = ex();
  const mem = (exits = none, extra = {}) => ({ ids: new Set(), entries: new Set(), sticky: { held: heldK, shared: new Set(['dR']), exits, ranged: new Set(capP.wsItems.map((i) => i.id)), alsoIn: {}, open: new Set([P]), ...extra } });
  const inCap = (c, id) => capsuleHeld(c).has(id);
  const stable = spaceScope(clean, P, mem());
  ok(norm({ ...stable, stuck: undefined, absorbed: undefined }) === norm({ ...capP, stuck: undefined, absorbed: undefined }) && stable.stuck.length === 0, 'tenu, rien de changé : même capsule, rien à signaler');
  // Relations ajoutées à la base : [nom, ajout, élément qui sortirait par les relations]
  const w = (id, kind, refId) => (d) => d.wsItems.push({ id, workspaceId: 'wsO', kind, refId, groupId: null, order: 9 });
  const forged = [
    ['rangement ordinaire d’un écrit (draft)', w('f1', 'draft', 'dA'), 'dA'],
    ['rangement ordinaire d’un livre (book)', w('f2', 'book', 'bB'), 'bB'],
    ['rangement ordinaire du plan (plan)', w('f3', 'plan', 'pP'), 'pP'],
    ['rangement ordinaire de la fiche (study)', w('f4', 'study', 'sB'), 'sB'],
    ['rangement ordinaire de la reconstruction (argument)', w('f5', 'argument', 'aB'), 'aB'],
    ['rangement ordinaire de la carte du livre (map)', w('f6', 'map', 'bB'), 'bB'],
    ['fiche commune sur le livre, rangée (study → book)', (d) => { d.studies.push({ id: 'sF', bookId: 'bB', title: 'x' }); w('f7', 'study', 'sF')(d); }, 'bB'],
    ['reconstruction commune sur le livre, rangée (argument → book)', (d) => { d.arguments.push({ id: 'aF', bookId: 'bB', title: 'x' }); w('f8', 'argument', 'aF')(d); }, 'bB'],
    ['carte commune sur le livre, rangée (map → book)', (d) => { d.maps.mF = { kind: 'board', bookId: 'bB', nodes: [], edges: [] }; w('f9', 'map', 'mF')(d); }, 'bB'],
    ['plan commun sur l’écrit du plan (plan → draft)', (d) => d.plans.push({ id: 'pF', title: 'x', draftId: 'dPlan', parts: [] }), 'dPlan'],
    ['extrait commun étiqueté du concept (highlight → concept)', (d) => d.highlights.push({ id: 'hF', bookId: 'bX', text: 'x', conceptIds: ['cX'] }), 'cX'],
    ['plan commun qui cite le concept (plan → concept)', (d) => d.plans.push({ id: 'pC', title: 'x', parts: [{ id: 'n', title: '', note: '', items: [{ id: 'x', ref: { kind: 'concept', id: 'cX' } }], children: [] }] }), 'cX'],
  ];
  for (const [name, add, target] of forged) {
    const db2 = structuredClone(clean);
    add(db2);
    const bare = spaceScope(db2, P, { ids: new Set(), entries: new Set() });
    const kept = spaceScope(db2, P, mem());
    ok(!inCap(bare, target), `${name} : par les seules relations, ${target} sortirait (test significatif)`);
    ok(held.size === [...held].filter((x) => inCap(kept, x)).length && kept.stuck.includes(target), `${name} : ${target} et tout ce que P contient restent dans P ; noté « stuck »`, kept.stuck);
  }
  // Geste sur un AUTRE élément (commun) qui cite un élément tenu : n'emporte rien (N1).
  {
    const db2 = structuredClone(clean);
    db2.maps.mF = { kind: 'board', bookId: 'bB', bookIds: ['bB'], nodes: [], edges: [] };
    db2.studies.push({ id: 'sF', bookId: 'bB', title: 'x' });
    w('g1', 'map', 'mF')(db2);
    w('g2', 'study', 'sF')(db2);
    const c2 = spaceScope(db2, P, mem(ex([['g1', 'map:mF'], ['g2', 'study:sF']])));
    ok(['bB', 'hB', 'kB'].every((x) => inCap(c2, x)), 'carte ou fiche commune qui cite le livre, rangée par la personne : le livre, ses extraits et notes restent dans P');
  }
  // Gestes de sortie sur l'élément lui-même.
  {
    const db2 = structuredClone(clean);
    w('s1', 'book', 'bB')(db2);
    const c2 = spaceScope(db2, P, mem(ex([['s1', 'book:bB']])));
    ok(!['bB', 'hB', 'sB', 'aB', 'kB'].some((x) => inCap(c2, x)) && !Object.keys(c2.maps).includes('bB'), 'livre rangé par la personne dans un espace ordinaire : il sort avec ses extraits, fiches, reconstructions, carte, cartes de révision', capsuleHeld(c2));
    ok(c2.shared.includes('bB') && !c2.stuck.includes('bB'), 'partage noté dans « shared », rien à signaler', c2.shared);
    ok(inCap(c2, 'dA') && inCap(c2, 'pP'), 'le reste de P y reste');
    const db3 = structuredClone(clean);
    db3.wsItems = db3.wsItems.filter((i) => i.id !== 'pi1');
    const c3 = spaceScope(db3, P, mem(ex([], [['pi1', 'draft:dA']])));
    ok(!inCap(c3, 'dA'), 'écrit retiré de P par la personne : il sort');
    const c4 = spaceScope(db3, P, mem());
    ok(inCap(c4, 'dA') && c4.stuck.includes('dA'), 'rangement de P disparu sans geste (base modifiée, corbeille) : l’écrit reste dans P');
    // Un geste nommant un élément commun n'emporte rien de tenu.
    const c5 = spaceScope(clean, P, mem(ex([['x1', 'draft:dR'], ['x2', 'book:bX']])));
    ok(held.size === [...held].filter((x) => inCap(c5, x)).length, 'geste sur des éléments communs : rien de P ne sort');
  }
  // Épingle : retiré de P alors que Q (verrouillé, ou capsule illisible) le cite : reste dans P.
  {
    const db2 = structuredClone(clean);
    db2.wsItems = db2.wsItems.filter((i) => i.id !== 'pi1');
    const rm = ex([], [['pi1', 'draft:dA']]);
    const locked = spaceScope(db2, P, mem(rm, { alsoIn: { dA: ['wsQ'] }, open: new Set([P]) }));
    const opened = spaceScope(db2, P, mem(rm, { alsoIn: { dA: ['wsQ'] }, open: new Set([P, 'wsQ']) }));
    ok(inCap(locked, 'dA'), 'retiré de P, cité par Q verrouillé : reste chiffré dans P');
    ok(!inCap(opened, 'dA'), 'retiré de P, Q ouvert : P ne le garde plus (Q le prend s’il le range)');
    ok(JSON.stringify(locked.left) === '["draft:dA"]', 'retrait épinglé noté dans la capsule (« left »)', locked.left);
    // Session suivante, sans geste : le retrait noté dans la capsule vaut encore.
    const later = (open, ranged = db2) => spaceScope(ranged, P, mem(none, { alsoIn: { dA: ['wsQ'] }, open, left: new Set(locked.left) }));
    ok(inCap(later(new Set([P])), 'dA') && JSON.stringify(later(new Set([P])).left) === '["draft:dA"]', 'session suivante, Q verrouillé : toujours gardé, retrait toujours noté');
    ok(!inCap(later(new Set([P, 'wsQ'])), 'dA') && !later(new Set([P, 'wsQ'])).left, 'session suivante, Q ouvert : le retrait noté s’applique, dA quitte P');
    ok(inCap(later(new Set([P, 'wsQ']), clean), 'dA') && !later(new Set([P, 'wsQ']), clean).left, 'rangé de nouveau dans P : le retrait noté ne vaut plus');
    ok(inCap(spaceScope(db2, P, mem(none, { alsoIn: {}, open: new Set([P]) })), 'dA'), 'sans retrait noté (base seule) : reste dans P');
  }
  // Carte commune qui copie le texte d'un élément tenu : absorbée (chiffrée avec lui), pas tenue.
  {
    const db2 = structuredClone(clean);
    db2.maps.mC = { kind: 'board', bookId: '', title: 'Tableau', nodes: [{ id: 'n', conceptId: 'cX', text: 'Concept secret' }], edges: [] };
    w('m1', 'map', 'mC')(db2);
    const c2 = spaceScope(db2, P, mem());
    ok(Object.keys(c2.maps).includes('mC') && c2.absorbed.includes('mC') && inCap(c2, 'cX'), 'carte commune avec une carte-concept d’un concept tenu : absorbée dans P (le nom ne va pas dans la base commune)', c2.absorbed);
    ok(!capsuleHeld(c2).has('mC'), 'carte absorbée : pas tenue (redevient commune quand elle ne le cite plus)');
    db2.maps.mC.nodes = [];
    const c3 = spaceScope(db2, P, mem());
    ok(!Object.keys(c3.maps).includes('mC'), 'carte qui ne cite plus rien de P : commune');
  }
  // Journal : l'entrée d'un enregistrement commun qui désigne un élément tenu suit P (nom du concept).
  {
    const db2 = structuredClone(clean);
    db2.highlights.push({ id: 'hC', bookId: 'bX', text: 'commun', conceptIds: [] });
    db2.activity.push({ id: 'eK', at: 1, refId: 'hC', bookId: 'bX', title: 'Concept « Concept secret » associé', changes: [{ col: 'highlights', id: 'hC', before: { id: 'hC', conceptIds: [] }, after: { id: 'hC', conceptIds: ['cX'] } }] });
    db2.trash.push({ id: 'tG', refId: 'dG', title: 'Gamma', changes: [{ col: 'wsItems', id: 'wsEvil', before: { id: 'wsEvil', workspaceId: 'wsO', kind: 'draft', refId: 'dA' }, after: null }], files: [] });
    const c2 = spaceScope(db2, P, mem());
    ok(c2.activity.some((e) => e.id === 'eK') && c2.trash.some((e) => e.id === 'tG'), 'entrée de journal ou de corbeille qui désigne un élément tenu (même cachée dans ses changements) : dans P, pas dans la base commune');
  }
  // Geste lié à l'enregistrement : nature, et pour un retrait le rangement authentifié, encore retiré.
  {
    // A2 : fiche forgée qui porte l'identifiant d'un livre (ou d'un écrit) tenu, rangée par la personne.
    const db2 = structuredClone(clean);
    db2.studies.push({ id: 'bB', bookId: 'nobook', title: 'Fiche à classer' }, { id: 'dA', bookId: 'nobook', title: 'Fiche à ranger' });
    w('c1', 'study', 'bB')(db2);
    w('c2', 'study', 'dA')(db2);
    const c2 = spaceScope(db2, P, mem(ex([['c1', 'study:bB'], ['c2', 'study:dA']])));
    ok(['bB', 'hB', 'kB', 'dA'].every((x) => inCap(c2, x)) && !c2.shared.includes('bB') && !c2.shared.includes('dA'), 'fiche forgée portant l’identifiant d’un livre ou d’un écrit tenu, rangée par la personne : rien ne sort, rien n’est noté partagé');
    // A4 / H2 : retrait de l'entrée « carte » d'un livre tenu (rangement authentifié ou forgé).
    const db3 = structuredClone(clean);
    db3.wsItems.push({ id: 'pmap', workspaceId: P, kind: 'map', refId: 'bB', groupId: null, order: 5 });
    const capM = spaceScope(db3, P);
    db3.studies.push({ id: 'sF', bookId: 'bB', title: 'x' });
    w('s9', 'study', 'sF')(db3);
    const db3b = structuredClone(db3);
    db3b.wsItems = db3b.wsItems.filter((i) => i.id !== 'pmap');
    const c3 = spaceScope(db3b, P, mem(ex([], [['pmap', 'map:bB']]), { held: capsuleHeldKeys(capM), ranged: new Set(capM.wsItems.map((i) => i.id)) }));
    ok(['bB', 'hB', 'kB'].every((x) => inCap(c3, x)) && Object.keys(c3.maps).includes('bB'), 'entrée « carte » d’un livre tenu retirée de P (fiche commune sur le livre) : le livre, ses extraits et sa carte restent');
    // A1 : rangement de P que la capsule n'authentifie pas : pas repris ; son retrait n'est pas un geste.
    const db4 = structuredClone(clean);
    db4.wsItems.push({ id: 'evilP', workspaceId: P, kind: 'draft', refId: 'dA', groupId: null, order: 9 }, { id: 'evilS', workspaceId: P, kind: 'study', refId: 'dA', groupId: null, order: 9 });
    const fe = foreignEntries(db4, capP);
    const merged = mergeCapsule(withoutCapsule(db4, capP), capP);
    ok(fe.length === 2 && !merged.wsItems.some((i) => i.id === 'evilP' || i.id === 'evilS') && merged.wsItems.some((i) => i.id === 'pi1'), 'rangements de P absents de la capsule : signalés (2), pas repris ; ceux de la capsule le sont', fe.map((i) => i.id));
    const db4b = structuredClone(clean);
    w('f1', 'draft', 'dA')(db4b);
    const c4 = spaceScope(db4b, P, mem(ex([], [['evilP', 'draft:dA'], ['evilS', 'study:dA']])));
    ok(inCap(c4, 'dA'), 'retrait d’un rangement que la capsule n’authentifie pas : dA reste dans P');
    const c4b = spaceScope(db4b, P, mem(ex([], [['newP', 'draft:dA']], ['newP'])));
    ok(inCap(c4b, 'dA'), 'rangement fait pendant la session, retiré, mais dA toujours rangé dans P (pi1) : reste');
    // A3 / H3 : retrait puis « Annuler » (le rangement est revenu, même identifiant) : le geste ne vaut plus.
    const c5 = spaceScope(db4b, P, mem(ex([], [['pi1', 'draft:dA']])));
    ok(inCap(c5, 'dA') && c5.stuck.includes('dA'), 'retrait annulé (rangement revenu) : dA reste dans P');
    const db5 = structuredClone(db4b);
    db5.wsItems = db5.wsItems.filter((i) => i.id !== 'pi1');
    ok(!inCap(spaceScope(db5, P, mem(ex([], [['pi1', 'draft:dA']]))), 'dA'), '« Rétablir » (rangement de nouveau retiré) : le retrait vaut de nouveau, dA sort');
    db5.wsItems.push({ id: 'pi9', workspaceId: P, kind: 'draft', refId: 'dA', groupId: null, order: 0 });
    ok(inCap(spaceScope(db5, P, mem(ex([], [['pi1', 'draft:dA']], ['pi9']))), 'dA'), 'retiré puis rangé de nouveau dans P (autre rangement) : reste');
    // Partage puis « Annuler » (ou retiré de l'espace ordinaire) : le partage ne vaut plus.
    ok(['bB', 'hB'].every((x) => inCap(spaceScope(clean, P, mem(ex([['s1', 'book:bB']]))), x)), 'livre partagé puis retiré de l’espace ordinaire : revient dans P');
    // Livre retiré de P (son rangement) : il sort avec ce qui lui appartient.
    const db6 = structuredClone(clean);
    db6.wsItems = db6.wsItems.filter((i) => i.id !== 'pi2');
    w('o6', 'book', 'bB')(db6);
    const c6 = spaceScope(db6, P, mem(ex([], [['pi2', 'book:bB']])));
    ok(!['bB', 'hB', 'kB', 'sB', 'aB'].some((x) => inCap(c6, x)), 'livre retiré de P (son rangement authentifié) : il sort avec ses extraits, fiches, reconstructions');
  }
  // Cartes absorbées : d'après le texte recopié (lu dans le contenu de l'espace), gardées ensuite.
  {
    const db2 = structuredClone(clean);
    db2.maps.mL = { kind: 'board', bookId: '', title: 'Commun', nodes: [{ id: 'n', doc: { kind: 'draft', id: 'dA' }, text: '' }, { id: 'm', conceptId: 'cX', text: 'autre chose' }], edges: [] };
    w('m2', 'map', 'mL')(db2);
    const c2 = spaceScope(db2, P, mem());
    ok(!Object.keys(c2.maps).includes('mL'), 'carte qui désigne un élément tenu sans en recopier le texte (base seule) : pas cachée');
    const db3 = structuredClone(clean);
    db3.maps.mH = { kind: 'board', bookId: '', title: 'Commun', nodes: [{ id: 'n', conceptId: 'cX', text: 'Concept secret' }, { id: 'd', doc: { kind: 'draft', id: 'dA' }, text: 'Journal secret' }], edges: [] };
    w('m3', 'map', 'mH')(db3);
    const c3 = spaceScope(db3, P, mem());
    ok(c3.absorbed.includes('mH'), 'carte qui recopie le nom d’un concept et le titre d’un écrit tenus : absorbée');
    const created = spaceScope(db3, P, mem(ex([['m3', 'map:mH']])));
    ok(created.absorbed.includes('mH') && Object.keys(created.maps).includes('mH'), 'carte créée dans un espace ordinaire (rangement antérieur à l’absorption) : absorbée quand même');
    db3.concepts = db3.concepts.filter((c) => c.id !== 'cX');
    db3.drafts = db3.drafts.filter((d) => d.id !== 'dA');
    const after = spaceScope(db3, P, mem(none, { absorbed: new Set(c3.absorbed) }));
    ok(after.absorbed.includes('mH') && Object.keys(after.maps).includes('mH'), 'concept et écrit supprimés depuis : la carte (texte recopié) reste absorbée');
    const early = spaceScope(db3, P, mem(ex([['m3', 'map:mH']]), { absorbed: new Set(c3.absorbed) }));
    ok(early.absorbed.includes('mH'), 'carte absorbée, rangement ordinaire antérieur à l’absorption : reste absorbée');
    const shared = spaceScope(db3, P, mem(ex([['m3', 'map:mH']], [], [], ['mH']), { absorbed: new Set(c3.absorbed) }));
    ok(!shared.absorbed.includes('mH') && !Object.keys(shared.maps).includes('mH'), 'carte absorbée rangée par la personne dans un espace ordinaire : redevient commune');
  }
  // Revue 8 : partage lié au rangement créé par le geste (B1, B2) ; rangement ordinaire d'un élément tenu
  // sans partage authentifié : gardé, sans être un partage (revue 9) ; rangement tardif (version précédente) d'un élément commun : repris ;
  // texte recopié normalisé (C1) ; titre et zones d'une carte de comparaison, planche d'extraits (C2) ;
  // correspondance substantielle seulement (L1').
  {
    // B2 : rangement ordinaire forgé du livre tenu, déplacé par la personne (aucun partage noté).
    const db2 = structuredClone(clean);
    db2.workspaces.push({ id: 'wsO2', name: 'Ordinaire2' });
    db2.wsItems.push({ id: 'fb', workspaceId: 'wsO2', kind: 'book', refId: 'bB', groupId: null, order: 0 });
    ok(['bB', 'hB', 'kB'].every((x) => inCap(spaceScope(db2, P, mem()), x)), 'rangement ordinaire forgé d’un livre tenu, déplacé d’un espace ordinaire à l’autre (aucun partage) : le livre reste dans P');
    const m2 = mergeCapsule(withoutCapsule(db2, capP), capP);
    ok(m2.wsItems.some((i) => i.id === 'fb') && m2.wsItems.some((i) => i.id === 'oi1'), 'revue 9 : rangement ordinaire non authentifié d’un élément tenu gardé au déverrouillage (jamais retiré)');
    ok(['bB', 'hB', 'kB'].every((x) => inCap(spaceScope(m2, P, mem()), x)), 'revue 9 : gardé, il n’est pas un partage : le livre reste dans P');
    const m2b = structuredClone(m2);
    m2b.wsItems = m2b.wsItems.filter((i) => i.id !== 'fb');
    ok(['bB', 'hB', 'kB'].every((x) => inCap(spaceScope(m2b, P, mem()), x)), 'revue 9 : son retrait par la personne ne vaut pas geste : le livre reste dans P');
    // B1 : rangement forgé de dA dans O2 ; la personne range dA dans O (u1), puis « Annuler ».
    const db3 = structuredClone(clean);
    db3.workspaces.push({ id: 'wsO2', name: 'Ordinaire2' });
    db3.wsItems.push({ id: 'pl', workspaceId: 'wsO2', kind: 'draft', refId: 'dA', groupId: null, order: 0 });
    w('u1', 'draft', 'dA')(db3);
    ok(!inCap(spaceScope(db3, P, mem(ex([['u1', 'draft:dA']]))), 'dA'), 'écrit rangé par la personne dans O (son rangement existe) : il sort');
    ok(inCap(spaceScope(db3, P, mem()), 'dA'), 'rangements forgé et ordinaire sans geste : dA reste');
    db3.wsItems = db3.wsItems.filter((i) => i.id !== 'u1');
    ok(inCap(spaceScope(db3, P, mem(ex([['u1', 'draft:dA']]))), 'dA'), 'partage annulé (son rangement a disparu), rangement forgé du même écrit ailleurs : dA revient dans P');
    // Partage épinglé : noté dans « shareItems », vaut encore à l'ouverture suivante, épingle levée.
    const db4 = structuredClone(clean);
    w('u2', 'draft', 'dA')(db4);
    const pinnedCap = spaceScope(db4, P, mem(ex([['u2', 'draft:dA']]), { alsoIn: { dA: ['wsQ'] } }));
    ok(inCap(pinnedCap, 'dA') && JSON.stringify(pinnedCap.shareItems) === '[["u2","draft:dA"]]', 'partage épinglé (Q verrouillé) : gardé, son rangement noté dans « shareItems » avec sa nature', pinnedCap.shareItems);
    const next = spaceScope(db4, P, mem(none, { shareItems: new Map(pinnedCap.shareItems), alsoIn: { dA: ['wsQ'] }, open: new Set([P, 'wsQ']) }));
    ok(!inCap(next, 'dA'), 'ouverture suivante, Q ouvert : le partage authentifié vaut, dA sort');
    // Revue 9 : partage gardé d'une AUTRE capsule (Q contient aussi dA ; le partage fait dans P vaut pour Q).
    const fromOther = spaceScope(db4, P, mem(none, { shareItems: new Map([['u2', 'draft:dA']]), alsoIn: {}, open: new Set([P]) }));
    ok(!inCap(fromOther, 'dA'), 'revue 9 : partage gardé authentifié par une autre capsule, rangement présent : dA sort ici aussi');
    const stillPinned = spaceScope(db4, P, mem(none, { shareItems: new Map([['u2', 'draft:dA']]), alsoIn: { dA: ['wsQ'] }, open: new Set([P]) }));
    ok(inCap(stillPinned, 'dA') && JSON.stringify(stillPinned.shareItems) === '[["u2","draft:dA"]]', 'revue 9 : honoré, mais l’autre espace qui le contient est verrouillé : gardé, et noté ici aussi');
    // Revue 9 : un rangement authentifié réécrit dans db.json vers un autre élément ne compte pas.
    const db4b = structuredClone(db4);
    db4b.wsItems.find((i) => i.id === 'u2').kind = 'book';
    db4b.wsItems.find((i) => i.id === 'u2').refId = 'bB';
    const retarget = spaceScope(db4b, P, mem(none, { shareItems: new Map([['u2', 'draft:dA']]) }));
    ok(['bB', 'hB', 'kB', 'dA'].every((x) => inCap(retarget, x)), 'revue 9 : partage gardé dont le rangement désigne maintenant un autre élément (base modifiée) : rien ne sort');
    // Revue 9 (U2) : la personne range dans P ouvert un écrit COMMUN déjà rangé dans O : il reste commun.
    const db9 = structuredClone(clean);
    db9.drafts.push({ id: 'dZ', title: 'Commun Z' });
    w('oz', 'draft', 'dZ')(db9);
    db9.wsItems.push({ id: 'pz', workspaceId: P, kind: 'draft', refId: 'dZ', groupId: null, order: 9 });
    const u2 = spaceScope(db9, P, mem());
    ok(!inCap(u2, 'dZ') && u2.shared.includes('dZ'), 'revue 9 (U2) : écrit commun rangé dans P, déjà dans O : reste commun, noté partagé', u2.shared);
    const u2next = spaceScope(db9, P, mem(none, { shared: new Set(u2.shared) }));
    ok(!inCap(u2next, 'dZ') && u2next.shared.includes('dZ'), 'revue 9 (U2) : à l’ouverture suivante (liste authentifiée) : toujours commun');
    const db9b = structuredClone(db9);
    db9b.wsItems = db9b.wsItems.filter((i) => i.id !== 'oz');
    ok(inCap(spaceScope(db9b, P, mem()), 'dZ'), 'revue 9 (U2) : retiré de O par la personne, il n’est plus que dans P : chiffré avec P');
    // Revue 9 : une épingle (autre capsule verrouillée ou douteuse) ne tire jamais un élément commun dans P.
    ok(!pinnedOf({ held: heldK, alsoIn: { dZ: ['wsQ'], dA: ['?'] }, open: new Set([P]) }).has('dZ') && pinnedOf({ held: heldK, alsoIn: { dA: ['?'] }, open: new Set([P]) }).has('dA'), 'revue 9 : épingle : seulement ce que P tient');
    ok(!inCap(spaceScope(db9, P, mem(none, { alsoIn: { dZ: ['?'] } })), 'dZ'), 'revue 9 : capsule voisine douteuse qui citerait un écrit commun : il reste commun');
    // Rangement tardif : élément commun rangé dans P l'espace verrouillé (bd0055e) : repris ; forgé : écarté.
    const db5 = structuredClone(clean);
    db5.drafts.push({ id: 'dC', title: 'Commun' });
    db5.wsItems.push({ id: 'late', workspaceId: P, kind: 'draft', refId: 'dC', groupId: null, order: 9 }, { id: 'evil', workspaceId: P, kind: 'study', refId: 'bB', groupId: null, order: 9 }, { id: 'dup', workspaceId: P, kind: 'draft', refId: 'dA', groupId: null, order: 9 });
    const late = lateEntries(db5, capP).map((i) => i.id);
    const fe5 = foreignEntries(db5, capP).map((i) => i.id);
    ok(late.join() === 'late' && fe5.sort().join() === 'dup,evil', 'rangement de P absent de la capsule : repris s’il range un élément commun ; écarté s’il nomme un élément tenu ou absent', { late, fe5 });
    const m5 = mergeCapsule(withoutCapsule(db5, capP), capP);
    ok(m5.wsItems.some((i) => i.id === 'late') && !m5.wsItems.some((i) => i.id === 'evil' || i.id === 'dup') && inCap(spaceScope(m5, P, mem()), 'dC'), 'repris au déverrouillage : l’élément commun (rangé nulle part ailleurs) entre dans P');
    // Revue 9 (D) : rangement tardif d'un élément commun aussi rangé dans O : repris, il reste commun (3.62).
    const db5b = structuredClone(db5);
    w('oc', 'draft', 'dC')(db5b);
    const m5b = mergeCapsule(withoutCapsule(db5b, capP), capP);
    const d5 = spaceScope(m5b, P, mem());
    ok(m5b.wsItems.some((i) => i.id === 'late') && m5b.wsItems.some((i) => i.id === 'oc') && !inCap(d5, 'dC') && d5.shared.includes('dC'), 'revue 9 (D) : rangement tardif d’un écrit commun aussi dans O : les deux rangements gardés, il reste commun');
    // Revue 10 (déplacement d'un espace chiffré à un autre, P et Q ouverts) : livre bB (fiche commune sur lui
    // rangée dans O) ; écrit dA avec un rangement ordinaire forgé. Retirés de P (geste), rangés dans Q.
    const Q = 'wsQ';
    const dbT = structuredClone(clean);
    dbT.studies.push({ id: 'sC', bookId: 'bB', title: 'Fiche commune' });
    w('osc', 'study', 'sC')(dbT);
    w('evilA', 'draft', 'dA')(dbT);
    dbT.wsItems = dbT.wsItems.filter((i) => i.id !== 'pi1' && i.id !== 'pi2');
    dbT.wsItems.push({ id: 'pi1', workspaceId: Q, kind: 'draft', refId: 'dA', groupId: null, order: 0 }, { id: 'pi2', workspaceId: Q, kind: 'book', refId: 'bB', groupId: null, order: 1 });
    const gone = ex([], [['pi1', 'draft:dA'], ['pi2', 'book:bB']]);
    const qMem = (extra = {}) => ({ ids: new Set(), entries: new Set(), sticky: { held: new Set(), shared: new Set(), exits: ex([], [], ['pi1', 'pi2']), ranged: new Set(), alsoIn: {}, open: new Set([P, Q]), ...extra } });
    for (const order of [[P, Q], [Q, P]]) {
      const memories = new Map([[P, mem(gone, { open: new Set([P, Q]) })], [Q, qMem()]]);
      const sp = splitDb(dbT, order, memories);
      const mainTxt = JSON.stringify(sp.main);
      ok(!/Livre secret|note secrète|Journal secret/.test(mainTxt) && inCap(sp.capsules[Q], 'bB') && inCap(sp.capsules[Q], 'hB') && inCap(sp.capsules[Q], 'dA'), `revue 10 : déplacé de P vers Q (ordre ${order.join(',')}) : chiffré dans Q, jamais commun (fiche commune, rangement forgé)`, { q: [...capsuleHeld(sp.capsules[Q])] });
      ok(sp.transfers[Q].has('book:bB') && sp.transfers[Q].has('draft:dA') && sp.capsules[Q].stuck.includes('bB') && sp.capsules[Q].stuck.includes('dA'), `revue 10 : (ordre ${order.join(',')}) reçu noté (tenu pour la session, et pas signalé à l’ouverture suivante)`, sp.capsules[Q].stuck);
    }
    // P verrouillé ensuite : Q le tient encore (reçu noté), tant qu'il le range.
    const qAlone = qMem({ adopted: new Set(['book:bB', 'draft:dA']) });
    const dbQ = withoutCapsule(dbT, splitDb(dbT, [P, Q], new Map([[P, mem(gone, { open: new Set([P, Q]) })], [Q, qAlone]])).capsules[P]);
    const spQ = splitDb(dbQ, [Q], new Map([[Q, qAlone]]));
    ok(inCap(spQ.capsules[Q], 'bB') && inCap(spQ.capsules[Q], 'dA') && !/Livre secret|Journal secret/.test(JSON.stringify(spQ.main)), 'revue 10 : P verrouillé ensuite : Q garde ce qu’il a reçu');
    // Témoin : partagé par la personne (geste sur le rangement ordinaire) : il sort, même rangé dans Q.
    const shareMem = new Map([[P, mem(ex([['evilA', 'draft:dA']], [['pi1', 'draft:dA']]), { open: new Set([P, Q]) })], [Q, qMem({ exits: ex([['evilA', 'draft:dA']], [], ['pi1']) })]]);
    ok(!inCap(splitDb(dbT, [P, Q], shareMem).capsules[Q], 'dA'), 'revue 10 : témoin : rangé par la personne dans O (partage) : dA sort, Q ne le retient pas');
    // Revue 10 (F2) : entrée de journal d'un geste sur le rangement ordinaire (forgé) d'un élément tenu, au
    // titre de l'élément, dont les changements ne portent que l'identifiant du rangement : suit P.
    const dbJ = structuredClone(clean);
    w('evilJ', 'draft', 'dA')(dbJ);
    dbJ.activity.push({ id: 'act1', at: 1, action: 'update', kind: 'wsItem', refId: 'evilJ', bookId: null, title: 'Journal secret', summary: 'Déplacé dans « G »', changes: [{ col: 'wsItems', id: 'evilJ', before: { id: 'evilJ', groupId: null }, after: { id: 'evilJ', groupId: 'g1' } }] });
    dbJ.activity.push({ id: 'act2', at: 2, action: 'update', kind: 'wsItem', refId: 'oi1', bookId: null, title: 'Partagé', summary: 'Déplacé', changes: [] });
    const spJ = splitDb(dbJ, [P], new Map([[P, mem()]]));
    ok(spJ.capsules[P].activity.some((e) => e.id === 'act1') && !JSON.stringify(spJ.main).includes('Journal secret') && spJ.main.activity.some((e) => e.id === 'act2'), 'revue 10 (F2) : journal d’un geste sur un rangement ordinaire d’un élément tenu : dans la capsule ; celui d’un élément commun reste commun');
    // Revue 10 (U3) : rangement en attente repris quand l'élément nommé est là (son espace ouvert).
    const { resolvablePending, knownId } = await import(path.join(ROOT, 'src/lib/spaces.ts'));
    const yItem = { id: 'yP', workspaceId: P, kind: 'draft', refId: 'dY', groupId: null, order: 9 };
    ok(resolvablePending(clean, capP, [yItem]).length === 0 && !knownId(clean, 'dY'), 'revue 10 (U3) : élément nommé absent (espace qui le contient verrouillé) : en attente');
    const dbY = structuredClone(clean);
    dbY.drafts.push({ id: 'dY', title: 'Y de Q' });
    ok(resolvablePending(dbY, capP, [yItem]).map((i) => i.id).join() === 'yP', 'revue 10 (U3) : l’élément nommé est là : repris');
    ok(resolvablePending(dbY, capP, [{ ...yItem, id: 'dupA', refId: 'dA' }, { ...yItem, id: 'stA', kind: 'study', refId: 'dA' }]).length === 0, 'revue 10 : élément que P garde, ou autre nature : jamais repris');
    // C1 : nom de concept avec espace insécable et double espace ; carte-concept faite comme conceptNode.
    const db6 = structuredClone(clean);
    db6.concepts[0] = { ...db6.concepts[0], name: 'Kant : la  Morale' };
    db6.maps.mN = { kind: 'board', bookId: '', title: 'Commun', nodes: [{ id: 'n', conceptId: 'cX', text: 'Kant : la morale — DÉFINITION' }], edges: [] };
    w('mn', 'map', 'mN')(db6);
    ok(spaceScope(db6, P, mem()).absorbed.includes('mN'), 'concept au nom avec espace insécable (texte de la carte nettoyé) : carte absorbée');
    ok(copiesText('Café crème', 'Café crème') && copiesText('KANT : LA MORALE', 'Kant : la morale'), 'comparaison : NFC, blancs Unicode, casse');
    // L1' : une lettre ou un mot court ne suffit pas.
    const db7 = structuredClone(clean);
    db7.maps.mE = { kind: 'board', bookId: '', title: 'Commun', nodes: [{ id: 'n', conceptId: 'cX', text: 'e' }, { id: 'm', highlightId: 'hB', text: 'note' }], edges: [] };
    w('me', 'map', 'mE')(db7);
    ok(!spaceScope(db7, P, mem()).absorbed.includes('mE'), 'carte dont les cartes ne portent qu’une lettre ou un mot court du libellé : pas absorbée');
    ok(copiesText('ote secr', 'une note secrète tronquée') === false && copiesText('une note secrète tronq', 'une note secrète tronquée') === true, 'extrait tronqué substantiel : oui ; fragment court : non');
    // C2 : carte de comparaison (titre « Nom / Nom », zones au nom court) et planche d'extraits du livre.
    const db8 = structuredClone(clean);
    db8.books[0] = { ...db8.books[0], author: 'Jean Auteurissime' };
    db8.maps.mC = { kind: 'board', bookId: '', bookIds: [], title: 'Auteurissime / Commun', zones: [{ id: 'z', title: 'Auteurissime' }], nodes: [], edges: [] };
    db8.maps.mP = { kind: 'board', bookId: '', bookIds: ['bB'], title: 'Planche', nodes: [{ id: 'h', highlightId: 'hB', text: '' }], edges: [] };
    db8.maps.mK = { kind: 'board', bookId: '', bookIds: ['bX'], title: 'Livre commun', nodes: [{ id: 'h', highlightId: 'hB', text: '' }], edges: [] };
    w('mc', 'map', 'mC')(db8);
    w('mp', 'map', 'mP')(db8);
    w('mk', 'map', 'mK')(db8);
    const c8 = spaceScope(db8, P, mem());
    ok(c8.absorbed.includes('mC') && c8.absorbed.includes('mP'), 'carte de comparaison (titre et zone au nom court du livre tenu) et planche d’extraits du livre : absorbées', c8.absorbed);
    ok(!c8.absorbed.includes('mK'), 'planche d’un livre commun qui cite un extrait tenu, sans en recopier le texte : pas absorbée');
  }
  // Élément que contient un AUTRE espace chiffré (Q), rangé par P, rangement ordinaire présent à
  // l'ouverture : jamais noté partagé ; partage de la personne alors que Q verrouillé le cite : gardé.
  {
    const db2 = structuredClone(clean);
    db2.drafts.push({ id: 'dQ', title: 'De Q' });
    db2.wsItems.push({ id: 'pq', workspaceId: P, kind: 'draft', refId: 'dQ', groupId: null, order: 7 });
    w('oq', 'draft', 'dQ')(db2);
    const c2 = spaceScope(db2, P, mem(none, { alsoIn: { dQ: ['wsQ'] }, held: new Set([...heldK, 'draft:dQ']) }));
    ok(!c2.shared.includes('dQ') && inCap(c2, 'dQ'), 'cité par un autre espace chiffré, rangement ordinaire présent à l’ouverture : jamais noté partagé, gardé');
    const c3 = spaceScope(db2, P, mem(ex([['oq', 'draft:dQ']]), { alsoIn: { dQ: ['wsQ'] }, held: new Set([...heldK, 'draft:dQ']) }));
    ok(!c3.shared.includes('dQ') && inCap(c3, 'dQ'), 'partagé par la personne, Q verrouillé le cite : gardé dans P, pas noté partagé');
  }
  // Gestes : ne valent que pour un espace déjà ouvert quand ils sont faits (un élément commun forgé avec
  // l'identifiant d'un élément tenu, rangé pendant que P est verrouillé, n'emporte rien à son ouverture).
  {
    const wss = [{ id: P, name: 'Privé', encrypted: true }, { id: 'wsO', name: 'Ordinaire' }];
    X.noteShare(wss, 'wsO', 'draft', 'dA', 'iA');
    X.exitsOpened(P);
    ok(!X.exitsFor(P).shares.has('iA'), 'geste fait avant l’ouverture de P : ne vaut pas pour P');
    X.noteShare(wss, 'wsO', 'draft', 'dA', 'iA');
    X.noteShare(wss, P, 'draft', 'dB', 'iB');
    X.noteRemoval(wss, 'wsO', 'iC', 'draft', 'dC');
    X.noteRemoval(wss, P, 'iD', 'draft', 'dD');
    X.noteEntry(wss, P, 'iE');
    X.noteEntry(wss, 'wsO', 'iF');
    const e = X.exitsFor(P);
    ok(e.shares.get('iA') === 'draft:dA' && !e.shares.has('iB') && ![...e.shares.values()].includes('draft:dB') && !e.removals.has('iC') && e.removals.get('iD') === 'draft:dD' && e.entries.has('iE') && !e.entries.has('iF'), 'P ouvert : partage (lié au rangement créé) et retrait notés avec la nature et le rangement ; rien d’autre', { s: [...e.shares], r: [...e.removals], e: [...e.entries] });
    X.noteShare(wss, 'wsO', 'map', 'mZ', 'iZ');
    X.noteAbsorbed(P, ['mZ']);
    ok(!X.exitsFor(P).released.has('mZ'), 'carte rangée dans un espace ordinaire puis absorbée : ce rangement ne la libère pas');
    X.noteAbsorbed(P, ['mZ']);
    X.noteShare(wss, 'wsO', 'map', 'mZ', 'iZ');
    ok(X.exitsFor(P).released.has('mZ'), 'carte absorbée puis rangée par la personne dans un espace ordinaire : libérée');
    X.forgetExits(P, false);
    ok(!X.exitsFor(P).shares.size && !X.exitsFor(P).removals.size && !X.exitsFor(P).released.size, 'P verrouillé (plus aucun espace ouvert) : aucun geste ne vaut plus');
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
// Cadenas « Élément chiffré » (src/lib/lockedRefs.ts) : tenu par un espace verrouillé ou supprimé ?
{
  const { lockedRef, plainTraceOf } = await import(path.join(ROOT, 'src/lib/lockedRefs.ts'));
  const base = { locked: ['P'], trash: [], activity: [], owners: {} };
  ok(lockedRef('concept', 'k1', { ...base, locked: [] }) === null, 'cadenas : aucun espace verrouillé, rien');
  ok(lockedRef('concept', 'k1', base)?.wsId === 'P', 'cadenas : concept absent, un seul espace verrouillé : proposé');
  ok(lockedRef('highlight', 'h1', { ...base, locked: ['P', 'Q'] })?.wsId === null, 'cadenas : deux espaces verrouillés, extrait sans indice : cadenas sans espace');
  ok(lockedRef('book', 'b1', base) === null, 'cadenas : livre sans espace dans la base (spaceOwners) : supprimé, pas de cadenas');
  ok(lockedRef('book', 'b1', { ...base, locked: ['P', 'Q'], owners: { b1: 'Q' } })?.wsId === 'Q', 'cadenas : livre attribué à Q verrouillé : Q proposé');
  ok(lockedRef('draft', 'd1', { ...base, owners: { d1: 'R' } }) === null, 'cadenas : écrit attribué à un espace qui n’est pas verrouillé : rien');
  const trash = [{ id: 't', kind: 'concept', refId: 'k1', title: '', detail: '', bookId: null, deletedAt: 1, changes: [{ col: 'highlights', id: 'h2', before: {}, after: null }], files: [] }];
  ok(lockedRef('concept', 'k1', { ...base, trash }) === null && lockedRef('highlight', 'h2', { ...base, trash }) === null, 'cadenas : élément dans la corbeille en clair (lui ou avec ce qui l’a emporté) : supprimé');
  ok(lockedRef('book', 'b1', { ...base, owners: { b1: 'P' }, activity: [{ id: 'a', refId: 'b1' }] }) === null, 'cadenas : entrée du journal en clair sur l’élément : il n’est tenu par aucun espace');
  ok(!plainTraceOf('x', trash, []) && lockedRef('concept', '', base) === null && lockedRef('concept', '__proto__', { ...base, owners: {} })?.wsId === 'P', 'cadenas : identifiants sans trace ; vide : rien');
}
console.log(process.exitCode ? '\nDes vérifications ont échoué.' : '\nToutes les vérifications sont passées.');
process.exit(process.exitCode || 0);
