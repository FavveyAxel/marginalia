// ─────────────────────────────────────────────────────────────
// Store global v2 (FIGÉ pour l'API publique ; l'intégrateur seul l'étend).
// Pour sélectionner un tableau / objet dérivé : useStore(useShallow(sel)).
// ─────────────────────────────────────────────────────────────
import { create, type StateCreator } from 'zustand';
import { MAX_SPACE_WORDS, capsuleHeldKeys, foreignEntries, isSpaceWord, knownId, lateEntries, mergeCapsule, parseCapsule, pinnedOf, rememberCapsule, resolvablePending, splitDb, withoutCapsule, type Capsule, type SpaceMemory } from './spaces';
import { exitsFor, exitsOpened, forgetExits, kindKey, noteAbsorbed, noteEntry, noteRemoval, noteShare } from './spaceExits';
import { diagError } from './diagScrub';
import type {
  ActivityEntry,
  ArgumentMap,
  Book,
  Bookmark,
  CategoryId,
  CollectionName,
  Concept,
  Database,
  Edition,
  Highlight,
  Route,
  Settings,
  ItemChange,
  TrackedCollection,
  TrashEntry,
  TrashKind,
  Workspace,
  WorkspaceGroup,
  WorkspaceItem,
  WorkspaceItemKind,
} from './types';
import { host, isShareFile, type PickedFile, extOf } from './platform';
import { createDraftFromFile, isDraftFile } from './draftImport';
import { sniffFile } from './sniff';
import { extractMetadata } from '../features/library/metadata';
import { TRACKED, applyChange, composeChanges, deepEqual, diffData, revert, type Data, type UndoCol, type UndoData } from '../features/history/engine';
import { cascade, cascadeMany, danglingRefs } from '../features/trash/cascade';
import {
  COL_KIND,
  KIND_COL,
  KIND_LABEL,
  TRASHABLE,
  buildEntries,
  bookIdOf,
  labelOf,
  mergeActivity,
  pruneActivity,
  titleOf,
  type Meta,
} from '../features/history/describe';
import { fmtKeys } from './keys';

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const DEFAULT_SETTINGS: Settings = {
  theme: 'system',
  fontSize: 19,
  lineHeight: 1.65,
  measure: 66,
  fontFamily: 'serif',
  showToc: true,
  showExtracts: true,
  rightPanel: 'extraits',
  showConnectors: false,
  activeWorkspaceId: null,
  newCardsPerBook: 10,
};

export const EMPTY_EDITION: Edition = { publisher: '', year: '', translator: '', place: '', pageOffset: 0 };

const emptyDb = (): Database => ({
  version: 2,
  books: [],
  highlights: [],
  concepts: [],
  maps: {},
  arguments: [],
  studies: [],
  plans: [],
  drafts: [],
  cards: [],
  workspaces: [],
  groups: [],
  wsItems: [],
  bookmarks: [],
  settings: { ...DEFAULT_SETTINGS },
  trash: [],
  activity: [],
  mapVersions: [],
});

/** Complète une base ancienne ou partielle avec les valeurs par défaut. */
function migrate(db: Partial<Database> | null): Database {
  const base = emptyDb();
  if (!db) return base;
  const out: Database = { ...base, ...db, version: 2, settings: { ...DEFAULT_SETTINGS, ...(db.settings ?? {}) } } as Database;
  out.books = (out.books ?? []).map((b) => ({
    ...b,
    originalName: b.originalName ?? b.fileName,
    edition: { ...EMPTY_EDITION, ...(b.edition ?? {}) },
  }));
  out.highlights = (out.highlights ?? []).map((h) => ({
    ...h,
    noteKind: h.noteKind ?? null,
    printedPage: h.printedPage ?? '',
    conceptIds: h.conceptIds ?? [],
  }));
  out.concepts = (out.concepts ?? []).map((c) => ({ ...c, senses: c.senses ?? [], links: c.links ?? [], programme: c.programme ?? null }));
  for (const k of Object.keys(out.maps ?? {})) {
    out.maps[k] = { ...out.maps[k], edges: out.maps[k].edges.map((e) => ({ ...e, groupId: e.groupId ?? null })) };
  }
  // Corbeille et journal (bases antérieures : absents ; entrées illisibles écartées).
  out.trash = Array.isArray(db.trash)
    ? db.trash.filter((t) => t && typeof t.id === 'string' && typeof t.refId === 'string' && Array.isArray(t.changes)).map((t) => ({ ...t, files: Array.isArray(t.files) ? t.files : [] }))
    : [];
  out.activity = Array.isArray(db.activity) ? db.activity.filter((e) => e && typeof e.id === 'string' && typeof e.at === 'number') : [];
  // Signets (bases antérieures : absents).
  out.bookmarks = Array.isArray(db.bookmarks)
    ? db.bookmarks.filter((b) => b && typeof b.id === 'string' && typeof b.bookId === 'string' && b.position && typeof b.position === 'object').map((b) => ({ ...b, label: typeof b.label === 'string' ? b.label : 'Signet' }))
    : [];
  // Instantanés de cartes (bases antérieures : absents).
  out.mapVersions = Array.isArray(db.mapVersions)
    ? db.mapVersions.filter((v) => v && typeof v.id === 'string' && typeof v.mapKey === 'string' && v.map && Array.isArray(v.map.nodes))
    : [];
  return out;
}

export interface Toast {
  id: string;
  message: string;
  tone: 'info' | 'error' | 'success';
  action?: { label: string; run: () => void };
}

export interface JumpRequest {
  highlightId: string;
  nonce: number;
}

export interface BookmarkJump {
  bookmarkId: string;
  nonce: number;
}

type Item<C extends CollectionName> = Database[C][number];

/** Collections qu'un module externe (synchro de Livres, partage reçu, document de photos) peut remplacer d'un coup. */
export type ExternalPatch = Partial<
  Pick<Database, 'books' | 'highlights' | 'bookmarks' | 'settings' | 'concepts' | 'maps' | 'arguments' | 'studies' | 'plans' | 'drafts' | 'cards' | 'workspaces' | 'groups' | 'wsItems'>
>;

export interface State extends Database {
  ready: boolean;
  route: Route;
  activeHighlightId: string | null;
  jump: JumpRequest | null;
  /** Retour demandé vers un signet (⌘K, journal) : le lecteur l'exécute une fois prêt. */
  bookmarkJump: BookmarkJump | null;
  importing: number;
  toasts: Toast[];
  commandOpen: boolean;
  /** Espaces chiffrés déverrouillés pendant cette session (jamais enregistré ; voir src/lib/spaces.ts). */
  unlockedSpaces: string[];

  init(): Promise<void>;
  navigate(route: Route): void;
  setCommandOpen(open: boolean): void;
  toast(message: string, tone?: Toast['tone'], action?: Toast['action']): void;
  dismissToast(id: string): void;

  // ── Génériques (pour toutes les collections) ──
  insert<C extends CollectionName>(col: C, item: Item<C>): Item<C>;
  patch<C extends CollectionName>(col: C, id: string, patch: Partial<Item<C>>): void;
  /** Suppression simple, sans cascade (préférer les removeX spécifiques quand ils existent). */
  remove<C extends CollectionName>(col: C, id: string): void;

  // ── Livres ──
  /** `toWorkspace: false` : jamais rangé dans un espace (synchro en arrière-plan). */
  importFiles(files: PickedFile[], opts?: { toWorkspace?: boolean; /** Forcer l'import comme livre (lecture seule), même pour un .md/.docx. */ asBook?: boolean }): Promise<Book[]>;
  updateBook(id: string, patch: Partial<Book>): void;
  removeBook(id: string): Promise<void>;
  /** Ouvre un livre dans le lecteur. `split` : second livre côte à côte. */
  openBook(id: string, split?: string | null): void;

  // ── Extraits ──
  addHighlight(
    h: Omit<Highlight, 'id' | 'createdAt' | 'updatedAt' | 'note' | 'conceptIds' | 'noteKind' | 'printedPage'> &
      Partial<Pick<Highlight, 'note' | 'conceptIds' | 'noteKind' | 'printedPage'>>,
  ): Highlight;
  updateHighlight(id: string, patch: Partial<Highlight>): void;
  removeHighlight(id: string): void;
  setActiveHighlight(id: string | null): void;
  jumpToHighlight(id: string): void;
  setCategoryOf(highlightId: string, category: CategoryId | null): void;

  // ── Signets ──
  addBookmark(b: Omit<Bookmark, 'id' | 'createdAt'>): Bookmark;
  updateBookmark(id: string, patch: Partial<Bookmark>): void;
  /** Supprime un signet (toast « Annuler » ; ⌘Z le remet aussi). */
  removeBookmark(id: string, opts?: { silent?: boolean }): void;
  /** Ouvre le livre du signet (au besoin) et y retourne. */
  jumpToBookmark(id: string): void;

  // ── Concepts ──
  addConcept(name: string, definition?: string, programme?: Concept['programme']): Concept;
  updateConcept(id: string, patch: Partial<Concept>): void;
  removeConcept(id: string): void;
  toggleHighlightConcept(highlightId: string, conceptId: string): void;

  // ── Carte d'argument ──
  getMap(bookId: string): ArgumentMap;
  setMap(bookId: string, map: ArgumentMap): void;
  addHighlightToMap(highlightId: string): void;

  // ── Espaces de travail ──
  createWorkspace(name: string): Workspace;
  removeWorkspace(id: string): void;
  createGroup(workspaceId: string, parentId: string | null, name: string): WorkspaceGroup;
  /** Supprime un groupe : ses éléments et sous-groupes remontent dans le parent. */
  removeGroup(id: string): void;
  /** Ajoute un élément à un espace (sans doublon dans le même espace). */
  /** null : espace chiffré verrouillé, rien n'est rangé (la personne en est prévenue). */
  addToWorkspace(workspaceId: string, groupId: string | null, kind: WorkspaceItemKind, refId: string): WorkspaceItem | null;
  moveWsItem(itemId: string, groupId: string | null, order?: number): void;
  removeFromWorkspace(itemId: string): void;
  /**
   * Retrait groupé (sélection multiple) : les documents restent dans la bibliothèque. Une seule
   * transaction (un ⌘Z), un toast « N éléments retirés — Annuler ». Renvoie le nombre retiré.
   */
  removeManyFromWorkspace(itemIds: string[]): number;
  /**
   * Suppression groupée d'éléments de natures mêlées (livres, écrits, plans…) : comme trashDeleteMany,
   * une entrée de corbeille par élément, un seul ⌘Z et un toast « N éléments placés dans la corbeille — Annuler ».
   */
  trashDeleteMixed(targets: { kind: TrashKind; id: string }[]): TrashEntry[];

  // ── Écrits ──
  removeDraft(id: string): Promise<void>;

  updateSettings(patch: Partial<Settings>): void;

  // ── Corbeille ──
  /** Place un élément et tout ce qui en dépend dans la corbeille (rien n'est effacé du disque). */
  trashDelete(kind: TrashKind, id: string, opts?: { mode?: 'lift' | 'tree'; silent?: boolean }): TrashEntry | null;
  /**
   * Suppression groupée (sélection multiple) : une entrée de corbeille par élément (restaurables un à un),
   * mais une seule opération pour l'utilisateur : un toast « N … placés dans la corbeille — Annuler »
   * qui restaure tout, et un seul pas d'annulation (⌘Z).
   */
  trashDeleteMany(kind: TrashKind, ids: string[], opts?: { silent?: boolean }): TrashEntry[];
  /** Remet un élément de la corbeille exactement en place. */
  restoreFromTrash(entryId: string, opts?: { silent?: boolean }): RestoreResult;
  /** Supprime définitivement (fichiers compris). Sans argument : vide la corbeille. */
  purgeTrash(entryIds?: string[], reason?: 'manual' | 'empty' | 'expired'): Promise<number>;
  /** Purge des éléments de plus de 30 jours (appelée au démarrage). */
  purgeExpiredTrash(): Promise<number>;

  // ── Journal et annulation ──
  /** Annule la dernière action sur les données (⌘Z). */
  undo(): boolean;
  /** Rétablit la dernière action annulée (⇧⌘Z). */
  redo(): boolean;
  /** « Revenir à l'état d'avant » une entrée du journal. */
  revertActivity(entryId: string): RestoreResult;
  /** Ajoute une entrée au journal (export, etc.). */
  logActivity(e: Omit<ActivityEntry, 'id' | 'at' | 'startedAt'>): void;
  /**
   * Écriture venue d'une synchro externe (Livres) : hors de ⌘Z et du journal ligne par ligne.
   * `update` reçoit l'état courant et renvoie les collections à remplacer ; `log` : une entrée groupée.
   */
  applyExternal(update: (s: State) => ExternalPatch | null, log?: Omit<ActivityEntry, 'id' | 'at' | 'startedAt'>): void;
}

export interface RestoreResult {
  ok: boolean;
  message: string;
}

/** Durée de conservation dans la corbeille. */
export const TRASH_DAYS = 30;
export const TRASH_MS = TRASH_DAYS * 86_400_000;

const pickDb = (s: State): Database => ({
  version: 2,
  books: s.books,
  highlights: s.highlights,
  concepts: s.concepts,
  maps: s.maps,
  arguments: s.arguments,
  studies: s.studies,
  plans: s.plans,
  drafts: s.drafts,
  cards: s.cards,
  workspaces: s.workspaces,
  groups: s.groups,
  wsItems: s.wsItems,
  bookmarks: s.bookmarks,
  settings: s.settings,
  trash: s.trash,
  activity: s.activity,
  mapVersions: s.mapVersions,
});

const pickData = (s: State): UndoData => ({
  books: s.books,
  highlights: s.highlights,
  concepts: s.concepts,
  maps: s.maps,
  arguments: s.arguments,
  studies: s.studies,
  plans: s.plans,
  drafts: s.drafts,
  cards: s.cards,
  workspaces: s.workspaces,
  groups: s.groups,
  wsItems: s.wsItems,
  bookmarks: s.bookmarks,
  trash: s.trash,
});

// ─────────────────────────────────────────────────────────────
// Point central du journal et de l'annulation : chaque écriture du store
// (actions, patch génériques, useStore.setState des modules) passe par ici.
// Les changements d'un même tour de boucle forment une transaction.
// ─────────────────────────────────────────────────────────────
const UNDO_COLS: UndoCol[] = [...TRACKED, 'trash'];
const UNDO_MAX = 100;
const UNDO_COALESCE_MS = 1500;

interface Tx {
  label: string;
  changes: ItemChange[];
  at: number;
}
let undoStack: Tx[] = [];
let redoStack: Tx[] = [];
/** > 0 : écritures non enregistrées (chargement, application d'une annulation). */
let quiet = 0;
let nextMeta: Meta | null = null;
let pending: { changes: ItemChange[]; meta: Meta | null } | null = null;
let rawSet: (partial: Partial<State>) => void = () => {};
let lastTrashToastAt = 0;
let initPromise: Promise<void> | null = null;

/** Exposé aux tests et à l'interface : état des piles d'annulation. */
export const undoInfo = () => ({ undo: undoStack.map((t) => t.label), redo: redoStack.map((t) => t.label) });

