// Gestes de sortie d'un espace chiffré : LA liste fermée des actions de la personne qui peuvent faire
// sortir un élément que la capsule d'un espace contient (voir SpaceSticky, src/lib/spaces.ts). Rien
// d'autre — corbeille, « Annuler », « Rétablir », import, partage reçu, relation trouvée dans la base
// commune — ne change ce qu'une capsule tient.
//
//   1. Ranger CET élément dans un espace ordinaire (non chiffré) : noteShare, appelé par
//      store.addToWorkspace (menus « Ajouter à un espace », glisser-déposer de documents, sélection
//      multiple) et par moveItems quand le rangement déplacé vient d'un espace chiffré. Le partage est lié
//      au rangement que le geste crée, et ne vaut que tant qu'il existe. Déplacer un rangement d'un espace
//      ordinaire à un autre est neutre : il garde son identifiant (et donc son partage, s'il en a un), il
//      n'en crée pas. Un rangement ordinaire d'un élément tenu que ni un geste ni une capsule (« shareItems »,
//      la sienne ou celle d'un autre espace qui contient l'élément) n'authentifie n'est pas un partage :
//      l'élément reste chiffré, le rangement reste dans la base (jamais retiré ni caché ; il montre
//      l'élément l'espace ouvert, le cadenas l'espace verrouillé), et son retrait ou son déplacement ne
//      vaut pas geste.
//   2. Retirer CET élément d'un espace chiffré : noteRemoval, appelé par store.removeFromWorkspace,
//      store.removeManyFromWorkspace et moveItems.
//   3. Retirer le chiffrement de l'espace : store.spaceUnsealed (tout le contenu devient commun ; refusé
//      par le processus principal si un autre espace chiffré cite un de ses éléments).
//
// Un geste désigne l'enregistrement sur lequel la personne agit : sa nature et son identifiant
// (« study:x », jamais « x » seul), et pour un retrait le rangement retiré. Il ne fait sortir un élément
// tenu que sous la nature où la capsule le tient : ranger ou retirer une fiche, une carte, une
// reconstruction, un plan qui porterait l'identifiant d'un livre ou d'un écrit (base modifiée) n'emporte
// ni ce livre ni cet écrit. Un retrait ne vaut que pour un rangement que la capsule authentifie (ou que la
// personne a fait elle-même pendant la session), tant qu'il reste retiré : « Annuler » le retire, et
// l'élément revient dans la capsule (la base commune est réécrite sans lui) ; « Rétablir » le refait.
//
// Un geste ne vaut que pour les espaces déjà ouverts quand il est fait (tant qu'ils le restent) : un
// élément de la base commune qui porterait l'identifiant d'un élément tenu (base modifiée), rangé
// pendant que l'espace est verrouillé, n'emporte rien à son ouverture. Ce qui sort est écrit dans la base
// commune, et un partage dans la liste authentifiée « shared » de la capsule, au prochain enregistrement.
//
// Prix pour une personne honnête : rien d'autre ne fait sortir un élément tenu. Une fiche, une carte, un
// plan ou un extrait commun qui le cite (fait par elle, l'espace ouvert) l'affiche quand l'espace est
// ouvert, et sans lui quand il est verrouillé ; une carte commune qui recopie son texte (concept, extrait,
// document) est chiffrée avec l'espace et disparaît de l'espace ordinaire tant qu'il est verrouillé (elle
// ne redevient commune que rangée par la personne dans un espace ordinaire, l'espace ouvert, APRÈS avoir
// été absorbée : le rangement qui l'a créée dans un espace ordinaire, antérieur, ne compte pas).
import type { Workspace } from './types';

/** Clé d'un enregistrement : nature et identifiant. */
export const kindKey = (kind: string, id: string): string => `${kind}:${id}`;

let seq = 0;
const shares = new Map<string, { key: string; n: number }>(); // rangement ordinaire fait par le geste → « nature:id », numéro
const removals = new Map<string, Map<string, string>>(); // espace → rangement retiré → « nature:id »
const entries = new Map<string, Set<string>>(); // espace → rangements faits par la personne (session)
const openedAt = new Map<string, number>();
const absorbedAt = new Map<string, Map<string, number>>(); // espace → carte absorbée → numéro à l'absorption

