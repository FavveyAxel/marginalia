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
import { kindKey, type SpaceExits } from './spaceExits';
import type { ArgumentMap, Database, PlanNode, WorkspaceItem } from './types';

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
  /**
   * Partages gardés : [rangement dans un espace ordinaire, « nature:id »] faits par la personne (geste de
   * partage) pour un élément que l'espace garde encore (épinglé : un autre espace chiffré, verrouillé, le
   * contient aussi). Authentifiés ici, ils valent aux ouvertures suivantes de cet espace ET de tout autre
   * espace qui contient l'élément (le processus principal les lui passe), tant que CE rangement existe sous
   * cette nature : l'élément sort dès que plus rien ne l'épingle.
   */
  shareItems?: [string, string][];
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
  /** Éléments tenus, par nature : « draft:x », « book:x », « study:x »… (voir capsuleHeldKeys). */
  held: Set<string>;
  shared: Set<string>;
  exits: () => SpaceExits;
  /** Rangements que la capsule authentifie (identifiants) : seul leur retrait vaut geste (avec ceux de la session). */
  ranged?: Set<string>;
  /** Cartes absorbées d'après la capsule (voir Capsule.absorbed). */
  absorbed?: Set<string>;
  alsoIn?: Record<string, string[]>;
  open?: Set<string>;
  /** Retraits notés dans la capsule (« nature:id », voir Capsule.left). */
  left?: Set<string>;
  /** Partages gardés authentifiés (cette capsule et les autres) : rangement ordinaire → « nature:id » (voir Capsule.shareItems). */
  shareItems?: Map<string, string>;
  /**
   * Éléments reçus d'un autre espace chiffré ouvert pendant la session (déplacement d'un espace chiffré à
   * un autre : retiré de celui qui le tenait, rangé dans celui-ci) : tenus ici tant que l'espace les range
   * (voir `inbound` dans spaceScope). Notés à l'enregistrement.
   */
  adopted?: Set<string>;
}
const HELD_KINDS = [
  ['books', 'book'],
  ['highlights', 'highlight'],
  ['concepts', 'concept'],
  ['arguments', 'argument'],
  ['studies', 'study'],
  ['plans', 'plan'],
  ['drafts', 'draft'],
  ['cards', 'card'],
] as const;
/** Éléments que contient une capsule, par nature (« book:x »…), sans les cartes absorbées. */
export function capsuleHeldKeys(c: Capsule): Set<string> {
  const out = new Set<string>();
  for (const [k, kind] of HELD_KINDS) for (const x of c[k] as { id: string }[]) out.add(kindKey(kind, x.id));
  const absorbed = new Set(c.absorbed ?? []);
  for (const k of Object.keys(c.maps)) if (!absorbed.has(k)) out.add(kindKey('map', k));
  return out;
}
const idOf = (key: string) => key.slice(key.indexOf(':') + 1);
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
  // Seulement ce que l'espace tient : un élément commun (partage authentifié, ou commun à l'ouverture) n'est
  // jamais tiré dans l'espace parce qu'une autre capsule, verrouillée ou douteuse, le citerait.
  for (const [id, ws] of Object.entries(g.alsoIn)) if (ws.some((w) => !g.open?.has(w)) && (g.held.has(kindKey('draft', id)) || g.held.has(kindKey('book', id)))) out.add(id);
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
  const addKey = (k: string) => {
    if (held.has(k) && !out.has(k)) {
      out.add(k);
      queue.push(k);
    }
  };
  const add = (kind: string, id: string | null | undefined) => {
    if (id) addKey(kindKey(kind, id));
  };
  // La carte d'un livre tenu fait partie du livre : un geste sur elle seule n'emporte rien.
  for (const g of gestures) if (!(g.startsWith('map:') && held.has(kindKey('book', idOf(g))))) addKey(g);
  while (queue.length) {
    const key = queue.pop()!;
    const kind = key.slice(0, key.indexOf(':'));
    const id = idOf(key);
    if (kind === 'book') {
      for (const h of db.highlights) if (h.bookId === id) add('highlight', h.id);
      if (db.maps[id]) add('map', id);
      for (const st of db.studies) if (st.bookId === id) add('study', st.id);
      for (const a of db.arguments) if (a.bookId === id) add('argument', a.id);
      for (const c of db.cards) if (c.bookId === id) add('card', c.id);
    } else if (kind === 'highlight') {
      const h = db.highlights.find((x) => x.id === id);
      for (const c of h?.conceptIds ?? []) add('concept', c);
      for (const c of db.cards) if (c.highlightId === id) add('card', c.id);
    } else if (kind === 'study') {
      for (const [k, m] of Object.entries(db.maps)) if (m.kind === 'movement' && m.studyId === id) add('map', k);
    } else if (kind === 'plan') {
      const p = db.plans.find((x) => x.id === id);
      if (p) {
        add('draft', p.draftId);
        const r = { highlight: new Set<string>(), concept: new Set<string>(), argument: new Set<string>() };
        planRefs(p.parts, r);
        for (const c of r.concept) add('concept', c);
      }
    } else if (kind === 'map') {
      for (const n of db.maps[id]?.nodes ?? []) add('concept', n.conceptId);
    } else if (kind === 'concept') {
      for (const c of db.cards) if (c.conceptId === id) add('card', c.id);
    }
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

/** Texte comparable : forme NFC, blancs Unicode (espace insécable compris) réduits, casse ignorée. */
export const normText = (s: string): string => (s ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('fr');
/**
 * Le texte `text` (carte, titre, zone) recopie `label` (nom de concept, texte d'extrait, titre) : le libellé
 * entier (au moins 3 caractères), ou un extrait substantiel du libellé (au moins 8 caractères et 60 % de sa
 * longueur : un extrait tronqué). Une lettre ou un mot court ne suffit pas (personne ne cache une carte
 * avec « e »), et l'avertissement « recopie du texte » reste vrai.
 */
export function copiesText(text: string, label: string): boolean {
  const t = normText(text);
  const l = normText(label);
  if (!t || !l) return false;
  if (l.length >= 3 && t.includes(l)) return true;
  return t.length >= Math.max(8, Math.ceil(l.length * 0.6)) && l.includes(t);
}
/** Nom court d'un livre (même règle que bookShortName dans ArgumentMapView : nom de l'auteur, sinon début du titre). */
export function bookShortName(b: { title: string; author: string } | undefined): string {
  if (!b) return '';
  const a = (b.author || '').split(/[,;&]| et /)[0].trim();
  if (a) {
    const parts = a.split(/\s+/).filter((w) => !/^(de|d’|d'|la|le|von|van|du)$/i.test(w));
    return parts[parts.length - 1] ?? a;
  }
  const t = b.title.replace(/\s+/g, ' ').trim();
  return t.length > 22 ? `${t.slice(0, 20).trim()}…` : t;
}
/**
 * Ce qui appartient en propre à l'espace `wsId` (voir l'en-tête). `memory` : voir SpaceMemory.
 * `inbound` : éléments (« nature:id ») qu'un AUTRE espace chiffré ouvert tient et ne range plus (voir
 * splitDb) : rangés ici, ils y restent chiffrés, quelles que soient les relations de la base commune
 * (déplacement d'un espace chiffré à un autre : jamais commun entre les deux). `transferred` : rempli des
 * éléments ainsi reçus (à noter dans SpaceSticky.adopted).
 */
export function spaceScope(db: Database, wsId: string, memory?: SpaceMemory, inbound?: Set<string>, transferred?: Set<string>): Capsule {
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
  let released = new Set<string>();
  const keptShares = new Map<string, string>();
  const stick = (set: Set<string>, kind: string, exists: (id: string) => boolean) => {
    if (!g) return;
    for (const key of g.held) {
      if (!key.startsWith(kind + ':')) continue;
      const id = idOf(key);
      if (set.has(id) || exits.has(key) || !exists(id)) continue;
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
    // Partage : lié au rangement ordinaire que le geste a créé (ou que la capsule authentifie, shareItems),
    // il vaut tant que CE rangement existe, sous cette nature, dans un espace ordinaire ; retiré (ou
    // « Annuler »), l'élément revient dans la capsule. Un autre rangement du même élément ne compte pas.
    const plainById = new Map(plainItems.map((i) => [i.id, kindKey(i.kind, i.refId)]));
    const shareItems = new Map<string, string>([...x.shares].filter(([item, key]) => plainById.get(item) === key));
    // Partages gardés authentifiés (cette capsule ou une autre) : seulement si CE rangement existe encore,
    // sous la nature authentifiée (un rangement réécrit dans db.json vers un autre élément ne compte pas).
    for (const [item, key] of g.shareItems ?? []) if (plainById.get(item) === key) shareItems.set(item, key);
    shares = new Set(shareItems.values());
    for (const [item, key] of shareItems) if (g.held.has(key) && pinned.has(idOf(key))) keptShares.set(item, key);
    released = new Set([...(x.released ?? [])].filter((k) => shares.has(kindKey('map', k))));
    // Retrait : vaut pour un rangement que la capsule authentifie ou que la personne a fait pendant la
    // session, tant qu'il reste retiré de l'espace (« Annuler » le remet : le geste ne vaut plus) et que
    // le même élément n'y est pas rangé de nouveau. Retraits notés dans la capsule : de même.
    const here = new Set(wsItems.map((i) => i.id));
    const hereKeys = new Set(wsItems.map((i) => kindKey(i.kind, i.refId)));
    const removed = [...x.removals].filter(([item, key]) => (!!g.ranged?.has(item) || x.entries.has(item)) && !here.has(item) && !hereKeys.has(key)).map(([, key]) => key);
    const noted = [...(g.left ?? [])].filter((key) => !hereKeys.has(key));
    for (const key of [...removed, ...noted]) if (pinned.has(idOf(key)) && g.held.has(key)) left.add(key);
    exits = exitClosure(db, g.held, new Set([...shares, ...removed, ...noted]));
    for (const id of pinned) {
      exits.delete(kindKey('draft', id));
      exits.delete(kindKey('book', id));
    }
    stick(plans, 'plan', inList(db.plans));
    // Reçu d'un autre espace chiffré ouvert (il le tenait et ne le range plus), ou reçu plus tôt dans la
    // session : rangé ici, il est tenu ici, comme s'il y avait été à l'ouverture — un rangement ordinaire
    // (même forgé) ou une fiche commune ne le fait pas passer par la base commune. Seul un partage
    // authentifié (geste ou capsule) le laisse sortir.
    const into: Record<string, [Set<string>, (id: string) => boolean]> = {
      draft: [drafts, inList(db.drafts)],
      book: [books, inList(db.books)],
      plan: [plans, inList(db.plans)],
      study: [studies, inList(db.studies)],
      argument: [args, inList(db.arguments)],
      map: [maps, (id) => !!db.maps[id]],
    };
    for (const i of wsItems) {
      const key = kindKey(i.kind, i.refId);
      const to = into[i.kind];
      if (!to || !(inbound?.has(key) || g.adopted?.has(key)) || shares.has(key) || exits.has(key) || !to[1](i.refId)) continue;
      if (!to[0].has(i.refId)) {
        to[0].add(i.refId);
        stuck.add(i.refId);
      }
      transferred?.add(key);
    }
  }
  // L'écrit d'un plan de l'espace le suit, s'il n'est rangé nulle part ailleurs.
  for (const p of db.plans) if (plans.has(p.id) && p.draftId && !elsewhere.has(`draft:${p.draftId}`) && !db.plans.some((q) => q.id !== p.id && !plans.has(q.id) && q.draftId === p.draftId)) drafts.add(p.draftId);
  // Chaque élément tenu est ajouté (et noté « stuck ») seulement après ce que l'espace en tire de lui-même :
  // n'est signalé que ce qui serait sorti par les seules relations de la base.
  stick(drafts, 'draft', inList(db.drafts));
  stick(books, 'book', inList(db.books));

  // Ce qui part avec un livre de l'espace : sa carte, ses fiches et reconstructions non rangées ailleurs.
  for (const b of books) if (db.maps[b]) maps.add(b);
  for (const s of db.studies) if (books.has(s.bookId) && !elsewhere.has(`study:${s.id}`)) studies.add(s.id);
  for (const a of db.arguments) if (a.bookId && books.has(a.bookId) && !elsewhere.has(`argument:${a.id}`)) args.add(a.id);
  stick(studies, 'study', inList(db.studies));
  stick(args, 'argument', inList(db.arguments));
  for (const [k, m] of Object.entries(db.maps)) if (m.kind === 'movement' && m.studyId && studies.has(m.studyId) && !elsewhere.has(`map:${k}`)) maps.add(k);
  stick(maps, 'map', (id) => !!db.maps[id]);

  const highlights = new Set(db.highlights.filter((h) => books.has(h.bookId)).map((h) => h.id));
  stick(highlights, 'highlight', inList(db.highlights));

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
  stick(concepts, 'concept', inList(db.concepts));

  const cards = new Set(db.cards.filter((c) => (c.bookId && books.has(c.bookId)) || (c.highlightId && highlights.has(c.highlightId)) || (c.conceptId && concepts.has(c.conceptId))).map((c) => c.id));
  stick(cards, 'card', inList(db.cards));
  // Carte commune qui RECOPIE le texte d'un élément de l'espace (carte-concept, carte d'extrait,
  // carte-document dont le texte est le nom, l'extrait ou le titre, lus ici dans le contenu de l'espace) :
  // absorbée, chiffrée avec lui. Une carte qui désigne seulement un élément (sans en recopier le texte, ce
  // que la base commune seule peut fabriquer) n'est pas cachée. Absorbée une fois (capsule), elle le reste,
  // même si l'élément est supprimé depuis (le texte recopié, lui, reste) : elle ne redevient commune que
  // rangée par la personne dans un espace ordinaire (geste sur la carte elle-même).
  const absorbed = new Set<string>();
  if (g) {
    const inside = new Set<string>([...books, ...drafts, ...plans, ...highlights, ...concepts]);
    const labelOf = (id: string): string =>
      db.concepts.find((c) => c.id === id)?.name ?? db.highlights.find((h) => h.id === id)?.text ?? db.drafts.find((d) => d.id === id)?.title ?? db.books.find((b) => b.id === id)?.title ?? db.plans.find((p) => p.id === id)?.title ?? '';
    const copies = (n: { conceptId?: string | null; highlightId?: string | null; doc?: { id: string } | null; text?: string }) => {
      const ref = n.conceptId || n.highlightId || n.doc?.id;
      return !!ref && inside.has(ref) && copiesText(n.text ?? '', labelOf(ref));
    };
    // Titre et zones d'une carte (carte de comparaison : « Kant / Hume », zones au nom court des livres) :
    // ce qu'ils recopient d'un livre de l'espace (titre, nom court) compte comme le texte d'une carte.
    const bookLabels = db.books.filter((b) => books.has(b.id)).flatMap((b) => [b.title, bookShortName(b)]);
    const namesBook = (m: ArgumentMap) => [m.title ?? '', ...(m.zones ?? []).map((z) => z.title ?? '')].some((t) => bookLabels.some((l) => copiesText(t, l)));
    // Planche d'extraits faite sur un livre de l'espace (createBoard avec ses livres) : ses cartes d'extrait
    // ne portent que des identifiants, mais elle appartient au livre.
    const boardOf = (m: ArgumentMap) => (m.bookIds ?? []).some((b) => books.has(b)) && (m.nodes ?? []).some((n) => !!n.highlightId && highlights.has(n.highlightId));
    for (const [k, m] of Object.entries(db.maps)) {
      // Carte de l'espace partagée par la personne (geste de sortie) : commune. Carte absorbée : ne le
      // redevient que rangée par la personne dans un espace ordinaire APRÈS son absorption (le rangement
      // qui l'a créée, antérieur, ne compte pas : voir noteAbsorbed).
      if (maps.has(k) || exits.has(kindKey('map', k)) || released.has(k)) continue;
      if (g.absorbed?.has(k) || (m.nodes ?? []).some(copies) || namesBook(m) || boardOf(m)) {
        maps.add(k);
        absorbed.add(k);
      }
    }
  }
  const owned = new Set<string>([...plans, ...drafts, ...args, ...studies, ...maps, ...books, ...highlights, ...concepts, ...cards, ...wsItems.map((i) => i.id), ...groups.map((g) => g.id)]);
  // Pour les traces seulement : ce qui a été dans l'espace compte encore, même supprimé depuis.
  const wasOwned = memory ? new Set<string>([...owned, ...memory.ids]) : owned;
  // Rangements, dans n'importe quel espace, d'un élément de l'espace : un geste sur l'un d'eux (déplacé,
  // mis dans un groupe, retiré) écrit une entrée de journal au titre de l'élément, dont les changements ne
  // portent que l'identifiant du rangement. L'entrée suit l'élément dans la capsule.
  const was = new Set<string>(wasOwned);
  for (const i of db.wsItems) if (wasOwned.has(i.refId)) was.add(i.id);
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
    // (fonction appelée seule), d'après les rangements. Ranger dans l'espace ouvert un élément COMMUN (que
    // la capsule ne tenait pas à l'ouverture) déjà rangé dans un espace ordinaire est aussi un geste : la
    // personne voit un élément commun et choisit de l'avoir aussi ici ; il reste commun, rangé là où il est
    // (comme en 3.62). Noté ici, il l'est dans la capsule au prochain enregistrement.
    shared: [
      ...new Set(
        wsItems
          .filter(
            (i) =>
              (i.kind === 'draft' || i.kind === 'book') &&
              !drafts.has(i.refId) &&
              !books.has(i.refId) &&
              (g ? g.shared.has(i.refId) || shares.has(kindKey(i.kind, i.refId)) || (!g.held.has(kindKey(i.kind, i.refId)) && elsewhere.has(kindKey(i.kind, i.refId))) : elsewhere.has(`${i.kind}:${i.refId}`)),
          )
          .map((i) => i.refId),
      ),
    ].sort(),
    ...(g ? { stuck: [...stuck].sort(), absorbed: [...absorbed].sort(), ...(left.size ? { left: [...left].sort() } : {}), ...(keptShares.size ? { shareItems: [...keptShares].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) } : {}) } : {}),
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
export function splitDb(db: Database, wsIds: string[], memory?: Map<string, SpaceMemory>): { main: Database; capsules: Record<string, Capsule>; transfers: Record<string, Set<string>> } {
  let main = db;
  const capsules: Record<string, Capsule> = {};
  const transfers: Record<string, Set<string>> = {};
  // Ce que chaque espace ouvert tient (à l'ouverture ou reçu depuis) et ne range plus : en partance vers
  // un autre espace chiffré ouvert qui le range (voir spaceScope, `inbound`).
  const leaving = new Map<string, Set<string>>();
  for (const id of wsIds) {
    const g = memory?.get(id)?.sticky;
    if (!g) continue;
    const here = new Set(db.wsItems.filter((i) => i.workspaceId === id).map((i) => kindKey(i.kind, i.refId)));
    leaving.set(id, new Set([...g.held, ...(g.adopted ?? [])].filter((k) => !here.has(k))));
  }
  for (const id of wsIds) {
    const inbound = new Set<string>();
    for (const [w, keys] of leaving) if (w !== id) for (const k of keys) inbound.add(k);
    transfers[id] = new Set();
    const c = spaceScope(main, id, memory?.get(id), inbound, transfers[id]);
    capsules[id] = c;
    main = withoutCapsule(main, c);
  }
  return { main, capsules, transfers };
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
  if (Array.isArray(raw.shareItems)) out.shareItems = raw.shareItems.filter((x): x is [string, string] => Array.isArray(x) && x.length === 2 && typeof x[0] === 'string' && typeof x[1] === 'string');
  if (Array.isArray(raw.dictionary)) out.dictionary = [...new Set(raw.dictionary.filter(isSpaceWord))].slice(0, MAX_SPACE_WORDS);
  return out;
}

/** La base avec le contenu d'une capsule (déverrouillage). Un même id : la capsule l'emporte. */
export function mergeCapsule(db: Database, c: Capsule): Database {
  const out = { ...db } as Database;
  const rec = out as unknown as Record<string, unknown>;
  // Rangements et groupes de l'espace : ceux de la capsule seulement. Ceux que la base commune (en clair)
  // attribue à l'espace sans que la capsule les authentifie ne sont pas repris maintenant (voir
  // foreignEntries : ceux d'un élément illisible maintenant restent en attente), sauf ceux d'un
  // élément commun (voir lateEntries). Les rangements des espaces ORDINAIRES sont tous gardés,
  // authentifiés ou non : un rangement ordinaire non authentifié d'un élément que la capsule tient n'est
  // pas un partage (l'élément reste chiffré, voir SpaceSticky), mais il n'est jamais retiré ni caché.
  const mineOnly = <T extends { id: string; workspaceId: string }>(list: T[], keep: { id: string }[]) => {
    const ok = new Set(keep.map((x) => x.id));
    return list.some((x) => x.workspaceId === c.wsId && !ok.has(x.id)) ? list.filter((x) => x.workspaceId !== c.wsId || ok.has(x.id)) : list;
  };
  const drop = new Set(foreignEntries(db, c).map((i) => i.id));
  out.wsItems = drop.size ? db.wsItems.filter((i) => !drop.has(i.id)) : db.wsItems;
  out.groups = mineOnly(db.groups, c.groups);
  db = out;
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

/** Éléments que l'espace garde, par nature : ce que contient la capsule, et les écrits et livres qu'elle range sans les partager. */
export function capsuleKeepsKeys(c: Capsule): Set<string> {
  const out = capsuleHeldKeys(c);
  const shared = new Set(c.shared ?? []);
  for (const i of c.wsItems) if ((i.kind === 'draft' || i.kind === 'book') && !shared.has(i.refId)) out.add(kindKey(i.kind, i.refId));
  return out;
}
/** L'élément `kind:refId` existe dans la base commune (hors capsule). */
const inCommon = (db: Database, c: Capsule, i: WorkspaceItem): boolean => {
  const has = (list: { id: string }[]) => list.some((x) => x.id === i.refId);
  switch (i.kind) {
    case 'book':
      return has(db.books) && !has(c.books);
    case 'draft':
      return has(db.drafts) && !has(c.drafts);
    case 'plan':
      return has(db.plans) && !has(c.plans);
    case 'study':
      return has(db.studies) && !has(c.studies);
    case 'argument':
      return has(db.arguments) && !has(c.arguments);
    case 'map':
      return !!db.maps[i.refId] && !c.maps[i.refId];
    default:
      return false;
  }
};
/** Rangements que la base commune attribue à l'espace sans que sa capsule les authentifie (hors candidats de lateEntries). */
export function allForeign(db: Database, c: Capsule): WorkspaceItem[] {
  const ok = new Set(c.wsItems.map((i) => i.id));
  return db.wsItems.filter((i) => i.workspaceId === c.wsId && !ok.has(i.id));
}
/**
 * Rangement dans l'espace, absent de la capsule, d'un élément COMMUN que l'espace ne garde pas : ce que
 * faisait une version précédente (bd0055e et avant) quand la personne rangeait un document dans l'espace
 * verrouillé (le rangement attendait l'ouverture dans la base commune). Repris, comme en 3.62 : rangé aussi
 * dans un espace ordinaire, l'élément reste commun (voir `shared` dans spaceScope) ; sinon il entre dans
 * la capsule à l'enregistrement suivant (sens sûr : du commun vers le chiffré). C'est dit. Rien ne permet
 * de le distinguer d'un rangement ajouté par quelqu'un d'autre ; repris, il ne peut que cacher un élément
 * commun tant que l'espace est verrouillé, jamais faire sortir ce que l'espace garde (il ne nomme rien de
 * ce que la capsule tient, et son retrait ne vaut geste qu'à partir de la session suivante, authentifié).
 */
export function lateEntries(db: Database, c: Capsule): WorkspaceItem[] {
  const keeps = capsuleKeepsKeys(c);
  const seen = new Set<string>();
  return allForeign(db, c).filter((i) => {
    const key = kindKey(i.kind, i.refId);
    if (keeps.has(key) || seen.has(key) || !inCommon(db, c, i)) return false;
    seen.add(key);
    return true;
  });
}
/**
 * Rangements de l'espace absents de sa capsule et pas repris maintenant (voir lateEntries pour ceux qui le
 * sont), jamais montrés. Ceux qui nomment un élément illisible maintenant (contenu par un espace chiffré
 * verrouillé) ne sont pas retirés : le store les met de côté, en attente (ni dans la capsule, ni un
 * geste) ; ils restent dans la base commune et sont repris quand l'élément est ouvert (voir
 * resolvablePending). Les autres (élément lisible que la capsule ne range pas ainsi) sont dits et la base
 * est réécrite sans eux.
 */
export const foreignEntries = (db: Database, c: Capsule): WorkspaceItem[] => {
  const late = new Set(lateEntries(db, c).map((i) => i.id));
  return allForeign(db, c).filter((i) => !late.has(i.id));
};
/**
 * Rangements en attente de l'espace (voir foreignEntries) que la base permet maintenant de reprendre,
 * selon la règle de lateEntries : l'élément nommé est là (son espace chiffré vient d'être ouvert), l'espace
 * ne le garde pas et ne le range pas déjà. `c` : capsule actuelle de l'espace.
 */
export function resolvablePending(db: Database, c: Capsule, pending: WorkspaceItem[]): WorkspaceItem[] {
  const keeps = capsuleKeepsKeys(c);
  const seen = new Set(c.wsItems.map((i) => kindKey(i.kind, i.refId)));
  return pending.filter((i) => {
    const key = kindKey(i.kind, i.refId);
    if (keeps.has(key) || seen.has(key) || !inCommon(db, c, i)) return false;
    seen.add(key);
    return true;
  });
}
/** L'identifiant désigne un enregistrement présent dans la base (de quelque nature qu'il soit). */
export function knownId(db: Database, id: string): boolean {
  for (const k of ['books', 'drafts', 'plans', 'studies', 'arguments', 'highlights', 'concepts', 'cards'] as const) if ((db[k] as { id: string }[]).some((x) => x.id === id)) return true;
  return !!db.maps[id];
}
/** Nombre d'éléments visibles d'une capsule (résumé dans l'interface). */
export const capsuleCount = (c: Capsule): number => c.books.length + c.drafts.length + c.plans.length + c.arguments.length + c.studies.length + Object.keys(c.maps).length;
