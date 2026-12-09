// Espaces chiffrés : ce qui appartient à un espace, et comment la base se partage entre le fichier
// commun et la « capsule » de chaque espace (scellée par le processus principal, electron/spaces.cjs).
//
// Appartient à un espace chiffré ce qui n'est QUE dans cet espace : ses groupes et ses rangements, les
// écrits, plans, cartes, reconstructions et fiches qui n'y sont rangés nulle part ailleurs, les livres
// qui ne sont que là (avec leurs extraits, notes, signets, carte, fiches), les concepts qui ne servent
// qu'à ce contenu, et les traces qui en parlent (corbeille, journal, versions de cartes, cartes de
// révision). Un livre aussi rangé dans un autre espace reste commun.
//
// Verrouillé, ce contenu n'est pas dans la mémoire de l'interface : la recherche, la révision et le
// journal ne peuvent pas le montrer. Fonctions pures : tout se teste sans l'app.
import type { ArgumentMap, Database, PlanNode } from './types';

export interface Capsule {
  v: 1;
  wsId: string;
  books: Database['books'];
  highlights: Database['highlights'];
  concepts: Database['concepts'];
  maps: Database['maps'];
  arguments: Database['arguments'];
  studies: Database['studies'];
  plans: Database['plans'];
  drafts: Database['drafts'];
  cards: Database['cards'];
  groups: Database['groups'];
  wsItems: Database['wsItems'];
  bookmarks: Database['bookmarks'];
  trash: Database['trash'];
  activity: Database['activity'];
  mapVersions: NonNullable<Database['mapVersions']>;
  /**
   * Dictionnaire personnel de l'espace : mots ajoutés en rédigeant un de ses écrits (correcteur). Gardés
   * ici, chiffrés avec le reste, jamais dans le dictionnaire commun (localStorage, en clair).
   * Absent des capsules écrites avant la version qui l'a introduit.
   */
  dictionary?: string[];
  /**
   * Écrits et livres que l'espace range mais ne contient pas, parce que la personne les a aussi rangés
   * dans un espace ordinaire (ils sont communs) : liste authentifiée (dans la capsule scellée), seule à
   * pouvoir lever la protection « rangé dans un espace chiffré » de leurs fichiers (processus des secrets).
   * Absent des capsules écrites avant la version qui l'a introduit.
   */
  shared?: string[];
  /**
   * Éléments que la capsule contient alors que la base commune les relie à du contenu hors de l'espace
   * (voir SpaceSticky) : gardés tels quels, notés pour ne prévenir la personne qu'une fois (à l'ouverture
   * qui suit, seul ce qui n'est pas dans cette liste est signalé).
   */
  stuck?: string[];
  /**
   * Cartes communes absorbées parce qu'elles copient le texte d'un élément de l'espace (carte-concept,
   * carte d'extrait, carte-document) : chiffrées avec lui, sans être « tenues » (elles redeviennent
   * communes quand elles ne le citent plus).
   */
  absorbed?: string[];
  /**
   * Éléments que la personne a retirés de l'espace alors qu'un autre espace chiffré, verrouillé, les
   * cite (épinglés : gardés ici) : leur retrait est un geste noté, authentifié, qui vaut encore aux
   * ouvertures suivantes (l'élément sort dès que plus rien ne l'épingle, ou passe à l'autre espace).
   */
  left?: string[];
}
/** Mots du dictionnaire d'une capsule : bornés (texte venu du disque). */
export const MAX_SPACE_WORDS = 5000;
/** Mot gardé dans le dictionnaire d'un espace : même règle à l'ajout (addSpaceWord) et à la relecture. */
export const isSpaceWord = (x: unknown): x is string => typeof x === 'string' && x.length > 0 && x.length <= 100;

const ARRAYS = ['books', 'highlights', 'concepts', 'arguments', 'studies', 'plans', 'drafts', 'cards', 'groups', 'wsItems', 'bookmarks', 'trash', 'activity', 'mapVersions'] as const;