function recordChange(prev: State, next: State) {
  if (!prev.ready || !next.ready) {
    nextMeta = null;
    return;
  }
  const meta = nextMeta;
  nextMeta = null;
  if (quiet) return;
  if (!UNDO_COLS.some((c) => (prev as any)[c] !== (next as any)[c])) return;
  const changes = diffData(pickData(prev), pickData(next), UNDO_COLS);
  if (!changes.length) return;
  if (!pending) {
    pending = { changes: [], meta: null };
    queueMicrotask(flush);
  }
  pending.changes.push(...changes);
  if (meta) pending.meta = meta;
}

function flush() {
  const p = pending;
  pending = null;
  if (!p) return;
  const changes = composeChanges(p.changes);
  if (!changes.length) return;
  const s = useStore.getState();
  const entries = buildEntries(changes, p.meta, s);
  const now = Date.now();
  const undoable =
    p.meta?.undoable !== false &&
    p.meta?.action !== 'import' &&
    !changes.some((c) => (c.col === 'books' || c.col === 'drafts') && c.before == null);
  if (undoable) {
    const label = entries.length === 1 ? labelOf(entries[0]) : entries.length ? `${entries.length} modifications` : 'réorganisation';
    const last = undoStack[undoStack.length - 1];
    const single = changes.length === 1 && changes[0].before != null && changes[0].after != null && !p.meta;
    if (
      single &&
      last &&
      !redoStack.length &&
      now - last.at < UNDO_COALESCE_MS &&
      last.changes.length === 1 &&
      last.changes[0].col === changes[0].col &&
      last.changes[0].id === changes[0].id &&
      last.changes[0].before != null &&
      last.changes[0].after != null
    ) {
      last.changes = [{ ...last.changes[0], after: changes[0].after }];
      last.at = now;
    } else {
      undoStack.push({ label, changes, at: now });
      if (undoStack.length > UNDO_MAX) undoStack = undoStack.slice(-UNDO_MAX);
    }
    redoStack = [];
  }
  if (entries.length) rawSet({ activity: mergeActivity(s.activity, entries, now, s, uid) });
}

/** Termine immédiatement la transaction en cours (avant une annulation, par exemple). */
function flushNow() {
  if (pending) flush();
}

/**
 * La prochaine écriture forme une étape d'annulation distincte (pas de fusion avec la
 * précédente, même rapprochée) : rangement automatique de la carte, début d'un glisser…
 */
export function separateUndoStep() {
  flushNow();
  const last = undoStack[undoStack.length - 1];
  if (last) last.at = 0;
}

/**
 * Garde d'écriture : appelée avant chaque écriture locale ; `true` = refusée (rien ne change). Le travail
 * à plusieurs l'installe chez un invité à qui l'hôte n'a pas tout permis (src/features/collab/session.ts).
 */
type WriteGuard = (prev: State, next: State) => boolean;
let writeGuard: WriteGuard | null = null;
export function setWriteGuard(g: WriteGuard | null) {
  writeGuard = g;
}

/** Middleware : enveloppe setState (actions ET useStore.setState externes). */
/** Les « Annuler » des toasts précédents ne correspondent plus à l'état : on les retire. */
function dropActionToasts() {
  const s = useStore.getState();
  if (s.toasts.some((t) => t.action)) rawSet({ toasts: s.toasts.filter((t) => !t.action) });
}

const tracked =
  (config: StateCreator<State>): StateCreator<State> =>
  (set, get, api) => {
    const orig = api.setState;
    rawSet = (partial) => orig(partial);
    const wrapped: typeof api.setState = (partial, replace) => {
      const prev = api.getState();
      // Écriture locale refusée avant de s'appliquer (travail à plusieurs : invité sans la permission).
      // Les changements reçus (applyExternal, `quiet`) ne passent pas par ici.
      if (writeGuard && !quiet && prev.ready) {
        const p = typeof partial === 'function' ? (partial as (s: State) => Partial<State>)(prev) : partial;
        if (writeGuard(prev, (replace ? p : { ...prev, ...p }) as State)) return;
        (orig as any)(p, replace);
        recordChange(prev, api.getState());
        return;
      }
      (orig as any)(partial, replace);
      recordChange(prev, api.getState());
    };
    api.setState = wrapped;
    return config(wrapped, get, api);
  };

const colOfKind = (k: TrashKind) => KIND_COL[k];

/** Applique une liste de changements (sens annuler ou rétablir) ; renvoie s'il s'est passé quelque chose. */
function applyChanges(changes: ItemChange[], dir: 'undo' | 'redo', force = false, meta?: Meta): boolean {
  const s = useStore.getState();
  const data = pickData(s);
  let changed = false;
  for (const ch of changes) if (applyChange(data, ch, dir, force) === 'ok') changed = true;
  if (!changed) return false;
  if (meta) {
    nextMeta = meta;
    useStore.setState(data as Partial<State>);
  } else {
    quiet++;
    try {
      useStore.setState(data as Partial<State>);
    } finally {
      quiet--;
    }
  }
  return true;
}

/** Où se trouve un élément supprimé : dans une entrée de corbeille (racine ou cascade). */
function findInTrash(trash: TrashEntry[], col: TrackedCollection, id: string): TrashEntry | null {
  return trash.find((t) => t.changes.some((c) => c.col === col && c.id === id && c.after == null && c.before != null)) ?? null;
}

/** Message d'empêchement si le parent indispensable d'un élément manque. */
function parentBlock(kind: TrashKind, root: any, d: UndoData): string | null {
  if (!root) return null;
  const need: { col: TrackedCollection; id: string | null; what: string }[] = [];
  if (kind === 'highlight' || kind === 'study') need.push({ col: 'books', id: root.bookId, what: 'le livre' });
  if (kind === 'card') {
    need.push({ col: 'highlights', id: root.highlightId, what: 'l’extrait' });
    need.push({ col: 'concepts', id: root.conceptId, what: 'le concept' });
    need.push({ col: 'books', id: root.bookId, what: 'le livre' });
  }
  if (kind === 'group') need.push({ col: 'workspaces', id: root.workspaceId, what: 'l’espace' });
  const own = kind === 'highlight' ? 'cet extrait' : kind === 'study' ? 'cette fiche-texte' : kind === 'card' ? 'cette carte' : 'ce groupe';
  for (const n of need) {
    if (!n.id || (d as any)[n.col].some((x: { id: string }) => x.id === n.id)) continue;
    const t = findInTrash(d.trash, n.col, n.id);
    if (t) {
      const what = t.refId === n.id ? `${n.what} « ${t.title} »` : `« ${t.title} »`;
      return `Restaurez d’abord ${what} : ${own} en dépend.`;
    }
    return `${n.what.charAt(0).toUpperCase() + n.what.slice(1)} dont dépend ${own} a été supprimé définitivement : la restauration est impossible.`;
  }
  return null;
}

/** Adapte un élément restauré en cascade à ce qui existe encore ; null = à ne pas restaurer. */
function fitChild(col: TrackedCollection, item: any, d: UndoData): any | null {
  const has = (c: TrackedCollection, id: string | null | undefined) => !id || (d as any)[c].some((x: { id: string }) => x.id === id);
  switch (col) {
    case 'highlights':
    case 'studies':
    case 'bookmarks':
      return has('books', item.bookId) ? item : null;
    case 'cards':
      return has('highlights', item.highlightId) && has('concepts', item.conceptId) && has('books', item.bookId) ? item : null;
    case 'groups':
      if (!has('workspaces', item.workspaceId)) return null;
      return has('groups', item.parentId) ? item : { ...item, parentId: null };
    case 'wsItems': {
      if (!has('workspaces', item.workspaceId)) return null;
      const refCol: Record<string, TrackedCollection> = { book: 'books', map: 'books', draft: 'drafts', plan: 'plans', argument: 'arguments', study: 'studies' };
      const isFreeMap = item.kind === 'map' && !!d.maps[item.refId];
      if (!isFreeMap && !has(refCol[item.kind] ?? 'books', item.refId)) return null;
      return has('groups', item.groupId) ? item : { ...item, groupId: null };
    }
    default:
      return item;
  }
}

/**
 * Après une restauration : ce qui vient de revenir ne doit pas pointer vers ce qui est
 * encore dans la corbeille. On applique la cascade de chaque entrée restante (racine absente :
 * seules les références sont retirées) et on l'ajoute à son entrée, qui saura les remettre.
 */
function recascade(d: UndoData): void {
  d.trash = d.trash.map((t) => {
    const byKind = new Map<TrashKind, { id: string; parentId: string | null }[]>();
    for (const c of t.changes) {
      if (c.after != null || c.before == null || c.col === 'maps' || c.col === 'wsItems' || c.col === 'trash') continue;
      const kind = COL_KIND[c.col as TrackedCollection];
      if (!TRASHABLE.has(kind)) continue;
      byKind.set(kind as TrashKind, [...(byKind.get(kind as TrashKind) ?? []), { id: c.id, parentId: (c.before as any)?.parentId ?? null }]);
    }
    let cur: Data = d;
    const added: ItemChange[] = [];
    for (const [kind, list] of byKind) {
      const next =
        kind === 'group' && t.mode !== 'tree'
          ? list.reduce<Data>((acc, g) => cascade(acc, 'group', g.id, { mode: 'lift', groupParentId: g.parentId }), cur)
          : cascadeMany(cur, kind, list.map((x) => x.id), { mode: t.mode });
      if (next !== cur) {
        added.push(...diffData(cur, next, TRACKED, true));
        cur = next;
      }
    }
    if (!added.length) return t;
    for (const col of TRACKED) (d as any)[col] = (cur as any)[col];
    return { ...t, changes: [...t.changes, ...added] };
  });
}

/** Fichiers à effacer au vidage. */
function filesOf(kind: TrashKind, root: any, s?: { highlights: Highlight[] }): TrashEntry['files'] {
  // Livre papier : aucun fichier source, seulement les photos de pages de ses extraits.
  // Vidéo : aucun fichier source, seulement sa transcription.
  if (kind === 'book' && root.format === 'video') return [{ ownerId: root.id, fileName: 'transcript.json' }];
  if (kind === 'book' && root.format === 'paper')
    return (s?.highlights ?? []).filter((h) => h.bookId === root.id && h.photo).map((h) => ({ ownerId: root.id, fileName: h.photo! }));
  // Extrait d'un livre papier tiré d'une photo : la photo part au vidage.
  if (kind === 'highlight' && typeof root.photo === 'string' && root.photo) return [{ ownerId: root.bookId, fileName: root.photo }];
  if (kind === 'book') {
    // Document de photos : toutes les pages, et le texte reconnu / la copie affichable de chacune.
    const pages: string[] = Array.isArray(root.pages) && root.pages.length > 1 ? root.pages : [];
    if (!pages.length) return [{ ownerId: root.id, fileName: root.fileName }];
    return [
      ...pages.map((f) => ({ ownerId: root.id, fileName: f })),
      { ownerId: root.id, fileName: 'ocr.json' },
      { ownerId: root.id, fileName: 'display.jpg' },
      ...pages.slice(1).flatMap((_, i) => [
        { ownerId: root.id, fileName: `ocr-p${i + 2}.json` },
        { ownerId: root.id, fileName: `display-p${i + 2}.jpg` },
      ]),
    ];
  }
  // L'éditeur garde aussi une copie de la version précédente (document.prev.docx).
  // … et son historique de versions (versions/*.docx), effacé avec lui au vidage.
  if (kind === 'draft')
    return [
      { ownerId: root.id, fileName: root.fileName },
      { ownerId: root.id, fileName: 'document.prev.docx' },
      ...((root.versions ?? []) as { fileName: string }[]).map((v) => ({ ownerId: root.id, fileName: v.fileName })),
    ];
  return [];
}

/** « Avec 12 extraits, la carte d'argument et 3 cartes de révision ». */
function detailOf(kind: TrashKind, changes: ItemChange[], rootId: string): string {
  const rootCol = colOfKind(kind);
  const removed = (col: UndoCol) => changes.filter((c) => c.col === col && c.after == null && !(col === rootCol && c.id === rootId)).length;
  const touched = (col: UndoCol) => changes.filter((c) => c.col === col && c.before != null && c.after != null).length;
  const join = (bits: string[]) => (bits.length > 1 ? `${bits.slice(0, -1).join(', ')} et ${bits[bits.length - 1]}` : (bits[0] ?? ''));
  const n = (bits: string[], k: number, one: string, many: string) => k && bits.push(`${k} ${k > 1 ? many : one}`);
  // Groupe dégroupé : rien n'est retiré, son contenu remonte d'un niveau.
  if (kind === 'group' && !changes.some((c) => c.after == null && !(c.col === 'groups' && c.id === rootId))) {
    const moved: string[] = [];
    n(moved, touched('groups'), 'sous-groupe', 'sous-groupes');
    n(moved, touched('wsItems'), 'référence', 'références');
    return moved.length ? `Contenu remonté d’un niveau : ${join(moved)}` : 'Groupe vide';
  }
  const bits: string[] = [];
  n(bits, removed('highlights'), 'extrait', 'extraits');
  if (removed('maps')) bits.push('la carte d’argument');
  n(bits, removed('studies'), 'fiche-texte', 'fiches-texte');
  n(bits, removed('cards'), 'carte de révision', 'cartes de révision');
  n(bits, removed('bookmarks'), 'signet', 'signets');
  n(bits, removed('groups'), 'groupe', 'groupes');
  const group = kind === 'workspace' || kind === 'group';
  n(bits, removed('wsItems'), group ? 'référence' : 'référence dans un espace', group ? 'références' : 'références dans des espaces');
  // Références retirées d'autres éléments (qui, eux, restent en place).
  const refs: string[] = [];
  n(refs, touched('highlights'), 'extrait', 'extraits');
  n(refs, touched('concepts'), 'concept', 'concepts');
  n(refs, touched('arguments'), 'argument', 'arguments');
  n(refs, touched('plans'), 'plan', 'plans');
  n(refs, touched('maps'), 'carte d’argument', 'cartes d’argument');
  const out: string[] = [];
  if (bits.length) out.push(`Avec ${join(bits)}`);
  if (refs.length) out.push(`${bits.length ? 'retiré' : 'Retiré'} de ${join(refs)}`);
  return out.join(' ; ');
}

/** « livres », « écrits »… (accord au masculin : « placés », « restaurés »). */
function pluralKind(kind: TrashKind, n: number): string {
  const L: Partial<Record<TrashKind, [string, string]>> = {
    book: ['livre', 'livres'],
    draft: ['écrit', 'écrits'],
    plan: ['plan', 'plans'],
    argument: ['argument', 'arguments'],
    concept: ['concept', 'concepts'],
    highlight: ['extrait', 'extraits'],
    workspace: ['espace', 'espaces'],
    group: ['groupe', 'groupes'],
    map: ['carte', 'cartes'],
  };
  const [one, many] = L[kind] ?? ['élément', 'éléments'];
  return n > 1 ? many : one;
}

