// Côté interface du correcteur : Web Worker chargé à la demande, dictionnaire personnel,
// fournisseur de relecture (« proofing provider ») pour SuperDoc.
// Le dictionnaire (.aff/.dic) est une ressource de l'app (copiée dans dist/assets par Vite) :
// aucune requête réseau.
import affAsset from '../../../../node_modules/dictionary-fr/index.aff?url';
import dicAsset from '../../../../node_modules/dictionary-fr/index.dic?url';
import wasmAsset from './wasm/marginalia_spell.wasm?url';
import type { Miss } from './core';
import type { SpellOp, SpellRequest, SpellResponse } from './protocol';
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

// ── Délais (mesures : native/spell, scripts/test-spell-fallback.mjs) ──
// Démarrage du moteur WebAssembly mesuré : 0,14–0,15 s (≈ 0,4 s sur un cœur chargé) ; nspell : 2,4–3,4 s.
/** Démarrage du moteur WebAssembly au-delà duquel il est abandonné pour la session (nspell). */
const WASM_INIT_TIMEOUT_MS = 10_000;
/** Sans « prêt » du moteur WebAssembly après ce délai, nspell démarre en parallèle : le premier prêt gagne. */
const WASM_RACE_AFTER_MS = 3_000;
/** Démarrage de nspell au-delà duquel il est abandonné (nouvel essai à la vérification suivante). */
const NSPELL_INIT_TIMEOUT_MS = 60_000;
/**
 * Chien de garde, une fois le moteur prêt : délai sans aucun message du worker alors que des requêtes
 * attendent, puis délai de confirmation (un ordinateur qui sort de veille répond pendant ce temps).
 * Mesures, Chromium, 4 cœurs (pires cas) : vérification du brouillon de 42 000 mots en un seul lot
 * 96 ms (wasm) / 84 ms (nspell) ; suggestion non mise en cache, 154 mots dont des cas extrêmes de
 * 30 lettres : 734 ms (wasm) / 556 ms (nspell). Machine 6 fois plus lente : ≈ 4,4 s au pire ; on
 * déclare un blocage après 10 + 5 = 15 s, plus de trois fois ce pire cas (vingt fois la mesure).
 */
const REQUEST_TIMEOUT_MS = 10_000;
const HANG_CONFIRM_MS = 5_000;
/** Pannes du moteur WebAssembly une fois prêt (plantage du worker, blocage) avant de passer à nspell. */
const MAX_WASM_DEATHS = 2;
/** Blocages ou plantages de nspell une fois prêt avant d'arrêter le correcteur pour la session. */
const MAX_NSPELL_FAULTS = 3;
/** Délai avant d'arrêter le worker une fois le dernier éditeur fermé. */
const WORKER_IDLE_MS = 30_000;
const WORKER_BUSY_RETRY_MS = 5_000;
/** Report maximal de l'arrêt (démarrage ou requête sans réponse) avant arrêt forcé. */
const WORKER_BUSY_CAP_MS = 60_000;

type Call = { type: 'check'; segments: { id: string; text: string }[]; ignoreProper: boolean; careful?: boolean } | { type: 'suggest'; word: string; max: number };
/** Requête en attente ; `msg` est renvoyé au worker suivant si celui-ci est arrêté entre-temps. */
type Pending = { resolve: (v: SpellResponse) => void; reject: (e: Error) => void; msg: SpellRequest };
/** Requête restée sans réponse (worker bloqué) : jamais renvoyée telle quelle (pas de boucle). */
class SpellHang extends Error {}

/** Un worker du correcteur. Un seul est actif (`SpellClient.inst`) ; d'autres peuvent démarrer (course). */
interface Inst {
  engine: SpellEngine;
  w: Worker;
  dead: boolean;
  /** Mots confiés au démarrage (les ajouts faits pendant le démarrage suivent à l'activation). */
  words: Set<string>;
  kill(): void;
}