const planRefs = (nodes: PlanNode[], out: { highlight: Set<string>; concept: Set<string>; argument: Set<string> }) => {
  for (const n of nodes ?? []) {
    for (const it of n.items ?? []) {
      const r = it.ref;
      if (r.kind === 'highlight' || r.kind === 'concept' || r.kind === 'argument') out[r.kind].add(r.id);
    }
    planRefs(n.children ?? [], out);
  }
};
const mapBooks = (key: string, m: ArgumentMap): string[] => {
  const out: string[] = [];
  if ((m.kind ?? 'book') === 'book') out.push(key);
  if (m.bookId) out.push(m.bookId);
  for (const b of m.bookIds ?? []) out.push(b);
  return out;
};
/**
 * Un enregistrement d'une entrée de corbeille ou de journal (avant, après) désigne un élément de `ids`, à
 * n'importe quelle profondeur raisonnable (rangement, extrait étiqueté d'un concept, carte qui le pose…) :
 * l'entrée peut porter son titre ou son nom (« Concept « … » associé ») et le suit dans la capsule.
 */
const refersDeep = (changes: unknown, ids: Set<string>): boolean => {
  if (!Array.isArray(changes) || !ids.size) return false;
  const seen = (x: unknown, depth: number): boolean => {
    if (typeof x === 'string') return ids.has(x);
    if (!x || typeof x !== 'object' || depth > 5) return false;
    for (const v of Array.isArray(x) ? x : Object.values(x as Record<string, unknown>)) if (seen(v, depth + 1)) return true;
    return false;
  };
  return changes.some((c) => !!c && typeof c === 'object' && (seen((c as { before?: unknown }).before, 0) || seen((c as { after?: unknown }).after, 0)));
};
/** Mentionne l'espace (rangement ou groupe de cet espace) : entrée de corbeille ou de journal. */
const mentions = (changes: unknown, wsId: string): boolean =>
  Array.isArray(changes) &&
  changes.some((c) => [c?.before, c?.after].some((x) => x && typeof x === 'object' && ((x as { workspaceId?: unknown }).workspaceId === wsId || (x as { id?: unknown }).id === wsId)));

/**
 * Mémoire d'un espace ouvert : ce qui a été dans sa capsule (`ids`), et ses traces (`entries` : corbeille,
 * journal, versions de cartes). Une trace suit ce dont elle parle ; or un élément supprimé n'existe plus,
 * et sans cette mémoire sa trace (titre, contenu d'avant) repartirait en clair dans la base commune.
 */
export interface SpaceMemory {
  ids: Set<string>;
  entries: Set<string>;
  /** Espace ouvert : voir SpaceSticky. */
  sticky?: SpaceSticky;
}
/**
 * Ce qu'une capsule authentifiée contient (`held`, à l'ouverture) RESTE dans l'espace — fichier, titre,
 * extraits, notes, traces — quelles que soient les relations de la base commune (en clair sur le disque,
 * modifiable sans mot de passe) : rangement dans un espace ordinaire, fiche, reconstruction ou carte qui
 * cite un livre, plan qui cite un écrit, extrait ou carte qui cite un concept, enregistrement remis par la
 * corbeille, « Annuler » ou « Rétablir ». Il n'en sort que par un geste de sortie de la personne, l'espace
 * ouvert (`exits` : voir src/lib/spaceExits.ts, liste fermée) : ranger CET élément dans un espace
 * ordinaire, le retirer de l'espace chiffré, ou retirer le chiffrement de l'espace. Il emporte alors ce
 * qui lui appartient (extraits, carte, fiches d'un livre…), parmi ce que la capsule contient aussi.
 * Une relation de la base commune vers un élément tenu reste dans la base : elle ne se voit que l'espace
 * ouvert (verrouillé, l'élément n'est pas dans l'interface). `stuck` (sortie) : éléments tenus que ces
 * relations auraient fait sortir. `shared` : partages authentifiés (capsule) à l'ouverture.
 * `alsoIn` : élément de la capsule qu'un AUTRE espace chiffré cite (d'après sa capsule, ou capsule
 * illisible ou invérifiable : elle est supposée tout citer) ; tant que cet espace est verrouillé (`open` :
 * espaces ouverts), l'élément reste dans celui-ci, même retiré par la personne.
 */
