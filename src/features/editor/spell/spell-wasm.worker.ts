/// <reference lib="webworker" />
// Variante du worker du correcteur avec le moteur WebAssembly (native/spell, spellbook).
// Même protocole que spell.worker.ts (nspell) : l'interface ne voit pas la différence.
// Choix du moteur : client.ts (préférence « marginalia.ed.spell.engine »).
//
// Robustesse : une erreur fatale du module (panique Rust → WebAssembly.RuntimeError) laisse son état
// incertain. La requête reçoit une erreur et le moteur est recréé (≈ 0,1 s) ; un mot ajouté qui fait
// planter le moteur est écarté du moteur (accepté côté JavaScript) et n'est plus rejoué. Si le module
// ne se charge pas ou plante encore (MAX_TRAPS), le worker passe à nspell pour la session.
//
// Réactivité : les suggestions (≈ 0,15 s avec ce dictionnaire) sont mises en cache, préchargées pour
// les fautes trouvées, et une longue vérification cède la main entre deux morceaux : un clic droit
// n'attend pas la fin de la vérification de tout le document.
import nspell from 'nspell';
import wasmAsset from './wasm/marginalia_spell.wasm?url';
import { Checker, type Miss } from './core';
import { PHILO_LEXICON } from './lexicon';
import { WasmSpeller } from './wasmSpeller';
import type { SpellRequest, SpellResponse } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let checker: Checker | null = null;
let failed: string | null = null;
let loading: Promise<void> | null = null;

const post = (m: SpellResponse) => self.postMessage(m);

/** Erreurs fatales du module à l'exécution avant de passer à nspell. */
const MAX_TRAPS = 3;
/** Essais de construction (chacun peut écarter un mot fautif) avant de passer à nspell. */
const MAX_BUILD_ATTEMPTS = 8;
/** Suggestions préchargées après une vérification (fautes distinctes, dans l'ordre du texte). */
const PREFETCH_MAX = 8;
/** Durée maximale d'un morceau de vérification avant de céder la main (ms). */
const SLICE_MS = 12;

let files: { aff: Uint8Array; dic: Uint8Array; wasm: Uint8Array | null } | null = null;
/** Mots personnels et ajoutés pendant la session, rejoués à chaque construction (sans doublon). */
const words = new Set<string>();
/** Mots qui ont fait planter le moteur à l'ajout : acceptés côté JavaScript, plus jamais confiés au module. */
const poisoned = new Set<string>();
/** Mots dont la suggestion a fait planter le moteur : plus de nouvel essai. */
const badSuggest = new Set<string>();
let traps = 0;
let onNspell = false;

async function bytes(u: string): Promise<Uint8Array> {
  const r = await fetch(u);
  if (!r.ok) throw new Error(`Dictionnaire introuvable (${r.status})`);
  return new Uint8Array(await r.arrayBuffer());
}

const isTrap = (e: unknown) => e instanceof WebAssembly.RuntimeError;

async function buildWasm(): Promise<Checker> {
  for (let attempt = 0; attempt < MAX_BUILD_ATTEMPTS; attempt++) {
    const sp = await WasmSpeller.create(files!.wasm!, files!.aff, files!.dic);
    let crashed: string | null = null;
    for (const w of [...PHILO_LEXICON, ...words]) {
      if (poisoned.has(w)) continue;
      try {
        sp.add(w);
      } catch (e) {
        if (!isTrap(e)) throw e;
        crashed = w;
        break;
      }
    }
    if (crashed === null) {
      for (const w of poisoned) sp.addLocal(w);
      return new Checker(sp);
    }
    poisoned.add(crashed);
    console.warn('[correcteur] mot écarté du moteur WebAssembly (erreur fatale à l’ajout) :', crashed);
  }
  throw new Error('Moteur WebAssembly instable');
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);
function buildNspell(): Checker {
  const sp = nspell({ aff: text(files!.aff), dic: text(files!.dic) });
  for (const w of [...PHILO_LEXICON, ...words, ...poisoned]) sp.add(w);
  return new Checker(sp);
}

/** Passe à nspell pour le reste de la session (≈ 300 Mo, analyse ≈ 4 s, hors du fil de l'interface). */
function fallBack(reason: string): void {
  if (onNspell) return;
  onNspell = true;
  checker = null;
  post({ type: 'reset', engine: 'nspell', reason: `Moteur WebAssembly abandonné (${reason}) : retour à nspell` });
  checker = buildNspell();
}

async function load(affUrl: string, dicUrl: string, personal: string[]): Promise<void> {
  const t0 = performance.now();
  const [aff, dic] = await Promise.all([bytes(affUrl), bytes(dicUrl)]);
  let wasm: Uint8Array | null = null;
  let wasmError: unknown = null;
  try {
    wasm = await bytes(new URL(wasmAsset, self.location.href).href);
  } catch (e) {
    wasmError = e;
  }
  const t1 = performance.now();
  files = { aff, dic, wasm };
  for (const w of personal) words.add(w);
  if (wasm) {
    try {
      checker = await buildWasm();
    } catch (e) {
      wasmError = e;
    }
  }
  if (!checker) fallBack(wasmError instanceof Error ? wasmError.message : String(wasmError));
  post({ type: 'ready', fetchMs: Math.round(t1 - t0), parseMs: Math.round(performance.now() - t1) });
}