/** Fusionne en un seul pas d'annulation les transactions empilées depuis `before` (opération groupée). */
function mergeNewTx(before: Set<Tx>, label: string) {
  const added = undoStack.filter((t) => !before.has(t));
  if (added.length < 2) return;
  const keep = undoStack.filter((t) => before.has(t));
  // Annuler applique les changements dans l'ordre : la dernière transaction passe en premier.
  const changes = [...added].reverse().flatMap((t) => t.changes);
  undoStack = [...keep, { label, changes, at: Date.now() }];
}

function trashToastText(e: TrashEntry): string {
  if (e.kind === 'highlight') return 'Extrait placé dans la corbeille';
  if (e.kind === 'card') return 'Carte placée dans la corbeille';
  if (e.kind === 'study') return 'Fiche-texte placée dans la corbeille';
  if (e.kind === 'map') return `Carte « ${e.title} » placée dans la corbeille`;
  return `« ${e.title} » placé dans la corbeille`;
}

// Fichiers ouverts avec Marginalia (double-clic, « Ouvrir avec ») pendant cette session : la visite
// guidée d'un nouvel utilisateur attend alors qu'il revienne à l'accueil, au lieu de l'interrompre.
let openedFiles = false;
export const filesOpenedThisSession = () => openedFiles;

