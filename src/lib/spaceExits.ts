// Gestes de sortie d'un espace chiffré : LA liste fermée des actions de la personne qui peuvent faire
// sortir un élément que la capsule d'un espace contient (voir SpaceSticky, src/lib/spaces.ts). Rien
// d'autre — corbeille, « Annuler », « Rétablir », import, partage reçu, relation trouvée dans la base
// commune — ne change ce qu'une capsule tient.
//
//   1. Ranger CET élément dans un espace ordinaire (non chiffré) : noteShare, appelé par
//      store.addToWorkspace (menus « Ajouter à un espace », glisser-déposer de documents, sélection
//      multiple) et par moveItems (déplacement d'un espace à l'autre).
//   2. Retirer CET élément d'un espace chiffré : noteRemoval, appelé par store.removeFromWorkspace,
//      store.removeManyFromWorkspace et moveItems.
//   3. Retirer le chiffrement de l'espace : store.spaceUnsealed (tout le contenu devient commun ; refusé
//      par le processus principal si un autre espace chiffré cite un de ses éléments).
//
// Un geste ne vaut que pour les espaces déjà ouverts quand il est fait (tant qu'ils le restent) : un
// élément de la base commune qui porterait l'identifiant d'un élément tenu (base modifiée), rangé
// pendant que l'espace est verrouillé, n'emporte rien à son ouverture. Ce qui sort est écrit dans la base
// commune, et un partage dans la liste authentifiée « shared » de la capsule, au prochain enregistrement.
//
// Prix pour une personne honnête : rien d'autre ne fait sortir un élément tenu. Une fiche, une carte, un
// plan ou un extrait commun qui le cite (fait par elle, l'espace ouvert) l'affiche quand l'espace est
// ouvert, et sans lui quand il est verrouillé ; une carte commune qui recopie son texte (concept, extrait,
// document) est chiffrée avec l'espace et disparaît de l'espace ordinaire tant qu'il est verrouillé.
import type { Workspace } from './types';

let seq = 0;
const shares = new Map<string, number>(); // élément → numéro du geste
const removals = new Map<string, Set<string>>();
const openedAt = new Map<string, number>();

const encrypted = (workspaces: Workspace[], wsId: string) => workspaces.some((w) => w.id === wsId && w.encrypted);

/** Geste 1 : `refId` rangé par la personne dans l'espace `wsId` (sortie seulement si `wsId` est ordinaire). */
export function noteShare(workspaces: Workspace[], wsId: string, refId: string): void {
  if (!encrypted(workspaces, wsId) && workspaces.some((w) => w.id === wsId)) shares.set(refId, ++seq);
}
/** Geste 2 : `refId` retiré par la personne de l'espace `wsId` (sortie seulement si `wsId` est chiffré). */
export function noteRemoval(workspaces: Workspace[], wsId: string, refId: string): void {
  if (!encrypted(workspaces, wsId)) return;
  let set = removals.get(wsId);
  if (!set) removals.set(wsId, (set = new Set()));
  set.add(refId);
}
/** Gestes de la session qui valent pour l'espace `wsId`. */
export function exitsFor(wsId: string): { shares: Set<string>; removals: Set<string> } {
  const since = openedAt.get(wsId) ?? Infinity;
  return { shares: new Set([...shares].filter(([, n]) => n > since).map(([id]) => id)), removals: removals.get(wsId) ?? new Set() };
}
/** Espace `wsId` ouvert à l'instant : seuls les gestes faits désormais valent pour lui. */
export function exitsOpened(wsId: string): void {
  openedAt.set(wsId, seq);
  removals.delete(wsId);
}
/** Espace verrouillé : ses gestes ne valent plus ; plus aucun espace ouvert : aucun geste ne vaut plus. */
export function forgetExits(wsId: string, anyOpen: boolean): void {
  removals.delete(wsId);
  openedAt.delete(wsId);
  if (!anyOpen) shares.clear();
}