export interface SpaceSticky {
  held: Set<string>;
  shared: Set<string>;
  exits: () => { shares: Set<string>; removals: Set<string> };
  alsoIn?: Record<string, string[]>;
  open?: Set<string>;
  /** Retraits notés dans la capsule (voir Capsule.left). */
  left?: Set<string>;
}
/** Éléments que contient une capsule (identifiants), sans les cartes absorbées. */
export function capsuleHeld(c: Capsule): Set<string> {
  const out = new Set<string>();
  for (const k of ['books', 'highlights', 'concepts', 'arguments', 'studies', 'plans', 'drafts', 'cards'] as const) for (const x of c[k] as { id: string }[]) out.add(x.id);
  for (const k of Object.keys(c.maps)) out.add(k);
  for (const k of c.absorbed ?? []) out.delete(k);
  return out;
}
/** Éléments gardés dans l'espace parce qu'un autre espace chiffré, verrouillé, les cite (voir SpaceSticky). */
export function pinnedOf(g: SpaceSticky | undefined): Set<string> {
  const out = new Set<string>();
  if (!g?.alsoIn) return out;
  for (const [id, ws] of Object.entries(g.alsoIn)) if (ws.some((w) => !g.open?.has(w))) out.add(id);
  return out;
}
/**
 * Ce qu'emportent les éléments que la personne fait sortir (`gestures`) : eux, s'ils sont tenus, et ce qui
 * leur appartient parmi les éléments tenus (relations lues dans la capsule, pas dans la base commune :
 * un élément commun nommé par un geste n'emporte rien).
 */
function exitClosure(db: Database, held: Set<string>, gestures: Set<string>): Set<string> {
  const out = new Set<string>();
  const queue: string[] = [];
  const add = (id: string | null | undefined) => {
    if (id && held.has(id) && !out.has(id)) {
      out.add(id);
      queue.push(id);
    }
  };
  for (const g of gestures) add(g);
  while (queue.length) {
    const id = queue.pop()!;
    if (db.books.some((b) => b.id === id)) {
      for (const h of db.highlights) if (h.bookId === id) add(h.id);
      if (db.maps[id]) add(id);
      for (const st of db.studies) if (st.bookId === id) add(st.id);
      for (const a of db.arguments) if (a.bookId === id) add(a.id);
      for (const c of db.cards) if (c.bookId === id) add(c.id);
    }
    const h = db.highlights.find((x) => x.id === id);
    if (h) {
      for (const c of h.conceptIds ?? []) add(c);
      for (const c of db.cards) if (c.highlightId === id) add(c.id);
    }
    if (db.studies.some((x) => x.id === id)) for (const [k, m] of Object.entries(db.maps)) if (m.kind === 'movement' && m.studyId === id) add(k);
    const p = db.plans.find((x) => x.id === id);
    if (p) {
      add(p.draftId);
      const r = { highlight: new Set<string>(), concept: new Set<string>(), argument: new Set<string>() };
      planRefs(p.parts, r);
      for (const c of r.concept) add(c);
    }
    const m = db.maps[id];
    if (m) for (const n of m.nodes ?? []) add(n.conceptId);
    if (db.concepts.some((c) => c.id === id)) for (const c of db.cards) if (c.conceptId === id) add(c.id);
  }
  return out;
}
export function rememberCapsule(c: Capsule, into: SpaceMemory = { ids: new Set(), entries: new Set() }): SpaceMemory {
  for (const k of ['books', 'highlights', 'concepts', 'arguments', 'studies', 'plans', 'drafts', 'cards', 'groups', 'wsItems'] as const) for (const x of c[k] as { id: string }[]) into.ids.add(x.id);
  for (const k of Object.keys(c.maps)) into.ids.add(k);
  for (const e of [...c.trash, ...c.activity] as { id: string; refId?: string | null; refIds?: string[]; changes?: { id?: string }[] }[]) {
    into.entries.add(e.id);
    if (e.refId) into.ids.add(e.refId);
    for (const r of e.refIds ?? []) into.ids.add(r);
    for (const ch of Array.isArray(e.changes) ? e.changes : []) if (ch && typeof ch.id === 'string') into.ids.add(ch.id);
  }
  for (const v of c.mapVersions) into.entries.add(v.id);
  return into;
}