export const useStore = create<State>()(tracked((set, get) => ({
  ...emptyDb(),
  ready: false,
  route: { name: 'home' },
  activeHighlightId: null,
  jump: null,
  bookmarkJump: null,
  importing: 0,
  toasts: [],
  commandOpen: false,
  unlockedSpaces: [],

  init() {
    // Une seule initialisation : React.StrictMode appelle l'effet deux fois en développement,
    // et un second chargement de la base écraserait la purge de corbeille faite par le premier.
    if (initPromise) return initPromise;
    initPromise = (async () => {
      let db: Database | null = null;
      let loadError = false;
      try {
        db = await host.loadDb();
      } catch (e) {
        console.error(e);
        loadError = true;
      }
      // Lecture impossible (≠ premier lancement) : on n'écrit rien, sinon une base vide remplacerait la vraie.
      if (loadError) persistBlocked = true;
      host.onNotice?.((n) => {
        // Éléments cités par l'avis : leurs titres (que le processus principal ne voit pas toujours).
        const s = get();
        const titles = (n.items ?? []).map((id) => s.drafts.find((d) => d.id === id)?.title ?? s.books.find((b) => b.id === id)?.title).filter((t): t is string => !!t);
        const list = titles.length ? ` : ${titles.map((t) => `« ${t} »`).join(', ')}` : '';
        const message = n.message.includes('{éléments}') ? n.message.replace('{éléments}', list) : n.message + list;
        get().toast(message, n.tone, n.tone === 'success' ? undefined : { label: 'OK', run: () => {} });
      });
      host.onFlushRequest?.(flushPendingSave);
      set({ ...migrate(db), ready: true });
      // Rendu neuf après le verrouillage d'un espace : les autres espaces restés ouverts sont repris, puis
      // l'écran revient où il était (itinéraire passé par le processus principal, identifiants seulement).
      await reopenSpaces();
      const back = startRoute(get());
      if (back) get().navigate(back);
      if (loadError)
        get().toast('Impossible de lire vos données : rien ne sera enregistré pendant cette session. Quittez puis relancez Marginalia.', 'error', {
          label: 'OK',
          run: () => {},
        });
      rawSet({ activity: pruneActivity(get().activity, Date.now()) });
      get()
        .purgeExpiredTrash()
        .catch((e) => console.warn('corbeille', e));
      host.onOpenFiles((files) => {
        openedFiles = true;
        get()
          .importFiles(files)
          .then((books) => {
            if (books.length === 1) get().openBook(books[0].id);
          });
      });
    })();
    return initPromise;
  },

  navigate(route) {
    set({ route, activeHighlightId: null });
  },
  setCommandOpen(open) {
    set({ commandOpen: open });
  },
  toast(message, tone = 'info', action) {
    // Les modules annoncent parfois eux-mêmes « … supprimé » : la corbeille l'a déjà dit, avec « Annuler ».
    if (tone === 'info' && !action && /supprim/i.test(message) && Date.now() - lastTrashToastAt < 2000) return;
    // Exports : tous les modules confirment par un toast de succès ; on le consigne au journal.
    if (tone === 'success' && /export/i.test(message)) logExport(message);
    const id = uid();
    set((s) => ({ toasts: [...s.toasts, { id, message, tone, action }] }));
    setTimeout(() => get().dismissToast(id), action ? 6000 : 3600);
  },
  dismissToast(id) {
    if (!get().toasts.some((t) => t.id === id)) return;
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
  },

  insert(col, item) {
    set((s) => ({ [col]: [...(s[col] as any[]), item] }) as Partial<State>);
    return item;
  },
  patch(col, id, patch) {
    set(
      (s) =>
        ({
          [col]: (s[col] as any[]).map((x) =>
            x.id === id ? { ...x, ...patch, ...('updatedAt' in x ? { updatedAt: Date.now() } : {}) } : x,
          ),
        }) as Partial<State>,
    );
  },
  remove(col, id) {
    if (col === 'wsItems') return get().removeFromWorkspace(id);
    if (col === 'bookmarks') return get().removeBookmark(id);
    const kind = COL_KIND[col] as TrashKind;
    if (TRASHABLE.has(kind)) get().trashDelete(kind, id);
  },

  async importFiles(files, opts) {
    const r0 = get().route;
    const target =
      opts?.toWorkspace === false
        ? null
        : r0.name === 'workspace'
          ? { workspaceId: r0.workspaceId, groupId: r0.groupId }
          : r0.name === 'import' && r0.workspaceId
            ? { workspaceId: r0.workspaceId, groupId: r0.groupId ?? null }
            : null;
    const added: Book[] = [];
    // Un partage « .marginalia » n'est jamais un livre : il ouvre la fenêtre « Recevoir » (aperçu, puis import).
    const shares = files.filter((f) => isShareFile(f.name));
    if (shares.length) {
      files = files.filter((f) => !isShareFile(f.name));
      window.dispatchEvent(new CustomEvent('mg:open-share', { detail: { files: shares } }));
    }
    set((s) => ({ importing: s.importing + files.length }));
    const drafts: { id: string; title: string }[] = [];
    for (const f of files) {
      try {
        // Un document Word, OpenDocument ou Markdown est un écrit (éditable), pas un livre.
        if (!opts?.asBook && isDraftFile(f.name)) {
          const d = await createDraftFromFile(f.name, f.data);
          drafts.push(d);
          if (target && get().workspaces.some((w) => w.id === target.workspaceId)) get().addToWorkspace(target.workspaceId, target.groupId, 'draft', d.id);
          continue;
        }
        // Livre reçu « sans fichier » : le même fichier (même SHA-256) complète l'entrée au lieu de créer un doublon.
        const done = await completeMissingBook(f);
        if (done) {
          added.push(done);
          continue;
        }
        const meta = await extractMetadata(f);
        const id = uid();
        const ext = extOf(f.name);
        // Extension réelle d'après le contenu (photo sans extension, extension trompeuse…).
        const sniffedExt = sniffFile(f.data).ext;
        // Le nom stocké ne prend l'extension que si elle est sûre : venue du nom de fichier reçu, elle
        // pourrait porter « /../ » ou un octet nul (« x./../../evil » → « source./evil »).
        const safeExt = (sniffedExt ?? ext).toLowerCase();
        const fileName = `source.${/^[a-z0-9]{1,8}$/.test(safeExt) ? safeExt : 'bin'}`;
        // Import dans un espace chiffré ouvert : le fichier est scellé dès sa première écriture.
        const space = target && newItemSpace(target.workspaceId);
        await host.storeFile(id, fileName, f.data, space ? { space } : undefined);
        const book: Book = {
          id,
          title: meta.title,
          author: meta.author,
          format: meta.format,
          fileName,
          originalName: f.name,
          size: f.data.byteLength,
          addedAt: Date.now(),
          lastOpenedAt: null,
          progress: 0,
          position: null,
          cover: meta.cover,
          edition: { ...EMPTY_EDITION, ...(meta.edition ?? {}) },
        };
        added.push(book);
        nextMeta = { action: 'import' };
        set((s) => ({ books: [book, ...s.books] }));
        // Ajout à un espace seulement si l'import a été lancé depuis cet espace (pas depuis la bibliothèque).
        if (target && get().workspaces.some((w) => w.id === target.workspaceId)) get().addToWorkspace(target.workspaceId, target.groupId, 'book', id);
      } catch (e) {
        console.error(e);
        get().toast(`Impossible d’importer « ${f.name} »`, 'error');
      } finally {
        set((s) => ({ importing: Math.max(0, s.importing - 1) }));
      }
    }
    if (added.length) {
      get().toast(added.length === 1 ? `« ${added[0].title} » ajouté` : `${added.length} documents ajoutés`, 'success');
    }
    if (drafts.length) {
      const first = drafts[0];
      get().toast(
        drafts.length === 1 ? `« ${first.title} » ajouté à tes écrits` : `${drafts.length} documents ajoutés à tes écrits`,
        'success',
        drafts.length === 1 ? { label: 'Ouvrir', run: () => get().navigate({ name: 'write', draftId: first.id }) } : { label: 'Voir', run: () => get().navigate({ name: 'write', draftId: null }) },
      );
    }
    return added;
  },

  updateBook(id, patch) {
    set((s) => ({ books: s.books.map((b) => (b.id === id ? { ...b, ...patch } : b)) }));
  },

  async removeBook(id) {
    // Le fichier reste sur le disque jusqu'au vidage de la corbeille (ou 30 jours).
    get().trashDelete('book', id);
  },

  openBook(id, split = null) {
    get().updateBook(id, { lastOpenedAt: Date.now() });
    set({ route: { name: 'reader', bookId: id, tab: 'lecture', splitBookId: split }, activeHighlightId: null });
  },

  addHighlight(h) {
    const now = Date.now();
    const full: Highlight = {
      note: '',
      conceptIds: [],
      noteKind: null,
      printedPage: '',
      ...h,
      id: uid(),
      createdAt: now,
      updatedAt: now,
    };
    set((s) => ({ highlights: [...s.highlights, full] }));
    return full;
  },
  updateHighlight(id, patch) {
    set((s) => ({
      highlights: s.highlights.map((h) => {
        if (h.id !== id) return h;
        const next = { ...h, ...patch, updatedAt: Date.now() };
        // Un surlignage simple devient note de marge (ou catégorisé) dès qu'on lui ajoute quelque chose.
        if (next.plain && (next.category !== null || next.note.trim() || next.noteKind)) delete next.plain;
        return next;
      }),
    }));
  },
  removeHighlight(id) {
    get().trashDelete('highlight', id);
  },
  setActiveHighlight(id) {
    set({ activeHighlightId: id });
  },
  jumpToHighlight(id) {
    const h = get().highlights.find((x) => x.id === id);
    if (!h) return;
    const r = get().route;
    const inReader = r.name === 'reader' && (r.bookId === h.bookId || r.splitBookId === h.bookId) && r.tab === 'lecture';
    if (!inReader) {
      get().updateBook(h.bookId, { lastOpenedAt: Date.now() });
      set({ route: { name: 'reader', bookId: h.bookId, tab: 'lecture', splitBookId: null } });
    }
    set({ activeHighlightId: id, jump: { highlightId: id, nonce: Date.now() } });
  },
  setCategoryOf(highlightId, category) {
    get().updateHighlight(highlightId, { category });
  },

  addBookmark(b) {
    const full: Bookmark = { ...b, id: uid(), createdAt: Date.now() };
    set((s) => ({ bookmarks: [...s.bookmarks, full] }));
    return full;
  },
  updateBookmark(id, patch) {
    set((s) => ({ bookmarks: s.bookmarks.map((b) => (b.id === id ? { ...b, ...patch, id } : b)) }));
  },
  removeBookmark(id, opts = {}) {
    flushNow();
    const s = get();
    const index = s.bookmarks.findIndex((b) => b.id === id);
    if (index < 0) return;
    const bm = s.bookmarks[index];
    set({ bookmarks: s.bookmarks.filter((b) => b.id !== id) });
    if (opts.silent) return;
    const change: ItemChange = { col: 'bookmarks', id, before: bm, after: null, prevId: s.bookmarks[index - 1]?.id ?? null, index };
    get().toast('Signet supprimé', 'info', {
      label: 'Annuler',
      run: () => {
        flushNow();
        applyChanges([change], 'undo', false, { action: 'restore', kind: 'bookmark', refId: id, bookId: bm.bookId, title: bm.label || 'Signet', summary: 'Signet remis' });
        dropActionToasts();
      },
    });
  },
  jumpToBookmark(id) {
    const b = get().bookmarks.find((x) => x.id === id);
    if (!b || !get().books.some((x) => x.id === b.bookId)) return;
    const r = get().route;
    const inReader = r.name === 'reader' && (r.bookId === b.bookId || r.splitBookId === b.bookId) && r.tab === 'lecture';
    if (!inReader) {
      get().updateBook(b.bookId, { lastOpenedAt: Date.now() });
      set({ route: { name: 'reader', bookId: b.bookId, tab: 'lecture', splitBookId: null }, activeHighlightId: null });
    }
    set({ bookmarkJump: { bookmarkId: id, nonce: Date.now() } });
  },

  addConcept(name, definition = '', programme = null) {
    const norm = (x: string) => x.trim().toLowerCase();
    const existing = get().concepts.find((c) => norm(c.name) === norm(name));
    if (existing) return existing;
    const now = Date.now();
    const c: Concept = { id: uid(), name: name.trim(), definition, senses: [], links: [], programme, createdAt: now, updatedAt: now };
    set((s) => ({ concepts: [...s.concepts, c] }));
    return c;
  },
  updateConcept(id, patch) {
    set((s) => ({ concepts: s.concepts.map((c) => (c.id === id ? { ...c, ...patch, updatedAt: Date.now() } : c)) }));
  },
  removeConcept(id) {
    get().trashDelete('concept', id);
  },
  toggleHighlightConcept(highlightId, conceptId) {
    set((s) => ({
      highlights: s.highlights.map((h) =>
        h.id !== highlightId
          ? h
          : {
              ...h,
              conceptIds: h.conceptIds.includes(conceptId) ? h.conceptIds.filter((x) => x !== conceptId) : [...h.conceptIds, conceptId],
              updatedAt: Date.now(),
            },
      ),
    }));
  },

  getMap(bookId) {
    return get().maps[bookId] ?? { bookId, nodes: [], edges: [], viewport: null };
  },
  setMap(bookId, map) {
    set((s) => ({ maps: { ...s.maps, [bookId]: map } }));
  },
  addHighlightToMap(highlightId) {
    const h = get().highlights.find((x) => x.id === highlightId);
    if (!h) return;
    const map = get().getMap(h.bookId);
    if (map.nodes.some((n) => n.highlightId === highlightId)) {
      get().toast('Déjà sur la carte');
      return;
    }
    const i = map.nodes.length;
    const node = { id: uid(), highlightId, text: '', x: 80 + (i % 4) * 300, y: 80 + Math.floor(i / 4) * 200 };
    get().setMap(h.bookId, { ...map, nodes: [...map.nodes, node] });
    get().toast('Ajouté à la carte d’argument', 'success');
  },

  createWorkspace(name) {
    const tints = ['--cat-these', '--cat-argument', '--cat-concept', '--cat-exemple', '--cat-probleme', '--cat-objection'];
    const n = get().workspaces.length;
    const ws: Workspace = { id: uid(), name: name.trim() || 'Nouvel espace', tint: tints[n % tints.length], order: n, createdAt: Date.now() };
    set((s) => ({ workspaces: [...s.workspaces, ws] }));
    return ws;
  },
  removeWorkspace(id) {
    // Espace chiffré : sa corbeille serait en clair dans la base commune. On retire d'abord le chiffrement.
    if (get().workspaces.find((w) => w.id === id)?.encrypted) {
      get().toast('Retirez d’abord le chiffrement de cet espace pour le supprimer.', 'info');
      return;
    }
    get().trashDelete('workspace', id);
  },
  createGroup(workspaceId, parentId, name) {
    const siblings = get().groups.filter((g) => g.workspaceId === workspaceId && g.parentId === parentId);
    const g: WorkspaceGroup = { id: uid(), workspaceId, parentId, name: name.trim() || 'Nouveau groupe', order: siblings.length, collapsed: false };
    set((s) => ({ groups: [...s.groups, g] }));
    return g;
  },
  removeGroup(id) {
    get().trashDelete('group', id, { mode: 'lift' });
  },
  addToWorkspace(workspaceId, groupId, kind, refId) {
    // Espace chiffré verrouillé : son contenu n'est pas chargé, un rangement fait maintenant ne serait pas
    // dans sa capsule (il serait écarté à l'ouverture). Refusé, quel que soit le chemin (menu, glisser…).
    if (refuseLocked(workspaceId)) return null;
    const existing = get().wsItems.find((i) => i.workspaceId === workspaceId && i.kind === kind && i.refId === refId);
    if (existing) {
      noteShare(get().workspaces, workspaceId, kind, refId, existing.id); // geste de sortie 1 (voir spaceExits.ts)
      if (existing.groupId !== groupId) get().moveWsItem(existing.id, groupId);
      return existing;
    }
    const order = get().wsItems.filter((i) => i.workspaceId === workspaceId && i.groupId === groupId).length;
    const item: WorkspaceItem = { id: uid(), workspaceId, groupId, kind, refId, order };
    noteShare(get().workspaces, workspaceId, kind, refId, item.id); // geste de sortie 1 : CE rangement
    noteEntry(get().workspaces, workspaceId, item.id);
    set((s) => ({ wsItems: [...s.wsItems, item] }));
    return item;
  },
  moveWsItem(itemId, groupId, order) {
    set((s) => ({
      wsItems: s.wsItems.map((i) =>
        i.id === itemId ? { ...i, groupId, order: order ?? s.wsItems.filter((x) => x.groupId === groupId).length } : i,
      ),
    }));
  },
  removeFromWorkspace(itemId) {
    const s = get();
    const index = s.wsItems.findIndex((i) => i.id === itemId);
    if (index < 0) return;
    const item = s.wsItems[index];
    noteRemoval(s.workspaces, item.workspaceId, item.id, item.kind, item.refId); // geste de sortie 2 (voir spaceExits.ts)
    set({ wsItems: s.wsItems.filter((i) => i.id !== itemId) });
    const change: ItemChange = { col: 'wsItems', id: itemId, before: item, after: null, prevId: s.wsItems[index - 1]?.id ?? null, index };
    get().toast('Retiré de l’espace', 'info', { label: 'Annuler', run: () => applyChanges([change], 'undo', false, { action: 'restore', kind: 'wsItem', refId: itemId, title: titleOf('wsItems', item, get()), summary: 'Remis dans l’espace' }) });
  },
  removeManyFromWorkspace(itemIds) {
    const s = get();
    const wanted = new Set(itemIds);
    // Positions d'origine (ordre du tableau) : remis dans cet ordre, chacun retrouve sa place.
    const changes: ItemChange[] = [];
    s.wsItems.forEach((item, index) => {
      if (wanted.has(item.id)) changes.push({ col: 'wsItems', id: item.id, before: item, after: null, prevId: s.wsItems[index - 1]?.id ?? null, index });
    });
    const n = changes.length;
    if (n <= 1) {
      if (n) get().removeFromWorkspace(changes[0].id);
      return n;
    }
    flushNow();
    for (const c of changes) {
      const it = c.before as WorkspaceItem;
      noteRemoval(s.workspaces, it.workspaceId, it.id, it.kind, it.refId); // geste 2
    }
    set({ wsItems: s.wsItems.filter((i) => !wanted.has(i.id)) });
    const wsId = (changes[0].before as WorkspaceItem).workspaceId;
    const ws = s.workspaces.find((w) => w.id === wsId);
    get().toast(`${n} éléments retirés de l’espace`, 'info', {
      label: 'Annuler',
      run: () => {
        flushNow();
        applyChanges(changes, 'undo', false, { action: 'restore', kind: 'wsItem', refId: changes[0].id, title: ws?.name ?? 'Espace', summary: `${n} éléments remis dans l’espace` });
        dropActionToasts();
        get().toast(`${n} éléments remis dans l’espace`, 'success');
      },
    });
    return n;
  },
  trashDeleteMixed(targets) {
    const kinds = new Set(targets.map((t) => t.kind));
    if (kinds.size <= 1) return targets.length ? get().trashDeleteMany(targets[0].kind, targets.map((t) => t.id)) : [];
    flushNow();
    const before = new Set(undoStack);
    const entries: TrashEntry[] = [];
    const seen = new Set<string>();
    for (const t of targets) {
      if (seen.has(t.kind + ':' + t.id)) continue;
      seen.add(t.kind + ':' + t.id);
      // Un élément déjà emporté par la cascade d'un autre (fiche-texte d'un livre supprimé) est ignoré.
      const e = get().trashDelete(t.kind, t.id, { silent: true });
      if (e) entries.push(e);
    }
    flushNow();
    const n = entries.length;
    if (!n) return entries;
    mergeNewTx(before, `${n} élément${n > 1 ? 's' : ''} placé${n > 1 ? 's' : ''} dans la corbeille`);
    const restoreAll = () => {
      flushNow();
      const mark = new Set(undoStack);
      let ok = 0;
      for (const e of [...entries].reverse()) if (get().restoreFromTrash(e.id, { silent: true }).ok) ok++;
      flushNow();
      mergeNewTx(mark, `${ok} élément${ok > 1 ? 's' : ''} restauré${ok > 1 ? 's' : ''}`);
      dropActionToasts();
      if (ok === n) get().toast(`${n} élément${n > 1 ? 's' : ''} restauré${n > 1 ? 's' : ''}`, 'success');
      else get().toast(`${ok} sur ${n} restaurés : les autres ne peuvent plus revenir`, ok ? 'info' : 'error');
    };
    get().toast(n === 1 ? trashToastText(entries[0]) : `${n} éléments placés dans la corbeille`, 'info', { label: 'Annuler', run: restoreAll });
    lastTrashToastAt = Date.now();
    return entries;
  },

  async removeDraft(id) {
    // Le .docx reste sur le disque jusqu'au vidage de la corbeille (ou 30 jours).
    get().trashDelete('draft', id);
  },

  updateSettings(patch) {
    set((s) => ({ settings: { ...s.settings, ...patch } }));
  },

  // ── Corbeille ──────────────────────────────────────────────
  trashDelete(kind, id, opts = {}) {
    flushNow();
    const s = get();
    const data = pickData(s);
    const col = colOfKind(kind);
    // `maps` est un objet indexé (cartes libres / de mouvement), les autres collections des tableaux.
    const root = col === 'maps' ? data.maps[id] : (data as any)[col].find((x: { id: string }) => x.id === id);
    if (!root) return null;
    const mode = kind === 'group' ? (opts.mode ?? 'lift') : undefined;
    const next = cascade(data, kind, id, { mode });
    const changes = diffData(data, next, TRACKED, true);
    const entry: TrashEntry = {
      id: uid(),
      kind,
      refId: id,
      title: titleOf(col, root, s),
      detail: detailOf(kind, changes, id),
      bookId: kind === 'book' ? id : bookIdOf(col, root, s),
      deletedAt: Date.now(),
      ...(mode ? { mode } : {}),
      changes,
      files: filesOf(kind, root, s),
    };
    nextMeta = { action: 'delete', kind, refId: id, title: entry.title, bookId: entry.bookId, summary: entry.detail || 'Placé dans la corbeille', trashId: entry.id };
    const patch: Partial<State> = { trash: [entry, ...s.trash] };
    for (const c of TRACKED) if ((next as any)[c] !== (data as any)[c]) (patch as any)[c] = (next as any)[c];
    if (kind === 'highlight' && s.activeHighlightId === id) patch.activeHighlightId = null;
    if (kind === 'workspace' && s.settings.activeWorkspaceId === id) patch.settings = { ...s.settings, activeWorkspaceId: null };
    set(patch);
    if (!opts.silent) {
      get().toast(trashToastText(entry), 'info', { label: 'Annuler', run: () => get().restoreFromTrash(entry.id) });
      lastTrashToastAt = Date.now();
    }
    return entry;
  },

  trashDeleteMany(kind, ids, opts = {}) {
    const unique = [...new Set(ids)];
    if (unique.length <= 1) {
      const one = unique.length ? get().trashDelete(kind, unique[0], opts) : null;
      return one ? [one] : [];
    }
    flushNow();
    const before = new Set(undoStack);
    const entries: TrashEntry[] = [];
    for (const id of unique) {
      const e = get().trashDelete(kind, id, { silent: true });
      if (e) entries.push(e);
    }
    flushNow();
    const n = entries.length;
    if (!n) return entries;
    mergeNewTx(before, `${n} ${pluralKind(kind, n)} placé${n > 1 ? 's' : ''} dans la corbeille`);
    if (!opts.silent) {
      const restoreAll = () => {
        flushNow();
        const mark = new Set(undoStack);
        let ok = 0;
        // Ordre inverse : chaque élément retrouve sa place exacte (positions dans les espaces).
        for (const e of [...entries].reverse()) if (get().restoreFromTrash(e.id, { silent: true }).ok) ok++;
        flushNow();
        mergeNewTx(mark, `${ok} ${pluralKind(kind, ok)} restauré${ok > 1 ? 's' : ''}`);
        dropActionToasts();
        if (ok === n) get().toast(`${n} ${pluralKind(kind, n)} restauré${n > 1 ? 's' : ''}`, 'success');
        else get().toast(`${ok} sur ${n} restaurés : les autres ne peuvent plus revenir`, ok ? 'info' : 'error');
      };
      get().toast(n === 1 ? trashToastText(entries[0]) : `${n} ${pluralKind(kind, n)} placés dans la corbeille`, 'info', { label: 'Annuler', run: restoreAll });
      lastTrashToastAt = Date.now();
    }
    return entries;
  },

  restoreFromTrash(entryId, opts = {}) {
    flushNow();
    const s = get();
    const entry = s.trash.find((t) => t.id === entryId);
    if (!entry) return { ok: false, message: 'Cet élément n’est plus dans la corbeille.' };
    const data: UndoData = { ...pickData(s), trash: s.trash.filter((t) => t.id !== entryId) };
    const col = colOfKind(entry.kind);
    const root = entry.changes.find((c) => c.col === col && c.id === entry.refId && c.after == null)?.before;
    const block = parentBlock(entry.kind, root, data);
    if (block) {
      if (!opts.silent) get().toast(block, 'error');
      return { ok: false, message: block };
    }
    let skipped = 0;
    const restoredKeys: { col: TrackedCollection; id: string }[] = [];
    for (const ch of entry.changes) {
      if (ch.col === 'trash') continue;
      const c = ch.col as TrackedCollection;
      if (ch.after == null && ch.before != null) {
        let item = ch.before;
        if (c === 'maps') {
          // Carte de livre : clé = bookId ; carte de mouvement : son livre ; carte libre : aucun parent.
          const m = ch.before as ArgumentMap;
          const need = !m.kind || m.kind === 'book' ? ch.id : m.kind === 'movement' ? m.bookId : null;
          if (need && !data.books.some((b) => b.id === need)) {
            skipped++;
            continue;
          }
        } else {
          item = fitChild(c, item, data);
          if (item == null) {
            skipped++;
            continue;
          }
        }
        if (applyChange(data, { ...ch, before: item }, 'undo') === 'ok') restoredKeys.push({ col: c, id: ch.id });
      } else if (ch.before != null && ch.after != null) {
        const st = applyChange(data, ch, 'undo');
        if (st === 'ok') restoredKeys.push({ col: c, id: ch.id });
        else if (st === 'missing') {
          // L'élément à recompléter est lui-même dans la corbeille : on complète sa copie.
          data.trash = data.trash.map((t) => {
            let hit = false;
            const changes = t.changes.map((x) => {
              if (x.col !== ch.col || x.id !== ch.id || x.after != null || x.before == null) return x;
              hit = true;
              return { ...x, before: revert(x.before, ch.before, ch.after) };
            });
            return hit ? { ...t, changes } : t;
          });
        }
      }
    }
    recascade(data);
    // Références vers des éléments supprimés définitivement depuis : retirées.
    const inTrash = (k: TrashKind, id: string) => !!findInTrash(data.trash, colOfKind(k), id);
    const sub: Data = { ...data } as Data;
    for (const c of TRACKED) {
      if (c === 'maps') {
        const keys = new Set(restoredKeys.filter((k) => k.col === 'maps').map((k) => k.id));
        sub.maps = Object.fromEntries(Object.entries(data.maps).filter(([k]) => keys.has(k)));
      } else {
        const ids = new Set(restoredKeys.filter((k) => k.col === c).map((k) => k.id));
        (sub as any)[c] = (data as any)[c].filter((x: { id: string }) => ids.has(x.id));
      }
    }
    let cleaned: Data = data;
    for (const g of danglingRefs(sub, data, inTrash)) cleaned = cascade(cleaned, g.kind, g.id);
    for (const c of TRACKED) (data as any)[c] = (cleaned as any)[c];

    nextMeta = {
      action: 'restore',
      kind: entry.kind,
      refId: entry.refId,
      title: entry.title,
      bookId: entry.bookId,
      summary: skipped ? `Restauré en partie : ${skipped} élément${skipped > 1 ? 's' : ''} lié${skipped > 1 ? 's' : ''} n’existe${skipped > 1 ? 'nt' : ''} plus` : entry.detail ? `Restauré ${entry.detail.charAt(0).toLowerCase()}${entry.detail.slice(1)}` : 'Restauré',
      trashId: entry.id,
    };
    set(data as Partial<State>);
    dropActionToasts();
    const message = skipped
      ? `« ${entry.title} » restauré, sauf ${skipped} élément${skipped > 1 ? 's' : ''} lié${skipped > 1 ? 's' : ''} qui n’existe${skipped > 1 ? 'nt' : ''} plus`
      : `« ${entry.title} » restauré`;
    if (!opts.silent) get().toast(message, 'success');
    return { ok: true, message };
  },

  async purgeTrash(entryIds, reason = entryIds ? 'manual' : 'empty') {
    flushNow();
    const s = get();
    const list = entryIds ? s.trash.filter((t) => entryIds.includes(t.id)) : s.trash;
    if (!list.length) return 0;
    const gone = new Set(list.map((t) => t.id));
    // 1. Retirer les entrées et enregistrer la base AVANT d'effacer les fichiers :
    //    une coupure entre les deux laisse au pire un fichier orphelin, jamais un livre sans fichier.
    quiet++;
    try {
      set({ trash: s.trash.filter((t) => !gone.has(t.id)) });
    } finally {
      quiet--;
    }
    // Plus aucune annulation ne doit pouvoir faire revenir un élément effacé.
    undoStack = [];
    redoStack = [];
    // Base non enregistrée (échec d'écriture) : on garde les fichiers. Un fichier orphelin ne gêne
    // rien ; un élément de la base sans son fichier serait perdu.
    const saved = await saveNow();
    // 2. Fichiers : jamais ceux d'un élément présent ou encore dans la corbeille.
    for (const t of saved ? list : [])
      for (const f of t.files) {
        const st = get();
        const inUse =
          st.books.some((b) => b.id === f.ownerId) ||
          st.drafts.some((d) => d.id === f.ownerId) ||
          st.trash.some((o) => o.files.some((g) => g.ownerId === f.ownerId));
        if (inUse) continue;
        try {
          await host.deleteFile(f.ownerId, f.fileName);
        } catch (e) {
          console.warn('deleteFile', e);
        }
      }
    const one = list.length === 1 ? list[0] : null;
    get().logActivity({
      action: 'purge',
      kind: one ? one.kind : 'file',
      refId: one ? one.refId : null,
      bookId: one ? one.bookId : null,
      title: one ? one.title : `${list.length} éléments`,
      summary: reason === 'expired' ? `Effacé après ${TRASH_DAYS} jours dans la corbeille` : reason === 'empty' ? 'Corbeille vidée' : 'Supprimé définitivement',
    });
    return list.length;
  },

  async purgeExpiredTrash() {
    const limit = Date.now() - TRASH_MS;
    const ids = get()
      .trash.filter((t) => !(t.deletedAt > limit))
      .map((t) => t.id);
    return ids.length ? get().purgeTrash(ids, 'expired') : 0;
  },

  // ── Annuler / rétablir ─────────────────────────────────────
  undo() {
    flushNow();
    dropActionToasts();
    for (let tx = undoStack.pop(); tx; tx = undoStack.pop()) {
      if (!applyChanges(tx.changes, 'undo')) continue;
      redoStack.push(tx);
      get().logActivity(historyEntry(tx, 'Annulé'));
      get().toast(`Annulé : ${tx.label}`, 'info', { label: 'Rétablir', run: () => get().redo() });
      return true;
    }
    get().toast('Rien à annuler');
    return false;
  },
  redo() {
    flushNow();
    dropActionToasts();
    for (let tx = redoStack.pop(); tx; tx = redoStack.pop()) {
      if (!applyChanges(tx.changes, 'redo')) continue;
      undoStack.push(tx);
      get().logActivity(historyEntry(tx, 'Rétabli'));
      get().toast(`Rétabli : ${tx.label}`, 'info', { label: 'Annuler', run: () => get().undo() });
      return true;
    }
    get().toast('Rien à rétablir');
    return false;
  },

  revertActivity(entryId) {
    flushNow();
    const s = get();
    const e = s.activity.find((x) => x.id === entryId);
    const fail = (message: string) => {
      get().toast(message, 'error');
      return { ok: false, message };
    };
    if (!e) return fail('Cette entrée n’existe plus.');
    // Suppression → restaurer depuis la corbeille.
    if (e.action === 'delete' && e.trashId) {
      if (!s.trash.some((t) => t.id === e.trashId)) return fail(`« ${e.title} » a été supprimé définitivement : il ne peut plus revenir.`);
      return get().restoreFromTrash(e.trashId);
    }
    // Création, import, restauration → remettre à la corbeille ce qui existe encore.
    if ((e.action === 'create' || e.action === 'import' || e.action === 'restore') && TRASHABLE.has(e.kind) && !e.changes) {
      const kind = e.kind as TrashKind;
      const ids = (e.refIds ?? (e.refId ? [e.refId] : [])).filter((id) => (s as any)[colOfKind(kind)].some((x: { id: string }) => x.id === id));
      if (!ids.length) return fail('Ces éléments n’existent plus.');
      for (const id of ids) get().trashDelete(kind, id, { silent: ids.length > 1 });
      if (ids.length > 1) get().toast(`${ids.length} éléments placés dans la corbeille`, 'info');
      return { ok: true, message: 'Placé dans la corbeille' };
    }
    if (!e.changes?.length) return fail('Cette action ne peut pas être défaite.');
    const done = applyChanges(e.changes, 'undo', true, {
      action: 'revert',
      kind: e.kind,
      refId: e.refId,
      bookId: e.bookId,
      title: e.title,
      summary: `Défait : « ${e.summary} »`,
    });
    if (!done) return fail('Rien à changer : l’élément est déjà dans cet état, ou n’existe plus.');
    get().toast(`« ${e.title} » est revenu à l’état d’avant`, 'success');
    return { ok: true, message: 'Revenu à l’état d’avant' };
  },

  logActivity(e) {
    const s = get();
    rawSet({ activity: mergeActivity(s.activity, [e], Date.now(), s, uid) });
  },

  applyExternal(update, log) {
    flushNow();
    const patch = update(get());
    if (patch && Object.keys(patch).length) {
      quiet++;
      try {
        set(patch as Partial<State>);
      } finally {
        quiet--;
      }
    }
    if (log) get().logActivity(log);
  },
})));

