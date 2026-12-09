// Élément cité mais tenu par un espace chiffré verrouillé : que montrer à la place ? (fonctions pures)
//
// Une fiche, une carte, un plan, un argument ou un extrait d'un espace ordinaire peut citer un élément
// que la capsule d'un espace chiffré contient (voir SpaceSticky, src/lib/spaces.ts) : la relation (un
// identifiant) reste dans la base commune, l'élément n'est dans l'interface que l'espace ouvert. Verrouillé,
// l'interface ne sait de lui que ce que db.json dit en clair : l'identifiant cité, la nature de la citation
// (livre d'une fiche, écrit d'un plan, concept d'un extrait…), et, pour les livres et les écrits (qui ont
// des fichiers), l'espace auquel la base attribue ces fichiers (spaceOwners, lu par le processus principal).
// Rien de tout cela n'est authentifié : ce module ne sert qu'à l'affichage (un cadenas « Élément chiffré »
// au lieu de rien), il n'écrit rien et ne décide d'aucune entrée ni sortie.
//
// « Verrouillé » plutôt que « supprimé » :
//   - l'élément est absent de l'interface (à l'appelant de le vérifier) et un espace chiffré au moins est
//     verrouillé ;
//   - aucune entrée de la corbeille ou du journal en clair ne parle de lui : une entrée sur un élément que
//     tient une capsule suit cette capsule (spaceScope, `about`) ; une entrée en clair dit donc qu'il n'était
//     tenu par aucun espace (supprimé depuis l'espace ordinaire, ou jamais chiffré) ;
//   - livre ou écrit : la base attribue ses fichiers à un espace chiffré verrouillé (sinon : supprimé).
//     Les autres natures (extrait, concept, fiche, argument, plan, carte) n'ont pas de fichier : rien en
//     clair ne les distingue d'un identifiant inventé (base modifiée) tant que l'espace est verrouillé.
// Espace à proposer : celui que la base indique (livre, écrit, carte d'un livre), ou le seul espace
// verrouillé ; sinon aucun (le cadenas informe seulement). Indice faux : on propose d'ouvrir un espace
// qui ne montrera pas l'élément, rien de plus.
import type { ActivityEntry, TrashEntry } from './types';

export type LockedKind = 'book' | 'draft' | 'plan' | 'argument' | 'study' | 'map' | 'highlight' | 'concept';

/** Natures dont les fichiers sont attribués à un espace dans la base (spaceOwners). */
export const FILE_KINDS: ReadonlySet<LockedKind> = new Set(['book', 'draft']);

export interface LockedCtx {
  /** Espaces chiffrés verrouillés (identifiants). */
  locked: readonly string[];
  /** Corbeille et journal en clair (ceux de l'interface, espace verrouillé). */
  trash: readonly TrashEntry[];
  activity: readonly ActivityEntry[];
  /** Réponses du processus principal : identifiant → espace verrouillé (absent : aucun, ou pas encore demandé). */
  owners: Readonly<Record<string, string>>;
}

/** Une entrée en clair de la corbeille ou du journal parle-t-elle de `id` (élément lui-même) ? */
export function plainTraceOf(id: string, trash: readonly TrashEntry[], activity: readonly ActivityEntry[]): boolean {
  for (const t of trash) {
    if (t.refId === id) return true;
    for (const c of t.changes ?? []) if (c && c.id === id && c.after == null && c.before != null) return true;
  }
  for (const e of activity) if (e.refId === id || (e.refIds ?? []).includes(id)) return true;
  return false;
}

/**
 * Élément `kind:id`, absent de l'interface : tenu par un espace chiffré verrouillé ? Rend l'espace à
 * proposer (`wsId`, null si on ne sait pas lequel), ou null : supprimé, introuvable, rien à montrer.
 */
export function lockedRef(kind: LockedKind, id: string | null | undefined, ctx: LockedCtx): { wsId: string | null } | null {
  if (!id || !ctx.locked.length) return null;
  if (plainTraceOf(id, ctx.trash, ctx.activity)) return null;
  const owner = Object.prototype.hasOwnProperty.call(ctx.owners, id) ? ctx.owners[id] : undefined;
  if (owner && ctx.locked.includes(owner)) return { wsId: owner };
  if (FILE_KINDS.has(kind)) return null;
  return { wsId: ctx.locked.length === 1 ? ctx.locked[0] : null };
}
