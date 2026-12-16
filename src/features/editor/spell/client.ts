// Côté interface du correcteur : Web Worker chargé à la demande, dictionnaire personnel,
// fournisseur de relecture (« proofing provider ») pour SuperDoc.
// Le dictionnaire (.aff/.dic) est une ressource de l'app (copiée dans dist/assets par Vite) :
// aucune requête réseau.
import affAsset from '../../../../node_modules/dictionary-fr/index.aff?url';
import dicAsset from '../../../../node_modules/dictionary-fr/index.dic?url';
import wasmAsset from './wasm/marginalia_spell.wasm?url';
import type { Miss } from './core';
import type { SpellRequest, SpellResponse } from './protocol';
import { addSpaceWord, openSpaceWords } from '../../../lib/store';

// ── Préférences (localStorage, tolérant aux erreurs) ──
const ENABLED_KEY = 'marginalia.ed.spellcheck';
const PROPER_KEY = 'marginalia.ed.spell.proper';
const PERSONAL_KEY = 'marginalia.ed.spell.personal';
const ENGINE_KEY = 'marginalia.ed.spell.engine';

/**
 * Moteur du correcteur : « wasm » (spellbook compilé en WebAssembly, native/spell ; par défaut) ou
 * « nspell » (JavaScript ; ≈ 300 Mo de mémoire). « marginalia.ed.spell.engine » = « nspell » force
 * nspell. Le moteur WebAssembly qui échoue est remplacé par nspell pour la session seulement (jamais
 * enregistré : la version suivante réessaie).
 */
export type SpellEngine = 'nspell' | 'wasm';
export function readSpellEngine(): SpellEngine {
  try {
    return localStorage.getItem(ENGINE_KEY) === 'nspell' ? 'nspell' : 'wasm';
  } catch {
    return 'wasm';
  }
}