/** Livre `missing` dont l'empreinte est celle du fichier donné : il reçoit le fichier (aucun doublon). */
async function completeMissingBook(f: PickedFile): Promise<Book | null> {
  const waiting = useStore.getState().books.filter((b) => b.missing && b.sourceSha256 && b.size === f.data.byteLength);
  if (!waiting.length) return null;
  const { sha256Hex } = await import('../features/share/sharePackage');
  const sha = await sha256Hex(f.data);
  const target = waiting.find((b) => b.sourceSha256 === sha);
  if (!target) return null;
  const meta = await extractMetadata(f);
  // Extension retenue seulement si elle est sûre (même raison qu'à l'import : nom de fichier non fiable).
  const safeExt = (sniffFile(f.data).ext ?? extOf(f.name)).toLowerCase();
  const fileName = `source.${/^[a-z0-9]{1,8}$/.test(safeExt) ? safeExt : 'bin'}`;
  await host.storeFile(target.id, fileName, f.data);
  nextMeta = { action: 'import' };
  const patch: Partial<Book> = { fileName, format: meta.format, originalName: f.name, ...(target.cover ? {} : { cover: meta.cover }) };
  useStore.setState((s) => ({
    books: s.books.map((b) => {
      if (b.id !== target.id) return b;
      const { missing: _m, ...rest } = b;
      return { ...rest, ...patch };
    }),
  }));
  return useStore.getState().books.find((b) => b.id === target.id) ?? null;
}

function historyEntry(tx: Tx, verb: string): Omit<ActivityEntry, 'id' | 'at' | 'startedAt'> {
  const c = tx.changes.find((x) => x.col !== 'trash') ?? tx.changes[0];
  const col = (c?.col === 'trash' ? 'books' : c?.col) as TrackedCollection;
  const item = (c?.after ?? c?.before) as any;
  const s = useStore.getState();
  return {
    action: 'revert',
    kind: c && c.col !== 'trash' ? COL_KIND[col] : 'file',
    refId: c && c.col !== 'trash' ? c.id : null,
    bookId: c && c.col !== 'trash' ? bookIdOf(col, item, s) : null,
    title: c && c.col !== 'trash' ? titleOf(col, item, s) : tx.label,
    summary: `${verb} (${fmtKeys(verb === 'Annulé' ? '⌘Z' : '⇧⌘Z')}) : ${tx.label}`,
  };
}

/** Journalise un export d'après le toast de confirmation (tous les modules en affichent un). */
function logExport(message: string) {
  const s = useStore.getState();
  const r = s.route;
  let kind: ActivityEntry['kind'] = 'file';
  let refId: string | null = null;
  let title = message.replace(/^.*?:\s*/, '') || 'Export';
  let bookId: string | null = null;
  if (r.name === 'write' && r.draftId) {
    const d = s.drafts.find((x) => x.id === r.draftId);
    if (d) [kind, refId, title] = ['draft', d.id, d.title];
  } else if (r.name === 'reader') {
    const b = s.books.find((x) => x.id === r.bookId);
    if (b) [kind, refId, title, bookId] = ['book', b.id, b.title, b.id];
  } else if (r.name === 'concepts' && r.conceptId) {
    const c = s.concepts.find((x) => x.id === r.conceptId);
    if (c) [kind, refId, title] = ['concept', c.id, c.name];
  }
  s.logActivity({ action: 'export', kind, refId, bookId, title, summary: message });
}

// ── Persistance (écriture différée) ──────────────────────────
// Seuls les changements de données relancent l'attente (pas les toasts ni la navigation),
// et l'écriture n'attend jamais plus de 2 s : une suite de changements ne peut plus la repousser indéfiniment
// (sauf la position de lecture seule, écrite moins souvent : voir SAVE_POSITION_MS).
const PERSISTED: (keyof Database)[] = ['books', 'highlights', 'concepts', 'maps', 'arguments', 'studies', 'plans', 'drafts', 'cards', 'workspaces', 'groups', 'wsItems', 'bookmarks', 'settings', 'trash', 'activity', 'mapVersions'];
// Une écriture échouée est retentée (5 s) ; l'utilisateur est prévenu au plus une fois par minute.
// La fermeture de la fenêtre, l'export et la restauration d'une sauvegarde demandent d'abord une
// écriture immédiate (flushPendingSave), précédée de celles des modules inscrits (registerFlusher).
const SAVE_DEBOUNCE_MS = 350;
const SAVE_MAX_WAIT_MS = 2000;
const SAVE_RETRY_MS = 5000;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let savePendingSince = 0;
let lastSaved = '';
let lastSaveErrorToast = 0;
/** Base illisible au démarrage : rien n'est écrit pendant la session (pour ne rien écraser). */
let persistBlocked = false;
/** Dernière écriture refusée exprès par le processus principal (message déjà affiché). */
let lastRefused = false;
const flushers = new Set<() => unknown>();

/** Inscrit une écriture à faire avant la fermeture (ex. : l'éditeur et son enregistrement différé). */
export function registerFlusher(fn: () => unknown): () => void {
  flushers.add(fn);
  return () => void flushers.delete(fn);
}

function itemCount(db: Database): number {
  let n = 0;
  for (const v of Object.values(db)) if (Array.isArray(v)) n += v.length;
  return n;
}

/** Écrit la base ; renvoie false si rien n'a été écrit (échec ou écriture suspendue). */
async function writeDb(db: Database, json = serializeDb(db), extra?: { spaces: Record<string, string>; drop: string[] }): Promise<boolean> {
  if (persistBlocked) return false;
  try {
    if (host.saveDbJson) await host.saveDbJson(json, { version: db.version, items: itemCount(db) }, extra);
    else await host.saveDb(db);
    lastSaved = json;
    if (extra) {
      for (const [id, j] of Object.entries(extra.spaces)) lastCapsules.set(id, j);
      for (const id of extra.drop) {
        dropSpaces.delete(id);
        lastCapsules.delete(id);
      }
    }
    return true;
  } catch (e) {
    lastSaved = '';
    // Refus voulu du processus principal (retrait du chiffrement) : il a dit pourquoi, rien d'autre à dire.
    if (String((e as Error)?.message ?? e).includes('MG_REFUSED')) {
      lastRefused = true;
      return false;
    }
    console.error('saveDb', e);
    void host.diag?.('enregistrement-echoue', diagError(e));
    if (Date.now() - lastSaveErrorToast > 60_000) {
      lastSaveErrorToast = Date.now();
      useStore.getState().toast('Enregistrement impossible pour l’instant : vos modifications restent affichées, Marginalia réessaie.', 'error');
    }
    return false;
  }
}

// Sérialisation incrémentale : les collections du store sont immuables (chaque modification en crée
// une nouvelle copie), on garde donc le JSON de chacune tant que sa référence ne change pas. Taper une
// note ne resérialise plus que sa collection au lieu de toute la base (plusieurs Mo avec des milliers
// d'extraits) ; le résultat est identique, octet pour octet, à JSON.stringify(db).
const jsonParts = new Map<string, { ref: unknown; json: string | undefined }>();
// Même principe à l'intérieur des tableaux : le JSON de chaque élément (objet immuable) est gardé ;
// modifier un extrait parmi des milliers ne resérialise que lui.
const itemJson = new WeakMap<object, string>();
function stringifyValue(v: unknown): string | undefined {
  if (!Array.isArray(v)) return JSON.stringify(v);
  let out = '[';
  for (let i = 0; i < v.length; i++) {
    const e: unknown = v[i];
    let j: string | undefined;
    if (e !== null && typeof e === 'object' && !Array.isArray(e)) {
      j = itemJson.get(e);
      if (j === undefined) {
        j = JSON.stringify(e);
        itemJson.set(e, j);
      }
    } else j = JSON.stringify(e);
    out += (i ? ',' : '') + (j ?? 'null'); // comme JSON.stringify : undefined/fonction → null
  }
  return out + ']';
}
function serializeDb(db: Database): string {
  let out = '{';
  let first = true;
  for (const k of Object.keys(db)) {
    const v = (db as unknown as Record<string, unknown>)[k];
    let part = jsonParts.get(k);
    if (!part || part.ref !== v) {
      // 1re écriture (démarrage) : sérialisation d'un bloc, plus rapide ; le détail par élément
      // ne sert qu'aux écritures suivantes.
      part = { ref: v, json: part ? stringifyValue(v) : JSON.stringify(v) };
      jsonParts.set(k, part);
    }
    if (part.json === undefined) continue; // comme JSON.stringify : clé omise (undefined, fonction)
    out += (first ? '' : ',') + JSON.stringify(k) + ':' + part.json;
    first = false;
  }
  return out + '}';
}

async function saveIfChanged(force = false): Promise<boolean> {
  const full = pickDb(useStore.getState());
  // Espaces chiffrés déverrouillés : leur contenu part dans leur capsule (scellée par le processus
  // principal), pas dans la base commune. Verrouillés, ils ne sont pas dans le store : rien à faire.
  const ids = openSpaceIds(full);
  if (!ids.length && !dropSpaces.size) {
    const json = serializeDb(full);
    if (json === lastSaved && !force) return true;
    return writeDb(full, json);
  }
  const { main: split, capsules, transfers } = splitDb(full, ids, spaceMemory);
  withSpaceWords(capsules);
  const main = withPending(split);
  const json = serializeDb(main);
  const spaces: Record<string, string> = {};
  for (const id of ids) {
    spaceMemory.set(id, rememberCapsule(capsules[id], spaceMemory.get(id)));
    // Carte absorbée pendant la session : le reste, même si ce qu'elle recopie est supprimé ensuite.
    const g = spaceMemory.get(id)?.sticky;
    if (g) {
      g.absorbed = new Set(capsules[id].absorbed ?? []);
      noteAbsorbed(id, g.absorbed);
      // Reçu d'un autre espace chiffré (déplacement) : tenu ici pour le reste de la session.
      for (const k of transfers[id] ?? []) (g.adopted ??= new Set()).add(k);
    }
    const j = JSON.stringify(capsules[id]);
    if (lastCapsules.get(id) !== j) spaces[id] = j;
    sayPinned(full, id, capsules[id]);
    sayAbsorbed(full, id, capsules[id]);
  }
  const drop = [...dropSpaces];
  if (json === lastSaved && !Object.keys(spaces).length && !drop.length && !force) return true;
  return writeDb(main, json, { spaces, drop });
}
/** Écrit maintenant, sans attendre ; false si rien n'a pu être écrit. */
const saveNow = () => saveIfChanged(true);

