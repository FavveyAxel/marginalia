/// <reference lib="webworker" />
// Variante du worker du correcteur avec le moteur WebAssembly (native/spell, spellbook).
// Même protocole que spell.worker.ts (nspell) : l'interface ne voit pas la différence.
// Choix du moteur : client.ts (préférence « marginalia.ed.spell.engine »).
import wasmAsset from './wasm/marginalia_spell.wasm?url';
import { Checker } from './core';
import { PHILO_LEXICON } from './lexicon';
import { WasmSpeller } from './wasmSpeller';
import type { SpellRequest, SpellResponse } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let checker: Checker | null = null;
let failed: string | null = null;
let loading: Promise<void> | null = null;

const post = (m: SpellResponse) => self.postMessage(m);

async function bytes(u: string): Promise<Uint8Array> {
  const r = await fetch(u);
  if (!r.ok) throw new Error(`Dictionnaire introuvable (${r.status})`);
  return new Uint8Array(await r.arrayBuffer());
}

/** Fichiers gardés pour recréer le moteur après une erreur fatale du module (≈ 0,1 s). */
let files: { aff: Uint8Array; dic: Uint8Array; wasm: Uint8Array } | null = null;
/** Mots personnels et ajoutés pendant la session (rejoués à la recréation). */
const words: string[] = [];

async function build(): Promise<Checker> {
  const sp = await WasmSpeller.create(files!.wasm, files!.aff, files!.dic);
  for (const w of PHILO_LEXICON) sp.add(w);
  for (const w of words) sp.add(w);
  return new Checker(sp);
}

async function load(affUrl: string, dicUrl: string, personal: string[]): Promise<void> {
  const t0 = performance.now();
  const [aff, dic, wasm] = await Promise.all([bytes(affUrl), bytes(dicUrl), bytes(new URL(wasmAsset, self.location.href).href)]);
  const t1 = performance.now();
  files = { aff, dic, wasm };
  words.push(...personal);
  checker = await build();
  post({ type: 'ready', fetchMs: Math.round(t1 - t0), parseMs: Math.round(performance.now() - t1) });
}

/**
 * Erreur fatale du module (WebAssembly.RuntimeError : panique Rust → `unreachable`) : son état
 * n'est plus sûr. La requête reçoit une erreur, le moteur est recréé depuis les fichiers gardés.
 */
function recover(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (e instanceof WebAssembly.RuntimeError && files) {
    checker = null;
    loading = build()
      .then((c) => void (checker = c))
      .catch((err) => void (failed = err instanceof Error ? err.message : String(err)));
  }
  return msg;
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
  if (!checker) {
    if ('id' in msg) post({ type: 'error', id: msg.id, error: failed ?? 'Correcteur indisponible' });
    return;
  }
  try {
    if (msg.type === 'check') {
      const t0 = performance.now();
      const all = checker.checkMany(msg.segments.map((s) => s.text), { ignoreProper: msg.ignoreProper });
      const results = msg.segments.map((s, i) => ({ id: s.id, misses: all[i] }));
      post({ type: 'checked', id: msg.id, results, ms: performance.now() - t0, epoch: checker.epoch });
    } else if (msg.type === 'suggest') {
      const t0 = performance.now();
      const suggestions = checker.suggest(msg.word, msg.max);
      post({ type: 'suggested', id: msg.id, suggestions, ms: performance.now() - t0 });
    } else if (msg.type === 'add') {
      words.push(msg.word);
      checker.add(msg.word);
    }
  } catch (e) {
    const error = recover(e);
    if ('id' in msg) post({ type: 'error', id: msg.id, error });
  }
};
