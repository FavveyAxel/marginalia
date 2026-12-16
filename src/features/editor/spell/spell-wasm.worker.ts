/// <reference lib="webworker" />
// Variante du worker du correcteur avec le moteur WebAssembly (native/spell, spellbook).
// Même protocole que spell.worker.ts (nspell) : l'interface ne voit pas la différence.
// Choix du moteur : client.ts (préférence « marginalia.ed.spell.engine »).
//
// Robustesse : une erreur fatale du module (panique Rust → WebAssembly.RuntimeError) laisse son état
// incertain. La requête reçoit une erreur et le moteur est recréé (≈ 0,1 s) ; un mot ajouté qui fait
// planter le moteur est écarté du moteur (accepté côté JavaScript) et n'est plus rejoué ; un mot dont
// la vérification plante est retenu et signalé comme fautif ; une suggestion qui plante n'est plus
// réessayée. Chaque mot ne compte qu'une fois : après MAX_TRAPS mots distincts, le worker demande au
// client de passer au worker nspell (message « fallback »). Un échec au démarrage (fichier, module,
// dictionnaire) est signalé par « failed » : le client lance alors nspell. Ce worker ne contient pas
// nspell : tant que le moteur WebAssembly marche, nspell n'est jamais chargé.
//
// Boucle sans fin dans le module : le worker ne peut plus rien dire. Chaque suggestion et chaque ajout
// (et chaque mot d'une vérification `careful`) est donc annoncé au client avant l'appel (message « op »,
// puis « op » nul) ; le client, sans réponse, arrête ce worker, écarte le mot annoncé (liste `avoid` du
// worker suivant) et en relance un (client.ts). Les mots écartés après une erreur fatale lui sont aussi
// signalés (« avoid ») : un worker relancé ne les confie plus au module.
//
// Réactivité : les suggestions (≈ 0,15 s avec ce dictionnaire) sont mises en cache et préchargées pour
// les fautes trouvées, seulement après PREFETCH_IDLE_MS sans requête (jamais pendant la frappe), hors
// mot en cours de frappe et jetons trop longs. Une longue vérification cède la main entre deux
// morceaux : un clic droit n'attend pas la fin de la vérification de tout le document.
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
/** Fautes en attente de préchargement (les plus récentes d'abord, distinctes). */
const PREFETCH_MAX = 12;
/** Préchargement seulement après ce délai sans requête : jamais pendant la frappe (ms). */
const PREFETCH_IDLE_MS = 800;
/** Mots préchargés : au plus cette longueur (au-delà, pas de suggestion du tout : core.ts). */
const PREFETCH_MAX_LEN = 30;
/** Durée maximale d'un morceau de vérification avant de céder la main (ms). */
const SLICE_MS = 12;

let files: { aff: Uint8Array; dic: Uint8Array; wasm: Uint8Array } | null = null;
/** Mots personnels et ajoutés pendant la session, rejoués à chaque construction (sans doublon). */
const words = new Set<string>();
/** Mots qui ont fait planter le moteur à l'ajout : acceptés côté JavaScript, plus jamais confiés au module. */
const poisoned = new Set<string>();
/** Mots dont la suggestion a fait planter le moteur : plus de nouvel essai. */
const badSuggest = new Set<string>();
/**
 * Mots dont la vérification a fait planter le moteur : signalés comme fautifs (choix prudent : un mot
 * douteux reste visible, l'utilisateur peut l'ignorer ou l'ajouter) et plus jamais confiés au module.
 */
const badCheck = new Set<string>();
/** Mots ayant déjà fait planter le moteur : chacun compte une seule fois pour le retour à nspell. */
const trapped = new Set<string>();
let speller: WasmSpeller | null = null;
/** Vérification en cours en mode `careful` : chaque mot est annoncé au client. */
let careful = false;
/** Une annonce « op » est en cours (sa fin est annoncée aussi). */
let announced = false;
function announce(op: 'check' | 'suggest' | 'add' | null, word?: string): void {
  if (op === null) {
    if (announced) post({ type: 'op', op: null });
    announced = false;
    return;
  }
  if (op === 'check' && !careful) return;
  announced = true;
  post({ type: 'op', op, word });
}
let traps = 0;
let onNspell = false;

async function bytes(u: string): Promise<Uint8Array> {
  const r = await fetch(u);
  if (!r.ok) throw new Error(`${u.split('/').pop()?.split('?')[0]} introuvable (${r.status})`);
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
      sp.onCall = announce;
      for (const w of poisoned) sp.addLocal(w);
      for (const w of badCheck) sp.reject(w);
      for (const w of badSuggest) sp.skipSuggest(w);
      speller = sp;
      return new Checker(sp);
    }
    poisoned.add(crashed);
    post({ type: 'avoid', op: 'add', word: crashed });
    console.warn('[correcteur] mot écarté du moteur WebAssembly (erreur fatale à l’ajout) :', crashed);
  }
  throw new Error('Moteur WebAssembly instable');
}

/** Abandon du moteur WebAssembly pour la session : le client passe au worker nspell. */
function fallBack(reason: string): void {
  if (onNspell) return;
  onNspell = true;
  checker = null;
  failed = `Moteur WebAssembly abandonné (${reason})`;
  post({ type: 'fallback', reason: failed });
}