export function readSpellEnabled(): boolean {
  try {
    return localStorage.getItem(ENABLED_KEY) !== '0';
  } catch {
    return true;
  }
}
export function writeSpellEnabled(on: boolean): void {
  try {
    localStorage.setItem(ENABLED_KEY, on ? '1' : '0');
  } catch {
    /* indisponible */
  }
}
/** « Ignorer les noms propres » : activé par défaut. */
export function readIgnoreProper(): boolean {
  try {
    return localStorage.getItem(PROPER_KEY) !== '0';
  } catch {
    return true;
  }
}
export function writeIgnoreProper(on: boolean): void {
  try {
    localStorage.setItem(PROPER_KEY, on ? '1' : '0');
  } catch {
    /* indisponible */
  }
}
export function personalWords(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(PERSONAL_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
function savePersonal(words: string[]): void {
  try {
    localStorage.setItem(PERSONAL_KEY, JSON.stringify(words));
  } catch {
    /* indisponible : le mot reste ajouté pour la session */
  }
}
/** Mots ajoutés au dictionnaire commun (espace dont on retire le chiffrement : ses mots y passent). */
export function addPersonalWords(words: string[]): void {
  const list = personalWords();
  const add = words.filter((w) => !list.includes(w));
  if (add.length) savePersonal([...list, ...add]);
}

// ── Worker ──
export interface SpellTimings {
  /** Lecture des fichiers du dictionnaire (ms). */
  fetchMs: number;
  /** Analyse du dictionnaire par nspell (ms). */
  parseMs: number;
  /** Du lancement du worker à « prêt » (ms). */
  readyMs: number;
  /** Dernière vérification (ms, dans le worker) et nombre de paragraphes. */
  lastCheckMs: number;
  lastCheckSegments: number;
  lastSuggestMs: number;
  /** Moteur du worker en cours (ou du dernier démarré). */
  engine: SpellEngine;
}

/** Démarrage du moteur WebAssembly (≈ 0,2 s d'habitude) au-delà duquel on passe à nspell. */
const WASM_INIT_TIMEOUT_MS = 10_000;
/** Délai avant d'arrêter le worker une fois le dernier éditeur fermé. */
const WORKER_IDLE_MS = 30_000;
const WORKER_BUSY_RETRY_MS = 5_000;
/** Report maximal de l'arrêt (démarrage ou requête sans réponse) avant arrêt forcé. */
const WORKER_BUSY_CAP_MS = 60_000;

type Call = { type: 'check'; segments: { id: string; text: string }[]; ignoreProper: boolean } | { type: 'suggest'; word: string; max: number };
/** Requête en attente ; `msg` est renvoyé au worker nspell si le moteur WebAssembly est abandonné entre-temps. */
type Pending = { resolve: (v: SpellResponse) => void; reject: (e: Error) => void; msg: SpellRequest };

class SpellClient {
  private worker: Worker | null = null;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private readyP: Promise<void> | null = null;
  /** Le worker a fini d'analyser le dictionnaire (faux pendant le démarrage). */
  private workerReady = false;
  readonly timings: SpellTimings = { fetchMs: 0, parseMs: 0, readyMs: 0, lastCheckMs: 0, lastCheckSegments: 0, lastSuggestMs: 0, engine: 'wasm' };
  /** Le moteur WebAssembly a échoué pendant cette session (raison) : les démarrages suivants vont à nspell. */
  wasmFailed: string | null = null;
  /** Mots ignorés pour la session (« Ignorer »), toutes fenêtres d'édition confondues. */
  readonly ignored = new Set<string>();
  /** Résultats par texte de paragraphe (vidé quand le dictionnaire personnel change). */
  readonly cache = new Map<string, Miss[]>();
  /** Option courante « Ignorer les noms propres » (envoyée au worker à chaque vérification). */
  ignoreProper = readIgnoreProper();
  /** Version des noms propres appris par le worker ; le cache est vidé quand elle change. */
  private epoch = 0;

  setIgnoreProper(on: boolean): void {
    if (this.ignoreProper === on) return;
    this.ignoreProper = on;
    this.cache.clear();
  }

  ready(): Promise<void> {
    if (this.readyP) return this.readyP;
    const t0 = performance.now();
    const engine: SpellEngine = readSpellEngine() === 'wasm' && !this.wasmFailed ? 'wasm' : 'nspell';
    const p = this.start(engine, t0, false).catch((e: unknown) => {
      if (engine !== 'wasm') throw e;
      // Démarrage du moteur WebAssembly en échec (fichier absent ou refusé, module invalide, worker
      // illisible, dictionnaire refusé, délai dépassé) : nspell prend le relais, sans rien afficher.
      this.noteWasmFailure(e instanceof Error ? e.message : String(e));
      return this.start('nspell', t0, true);
    });
    this.track(p);
    // Appel tardif sans éditeur ouvert : le worker doit quand même finir par s'arrêter.
    if (this.users === 0) this.armIdleStop(this.idleMs);
    return p;
  }

  private track(p: Promise<void>): void {
    this.readyP = p;
    p.catch(() => {
      if (this.readyP !== p) return;
      // nouvel essai possible plus tard
      this.worker?.terminate();
      this.worker = null;
      this.workerReady = false;
      this.readyP = null;
    });
  }

  /** Un seul diagnostic en console par échec ; rien n'est enregistré (nouvel essai au prochain lancement). */
  private noteWasmFailure(reason: string): void {
    this.wasmFailed = reason;
    console.warn('[correcteur] moteur WebAssembly indisponible, repli sur nspell :', reason);
  }

  /** Délai de démarrage du moteur WebAssembly (modifiable par les tests). */
  initTimeoutMs = WASM_INIT_TIMEOUT_MS;

  /**
   * Lance le worker du moteur `engine`. `carry` : reprise après abandon du moteur WebAssembly, les mots
   * déjà confiés (dont ceux des espaces fermés entre-temps, ajoutés pour la session) suivent.
   */
  private start(engine: SpellEngine, t0: number, carry: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let w: Worker;
      try {
        // deux appels littéraux : Vite ne regroupe un worker que si son URL est écrite telle quelle
        w =
          engine === 'wasm'
            ? new Worker(new URL('./spell-wasm.worker.ts', import.meta.url), { type: 'module', name: 'correcteur' })
            : new Worker(new URL('./spell.worker.ts', import.meta.url), { type: 'module', name: 'correcteur' });
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
        return;
      }
      this.timings.engine = engine;
      this.worker = w;
      this.workerReady = false;
      let settled = false;
      const timer = engine === 'wasm' ? setTimeout(() => fail(new Error(`démarrage au-delà de ${this.initTimeoutMs} ms`)), this.initTimeoutMs) : null;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        w.terminate();
        if (this.worker === w) {
          this.worker = null;
          this.workerReady = false;
        }
        reject(err);
      };
      w.onmessage = (ev: MessageEvent<SpellResponse>) => {
        if (this.worker !== w) return; // worker remplacé : réponses tardives ignorées
        const m = ev.data;
        if (m.type === 'ready') {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          this.workerReady = true;
          Object.assign(this.timings, { fetchMs: m.fetchMs, parseMs: m.parseMs, readyMs: Math.round(performance.now() - t0) });
          resolve();
        } else if (m.type === 'failed') fail(new Error(m.error));
        else if (m.type === 'fallback') this.switchToNspell(m.reason);
        else if (m.type === 'reset') {
          // le worker a recréé son moteur : noms propres appris et cache repartent de zéro
          this.epoch = 0;
          this.cache.clear();
          console.warn('[correcteur]', m.reason);
        } else {
          const p = this.pending.get(m.id);
          if (!p) return;
          this.pending.delete(m.id);
          if (m.type === 'error') p.reject(new Error(m.error));
          else p.resolve(m);
        }
      };
      w.onerror = (e) => {
        e.preventDefault?.();
        const err = new Error(e.message || 'Correcteur indisponible (worker illisible)');
        if (!settled) return fail(err);
        if (this.worker === w && this.workerReady) this.stopWorker(err.message); // plantage après démarrage
      };
      const abs = (u: string) => new URL(u, document.baseURI).href;
      const fresh = [...personalWords(), ...openSpaceWords()];
      const personal = [...new Set(carry ? [...this.sent, ...fresh] : fresh)];
      this.sent = new Set(personal);
      this.post({ type: 'init', affUrl: abs(affAsset), dicUrl: abs(dicAsset), personal, ...(engine === 'wasm' ? { wasmUrl: abs(wasmAsset) } : {}) });
    });
  }

  /**
   * Le moteur WebAssembly est abandonné en cours de session (erreurs fatales répétées) : worker nspell,
   * mots personnels et ajoutés repris, requêtes en attente renvoyées (aucune frappe perdue).
   */
  private switchToNspell(reason: string): void {
    this.noteWasmFailure(reason);
    this.worker?.terminate();
    this.worker = null;
    this.workerReady = false;
    this.epoch = 0;
    this.cache.clear();
    const p = this.start('nspell', performance.now(), true);
    for (const q of this.pending.values()) this.post(q.msg);
    this.track(p);
    p.catch((e: unknown) => this.stopWorker(e instanceof Error ? e.message : String(e)));
  }

  private users = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Un éditeur utilise le correcteur. */
  retain(): void {
    this.users++;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
  /**
   * Plus d'éditeur : le worker (≈ 300 Mo une fois le dictionnaire analysé) est arrêté après 30 s.
   * Un nouvel éditeur le relance à la première vérification (le dictionnaire est ré-analysé, ~5 s,
   * hors du fil de l'interface). Un arrêt n'est jamais fait pendant le démarrage ni avec des
   * requêtes en cours : l'arrêt est alors repoussé, aucune requête n'est perdue.
   */
  release(): void {
    this.users = Math.max(0, this.users - 1);
    if (this.users > 0 || !this.worker) return;
    this.armIdleStop(this.idleMs);
  }

  /** Délais (modifiables par les tests). */
  idleMs = WORKER_IDLE_MS;
  busyRetryMs = WORKER_BUSY_RETRY_MS;
  busyCapMs = WORKER_BUSY_CAP_MS;

  /** Arrête le worker ; les requêtes encore en attente sont rejetées (jamais laissées pendantes). */
  private stopWorker(reason: string): void {
    this.worker?.terminate();
    this.worker = null;
    this.workerReady = false;
    this.readyP = null;
    // le worker suivant repart de zéro (noms propres appris, mots ajoutés) : le cache n'est plus fiable
    this.epoch = 0;
    this.cache.clear();
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
  }

  private armIdleStop(ms: number, waited = 0): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.users > 0 || !this.worker) return;
      if (!this.workerReady || this.pending.size > 0) {
        // report borné : un démarrage ou une requête qui ne répond jamais n'immobilise pas le worker
        if (waited < this.busyCapMs) {
          this.armIdleStop(this.busyRetryMs, waited + ms);
          return;
        }
        this.stopWorker('Correcteur arrêté');
        return;
      }
      this.stopWorker('Correcteur arrêté');
    }, ms);
  }

  private post(m: SpellRequest) {
    this.worker?.postMessage(m);
  }

  private call(m: Call): Promise<SpellResponse> {
    const id = ++this.seq;
    const msg = { ...m, id } as SpellRequest;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, msg });
      this.post(msg);
    });
  }

  /** Mots déjà confiés au worker (dictionnaire commun + dictionnaires des espaces ouverts). */
  private sent = new Set<string>();
  /** Espace ouvert depuis le chargement du dictionnaire : ses mots rejoignent le worker (en mémoire). */
  private syncSpaceWords(): void {
    let added = false;
    for (const w of openSpaceWords()) {
      if (this.sent.has(w)) continue;
      this.sent.add(w);
      this.post({ type: 'add', word: w });
      added = true;
    }
    if (added) this.cache.clear();
  }

  async check(segments: { id: string; text: string }[]) {
    await this.ready();
    this.syncSpaceWords();
    const r = await this.call({ type: 'check', segments, ignoreProper: this.ignoreProper });
    if (r.type !== 'checked') return [];
    this.timings.lastCheckMs = Math.round(r.ms * 10) / 10;
    this.timings.lastCheckSegments = segments.length;
    // de nouveaux noms propres ont été appris : les paragraphes déjà en cache seront revérifiés
    if (r.epoch !== this.epoch) {
      this.epoch = r.epoch;
      this.cache.clear();
    }
    return r.results;
  }

  async suggest(word: string, max = 5): Promise<string[]> {
    await this.ready();
    const r = await this.call({ type: 'suggest', word, max });
    if (r.type !== 'suggested') return [];
    this.timings.lastSuggestMs = Math.round(r.ms);
    return r.suggestions;
  }

  /**
   * Ajoute `word` au dictionnaire personnel (persistant). `spaceId` : l'écrit appartient à cet espace
   * chiffré (ouvert) ; le mot va dans le dictionnaire de l'espace (sa capsule, chiffrée), pas dans le
   * dictionnaire commun (localStorage, en clair).
   */
  addToDictionary(word: string, spaceId?: string | null): void {
    // Espace fermé entre-temps : le mot reste ajouté pour la session seulement (jamais en clair).
    if (spaceId) addSpaceWord(spaceId, word);
    else {
      const list = personalWords();
      if (!list.includes(word)) {
        list.push(word);
        savePersonal(list);
      }
    }
    this.cache.clear();
    this.sent.add(word);
    this.post({ type: 'add', word });
  }
}