/** Ce qui appartient en propre à l'espace `wsId` (voir l'en-tête). `memory` : voir SpaceMemory. */
export function spaceScope(db: Database, wsId: string, memory?: SpaceMemory): Capsule {
  const wsItems = db.wsItems.filter((i) => i.workspaceId === wsId);
  const groups = db.groups.filter((g) => g.workspaceId === wsId);
  // « Ailleurs » = dans un espace NON chiffré. Les rangements d'un autre espace chiffré ne comptent pas :
  // verrouillé, il est invisible, et l'appartenance ne doit pas dépendre de ce qui est déverrouillé
  // (sinon un contenu scellé reviendrait en clair dès que deux espaces chiffrés sont ouverts ensemble).
  const sealed = new Set(db.workspaces.filter((w) => w.encrypted).map((w) => w.id));
  const g = memory?.sticky;
  const plainItems = db.wsItems.filter((i) => i.workspaceId !== wsId && !sealed.has(i.workspaceId));
  const elsewhere = new Set(plainItems.map((i) => `${i.kind}:${i.refId}`));
  const mine = (kind: string) => new Set(wsItems.filter((i) => i.kind === kind && !elsewhere.has(`${kind}:${i.refId}`)).map((i) => i.refId));

  const plans = mine('plan');
  const drafts = mine('draft');
  const args = mine('argument');
  const studies = mine('study');
  const maps = mine('map');
  const books = mine('book');
  const pinned = pinnedOf(g);
  for (const id of pinned) {
    if (db.drafts.some((d) => d.id === id)) drafts.add(id);
    if (db.books.some((b) => b.id === id)) books.add(id);
  }

  // Un livre dont dépend un élément rangé dans un autre espace reste commun (s'il n'est pas tenu).
  const neededElsewhere = new Set<string>();
  for (const i of plainItems) {
    if (i.kind === 'study') {
      const st = db.studies.find((x) => x.id === i.refId);
      if (st) neededElsewhere.add(st.bookId);
    } else if (i.kind === 'argument') {
      const a = db.arguments.find((x) => x.id === i.refId);
      if (a?.bookId) neededElsewhere.add(a.bookId);
    } else if (i.kind === 'map') {
      const m = db.maps[i.refId];
      if (m) for (const b of mapBooks(i.refId, m)) neededElsewhere.add(b);
    }
  }
  for (const b of [...books]) if (neededElsewhere.has(b) && !pinned.has(b)) books.delete(b);

  // Tenu par la capsule : reste, sauf geste de sortie (voir SpaceSticky).
  const stuck = new Set<string>();
  const left = new Set<string>();
  let exits = new Set<string>();
  let shares = new Set<string>();
  const stick = (set: Set<string>, exists: (id: string) => boolean) => {
    if (!g) return;
    for (const id of g.held) {
      if (set.has(id) || exits.has(id) || !exists(id)) continue;
      set.add(id);
      stuck.add(id);
    }
  };
  const inList = <T extends { id: string }>(list: T[]) => {
    const ids = new Set(list.map((y) => y.id));
    return (id: string) => ids.has(id);
  };
  if (g) {
    const x = g.exits();
    shares = x.shares;
    // Retraits notés dans la capsule : valent encore, sauf élément rangé de nouveau dans l'espace.
    const rangedHere = new Set(wsItems.map((i) => i.refId));
    for (const id of [...x.removals, ...(g.left ?? [])]) if (!rangedHere.has(id) && pinned.has(id) && g.held.has(id)) left.add(id);
    exits = exitClosure(db, g.held, new Set([...x.shares, ...x.removals, ...[...(g.left ?? [])].filter((id) => !rangedHere.has(id))]));
    for (const id of pinned) exits.delete(id);
    stick(plans, inList(db.plans));
  }
  // L'écrit d'un plan de l'espace le suit, s'il n'est rangé nulle part ailleurs.
  for (const p of db.plans) if (plans.has(p.id) && p.draftId && !elsewhere.has(`draft:${p.draftId}`) && !db.plans.some((q) => q.id !== p.id && !plans.has(q.id) && q.draftId === p.draftId)) drafts.add(p.draftId);
  // Chaque élément tenu est ajouté (et noté « stuck ») seulement après ce que l'espace en tire de lui-même :
  // n'est signalé que ce qui serait sorti par les seules relations de la base.
  stick(drafts, inList(db.drafts));
  stick(books, inList(db.books));

  // Ce qui part avec un livre de l'espace : sa carte, ses fiches et reconstructions non rangées ailleurs.
  for (const b of books) if (db.maps[b]) maps.add(b);
  for (const s of db.studies) if (books.has(s.bookId) && !elsewhere.has(`study:${s.id}`)) studies.add(s.id);
  for (const a of db.arguments) if (a.bookId && books.has(a.bookId) && !elsewhere.has(`argument:${a.id}`)) args.add(a.id);
  stick(studies, inList(db.studies));
  stick(args, inList(db.arguments));
  for (const [k, m] of Object.entries(db.maps)) if (m.kind === 'movement' && m.studyId && studies.has(m.studyId) && !elsewhere.has(`map:${k}`)) maps.add(k);
  stick(maps, (id) => !!db.maps[id]);

  const highlights = new Set(db.highlights.filter((h) => books.has(h.bookId)).map((h) => h.id));
  stick(highlights, inList(db.highlights));

  // Concepts : ceux que le contenu de l'espace utilise et que rien d'autre n'utilise.
  const used = new Set<string>();
  const usedOutside = new Set<string>();
  for (const h of db.highlights) for (const c of h.conceptIds ?? []) (highlights.has(h.id) ? used : usedOutside).add(c);
  for (const [k, m] of Object.entries(db.maps)) for (const n of m.nodes ?? []) if (n.conceptId) (maps.has(k) ? used : usedOutside).add(n.conceptId);
  for (const p of db.plans) {
    const r = { highlight: new Set<string>(), concept: new Set<string>(), argument: new Set<string>() };
    planRefs(p.parts, r);
    for (const c of r.concept) (plans.has(p.id) ? used : usedOutside).add(c);
  }
  const concepts = new Set<string>();
  for (const c of db.concepts) {
    const senseBooks = (c.senses ?? []).map((s) => s.bookId).filter((b): b is string => !!b);
    const inSpace = used.has(c.id) || senseBooks.some((b) => books.has(b));
    if (!inSpace || usedOutside.has(c.id) || senseBooks.some((b) => !books.has(b))) continue;
    if ((c.links ?? []).some((l) => usedOutside.has(l.conceptId))) continue;
    concepts.add(c.id);
  }
  stick(concepts, inList(db.concepts));

  const cards = new Set(db.cards.filter((c) => (c.bookId && books.has(c.bookId)) || (c.highlightId && highlights.has(c.highlightId)) || (c.conceptId && concepts.has(c.conceptId))).map((c) => c.id));
  stick(cards, inList(db.cards));
  // Carte commune qui copie le texte d'un élément de l'espace (concept, extrait, document) : absorbée.
  const absorbed = new Set<string>();
  if (g) {
    const inside = new Set<string>([...books, ...drafts, ...plans, ...highlights, ...concepts]);
    for (const [k, m] of Object.entries(db.maps)) {
      if (maps.has(k)) continue;
      if ((m.nodes ?? []).some((n) => (!!n.conceptId && inside.has(n.conceptId)) || (!!n.highlightId && inside.has(n.highlightId)) || (!!n.doc && inside.has(n.doc.id)))) {
        maps.add(k);
        absorbed.add(k);
      }
    }
  }
  const owned = new Set<string>([...plans, ...drafts, ...args, ...studies, ...maps, ...books, ...highlights, ...concepts, ...cards, ...wsItems.map((i) => i.id), ...groups.map((g) => g.id)]);
  // Pour les traces seulement : ce qui a été dans l'espace compte encore, même supprimé depuis.
  const was = memory ? new Set<string>([...owned, ...memory.ids]) : owned;
  const about = (e: { id: string; refId?: string | null; refIds?: string[]; bookId?: string | null; changes?: unknown }) =>
    (!!memory && memory.entries.has(e.id)) ||
    (!!e.refId && was.has(e.refId)) ||
    (e.refIds ?? []).some((r) => was.has(r)) ||
    (!!e.bookId && (books.has(e.bookId) || was.has(e.bookId))) ||
    mentions(e.changes, wsId) ||
    (Array.isArray(e.changes) && e.changes.some((c) => c && typeof c.id === 'string' && was.has(c.id))) ||
    // Enregistrement (même commun) qui désigne un élément de l'espace : l'entrée peut porter son nom.
    refersDeep(e.changes, was);

  const mapsOut: Database['maps'] = {};
  for (const k of maps) if (db.maps[k]) mapsOut[k] = db.maps[k];
  return {
    v: 1,
    wsId,
    books: db.books.filter((b) => books.has(b.id)),
    highlights: db.highlights.filter((h) => highlights.has(h.id)),
    concepts: db.concepts.filter((c) => concepts.has(c.id)),
    maps: mapsOut,
    arguments: db.arguments.filter((a) => args.has(a.id)),
    studies: db.studies.filter((s) => studies.has(s.id)),
    plans: db.plans.filter((p) => plans.has(p.id)),
    drafts: db.drafts.filter((d) => drafts.has(d.id)),
    cards: db.cards.filter((c) => cards.has(c.id)),
    groups,
    wsItems,
    bookmarks: db.bookmarks.filter((b) => books.has(b.bookId)),
    trash: db.trash.filter(about),
    activity: db.activity.filter(about),
    mapVersions: (db.mapVersions ?? []).filter((v) => maps.has(v.mapKey) || (!!memory && (memory.entries.has(v.id) || memory.ids.has(v.mapKey)))),
    // Partages : authentifiés (capsule) ou décidés par un geste de cette session ; sans mémoire d'espace
    // (fonction appelée seule), d'après les rangements.
    shared: [
      ...new Set(
        wsItems
          .filter((i) => (i.kind === 'draft' || i.kind === 'book') && !drafts.has(i.refId) && !books.has(i.refId) && (g ? g.shared.has(i.refId) || shares.has(i.refId) : elsewhere.has(`${i.kind}:${i.refId}`)))
          .map((i) => i.refId),
      ),
    ].sort(),
    ...(g ? { stuck: [...stuck].sort(), absorbed: [...absorbed].sort(), ...(left.size ? { left: [...left].sort() } : {}) } : {}),
  };
}