// ── Espaces chiffrés (src/lib/spaces.ts ; clés et scellement : electron/spaces.cjs) ──
/** Au démarrage : espaces encore déverrouillés côté processus principal (verrouillage d'un AUTRE espace). */
async function reopenSpaces(): Promise<void> {
  if (!host.spaces?.reopen) return;
  try {
    const st = await host.spaces.status();
    const s = useStore.getState();
    for (const id of st.unlocked) {
      if (!s.workspaces.some((w) => w.id === id && w.encrypted) || openSpaces.has(id)) continue;
      const r = await host.spaces.reopen(id);
      if (!r.ok) continue;
      const capsule = r.capsule === null ? null : parseCapsule(r.capsule, id);
      if (r.capsule !== null && !capsule) continue;
      spaceOpened(id, capsule, r.alsoIn, r.unsure, r.shares);
    }
  } catch (e) {
    console.warn('espaces', e);
  }
}
const ROUTES = new Set(['home', 'library', 'workspace', 'reader', 'concepts', 'extracts', 'arguments', 'revision', 'plans', 'board', 'write', 'maps', 'trash', 'inbox', 'import', 'history', 'help', 'settings']);
/** Itinéraire où reprendre après un verrouillage (?route=…), s'il désigne encore quelque chose d'ici. */
function startRoute(s: State): Route | null {
  let r: Record<string, unknown> | null = null;
  try {
    const raw = new URLSearchParams(location.search).get('route');
    r = raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
  if (!r || typeof r !== 'object' || typeof r.name !== 'string' || !ROUTES.has(r.name)) return null;
  const has = (list: { id: string }[], id: unknown) => typeof id !== 'string' || list.some((x) => x.id === id);
  const ok =
    (r.workspaceId === undefined || has(s.workspaces, r.workspaceId)) &&
    has(s.books, r.bookId) &&
    (r.splitBookId == null || has(s.books, r.splitBookId)) &&
    has(s.drafts, r.draftId) &&
    has(s.plans, r.planId) &&
    (r.argumentId == null || has(s.arguments, r.argumentId)) &&
    (r.conceptId == null || has(s.concepts, r.conceptId)) &&
    has(s.studies, r.studyId) &&
    (typeof r.boardId !== 'string' || r.boardId in s.maps) &&
    (typeof r.mapKey !== 'string' || r.mapKey in s.maps);
  return ok ? (r as unknown as Route) : null;
}
const openSpaces = new Set<string>();
/** Chiffrement retiré : la capsule est supprimée à la prochaine écriture. */
const dropSpaces = new Set<string>();
/** Dernière capsule écrite de chaque espace (seules celles qui changent sont renvoyées). */
const lastCapsules = new Map<string, string>();
/** Ce qui a été dans chaque espace ouvert pendant cette session (voir SpaceMemory). */
const spaceMemory = new Map<string, SpaceMemory>();
/**
 * Rangements de chaque espace ouvert que sa capsule n'authentifie pas et qui ne sont pas repris (voir
 * foreignEntries) : mis de côté, en attente. Ni montrés ni dans la capsule, ni un geste ; réécrits tels
 * quels dans la base commune (jamais retirés, quel que soit l'ordre des ouvertures), remis dans le store
 * au verrouillage, et repris dès que l'élément qu'ils nomment est ouvert (resolvePending).
 */
const spacePending = new Map<string, WorkspaceItem[]>();
/** La base commune à écrire, avec les rangements en attente. */
function withPending(main: Database): Database {
  const extra = [...spacePending.values()].flat();
  if (!extra.length) return main;
  const have = new Set(main.wsItems.map((i) => i.id));
  const add = extra.filter((i) => !have.has(i.id));
  return add.length ? { ...main, wsItems: [...main.wsItems, ...add] } : main;
}
/**
 * Rangements en attente des espaces ouverts que l'état actuel permet de reprendre (l'espace chiffré qui
 * contient l'élément nommé vient d'être ouvert) : repris, comme un rangement fait par la version
 * précédente l'espace verrouillé (voir lateEntries), et dit.
 */
function resolvePending(): void {
  if (!spacePending.size) return;
  const db = pickDb(useStore.getState());
  const ids = openSpaceIds(db);
  if (!ids.length) return;
  const { capsules } = splitDb(db, ids, spaceMemory);
  const back: WorkspaceItem[] = [];
  const told: [string, WorkspaceItem[]][] = [];
  for (const [ws, list] of spacePending) {
    const c = capsules[ws];
    if (!c || !list.length) continue;
    const ok = resolvablePending(db, c, list);
    if (!ok.length) continue;
    const taken = new Set(ok.map((i) => i.id));
    spacePending.set(ws, list.filter((i) => !taken.has(i.id)));
    back.push(...ok);
    told.push([ws, ok]);
  }
  if (!back.length) return;
  rawSet({ wsItems: [...useStore.getState().wsItems, ...back] });
  for (const [ws, ok] of told) sayEntries(db, ws, ok);
}
/**
 * Dictionnaire personnel de chaque espace chiffré ouvert (mots ajoutés au correcteur en rédigeant un de
 * ses écrits) : écrit dans sa capsule, jamais dans le dictionnaire commun (localStorage, en clair).
 */
const spaceWords = new Map<string, string[]>();
/** Les capsules avec le dictionnaire de leur espace (dernier champ, s'il y a des mots). */
function withSpaceWords(capsules: Record<string, Capsule>): Record<string, Capsule> {
  for (const [id, c] of Object.entries(capsules)) {
    const words = spaceWords.get(id);
    if (words?.length) capsules[id] = { ...c, dictionary: [...words] };
  }
  return capsules;
}
/** Mots des dictionnaires des espaces chiffrés ouverts (correcteur). */
export function openSpaceWords(): string[] {
  const out = new Set<string>();
  for (const [id, words] of spaceWords) if (openSpaces.has(id)) for (const w of words) out.add(w);
  return [...out];
}
/**
 * Ajoute un mot au dictionnaire de l'espace `wsId` (ouvert) ; false si l'espace n'est pas ouvert. Un mot
 * que la capsule ne garderait pas à la relecture (isSpaceWord) n'y entre pas : ajouté pour la session
 * seulement, comme dans un espace fermé entre-temps.
 */
export function addSpaceWord(wsId: string, word: string): boolean {
  if (!openSpaces.has(wsId)) return false;
  const words = spaceWords.get(wsId) ?? [];
  if (isSpaceWord(word) && !words.includes(word) && words.length < MAX_SPACE_WORDS) {
    spaceWords.set(wsId, [...words, word]);
    scheduleSave();
  }
  return true;
}
/** Écrits des espaces chiffrés ouverts : id d'écrit → id de l'espace (ce que leurs capsules contiennent). */
export function sealedDraftSpaces(s: State = useStore.getState()): Map<string, string> {
  const out = new Map<string, string>();
  const db = pickDb(s);
  const ids = openSpaceIds(db);
  if (!ids.length) return out;
  for (const [ws, c] of Object.entries(splitDb(db, ids, spaceMemory).capsules)) for (const d of c.drafts) out.set(d.id, ws);
  return out;
}
/** Espaces chiffrés ouverts, dans l'ordre où l'enregistrement les traite. */
const openSpaceIds = (db: Database) => db.workspaces.filter((w) => w.encrypted && openSpaces.has(w.id)).map((w) => w.id).sort();
/** Dernière capsule de `wsId` écrite (ouvert), relue ; null s'il n'y en a pas. */
export function writtenCapsule(wsId: string): Capsule | null {
  const j = lastCapsules.get(wsId);
  return j ? parseCapsule(j, wsId) : null;
}
/** Ce que l'enregistrement met dans la capsule de `wsId` (un élément rangé dans deux espaces chiffrés n'est que dans une). */
export function capsuleOf(s: State, wsId: string): Capsule | null {
  const db = pickDb(s);
  return splitDb(db, openSpaceIds(db), spaceMemory).capsules[wsId] ?? null;
}
const DB_KEYS = ['books', 'highlights', 'concepts', 'maps', 'arguments', 'studies', 'plans', 'drafts', 'cards', 'groups', 'wsItems', 'bookmarks', 'trash', 'activity', 'mapVersions'] as const;
const dbPatch = (db: Database): Partial<State> => Object.fromEntries(DB_KEYS.map((k) => [k, db[k]])) as Partial<State>;
export const isSpaceOpen = (wsId: string) => openSpaces.has(wsId);
/**
 * Livres qui appartiennent à un espace chiffré ouvert. Un contenu reçu (paquet partagé, pair) ne doit
 * jamais s'y rattacher : le ranger ailleurs le ferait sortir de l'espace, en clair, sans rien demander.
 */
export function sealedBookIds(s: State = useStore.getState()): Set<string> {
  const db = pickDb(s);
  const ids = openSpaceIds(db);
  if (!ids.length) return new Set();
  return new Set(Object.values(splitDb(db, ids, spaceMemory).capsules).flatMap((c) => c.books.map((b) => b.id)));
}
/**
 * Élément nouveau rangé dans `wsId` : l'espace, s'il est chiffré et ouvert (ses fichiers sont alors
 * scellés dès leur première écriture, voir HostApi.storeFile) ; sinon undefined.
 */
export function newItemSpace(wsId: string | null | undefined, s: State = useStore.getState()): string | undefined {
  return wsId && openSpaces.has(wsId) && s.workspaces.some((w) => w.id === wsId && w.encrypted) ? wsId : undefined;
}
/** Espace chiffré dont le contenu n'est pas chargé. */
export const isSpaceLocked = (s: State, wsId: string) => !!s.workspaces.find((w) => w.id === wsId)?.encrypted && !s.unlockedSpaces.includes(wsId);
/**
 * Éléments que gardent les espaces chiffrés ouverts (sauf `except`), cartes absorbées comprises : ce qui
 * n'irait pas dans la base commune. Un partage (« Envoyer une copie… ») d'un espace ordinaire ne les
 * emporte pas, quel que soit le rangement qui les y met.
 */
export function spaceKeptIds(except?: string): Set<string> {
  const db = pickDb(useStore.getState());
  const ids = openSpaceIds(db);
  const out = new Set<string>();
  if (!ids.length) return out;
  const { capsules } = splitDb(db, ids, spaceMemory);
  for (const [w, c] of Object.entries(capsules)) {
    if (w === except) continue;
    for (const k of ['books', 'highlights', 'concepts', 'arguments', 'studies', 'plans', 'drafts', 'cards'] as const) for (const x of c[k] as { id: string }[]) out.add(x.id);
    for (const k of Object.keys(c.maps)) out.add(k);
  }
  return out;
}
/** Sélecteurs d'espace : l'espace est-il chiffré et verrouillé (on ne peut pas y ranger) ? */
export function useLockedSpaces(): (wsId: string) => boolean {
  const workspaces = useStore((s) => s.workspaces);
  const unlocked = useStore((s) => s.unlockedSpaces);
  return (wsId: string) => !!workspaces.find((w) => w.id === wsId)?.encrypted && !unlocked.includes(wsId);
}
/** Motif affiché par les sélecteurs d'espace pour un espace chiffré verrouillé. */
export const LOCKED_RANGE_HINT = 'Déverrouillez l’espace pour y ranger';
/** Rangement visé dans un espace chiffré verrouillé : refusé et dit (une fois par geste). */
export function refuseLocked(wsId: string): boolean {
  const s = useStore.getState();
  if (!isSpaceLocked(s, wsId)) return false;
  const name = s.workspaces.find((w) => w.id === wsId)?.name ?? 'cet espace';
  const msg = `Rien n’a été rangé dans « ${name} » : cet espace chiffré est verrouillé. Déverrouillez « ${name} », puis recommencez.`;
  if (!s.toasts.some((t) => t.message === msg)) s.toast(msg, 'info');
  return true;
}
/**
 * Espace déverrouillé : son contenu (capsule) rejoint le store, sans passer par le journal ni par
 * « Annuler ». `capsule` null : espace qui vient d'être chiffré, son contenu est déjà là.
 */
/**
 * `alsoIn` : éléments de la capsule qu'un autre espace chiffré cite (processus principal, d'après les
 * capsules authentifiées ; une capsule illisible ou invérifiable est supposée tout citer : `unsure`) ;
 * voir SpaceSticky.
 */
export function spaceOpened(wsId: string, capsule: Capsule | null, alsoIn?: Record<string, string[]>, unsure?: Record<string, string>, otherShares?: [string, string][]): void {
  // Ce que gardent les autres espaces ouverts (avant d'ajouter celui-ci) : contenu et partages gardés.
  const others = capsule ? otherOpenCapsules(wsId) : {};
  openSpaces.add(wsId);
  let shared: string[] = [];
  if (capsule) {
    const memory = rememberCapsule(capsule);
    const held = capsuleHeldKeys(capsule);
    // Partages authentifiés ; capsule d'avant la liste (écrite par la 3.62) : partages d'alors, c'est-à-dire
    // les écrits et livres qu'elle range sans les contenir et qui sont COMMUNS (dans la base commune et dans
    // aucun espace ouvert ; ce que contient un espace verrouillé n'est pas dans la base commune) : la 3.62
    // les tenait pour communs (rangés aussi dans un espace ordinaire, ou livre d'une fiche commune…). Aucun
    // doute sur une AUTRE capsule (illisible, invérifiable, ou qui range aussi l'élément) ne les retire : les
    // noter partagés ici ne change rien à ce qu'une autre capsule contient (elle le garde chiffré), et ne rend
    // commun que ce qui l'est déjà.
    if (capsule.shared) shared = capsule.shared;
    else {
      const db = pickDb(useStore.getState());
      const keptOpen = new Set<string>();
      for (const c of Object.values(others)) for (const k of capsuleHeldKeys(c)) keptOpen.add(k);
      const common = (i: { kind: string; refId: string }) => !keptOpen.has(kindKey(i.kind, i.refId)) && (i.kind === 'draft' ? db.drafts : db.books).some((x) => x.id === i.refId);
      const out = new Set<string>();
      for (const i of capsule.wsItems) if ((i.kind === 'draft' || i.kind === 'book') && !held.has(kindKey(i.kind, i.refId)) && common(i)) out.add(i.refId);
      shared = [...out];
    }
    // Partages gardés authentifiés : ceux de cette capsule, ceux des autres capsules (processus principal :
    // lisibles et non suspectes) et ceux que gardent en ce moment les autres espaces ouverts. Chacun ne vaut
    // que tant que CE rangement existe sous cette nature (voir spaceScope).
    const shareItems = new Map<string, string>();
    for (const [item, key] of [...(capsule.shareItems ?? []), ...(otherShares ?? []), ...Object.values(others).flatMap((c) => c.shareItems ?? [])]) if (typeof item === 'string' && typeof key === 'string') shareItems.set(item, key);
    // Écrit ou livre que la capsule range sans le contenir (contenu par un autre espace chiffré) et qui
    // n'est pas un partage : cité, donc tenu ici aussi (comme pour la règle de sortie, citesId).
    for (const i of capsule.wsItems) if ((i.kind === 'draft' || i.kind === 'book') && !shared.includes(i.refId)) held.add(kindKey(i.kind, i.refId));
    exitsOpened(wsId);
    noteAbsorbed(wsId, capsule.absorbed ?? []);
    memory.sticky = {
      held,
      shared: new Set(shared),
      exits: () => exitsFor(wsId),
      ranged: new Set(capsule.wsItems.map((i) => i.id)),
      absorbed: new Set(capsule.absorbed ?? []),
      alsoIn: alsoIn ?? {},
      open: openSpaces,
      left: new Set(capsule.left ?? []),
      shareItems,
      adopted: new Set(),
    };
    absorbedKnown.set(wsId, new Set(capsule.absorbed ?? []));
    spaceMemory.set(wsId, memory);
    spaceUnsure.set(wsId, unsure ?? {});
  }
  if (capsule?.dictionary?.length) spaceWords.set(wsId, [...capsule.dictionary]);
  const s = useStore.getState();
  // Rangements de la base commune attribués à l'espace sans que la capsule les authentifie : jamais
  // montrés. Ceux d'un élément commun (version précédente : rangé l'espace verrouillé) sont repris et
  // dits ; ceux d'un élément illisible maintenant (contenu par un espace chiffré verrouillé) sont mis en
  // attente (voir spacePending) ; les autres (élément lisible que la capsule ne range pas ainsi : rien
  // d'honnête ne les écrit) ne sont pas repris, la base est réécrite sans eux, et c'est dit. Les
  // rangements des espaces ordinaires sont tous gardés (voir mergeCapsule). Capsule d'avant la liste des
  // partages : ceux d'alors (calculés ci-dessus) comptent comme authentifiés.
  const forMerge = capsule && !capsule.shared ? { ...capsule, shared } : capsule;
  const db0 = pickDb(s);
  const entries = forMerge ? { foreign: foreignEntries(db0, forMerge), late: lateEntries(db0, forMerge) } : null;
  const merged = forMerge ? mergeCapsule(db0, forMerge) : null;
  const split = entries && merged ? splitForeign(merged, entries.foreign, entries.late) : null;
  if (split) spacePending.set(wsId, split.pending);
  rawSet({ ...(merged ? dbPatch(merged) : {}), unlockedSpaces: [...openSpaces] });
  if (capsule) sayOpened(wsId, capsule, shared, unsure ?? {}, split ? { unknown: split.pending.length, unconfirmed: split.unconfirmed } : { unknown: 0, unconfirmed: 0 });
  if (entries) sayEntries(db0, wsId, entries.late);
  // L'élément qu'un rangement en attente d'un AUTRE espace ouvert nomme est peut-être celui qui vient d'être ouvert.
  resolvePending();
}
/**
 * Rangements non repris, d'après la base fusionnée (capsule de l'espace comprise) : `pending`, ceux qui
 * nomment un élément absent (contenu par un espace chiffré verrouillé — ce que faisait la version
 * précédente quand on rangeait l'espace verrouillé — ou inexistant), gardés en attente ; `unconfirmed`,
 * le nombre des autres (élément lisible : que l'espace garde déjà, autre nature ; rien d'honnête ne les
 * écrit). Un doublon d'un rangement repris n'est ni gardé ni compté.
 */
function splitForeign(db: Database, foreign: WorkspaceItem[], late: WorkspaceItem[]): { pending: WorkspaceItem[]; unconfirmed: number } {
  const lateKeys = new Set(late.map((i) => kindKey(i.kind, i.refId)));
  const rest = foreign.filter((i) => !lateKeys.has(kindKey(i.kind, i.refId)));
  const pending = rest.filter((i) => !knownId(db, i.refId));
  return { pending, unconfirmed: rest.length - pending.length };
}
/** Capsules des autres espaces ouverts, telles que l'enregistrement les écrirait maintenant. */
function otherOpenCapsules(wsId: string): Record<string, Capsule> {
  const db = pickDb(useStore.getState());
  const ids = openSpaceIds(db).filter((w) => w !== wsId);
  if (!ids.length) return {};
  return splitDb(db, ids, spaceMemory).capsules;
}
const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
/**
 * Rangements repris (élément commun rangé dans l'espace pendant qu'il était verrouillé, par la 3.62) : dit,
 * avec ce qui se passe vraiment. Rangé aussi dans un espace ordinaire, l'élément reste commun, rangé aux
 * deux endroits (comme en 3.62) ; sinon il est chiffré avec l'espace. Personne n'est accusé : la 3.62 le
 * faisait, et rien ne distingue ce rangement d'un rangement ajouté hors de Marginalia.
 */
function sayEntries(db: Database, wsId: string, late: WorkspaceItem[]): void {
  if (!late.length) return;
  const name = db.workspaces.find((w) => w.id === wsId)?.name ?? 'cet espace';
  const s = useStore.getState();
  const plain = new Set(db.workspaces.filter((w) => !w.encrypted).map((w) => w.id));
  const wsName = (w: string) => db.workspaces.find((x) => x.id === w)?.name ?? 'un espace ordinaire';
  const placesOf = (i: WorkspaceItem) => [...new Set(db.wsItems.filter((x) => plain.has(x.workspaceId) && x.kind === i.kind && x.refId === i.refId).map((x) => wsName(x.workspaceId)))];
  // Élément qu'un autre espace chiffré ouvert contient : il reste chiffré (dans l'un ou l'autre espace).
  const keptBy = new Map<string, string>();
  for (const [w, c] of Object.entries(otherOpenCapsules(wsId))) for (const k of capsuleHeldKeys(c)) if (!keptBy.has(k)) keptBy.set(k, w);
  const holder = (i: WorkspaceItem) => keptBy.get(kindKey(i.kind, i.refId));
  // L'espace qui le gardera vraiment : celui dont la capsule le contient une fois la base répartie entre
  // tous les espaces ouverts (ce que l'enregistrement écrira), pas forcément celui qui le contenait. Lu
  // sur le store actuel (rangements repris compris), pas sur `db`, qui peut les précéder.
  const after = new Map<string, string>();
  const cur = pickDb(useStore.getState());
  const openIds = openSpaceIds(cur);
  if (openIds.includes(wsId)) for (const [w, c] of Object.entries(splitDb(cur, openIds, spaceMemory).capsules)) for (const k of capsuleHeldKeys(c)) if (!after.has(k)) after.set(k, w);
  const keeper = (i: WorkspaceItem) => after.get(kindKey(i.kind, i.refId)) ?? holder(i)!;
  const kept = late.filter((i) => holder(i));
  const stays = late.filter((i) => !holder(i) && placesOf(i).length);
  const sealed = late.filter((i) => !holder(i) && !placesOf(i).length);
  const why = `pendant qu’il était verrouillé (version précédente de Marginalia, ou base modifiée hors de Marginalia)`;
  if (kept.length) {
    const many = kept.length > 1;
    const where = [...new Set(kept.map((i) => wsName(keeper(i))))].map((x) => `« ${x} »`).join(', ');
    s.toast(
      `${cap(labels(db, kept.map((i) => i.refId)) || 'un élément')} ${many ? 'avaient été rangés' : 'avait été rangé'} dans « ${name} » ${why} : ${many ? 'ils y sont repris, et restent chiffrés' : 'il y est repris, et reste chiffré'} ` +
        `(contenu${many ? 's' : ''} par l’espace chiffré ${where} ; rien n’est retiré). Si ce n’est pas vous, retirez-${many ? 'les' : 'le'} de « ${name} ».`,
      'info',
      { label: 'OK', run: () => {} },
    );
  }
  if (stays.length) {
    const many = stays.length > 1;
    const where = [...new Set(stays.flatMap(placesOf))].map((x) => `« ${x} »`).join(', ');
    s.toast(
      `${cap(labels(db, stays.map((i) => i.refId)) || 'un élément commun')} ${many ? 'avaient été rangés' : 'avait été rangé'} dans « ${name} » ${why} : ${many ? 'ils y sont repris, et restent communs' : 'il y est repris, et reste commun'}, ` +
        `rangé${many ? 's' : ''} aussi dans ${where} (rien n’est chiffré ni retiré). Si ce n’est pas vous, retirez-${many ? 'les' : 'le'} de « ${name} ».`,
      'info',
      { label: 'OK', run: () => {} },
    );
  }
  if (sealed.length) {
    const many = sealed.length > 1;
    s.toast(
      `${cap(labels(db, sealed.map((i) => i.refId)) || 'un élément commun')} ${many ? 'avaient été rangés' : 'avait été rangé'} dans « ${name} » ${why} : ${many ? 'ils y sont repris, et seront chiffrés' : 'il y est repris, et sera chiffré'} avec l’espace (${many ? 'ils ne sont rangés' : 'il n’est rangé'} dans aucun espace ordinaire). ` +
        `Si ce n’est pas vous, retirez-${many ? 'les' : 'le'} de « ${name} ».`,
      'info',
      { label: 'OK', run: () => {} },
    );
  }
}
const spaceUnsure = new Map<string, Record<string, string>>();
const SPACE_KIND: [keyof Database, string, string][] = [
  ['drafts', 'écrit', 'écrits'],
  ['books', 'livre', 'livres'],
  ['plans', 'plan', 'plans'],
  ['studies', 'fiche', 'fiches'],
  ['arguments', 'reconstruction', 'reconstructions'],
  ['concepts', 'concept', 'concepts'],
  ['highlights', 'extrait', 'extraits'],
  ['cards', 'carte de révision', 'cartes de révision'],
];
const itemTitle = (db: Database, id: string) => db.drafts.find((d) => d.id === id)?.title ?? db.books.find((b) => b.id === id)?.title ?? null;
/** Nom lisible d'un élément (genre et titre), pour un message. */
function itemLabel(db: Database, id: string): string | null {
  for (const [k, one] of SPACE_KIND) {
    const x = (db[k] as unknown as { id: string; title?: string; name?: string; text?: string }[]).find((y) => y.id === id);
    if (!x) continue;
    const t = x.title ?? x.name ?? (x.text ? (x.text.length > 40 ? x.text.slice(0, 40) + '…' : x.text) : '');
    return t ? `${one} « ${t} »` : one;
  }
  const m = db.maps[id];
  if (m) return m.title ? `carte « ${m.title} »` : 'carte';
  return null;
}
const quoted = (db: Database, ids: string[]) => {
  const t = ids.map((id) => itemTitle(db, id)).filter((x): x is string => !!x);
  const shown = t.slice(0, 3).map((x) => `« ${x} »`).join(', ');
  return t.length > 3 ? `${shown} et ${t.length - 3} autre${t.length - 3 > 1 ? 's' : ''}` : shown;
};
const labels = (db: Database, ids: string[]) => {
  const t = ids.map((id) => itemLabel(db, id)).filter((x): x is string => !!x);
  const shown = t.slice(0, 3).join(', ');
  return t.length > 3 ? `${shown} et ${t.length - 3} autre${t.length - 3 > 1 ? 's' : ''}` : shown;
};
/** Genres rangeables (une personne peut les ranger elle-même dans un espace ordinaire). */
const rangeable = (db: Database, id: string) => db.drafts.some((x) => x.id === id) || db.books.some((x) => x.id === id) || db.plans.some((x) => x.id === id) || db.studies.some((x) => x.id === id) || db.arguments.some((x) => x.id === id) || !!db.maps[id];
/**
 * À l'ouverture : ce que la base commune relie à du contenu hors de l'espace alors que la capsule le
 * contient (gardé dans l'espace, voir SpaceSticky), seulement ce que la capsule n'a pas déjà noté (une
 * relation que la personne a faite elle-même, l'espace ouvert, est notée à l'enregistrement : jamais
 * redite) ; une capsule voisine illisible ou invérifiable ; et, pour une capsule d'avant la liste des
 * partages, ce qui est déjà commun.
 */
function sayOpened(wsId: string, capsule: Capsule, shared: string[], unsure: Record<string, string>, foreign: { unknown: number; unconfirmed: number } = { unknown: 0, unconfirmed: 0 }): void {
  const db = pickDb(useStore.getState());
  const ids = openSpaceIds(db);
  if (!ids.includes(wsId)) return;
  const now = splitDb(db, ids, spaceMemory).capsules[wsId];
  const known = new Set(capsule.stuck ?? []);
  const fresh = (now.stuck ?? []).filter((id) => !known.has(id));
  const name = db.workspaces.find((w) => w.id === wsId)?.name ?? 'cet espace';
  const s = useStore.getState();
  if (fresh.length) {
    const many = fresh.length > 1;
    const canShare = fresh.some((id) => rangeable(db, id));
    s.toast(
      `La base commune (en clair sur le disque) relie ${many ? `${fresh.length} éléments` : 'un élément'} de « ${name} » (${labels(db, fresh)}) à du contenu hors de l’espace : ` +
        `${many ? 'ils restent chiffrés' : 'il reste chiffré'} dans « ${name} » (rien n’est retiré ni rendu commun).` +
        (canShare ? ` Pour rendre commun un écrit, un livre, un plan, une fiche ou une carte, rangez-le vous-même dans un espace ordinaire (« Ajouter à un espace »), « ${name} » ouvert.` : ''),
      'info',
      { label: 'OK', run: () => {} },
    );
  }
  if (foreign.unknown) {
    // Ce que faisait la version précédente (rangé dans l'espace verrouillé un élément d'un autre espace
    // chiffré, verrouillé à l'ouverture) : rien n'est retiré, rien n'est repris tant que l'élément n'est pas là.
    const many = foreign.unknown > 1;
    s.toast(
      `${many ? `${foreign.unknown} rangements` : 'Un rangement'} dans « ${name} » ${many ? 'nomment des éléments qui ne sont' : 'nomme un élément qui n’est'} pas lisible${many ? 's' : ''} maintenant ` +
        `(contenu${many ? 's' : ''} par un autre espace chiffré, verrouillé) : ${many ? 'ils sont gardés' : 'il est gardé'} en attente, sans rien montrer ni retirer, et ${many ? 'seront repris' : 'sera repris'} dans « ${name} » quand l’espace chiffré qui ${many ? 'les contient' : 'le contient'} sera ouvert en même temps que « ${name} ».`,
      'info',
      { label: 'OK', run: () => {} },
    );
  }
  if (foreign.unconfirmed) {
    const many = foreign.unconfirmed > 1;
    s.toast(
      `La base commune (en clair sur le disque) ajoutait ${many ? `${foreign.unconfirmed} rangements` : 'un rangement'} à « ${name} » que le contenu chiffré de l’espace ne confirme pas : ${many ? 'ils ne sont pas repris' : 'il n’est pas repris'} ` +
        `(rien n’est montré ; ${many ? 'les éléments restent' : 'l’élément reste'} là où ${many ? 'ils sont' : 'il est'}). Pour ranger un élément ici, faites-le « ${name} » ouvert.`,
      'error',
      { label: 'OK', run: () => {} },
    );
  }
  const unsureWs = Object.entries(unsure);
  if (unsureWs.length) {
    const wname = (w: string) => db.workspaces.find((x) => x.id === w)?.name ?? 'un espace chiffré';
    const [w, why] = unsureWs[0];
    s.toast(
      why === 'illisible'
        ? `Le contenu chiffré de l’espace « ${wname(w)} » est illisible (base endommagée ou modifiée) : par précaution, ce que « ${name} » contient y reste chiffré, même retiré de l’espace ou rangé dans un espace ordinaire, et son chiffrement ne peut pas être retiré. Restaurez une sauvegarde récente.`
        : `Le contenu chiffré de l’espace « ${wname(w)} » n’a pas pu être vérifié (copie plus ancienne ou repère de version absent) : par précaution, ce que « ${name} » contient y reste chiffré, même retiré de l’espace ou rangé dans un espace ordinaire, et son chiffrement ne peut pas être retiré, tant que « ${wname(w)} » n’a pas été ouvert.`,
      'error',
      { label: 'OK', run: () => {} },
    );
  }
  if (capsule.shared === undefined && shared.length) {
    const many = shared.length > 1;
    s.toast(
      `${many ? 'Déjà communs' : 'Déjà commun'} (lisible${many ? 's' : ''} sans mot de passe), car rangé${many ? 's' : ''} aussi dans un espace ordinaire : ${quoted(db, shared)}, de « ${name} ». ` +
        `Pour ${many ? 'les' : 'le'} chiffrer, retirez-${many ? 'les' : 'le'} de l’espace ordinaire.`,
      'info',
      { label: 'OK', run: () => {} },
    );
  }
}
const pinnedSaid = new Set<string>();
/**
 * Élément retiré de l'espace, ou rangé dans un espace ordinaire, qu'un autre espace chiffré verrouillé (ou
 * illisible) cite : il reste chiffré ici ; dit une fois par élément et par geste.
 */
function sayPinned(db: Database, wsId: string, c: Capsule): void {
  const g = spaceMemory.get(wsId)?.sticky;
  const ranged = new Set(c.wsItems.map((i) => i.refId));
  const unsure = spaceUnsure.get(wsId) ?? {};
  const shares = exitsFor(wsId).shares;
  for (const id of pinnedOf(g)) {
    const keys = new Set(shares.values());
    const shared = keys.has(kindKey('draft', id)) || keys.has(kindKey('book', id));
    const key = `${shared ? 's' : 'r'}:${id}`;
    if ((ranged.has(id) && !shared) || pinnedSaid.has(key) || !itemTitle(db, id)) continue;
    pinnedSaid.add(key);
    const name = (w: string) => db.workspaces.find((x) => x.id === w)?.name ?? 'un espace chiffré';
    const other = (g?.alsoIn?.[id] ?? []).find((w) => !openSpaces.has(w));
    const why = other && unsure[other];
    const head = shared ? `« ${itemTitle(db, id)} » n’est pas devenu commun : il reste chiffré dans « ${name(wsId)} »` : `« ${itemTitle(db, id)} » reste chiffré dans « ${name(wsId)} »`;
    const o = other ? name(other) : '?';
    // Partage gardé (Capsule.shareItems) : honoré par l'autre espace à son ouverture ; l'élément devient
    // commun quand les deux espaces sont ouverts ensemble (chacun le garde tant que l'autre est verrouillé).
    // L'autre espace seul ne le montre pas forcément : il peut seulement le ranger, le contenu restant ici.
    const tail = shared ? ` Tant qu’il n’est pas commun, il n’apparaît dans l’espace ordinaire que lorsque « ${name(wsId)} » est ouvert.` : '';
    useStore
      .getState()
      .toast(
        (why
          ? `${head} : le contenu chiffré de l’espace « ${name(other!)} » est ${why === 'illisible' ? 'illisible' : 'invérifiable'}, et pourrait le citer.`
          : shared
            ? `${head} : il est aussi rangé dans l’espace chiffré « ${o} », verrouillé, qui le garde chiffré. Ouvrez « ${o} » pendant que « ${name(wsId)} » est ouvert : il deviendra commun.`
            : `${head} : il est aussi rangé dans l’espace chiffré « ${o} », verrouillé. Ouvrez « ${o} » : il y sera gardé.`) + tail,
        'info',
      );
  }
}
const absorbedKnown = new Map<string, Set<string>>();
/** Carte commune absorbée (texte recopié d'un élément de l'espace) ou rendue commune par la personne : dit une fois. */
function sayAbsorbed(db: Database, wsId: string, c: Capsule): void {
  const known = absorbedKnown.get(wsId) ?? new Set<string>();
  const now = new Set(c.absorbed ?? []);
  const name = db.workspaces.find((w) => w.id === wsId)?.name ?? 'cet espace';
  const title = (k: string) => (db.maps[k]?.title ? `« ${db.maps[k].title} »` : 'sans titre');
  for (const k of now) {
    if (known.has(k)) continue;
    useStore.getState().toast(`La carte ${title(k)} recopie du texte de « ${name} » (nom, titre ou extrait d’un élément de cet espace) ou reprend ses extraits : elle est chiffrée avec « ${name} », et n’apparaît dans son espace ordinaire que lorsque « ${name} » est ouvert. Pour la rendre commune (avec ce contenu), rangez-la de nouveau vous-même dans un espace ordinaire pendant que « ${name} » est ouvert (supprimer ce qu’elle recopie ne la rend pas commune).`, 'info');
  }
  for (const k of known) {
    if (now.has(k) || !db.maps[k] || c.maps[k]) continue;
    useStore.getState().toast(`La carte ${title(k)} est redevenue commune : le texte qu’elle recopie de « ${name} » est désormais lisible sans mot de passe.`, 'info');
  }
  absorbedKnown.set(wsId, now);
}
/**
 * Verrouille un espace : tout est d'abord écrit (et l'écriture vérifiée), puis son contenu quitte le
 * store. Lève une erreur si l'écriture échoue : rien n'est alors retiré.
 */
export async function spaceClosing(wsId: string): Promise<void> {
  await flushPendingSave();
  // On retire EXACTEMENT ce que l'enregistrement a mis dans la capsule de cet espace, et seulement une
  // fois cette capsule écrite telle quelle : un changement arrivé pendant l'écriture (import, éditeur
  // qui se ferme) relance un tour ; un élément rangé aussi dans un autre espace chiffré ouvert reste
  // dans la capsule de celui-là (le retirer ici le ferait disparaître des deux).
  for (let turn = 0; ; turn++) {
    if (!(await saveNow())) throw new Error('Enregistrement impossible : l’espace reste ouvert pour ne rien perdre.');
    const db = pickDb(useStore.getState());
    const capsule = withSpaceWords(splitDb(db, openSpaceIds(db), spaceMemory).capsules)[wsId];
    if (!capsule) throw new Error('Cet espace n’est pas ouvert.');
    if (JSON.stringify(capsule) !== lastCapsules.get(wsId)) {
      if (turn >= 5) throw new Error('L’espace change encore : réessayez dans un instant.');
      continue;
    }
    // « Annuler » ne doit pas pouvoir ramener en clair ce qui vient d'être verrouillé.
    undoStack = [];
    redoStack = [];
    openSpaces.delete(wsId);
    forgetExits(wsId, openSpaces.size > 0);
    lastCapsules.delete(wsId);
    spaceMemory.delete(wsId);
    spaceUnsure.delete(wsId);
    spaceWords.delete(wsId);
    // Rangements en attente : de nouveau dans le store, comme dans la base commune (écrits avec elle).
    const pending = spacePending.get(wsId) ?? [];
    spacePending.delete(wsId);
    const rest = withoutCapsule(db, capsule);
    const have = new Set(rest.wsItems.map((i) => i.id));
    const back = pending.filter((i) => !have.has(i.id));
    // Les notifications encore affichées peuvent citer ce contenu, ou proposer de l'ouvrir : retirées.
    rawSet({ ...dbPatch(back.length ? { ...rest, wsItems: [...rest.wsItems, ...back] } : rest), unlockedSpaces: [...openSpaces], toasts: [] });
    lastSaved = '';
    return;
  }
}
/** Chiffrement retiré d'un espace déverrouillé : son contenu reste dans le store et rejoint la base commune. */
export async function spaceUnsealed(wsId: string): Promise<boolean | 'refused'> {
  dropSpaces.add(wsId);
  lastRefused = false;
  const ok = await saveNow();
  if (ok) {
    openSpaces.delete(wsId);
    forgetExits(wsId, openSpaces.size > 0);
    spaceMemory.delete(wsId);
    spaceUnsure.delete(wsId);
    // Rangements en attente : de nouveau dans le store (ils sont restés dans la base commune).
    const pending = spacePending.get(wsId) ?? [];
    spacePending.delete(wsId);
    if (pending.length) {
      const have = new Set(useStore.getState().wsItems.map((i) => i.id));
      const back = pending.filter((i) => !have.has(i.id));
      if (back.length) rawSet({ wsItems: [...useStore.getState().wsItems, ...back] });
    }
    // Plus chiffré : ses mots rejoignent le dictionnaire commun (comme son contenu, la base commune).
    const words = spaceWords.get(wsId);
    spaceWords.delete(wsId);
    if (words?.length) void import('../features/editor/spell/client').then((m) => m.addPersonalWords(words)).catch(() => undefined);
    rawSet({ unlockedSpaces: [...openSpaces] });
  } else dropSpaces.delete(wsId);
  return ok || (lastRefused ? 'refused' : false);
}
export { saveNow as saveDbNow };

// Position de lecture seule (défilement, lecture d'une vidéo) : chaque écriture réécrit toute la base
// (plusieurs Mo avec des couvertures), on l'espace donc à SAVE_POSITION_MS au plus, comptés depuis le
// premier changement (jamais repoussé). Tout autre changement remet l'attente normale (≤ 2 s) et emporte
// la position avec lui ; la position en attente est aussi écrite tout de suite quand on quitte le livre,
// change de vue, cache la fenêtre ou la quitte des yeux (flushPositionSave), et par flushPendingSave
// (fermeture, verrouillage, sauvegarde, export, restauration). Un plantage perd au plus cette position.
const SAVE_POSITION_MS = 20_000;
const POSITION_KEYS = new Set(['position', 'progress', 'lastOpenedAt']);
/** L'écriture en attente ne porte que sur des positions de lecture (attente longue). */
let savePositionOnly = false;
function onlyPositionKeys(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[k] === b[k] || POSITION_KEYS.has(k)) continue;
    const va = a[k];
    const vb = b[k];
    // Vidéo : seule sa position (secondes) compte comme position de lecture.
    if (k !== 'video' || !va || !vb || typeof va !== 'object' || typeof vb !== 'object') return false;
    const ra = va as Record<string, unknown>;
    const rb = vb as Record<string, unknown>;
    for (const j of new Set([...Object.keys(ra), ...Object.keys(rb)])) if (j !== 'position' && ra[j] !== rb[j]) return false;
  }
  return true;
}
/** Seules des positions de lecture ont changé entre `prev` et `s` (mêmes livres, rien d'autre). */
function positionOnlyChange(s: State, prev: State): boolean {
  if (PERSISTED.some((k) => k !== 'books' && s[k] !== prev[k])) return false;
  if (s.books.length !== prev.books.length) return false;
  for (let i = 0; i < s.books.length; i++) {
    const a = s.books[i];
    const b = prev.books[i];
    if (a === b) continue;
    if (a.id !== b.id || !onlyPositionKeys(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>)) return false;
  }
  return true;
}
/**
 * Des données autres que des positions attendent d'être écrites (posé par toute écriture normale, levé
 * seulement quand une écriture partie après réussit) : tant qu'il est posé, aucune écriture ne prend
 * l'attente longue — une modification dont l'écriture a échoué ne peut pas attendre derrière une position.
 */