class SpellClient {
  /** Worker actif (prêt) : seul à recevoir des requêtes. */
  private inst: Inst | null = null;
  /** Workers en cours de démarrage (deux pendant une course WebAssembly / nspell). */
  private starting = new Set<Inst>();
  private seq = 0;
  private pending = new Map<number, Pending>();
  private readyP: Promise<void> | null = null;
  readonly timings: SpellTimings = { fetchMs: 0, parseMs: 0, readyMs: 0, lastCheckMs: 0, lastCheckSegments: 0, lastSuggestMs: 0, engine: readSpellEngine() };
  /** Le moteur WebAssembly a échoué pendant cette session (raison) : les démarrages suivants vont à nspell. */
  wasmFailed: string | null = null;
  /** Pannes du moteur WebAssembly une fois prêt (plantage, blocage), pour la session. */
  wasmDeaths = 0;
  /** Blocages ou plantages de nspell une fois prêt, pour la session. */
  nspellFaults = 0;
  /** Correcteur arrêté pour la session (nspell bloqué à répétition) : plus aucune requête. */
  disabled: string | null = null;
  /** Mots qui ont fait planter ou bloquer le module WebAssembly : confiés à chaque nouveau worker. */
  private avoid: Record<SpellOp, Set<string>> = { check: new Set(), suggest: new Set(), add: new Set() };
  /** Opération annoncée par le worker WebAssembly et pas encore finie. */
  private lastOp: { op: SpellOp; word: string } | null = null;
  /** Paragraphes et mots restés sans réponse : plus jamais envoyés (aucune boucle). */
  private hungTexts = new Set<string>();
  private hungSuggest = new Set<string>();
  /** Mots ignorés pour la session (« Ignorer »), toutes fenêtres d'édition confondues. */
  readonly ignored = new Set<string>();
  /** Résultats par texte de paragraphe (vidé quand le dictionnaire personnel change). */
  readonly cache = new Map<string, Miss[]>();
  /** Option courante « Ignorer les noms propres » (envoyée au worker à chaque vérification). */
  ignoreProper = readIgnoreProper();
  /** Version des noms propres appris par le worker ; le cache est vidé quand elle change. */
  private epoch = 0;

  /** Délais (modifiables par les tests). */
  initTimeoutMs = WASM_INIT_TIMEOUT_MS;
  raceAfterMs = WASM_RACE_AFTER_MS;
  nspellInitTimeoutMs = NSPELL_INIT_TIMEOUT_MS;
  requestTimeoutMs = REQUEST_TIMEOUT_MS;
  hangConfirmMs = HANG_CONFIRM_MS;

  /** Workers vivants (actif et en démarrage) : jamais plus d'un une fois le démarrage fini. */
  get liveWorkers(): number {
    return this.starting.size + (this.inst ? 1 : 0);
  }

  setIgnoreProper(on: boolean): void {
    if (this.ignoreProper === on) return;
    this.ignoreProper = on;
    this.cache.clear();
  }

  ready(): Promise<void> {
    if (this.disabled) return Promise.reject(new Error(this.disabled));
    if (this.readyP) return this.readyP;
    this.track(this.launch(false));
    // Appel tardif sans éditeur ouvert : le worker doit quand même finir par s'arrêter.
    if (this.users === 0) this.armIdleStop(this.idleMs);
    return this.readyP!;
  }

  /** Démarrage en cours : en cas d'échec, les requêtes en attente sont rejetées (nouvel essai plus tard). */
  private track(p: Promise<void>): void {
    this.readyP = p;
    p.catch((e: unknown) => {
      if (this.readyP !== p) return;
      this.stopWorker(e instanceof Error ? e.message : String(e));
    });
  }

  /** Un seul diagnostic en console par échec ; rien n'est enregistré (nouvel essai au prochain lancement). */
  private noteWasmFailure(reason: string): void {
    if (this.wasmFailed) return;
    this.wasmFailed = reason;
    console.warn('[correcteur] moteur WebAssembly indisponible, repli sur nspell :', reason);
  }