async function load(affUrl: string, dicUrl: string, personal: string[], wasmUrl: string | undefined, avoid: Record<'check' | 'suggest' | 'add', string[]> | undefined): Promise<void> {
  if (!wasmUrl) throw new Error('Module WebAssembly non indiqué');
  // mots qui ont fait planter ou bloquer un worker précédent : retenus comme pour une erreur fatale
  for (const w of avoid?.check ?? []) badCheck.add(w);
  for (const w of avoid?.suggest ?? []) badSuggest.add(w);
  for (const w of avoid?.add ?? []) poisoned.add(w);
  for (const w of [...badCheck, ...badSuggest, ...poisoned]) trapped.add(w);
  const t0 = performance.now();
  const [aff, dic, wasm] = await Promise.all([bytes(affUrl), bytes(dicUrl), bytes(wasmUrl)]);
  const t1 = performance.now();
  files = { aff, dic, wasm };
  for (const w of personal) words.add(w);
  // module invalide, dictionnaire refusé, mot qui plante sans fin : exception → « failed » → nspell
  checker = await buildWasm();
  post({ type: 'ready', fetchMs: Math.round(t1 - t0), parseMs: Math.round(performance.now() - t1) });
}

/**
 * Erreur pendant une requête. Erreur fatale du module : moteur recréé (ou nspell après MAX_TRAPS) ;
 * les requêtes suivantes attendent la reconstruction.
 */
function recover(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (!isTrap(e) || onNspell || !files) return msg;
  // mot en cause : retenu selon l'opération, pour ne plus jamais le confier au module
  const last = speller?.last;
  if (last?.op === 'check') badCheck.add(last.word);
  else if (last?.op === 'suggest') badSuggest.add(last.word);
  else if (last?.op === 'add') poisoned.add(last.word);
  if (!last || !trapped.has(last.word)) traps++;
  if (last) {
    trapped.add(last.word);
    post({ type: 'avoid', op: last.op, word: last.word });
  }
  announced = false;
  prefetchQueue = [];
  speller = null;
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
let lastActivity = 0;
let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
/** Une requête arrive : le préchargement attend un nouveau moment d'inactivité. */
function touch(): void {
  lastActivity = performance.now();
  if (prefetchTimer) clearTimeout(prefetchTimer);
  prefetchTimer = null;
}
function schedulePrefetch(delay = PREFETCH_IDLE_MS): void {
  if (prefetchTimer || !prefetchQueue.length) return;
  prefetchTimer = setTimeout(prefetchStep, delay);
}
/**
 * Précharge une suggestion (≈ 0,15 s, non interruptible) si le worker est inactif depuis
 * PREFETCH_IDLE_MS, puis la suivante. Une requête arrivée entre-temps repousse la suite.
 */
function prefetchStep(): void {
  prefetchTimer = null;
  const idle = performance.now() - lastActivity;
  if (idle < PREFETCH_IDLE_MS) return schedulePrefetch(PREFETCH_IDLE_MS - idle);
  const ck = checker;
  const w = prefetchQueue.shift();
  if (!ck || w === undefined) return;
  if (!badSuggest.has(w) && !ck.hasSuggestions(w)) {
    try {
      ck.suggest(w, 5);
    } catch (e) {
      recover(e);
      return;
    }
  }
  schedulePrefetch(0);
}

/**
 * Fautes à précharger : courtes, et pas le mot en cours de frappe (collé à la fin du paragraphe).
 * Les fautes de cette vérification passent devant les précédentes ; la file est bornée.
 */
function queuePrefetch(segments: { text: string }[], results: { misses: Miss[] }[]): void {
  const fresh: string[] = [];
  results.forEach((r, i) => {
    const len = segments[i].text.length;
    for (const m of r.misses) if (m.end < len && [...m.word].length <= PREFETCH_MAX_LEN) fresh.push(m.word);
  });
  prefetchQueue = [...new Set([...fresh.reverse(), ...prefetchQueue])].slice(0, PREFETCH_MAX);
  schedulePrefetch();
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
    loading ??= load(msg.affUrl, msg.dicUrl, msg.personal, msg.wasmUrl, msg.avoid).catch((e) => {
      failed = e instanceof Error ? e.message : String(e);
      post({ type: 'failed', error: failed });
    });
    return;
  }
  touch();
  await loading;
  const ck = checker;
  if (!ck) {
    if ('id' in msg) post({ type: 'error', id: msg.id, error: failed ?? 'Correcteur indisponible' });
    return;
  }
  try {
    if (msg.type === 'check') {
      const t0 = performance.now();
      careful = !!msg.careful;
      let results: { id: string; misses: Miss[] }[];
      try {
        results = await check(ck, msg.segments, msg.ignoreProper);
      } finally {
        careful = false;
      }
      post({ type: 'checked', id: msg.id, results, ms: performance.now() - t0, epoch: ck.epoch });
      queuePrefetch(msg.segments, results);
    } else if (msg.type === 'suggest') {
      const t0 = performance.now();
      const suggestions = badSuggest.has(msg.word) ? [] : ck.suggest(msg.word, msg.max);
      post({ type: 'suggested', id: msg.id, suggestions, ms: performance.now() - t0 });
    } else if (msg.type === 'add') {
      if (words.has(msg.word) || poisoned.has(msg.word)) return;
      ck.add(msg.word); // panne : `recover` écarte le mot du module (accepté côté JavaScript)
      words.add(msg.word);
    }
  } catch (e) {
    const error = recover(e);
    if ('id' in msg) post({ type: 'error', id: msg.id, error });
  }
  schedulePrefetch(); // reprend après un nouveau moment d'inactivité
};