let dataDirty = false;
function runSave() {
  saveTimer = null;
  savePositionOnly = false;
  const wasDirty = dataDirty;
  dataDirty = false; // l'état est lu tout de suite par saveIfChanged : un changement plus tardif le reposera
  void saveIfChanged().then((ok) => {
    if (ok || persistBlocked) return;
    dataDirty ||= wasDirty;
    setTimeout(() => {
      if (!saveTimer) scheduleSave();
      else if (savePositionOnly && dataDirty) flushPositionSave();
    }, SAVE_RETRY_MS);
  });
}
function scheduleSave(positionOnly = false) {
  const now = performance.now();
  if (!positionOnly) dataDirty = true;
  if (positionOnly && !dataDirty) {
    // Une écriture est déjà prévue : elle emportera la position (l'attente normale reste prompte, la
    // longue n'est pas repoussée).
    if (saveTimer) return;
    savePositionOnly = true;
    savePendingSince = now;
    saveTimer = setTimeout(runSave, SAVE_POSITION_MS);
    return;
  }
  if (saveTimer) clearTimeout(saveTimer);
  if (!saveTimer || savePositionOnly) savePendingSince = now;
  savePositionOnly = false;
  const wait = Math.max(0, Math.min(SAVE_DEBOUNCE_MS, savePendingSince + SAVE_MAX_WAIT_MS - now));
  saveTimer = setTimeout(runSave, wait);
}
/** Écrit tout de suite une position de lecture en attente (livre quitté, vue changée, fenêtre cachée). */
export function flushPositionSave(): void {
  if (!saveTimer || !savePositionOnly) return;
  clearTimeout(saveTimer);
  runSave();
}
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('blur', flushPositionSave);
  window.addEventListener('pagehide', flushPositionSave);
  document.addEventListener('visibilitychange', () => document.hidden && flushPositionSave());
}

/** Écrit immédiatement tout ce qui attend (modules inscrits, puis la base). */
export async function flushPendingSave(): Promise<void> {
  for (const f of [...flushers]) {
    try {
      await f();
    } catch (e) {
      console.warn('flush', e);
    }
  }
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    savePositionOnly = false;
  }
  if (useStore.getState().ready) await saveIfChanged();
}

useStore.subscribe((s, prev) => {
  if (!s.ready) return;
  if (!prev.ready || PERSISTED.some((k) => s[k] !== prev[k])) scheduleSave(prev.ready && positionOnlyChange(s, prev));
  if (s.route !== prev.route) flushPositionSave();
});

// ── Sélecteurs utilitaires ───────────────────────────────────
export const selectBook = (id: string | null) => (s: State) => (id ? (s.books.find((b) => b.id === id) ?? null) : null);
export const selectBookHighlights = (bookId: string) => (s: State) => s.highlights.filter((h) => h.bookId === bookId);
export const selectBookBookmarks = (bookId: string) => (s: State) => s.bookmarks.filter((b) => b.bookId === bookId);