  /**
   * Démarre le correcteur et active le premier worker prêt. Moteur WebAssembly : en échec (fichier absent
   * ou refusé, module invalide, worker illisible, dictionnaire refusé, délai dépassé), nspell prend le
   * relais sans rien afficher ; lent (pas prêt après `raceAfterMs`), nspell démarre en parallèle et le
   * premier prêt gagne, l'autre est arrêté aussitôt. `carry` : reprise en cours de session, les mots déjà
   * confiés (dont ceux des espaces fermés entre-temps, ajoutés pour la session) suivent.
   */
  private launch(carry: boolean): Promise<void> {
    const t0 = performance.now();
    const fresh = [...personalWords(), ...openSpaceWords()];
    this.sent = new Set(carry ? [...this.sent, ...fresh] : fresh);
    const wantWasm = readSpellEngine() === 'wasm' && !this.wasmFailed;
    if (!wantWasm) return this.start('nspell', t0).then((i) => this.activate(i));
    return new Promise<void>((resolve, reject) => {
      let done = false;
      let wasmErr: Error | null = null;
      let nspErr: Error | null = null;
      let nsp: Inst | null = null;
      let nspStarted = false;
      let wasm: Inst | null = null;
      const win = (i: Inst) => {
        if (done) return i.kill();
        done = true;
        clearTimeout(slow);
        for (const o of [wasm, nsp]) if (o && o !== i) o.kill(); // jamais deux moteurs vivants
        if (i.engine === 'nspell') this.noteWasmFailure(wasmErr?.message ?? `démarrage au-delà de ${Math.round(performance.now() - t0)} ms, nspell prêt avant lui`);
        this.activate(i);
        resolve();
      };
      const lose = () => {
        if (done || !wasmErr || !nspErr) return;
        done = true;
        reject(nspErr);
      };
      const startNspell = () => {
        if (nspStarted || done) return;
        nspStarted = true;
        nsp = null;
        this.start('nspell', t0, (i) => (nsp = i)).then(win, (e: Error) => {
          nspErr = e;
          lose();
        });
      };
      const slow = setTimeout(startNspell, this.raceAfterMs);
      this.start('wasm', t0, (i) => (wasm = i)).then(win, (e: Error) => {
        if (done) return; // arrêté : nspell a gagné
        wasmErr = e;
        clearTimeout(slow);
        this.noteWasmFailure(e.message);
        if (!nspStarted) startNspell();
        else lose();
      });
    });
  }