/**
 * Erreur pendant une requête. Erreur fatale du module : moteur recréé (ou nspell après MAX_TRAPS) ;
 * les requêtes suivantes attendent la reconstruction.
 */
function recover(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (!isTrap(e) || onNspell || !files) return msg;
  traps++;
  checker = null;
  loading = (async () => {
    if (traps >= MAX_TRAPS) return fallBack(`${traps} erreurs fatales`);
    try {
      checker = await buildWasm();
      post({ type: 'reset', engine: 'wasm', reason: `Moteur WebAssembly recréé après une erreur fatale (${msg})` });
    } catch (err) {
      fallBack(err instanceof Error ? err.message : String(err));
    }
  })().catch((err) => void (failed = err instanceof Error ? err.message : String(err)));
  return msg;
}

/** Cède la main : les messages en attente (clic droit…) passent entre deux morceaux de travail. */
const channel = new MessageChannel();
const waiting: (() => void)[] = [];
channel.port1.onmessage = () => waiting.shift()?.();
const yieldToMessages = () =>
  new Promise<void>((r) => {
    waiting.push(r);
    channel.port2.postMessage(0);
  });

let prefetchQueue: string[] = [];
let prefetching = false;
/** Précharge les suggestions des fautes trouvées, une à une, en cédant la main entre chacune. */
async function prefetch(): Promise<void> {
  if (prefetching) return;
  prefetching = true;
  try {
    while (prefetchQueue.length) {
      await yieldToMessages();
      const ck = checker;
      const w = prefetchQueue.shift()!;
      if (!ck || badSuggest.has(w) || ck.hasSuggestions(w)) continue;
      try {
        ck.suggest(w, 5);
      } catch (e) {
        badSuggest.add(w);
        recover(e);
        prefetchQueue = [];
      }
    }
  } finally {
    prefetching = false;
  }
}

async function check(ck: Checker, segments: { id: string; text: string }[], ignoreProper: boolean) {
  ck.prepare(segments.map((s) => s.text));
  const results: { id: string; misses: Miss[] }[] = [];
  let t = performance.now();
  for (const s of segments) {
    if (performance.now() - t > SLICE_MS) {
      await yieldToMessages();
      t = performance.now();
      if (ck !== checker) throw new Error('Correcteur réinitialisé pendant la vérification');
    }
    results.push({ id: s.id, misses: ck.checkText(s.text, { ignoreProper }) });
  }
  return results;
}

self.onmessage = async (ev: MessageEvent<SpellRequest>) => {
  const msg = ev.data;
  if (msg.type === 'init') {
    loading ??= load(msg.affUrl, msg.dicUrl, msg.personal).catch((e) => {
      failed = e instanceof Error ? e.message : String(e);
      post({ type: 'failed', error: failed });
    });
    return;
  }
  await loading;
  const ck = checker;
  if (!ck) {
    if ('id' in msg) post({ type: 'error', id: msg.id, error: failed ?? 'Correcteur indisponible' });
    return;
  }
  try {
    if (msg.type === 'check') {
      const t0 = performance.now();
      const results = await check(ck, msg.segments, msg.ignoreProper);
      post({ type: 'checked', id: msg.id, results, ms: performance.now() - t0, epoch: ck.epoch });
      const seen = new Set(prefetchQueue);
      for (const r of results)
        for (const m of r.misses)
          if (prefetchQueue.length < PREFETCH_MAX && !seen.has(m.word)) {
            seen.add(m.word);
            prefetchQueue.push(m.word);
          }
      void prefetch();
    } else if (msg.type === 'suggest') {
      const t0 = performance.now();
      const suggestions = badSuggest.has(msg.word) ? [] : suggestOrMark(ck, msg.word, msg.max);
      post({ type: 'suggested', id: msg.id, suggestions, ms: performance.now() - t0 });
    } else if (msg.type === 'add') {
      if (words.has(msg.word) || poisoned.has(msg.word)) return;
      try {
        ck.add(msg.word);
      } catch (e) {
        if (isTrap(e)) poisoned.add(msg.word); // rejoué côté JavaScript seulement, à la reconstruction
        throw e;
      }
      words.add(msg.word);
    }
  } catch (e) {
    const error = recover(e);
    if ('id' in msg) post({ type: 'error', id: msg.id, error });
  }
};

function suggestOrMark(ck: Checker, word: string, max: number): string[] {
  try {
    return ck.suggest(word, max);
  } catch (e) {
    if (isTrap(e)) badSuggest.add(word);
    throw e;
  }
}