/** Cartes que la capsule de `wsId` absorbe : seul un partage fait après cet instant les rend communes. */
export function noteAbsorbed(wsId: string, mapIds: Iterable<string>): void {
  let m = absorbedAt.get(wsId);
  if (!m) absorbedAt.set(wsId, (m = new Map()));
  for (const k of mapIds) if (!m.has(k)) m.set(k, seq);
}

const encrypted = (workspaces: Workspace[], wsId: string) => workspaces.some((w) => w.id === wsId && w.encrypted);

/**
 * Geste 1 : `kind:refId` rangé par la personne dans l'espace ordinaire `wsId`, par le rangement `itemId`
 * (celui que le geste crée, ou celui que la personne désigne de nouveau). Le partage ne vaut que tant que
 * CE rangement existe (dans un espace ordinaire, sous cette nature) : un autre rangement du même élément,
 * que la base commune seule aurait mis là, ne le fait pas valoir.
 */
export function noteShare(workspaces: Workspace[], wsId: string, kind: string, refId: string, itemId: string): void {
  if (!encrypted(workspaces, wsId) && workspaces.some((w) => w.id === wsId)) shares.set(itemId, { key: kindKey(kind, refId), n: ++seq });
}
/** Geste 2 : rangement `itemId` (`kind:refId`) retiré par la personne de l'espace chiffré `wsId`. */
export function noteRemoval(workspaces: Workspace[], wsId: string, itemId: string, kind: string, refId: string): void {
  if (!encrypted(workspaces, wsId)) return;
  let m = removals.get(wsId);
  if (!m) removals.set(wsId, (m = new Map()));
  m.set(itemId, kindKey(kind, refId));
}
/** Rangement `itemId` fait par la personne dans l'espace chiffré `wsId` (son retrait vaudra geste). */
export function noteEntry(workspaces: Workspace[], wsId: string, itemId: string): void {
  if (!encrypted(workspaces, wsId)) return;
  let s = entries.get(wsId);
  if (!s) entries.set(wsId, (s = new Set()));
  s.add(itemId);
}
export interface SpaceExits {
  /** Partages faits depuis l'ouverture de l'espace : rangement ordinaire créé par le geste → « nature:id ». */
  shares: Map<string, string>;
  /** Retraits : rangement retiré → « nature:id ». */
  removals: Map<string, string>;
  /** Rangements faits par la personne dans l'espace pendant la session. */
  entries: Set<string>;
  /** Cartes absorbées que la personne a rangées dans un espace ordinaire après leur absorption. */
  released?: Set<string>;
}
/** Gestes de la session qui valent pour l'espace `wsId`. */
export function exitsFor(wsId: string): SpaceExits {
  const since = openedAt.get(wsId) ?? Infinity;
  return {
    shares: new Map([...shares].filter(([, s]) => s.n > since).map(([item, s]) => [item, s.key])),
    removals: new Map(removals.get(wsId) ?? []),
    entries: new Set(entries.get(wsId) ?? []),
    released: new Set([...(absorbedAt.get(wsId) ?? [])].filter(([k, n]) => [...shares.values()].some((s) => s.key === kindKey('map', k) && s.n > Math.max(n, since))).map(([k]) => k)),
  };
}
/** Espace `wsId` ouvert à l'instant : seuls les gestes faits désormais valent pour lui. */
export function exitsOpened(wsId: string): void {
  openedAt.set(wsId, seq);
  removals.delete(wsId);
  entries.delete(wsId);
}
/** Espace verrouillé : ses gestes ne valent plus ; plus aucun espace ouvert : aucun geste ne vaut plus. */
export function forgetExits(wsId: string, anyOpen: boolean): void {
  removals.delete(wsId);
  entries.delete(wsId);
  openedAt.delete(wsId);
  absorbedAt.delete(wsId);
  if (!anyOpen) shares.clear();
}