  /**
   * Lance le worker du moteur `engine` ; prêt : promesse résolue (le worker n'est pas encore actif).
   * `onInst` reçoit le worker tout de suite (pour l'arrêter s'il perd une course).
   */
  private start(engine: SpellEngine, t0: number, onInst?: (i: Inst) => void): Promise<Inst> {
    return new Promise<Inst>((resolve, reject) => {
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
      let settled = false;
      const initMs = engine === 'wasm' ? this.initTimeoutMs : this.nspellInitTimeoutMs;
      const timer = setTimeout(() => fail(new Error(`démarrage au-delà de ${initMs} ms`)), initMs);
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        inst.kill();
        reject(err);
      };
      const inst: Inst = {
        engine,
        w,
        dead: false,
        words: new Set(this.sent),
        kill: () => {
          if (!settled) return fail(new Error('Démarrage abandonné'));
          inst.dead = true;
          w.terminate();
          this.starting.delete(inst);
          if (this.inst === inst) this.inst = null;
        },
      };
      this.starting.add(inst);
      onInst?.(inst);
      w.onmessage = (ev: MessageEvent<SpellResponse>) => {
        if (inst.dead) return; // worker arrêté : réponses tardives ignorées
        const m = ev.data;
        if (!settled) {
          if (m.type === 'ready') {
            settled = true;
            clearTimeout(timer);
            this.starting.delete(inst);
            Object.assign(this.timings, { fetchMs: m.fetchMs, parseMs: m.parseMs, readyMs: Math.round(performance.now() - t0) });
            resolve(inst);
          } else if (m.type === 'failed') fail(new Error(m.error));
          return;
        }
        if (this.inst === inst) this.onMessage(m);
      };
      w.onerror = (e) => {
        e.preventDefault?.();
        if (inst.dead) return;
        const msg = e.message || 'Correcteur indisponible (worker illisible)';
        if (!settled) return fail(new Error(msg));
        if (this.inst === inst) this.onFault(inst, `plantage du worker (${msg})`, false);
      };
      const abs = (u: string) => new URL(u, document.baseURI).href;
      const avoid = { check: [...this.avoid.check], suggest: [...this.avoid.suggest], add: [...this.avoid.add] };
      w.postMessage({ type: 'init', affUrl: abs(affAsset), dicUrl: abs(dicAsset), personal: [...inst.words], ...(engine === 'wasm' ? { wasmUrl: abs(wasmAsset), avoid } : {}) } satisfies SpellRequest);
    });
  }

  /** Le worker prêt devient actif : ajouts faits pendant le démarrage, puis requêtes en attente (dans l'ordre). */
  private activate(i: Inst): void {
    this.inst = i;
    this.timings.engine = i.engine;
    this.lastOp = null;
    for (const w of this.sent) if (!i.words.has(w)) i.w.postMessage({ type: 'add', word: w } satisfies SpellRequest);
    for (const q of this.pending.values()) i.w.postMessage(q.msg);
    this.watchStart();
  }

  private onMessage(m: SpellResponse): void {
    this.progress();
    if (m.type === 'op') this.lastOp = m.op ? { op: m.op, word: m.word ?? '' } : null;
    else if (m.type === 'avoid') this.avoid[m.op].add(m.word);
    else if (m.type === 'fallback') this.relaunch(m.reason, true);
    else if (m.type === 'reset') {
      // le worker a recréé son moteur : noms propres appris et cache repartent de zéro
      this.epoch = 0;
      this.cache.clear();
      this.lastOp = null;
      console.warn('[correcteur]', m.reason);
    } else if (m.type === 'error' || m.type === 'checked' || m.type === 'suggested') {
      this.lastOp = null;
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.type === 'error') p.reject(new Error(m.error));
      else p.resolve(m);
      if (!this.pending.size) this.watchStop();
    }
  }

  // ── Chien de garde (moteur prêt) ──
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  /** Délai sans message dépassé une fois : confirmation en cours. */
  private suspect = false;
  /** Arme le chien de garde s'il ne l'est pas (une nouvelle requête ne repousse pas l'échéance). */
  private watchStart(): void {
    if (this.watchTimer || !this.inst || !this.pending.size) return;
    const inst = this.inst;
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      if (this.inst !== inst || !this.pending.size) return;
      if (!this.suspect) {
        this.suspect = true;
        this.watchStart();
        return;
      }
      this.suspect = false;
      this.onFault(inst, `aucune réponse depuis ${this.requestTimeoutMs + this.hangConfirmMs} ms`, true);
    }, this.suspect ? this.hangConfirmMs : this.requestTimeoutMs);
  }
  private watchStop(): void {
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = null;
    this.suspect = false;
  }
  /** Un message du worker actif : il avance, l'échéance repart de zéro. */
  private progress(): void {
    this.watchStop();
    this.watchStart();
  }

  /**
   * Le worker actif a planté ou ne répond plus. Mot en cause connu (annonce du worker WebAssembly) :
   * écarté pour les workers suivants et toutes les requêtes en attente sont renvoyées. Sinon, la plus
   * ancienne requête (`hang` : bloquée ; plantage nspell : sans réponse) est rejetée (SpellHang : un lot
   * est revérifié paragraphe par paragraphe, une suggestion abandonnée) et les autres renvoyées.
   * WebAssembly : après MAX_WASM_DEATHS pannes, nspell ; nspell : après MAX_NSPELL_FAULTS, arrêt.
   */
  private onFault(inst: Inst, reason: string, hang: boolean): void {
    if (this.inst !== inst) return;
    const op = this.lastOp;
    if (op && inst.engine === 'wasm') this.avoid[op.op].add(op.word);
    else if (hang || inst.engine === 'nspell') {
      const first = this.pending.entries().next().value;
      if (first) {
        this.pending.delete(first[0]);
        first[1].reject(new SpellHang(`Correcteur sans réponse (${reason})`));
      }
    }
    if (inst.engine === 'wasm') {
      this.wasmDeaths++;
      this.relaunch(`${reason}${op ? ` ; mot écarté : ${op.word}` : ''}`, this.wasmDeaths >= MAX_WASM_DEATHS);
      return;
    }
    this.nspellFaults++;
    if (this.nspellFaults >= MAX_NSPELL_FAULTS) {
      this.disabled = `Correcteur arrêté pour la session : ${reason}`;
      console.warn('[correcteur]', this.disabled);
      this.stopWorker(this.disabled);
      return;
    }
    this.relaunch(reason, false);
  }

  /**
   * Arrête le worker actif et en relance un (nspell si `toNspell` ou si le moteur WebAssembly a déjà
   * échoué) ; mots personnels et ajoutés repris, requêtes en attente renvoyées (aucune frappe perdue).
   */
  private relaunch(reason: string, toNspell: boolean): void {
    if (toNspell) this.noteWasmFailure(reason);
    else console.warn('[correcteur] worker relancé :', reason);
    this.inst?.kill();
    this.inst = null;
    this.lastOp = null;
    this.watchStop();
    this.epoch = 0;
    this.cache.clear();
    this.track(this.launch(true));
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
   * Plus d'éditeur : le worker est arrêté après 30 s. Un nouvel éditeur le relance à la première
   * vérification. Un arrêt n'est jamais fait pendant le démarrage ni avec des requêtes en cours :
   * l'arrêt est alors repoussé, aucune requête n'est perdue.
   */
  release(): void {
    this.users = Math.max(0, this.users - 1);
    if (this.users > 0 || !this.liveWorkers) return;
    this.armIdleStop(this.idleMs);
  }

  idleMs = WORKER_IDLE_MS;
  busyRetryMs = WORKER_BUSY_RETRY_MS;
  busyCapMs = WORKER_BUSY_CAP_MS;

  /** Arrête tous les workers ; les requêtes encore en attente sont rejetées (jamais laissées pendantes). */
  private stopWorker(reason: string): void {
    this.inst?.kill();
    this.inst = null;
    for (const i of [...this.starting]) i.kill();
    this.readyP = null;
    this.lastOp = null;
    this.watchStop();
    // le worker suivant repart de zéro (noms propres appris, mots ajoutés) : le cache n'est plus fiable
    this.epoch = 0;
    this.cache.clear();
    const err = new Error(reason);
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private armIdleStop(ms: number, waited = 0): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.users > 0 || !this.liveWorkers) return;
      if (!this.inst || this.pending.size > 0) {
        // report borné : un démarrage ou une requête qui ne répond jamais n'immobilise pas le worker
        if (waited < this.busyCapMs) {
          this.armIdleStop(this.busyRetryMs, waited + ms);
          return;
        }
      }
      this.stopWorker('Correcteur arrêté');
    }, ms);
  }

  private call(m: Call): Promise<SpellResponse> {
    const id = ++this.seq;
    const msg = { ...m, id } as SpellRequest;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, msg });
      if (this.inst) {
        this.inst.w.postMessage(msg);
        this.watchStart();
      } else if (!this.readyP) this.ready().catch(() => {}); // envoyée à l'activation du worker suivant
    });
  }

  /** Mots déjà confiés au worker (dictionnaire commun + dictionnaires des espaces ouverts). */
  private sent = new Set<string>();
  /** Envoi d'un mot ajouté au worker actif (en démarrage : envoyé à son activation). */
  private postAdd(word: string): void {
    this.inst?.w.postMessage({ type: 'add', word } satisfies SpellRequest);
  }
  /** Espace ouvert depuis le chargement du dictionnaire : ses mots rejoignent le worker (en mémoire). */
  private syncSpaceWords(): void {
    let added = false;
    for (const w of openSpaceWords()) {
      if (this.sent.has(w)) continue;
      this.sent.add(w);
      this.postAdd(w);
      added = true;
    }
    if (added) this.cache.clear();
  }

  async check(segments: { id: string; text: string }[]): Promise<{ id: string; misses: Miss[] }[]> {
    if (this.disabled) return [];
    // paragraphes restés sans réponse : plus jamais renvoyés (aucune faute signalée)
    const set = segments.filter((s) => this.hungTexts.has(s.text)).map((s) => ({ id: s.id, misses: [] as Miss[] }));
    const todo = segments.filter((s) => !this.hungTexts.has(s.text));
    if (!todo.length) return set;
    await this.ready();
    this.syncSpaceWords();
    let r: SpellResponse;
    try {
      r = await this.call({ type: 'check', segments: todo, ignoreProper: this.ignoreProper });
    } catch (e) {
      if (!(e instanceof SpellHang)) throw e;
      return [...set, ...(await this.checkOneByOne(todo))];
    }
    if (r.type !== 'checked') return set;
    this.timings.lastCheckMs = Math.round(r.ms * 10) / 10;
    this.timings.lastCheckSegments = todo.length;
    // de nouveaux noms propres ont été appris : les paragraphes déjà en cache seront revérifiés
    if (r.epoch !== this.epoch) {
      this.epoch = r.epoch;
      this.cache.clear();
    }
    return [...set, ...r.results];
  }

  /**
   * Lot resté sans réponse : nouvel essai paragraphe par paragraphe, chaque mot annoncé (moteur
   * WebAssembly : le mot en cause est repéré et écarté). Un paragraphe encore sans réponse est mis de côté.
   */
  private async checkOneByOne(segments: { id: string; text: string }[]) {
    const one = async (s: { id: string; text: string }) => {
      try {
        if (this.disabled) return [];
        await this.ready();
        const r = await this.call({ type: 'check', segments: [s], ignoreProper: this.ignoreProper, careful: true });
        return r.type === 'checked' ? r.results : [];
      } catch (e) {
        if (!(e instanceof SpellHang)) throw e;
        this.hungTexts.add(s.text);
        return [{ id: s.id, misses: [] as Miss[] }];
      }
    };
    return (await Promise.all(segments.map(one))).flat();
  }

  async suggest(word: string, max = 5): Promise<string[]> {
    if (this.disabled || this.hungSuggest.has(word)) return [];
    await this.ready();
    let r: SpellResponse;
    try {
      r = await this.call({ type: 'suggest', word, max });
    } catch (e) {
      if (!(e instanceof SpellHang)) throw e;
      this.hungSuggest.add(word);
      return [];
    }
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
    if (this.sent.has(word)) return;
    this.sent.add(word);
    this.postAdd(word);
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