/** La base sans ce que contient la capsule (tableaux inchangés rendus tels quels : même référence). */
export function withoutCapsule(db: Database, c: Capsule): Database {
  const out = { ...db } as Database;
  const rec = out as unknown as Record<string, unknown>;
  for (const k of ARRAYS) {
    const list = c[k] as { id: string }[];
    if (!list.length) continue;
    const gone = new Set<unknown>(list);
    const ids = new Set(list.map((x) => x.id));
    const cur = (db as unknown as Record<string, { id: string }[] | undefined>)[k] ?? [];
    rec[k] = cur.filter((x) => !gone.has(x) && !ids.has(x.id));
  }
  const keys = Object.keys(c.maps);
  if (keys.length) {
    const maps = { ...db.maps };
    for (const k of keys) delete maps[k];
    out.maps = maps;
  }
  return out;
}

/**
 * Base à écrire : `main` (sans le contenu des espaces chiffrés déverrouillés) et une capsule par espace.
 * Les espaces sont traités dans l'ordre : un élément n'entre que dans une capsule.
 */
export function splitDb(db: Database, wsIds: string[], memory?: Map<string, SpaceMemory>): { main: Database; capsules: Record<string, Capsule> } {
  let main = db;
  const capsules: Record<string, Capsule> = {};
  for (const id of wsIds) {
    const c = spaceScope(main, id, memory?.get(id));
    capsules[id] = c;
    main = withoutCapsule(main, c);
  }
  return { main, capsules };
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** Capsule lue (JSON) : forme vérifiée, tableaux manquants complétés ; null si ce n'en est pas une. */
export function parseCapsule(json: string, wsId: string): Capsule | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObj(raw) || raw.v !== 1 || raw.wsId !== wsId) return null;
  const out = { v: 1, wsId, maps: {} } as unknown as Capsule;
  const rec = out as unknown as Record<string, unknown>;
  for (const k of ARRAYS) {
    const v = raw[k];
    rec[k] = Array.isArray(v) ? v.filter((x) => isObj(x) && typeof x.id === 'string') : [];
  }
  if (isObj(raw.maps)) {
    const maps: Database['maps'] = {};
    for (const [k, m] of Object.entries(raw.maps)) if (isObj(m) && Array.isArray(m.nodes) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') maps[k] = m as unknown as ArgumentMap;
    out.maps = maps;
  }
  // Rien d'étranger : ce qui est rangé dans un espace l'est dans celui-ci.
  out.wsItems = out.wsItems.filter((i) => i.workspaceId === wsId);
  out.groups = out.groups.filter((g) => g.workspaceId === wsId);
  if (Array.isArray(raw.shared)) out.shared = raw.shared.filter((x): x is string => typeof x === 'string');
  if (Array.isArray(raw.stuck)) out.stuck = raw.stuck.filter((x): x is string => typeof x === 'string');
  if (Array.isArray(raw.absorbed)) out.absorbed = raw.absorbed.filter((x): x is string => typeof x === 'string');
  if (Array.isArray(raw.left)) out.left = raw.left.filter((x): x is string => typeof x === 'string');
  if (Array.isArray(raw.dictionary)) out.dictionary = [...new Set(raw.dictionary.filter(isSpaceWord))].slice(0, MAX_SPACE_WORDS);
  return out;
}

/** La base avec le contenu d'une capsule (déverrouillage). Un même id : la capsule l'emporte. */
export function mergeCapsule(db: Database, c: Capsule): Database {
  const out = { ...db } as Database;
  const rec = out as unknown as Record<string, unknown>;
  for (const k of ARRAYS) {
    const list = c[k] as { id: string }[];
    if (!list.length) continue;
    const ids = new Set(list.map((x) => x.id));
    const cur = ((db as unknown as Record<string, { id: string }[] | undefined>)[k] ?? []).filter((x) => !ids.has(x.id));
    rec[k] = k === 'activity' ? [...cur, ...list].sort((a, b) => ((b as unknown as { at: number }).at ?? 0) - ((a as unknown as { at: number }).at ?? 0)) : [...cur, ...list];
  }
  if (Object.keys(c.maps).length) out.maps = { ...db.maps, ...c.maps };
  return out;
}

/** Nombre d'éléments visibles d'une capsule (résumé dans l'interface). */
export const capsuleCount = (c: Capsule): number => c.books.length + c.drafts.length + c.plans.length + c.arguments.length + c.studies.length + Object.keys(c.maps).length;
