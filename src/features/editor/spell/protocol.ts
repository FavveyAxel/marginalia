// Messages échangés avec le Web Worker du correcteur.
import type { Miss } from './core';

/** Opération confiée au module WebAssembly (mot en cause d'une panne ou d'une boucle sans fin). */
export type SpellOp = 'check' | 'suggest' | 'add';

export type SpellRequest =
  /**
   * `wasmUrl` : module du moteur WebAssembly (ignoré par le worker nspell). `avoid` : mots qui ont fait
   * planter ou bloquer un moteur WebAssembly précédent dans la session, jamais plus confiés au module.
   */
  | { type: 'init'; affUrl: string; dicUrl: string; personal: string[]; wasmUrl?: string; avoid?: Record<SpellOp, string[]> }
  /** `careful` : chaque mot vérifié est annoncé (message « op ») ; nouvel essai d'un lot resté sans réponse. */
  | { type: 'check'; id: number; segments: { id: string; text: string }[]; ignoreProper: boolean; careful?: boolean }
  | { type: 'suggest'; id: number; word: string; max: number }
  | { type: 'add'; word: string };

export type SpellResponse =
  | { type: 'ready'; fetchMs: number; parseMs: number }
  | { type: 'failed'; error: string }
  | { type: 'error'; id: number; error: string }
  | { type: 'checked'; id: number; results: { id: string; misses: Miss[] }[]; ms: number; epoch: number }
  | { type: 'suggested'; id: number; suggestions: string[]; ms: number }
  /** Moteur WebAssembly recréé après une erreur fatale du module : résultats en cache périmés. */
  | { type: 'reset'; engine: 'wasm'; reason: string }
  /** Moteur WebAssembly abandonné en cours de session : le client passe au worker nspell. */
  | { type: 'fallback'; reason: string }
  /**
   * Moteur WebAssembly : opération en cours (suggestion, ajout ; vérification d'un mot en mode `careful`),
   * `op` nul une fois finie. Si le worker ne répond plus, le client sait quel mot écarter.
   */
  | { type: 'op'; op: SpellOp | null; word?: string }
  /** Moteur WebAssembly : mot écarté après une erreur fatale (gardé par le client pour un worker suivant). */
  | { type: 'avoid'; op: SpellOp; word: string };
