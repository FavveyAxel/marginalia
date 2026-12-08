// Code de 12 caractères de l'envoi d'une copie et du travail à plusieurs (« ABCD-EFGH-JKMN »), côté rendu :
// saisie confortable et affichage. Même alphabet et mêmes règles que electron/share-net.cjs (parseCode),
// qui seul décide (scripts/test-share-code.mjs vérifie que les deux ne divergent pas).

/** 31 signes : chiffres 2 à 9 et lettres sauf I, L, O (ni 0/O, ni 1/I/l à confondre). */
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const CODE_LEN = 12;
/** Ce qui s'affiche dans le champ vide. */
export const CODE_PLACEHOLDER = 'XXXX-XXXX-XXXX';

/** « ABCDEFGHJKMN » → « ABCD-EFGH-JKMN » (un code partiel aussi : « ABCD-EF »). */
export const groupCode = (c: string): string => (c.match(/.{1,4}/g) ?? []).join('-');

export type CodeInput = {
  /** Signes retenus (majuscules, sans séparateur), 12 au plus. */
  chars: string;
  /** Ce que montre le champ : groupé par 4, tirets placés tout seuls. */
  shown: string;
  /** Le code est complet et valable. */
  complete: boolean;
  /** Message à montrer tout de suite (ancien code à 6 chiffres, signe impossible), sinon null. */
  problem: string | null;
};

export const OLD_CODE_MESSAGE =
  'Ce code à 6 chiffres vient d’une ancienne version de Marginalia : les codes comptent maintenant 12 caractères (par exemple « ABCD-EFGH-JKMN »). Mettez à jour Marginalia des deux côtés, puis demandez un nouveau code.';
export const BAD_CHARS_MESSAGE = 'Code invalide : un code ne contient jamais 0, 1, O, I ni L. Vérifiez la saisie.';

/**
 * Saisie (frappe ou collage) → état du champ. Sans tenir compte de la casse ; espaces, tirets et points
 * ignorés ; un code collé tel qu'affiché (« ABCD-EFGH-JKMN ») ou d'un bloc passe pareil.
 */
export function readCodeInput(raw: string): CodeInput {
  const text = String(raw ?? '');
  const cleaned = text.toUpperCase().replace(/[\s\-_.·–—]/g, '');
  const chars = [...cleaned]
    .filter((ch) => CODE_ALPHABET.includes(ch))
    .join('')
    .slice(0, CODE_LEN);
  // Ancien code à 6 chiffres : collé tel qu'il s'affichait (« 735-700 »), ou des chiffres avec un 0 ou un 1
  // (impossibles dans un nouveau code). Dit clairement, jamais envoyé. Six chiffres tapés d'affilée sans
  // 0 ni 1 peuvent être le début d'un nouveau code : signalés seulement à la validation (oldFormat).
  const old = /^\s*\d{3}[\s-]\d{3}\s*$/.test(text) || (/^\d+$/.test(cleaned) && /[01]/.test(cleaned));
  const problem = old ? OLD_CODE_MESSAGE : /[01OIL]/.test(cleaned) ? BAD_CHARS_MESSAGE : null;
  return { chars, shown: groupCode(chars), complete: chars.length === CODE_LEN, problem };
}

/** Six chiffres en tout : la forme des anciens codes (à dire au moment de valider). */
export const oldFormat = (chars: string): boolean => /^\d{6}$/.test(chars);

/** Lecture vocale ou aria-label : « A B C D, E F G H, J K M N ». */
export const spokenCode = (c: string): string =>
  groupCode(c)
    .split('-')
    .map((g) => g.split('').join(' '))
    .join(', ');

/** Côté qui affiche le code : un ancien Marginalia (code à 6 chiffres) a cherché sur le réseau. */
export const OLD_PEER_HOST_MESSAGE =
  'Un ordinateur du réseau a cherché avec une ancienne version de Marginalia : elle ne connaît pas les codes de 12 caractères et ne peut pas se connecter. Mettez à jour Marginalia des deux côtés.';