let client: SpellClient | null = null;
/** Client unique (le dictionnaire n'est chargé qu'une fois par session). */
export function spellClient(): SpellClient {
  client ??= new SpellClient();
  return client;
}

// ── Fournisseur pour SuperDoc (contrat ProofingProvider de SuperDoc 1.47) ──
interface ProofingSegment {
  id: string;
  text: string;
}
export interface ProofingIssue {
  segmentId: string;
  start: number;
  end: number;
  kind: 'spelling';
  message?: string;
}

export function createSpellProvider() {
  const c = spellClient();
  return {
    id: 'marginalia-nspell-fr',
    getCapabilities: () => ({ issueKinds: ['spelling'], supportsSuggestions: true, supportsMultipleLanguages: false, supportsBatching: true, requiresNetwork: false }),
    async check(req: { segments: ProofingSegment[]; signal?: AbortSignal }): Promise<{ issues: ProofingIssue[] }> {
      // Paragraphes déjà vérifiés (texte identique) : réponse immédiate depuis le cache ;
      // seuls les paragraphes nouveaux ou modifiés partent au worker.
      const issues: ProofingIssue[] = [];
      const push = (id: string, misses: Miss[]) => {
        for (const m of misses) issues.push({ segmentId: id, start: m.start, end: m.end, kind: 'spelling', message: m.word });
      };
      const todo: { id: string; text: string }[] = [];
      for (const s of req.segments) {
        const hit = c.cache.get(s.text);
        if (hit) push(s.id, hit);
        else todo.push({ id: s.id, text: s.text });
      }
      if (todo.length) {
        const results = await c.check(todo);
        if (req.signal?.aborted) return { issues: [] };
        const texts = new Map(todo.map((t) => [t.id, t.text]));
        if (c.cache.size > 20000) c.cache.clear();
        for (const r of results) {
          c.cache.set(texts.get(r.id) ?? '', r.misses);
          push(r.id, r.misses);
        }
      }
      return { issues };
    },
  };
}

/** Configuration `proofing` de SuperDoc. */
export function spellProofingConfig(onStatus?: (s: string) => void) {
  const c = spellClient();
  return {
    enabled: true,
    provider: createSpellProvider(),
    defaultLanguage: 'fr-FR',
    debounceMs: 400,
    maxSuggestions: 5,
    visibleFirst: true,
    allowIgnoreWord: true,
    ignoredWords: [...c.ignored],
    // premier appel : le dictionnaire se charge (≈ 5 s)
    timeoutMs: 60000,
    onStatusChange: onStatus,
    onProofingError: (e: { message?: string }) => console.warn('[correcteur]', e?.message ?? e),
  };
}
