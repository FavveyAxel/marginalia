// Moteur du correcteur compilé en WebAssembly (native/spell : spellbook, compatible Hunspell).
// Même contrat `Speller` que nspell : le découpage, les élisions et les noms propres restent
// dans core.ts, seul le moteur change. Le module n'importe rien (aucune fonction de l'hôte) :
// il ne voit que sa propre mémoire.
import type { Speller } from './core';

interface Exports {
  memory: WebAssembly.Memory;
  ms_alloc(len: number): number;
  ms_free(ptr: number, len: number): void;
  ms_init(aff: number, affLen: number, dic: number, dicLen: number): number;
  ms_check(ptr: number, len: number): number;
  ms_suggest(ptr: number, len: number): number;
  ms_out_ptr(): number;
  ms_out_len(): number;
  ms_add(ptr: number, len: number): number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export class WasmSpeller implements Speller {
  private constructor(private x: Exports) {}

  /** `wasm` : octets du module ; `aff`/`dic` : octets UTF-8 des fichiers du dictionnaire. */
  static async create(wasm: BufferSource, aff: Uint8Array, dic: Uint8Array): Promise<WasmSpeller> {
    const { instance } = await WebAssembly.instantiate(wasm, {});
    const s = new WasmSpeller(instance.exports as unknown as Exports);
    const a = s.put(aff);
    const d = s.put(dic);
    let rc: number;
    try {
      rc = s.x.ms_init(a.ptr, a.len, d.ptr, d.len);
    } finally {
      s.x.ms_free(a.ptr, a.len);
      s.x.ms_free(d.ptr, d.len);
    }
    if (rc !== 0) throw new Error(rc === 1 ? 'Dictionnaire illisible (UTF-8)' : 'Dictionnaire refusé');
    return s;
  }

  private put(bytes: Uint8Array): { ptr: number; len: number } {
    const ptr = this.x.ms_alloc(bytes.length);
    new Uint8Array(this.x.memory.buffer, ptr, bytes.length).set(bytes);
    return { ptr, len: bytes.length };
  }

  /** Dernier appel au module : si le module plante, le worker sait quel mot l'a fait planter, et où. */
  last: { op: 'check' | 'suggest' | 'add'; word: string } | null = null;
  /** Mots qui ont fait planter une vérification : signalés comme fautifs, plus jamais confiés au module. */
  private rejected = new Set<string>();
  /** Mots qui ont fait planter une suggestion : aucune suggestion, plus de nouvel essai. */
  private noSuggest = new Set<string>();
  reject(word: string): void {
    this.rejected.add(word);
  }
  skipSuggest(word: string): void {
    this.noSuggest.add(word);
  }

  /** Annonce de chaque appel au module (`op` nul une fois l'appel fini sans panne) : voir spell-wasm.worker.ts. */
  onCall: ((op: 'check' | 'suggest' | 'add' | null, word?: string) => void) | null = null;

  private call(op: 'check' | 'suggest' | 'add', word: string, fn: (ptr: number, len: number) => number): number {
    this.last = { op, word };
    this.onCall?.(op, word);
    const b = this.put(enc.encode(word));
    let r: number;
    try {
      r = fn(b.ptr, b.len);
    } finally {
      this.x.ms_free(b.ptr, b.len);
    }
    this.onCall?.(null);
    return r;
  }

  correct(word: string): boolean {
    if (this.local.has(word)) return true;
    if (this.rejected.has(word)) return false;
    return this.call('check', word, (p, l) => this.x.ms_check(p, l)) === 1;
  }

  suggest(word: string): string[] {
    if (this.noSuggest.has(word) || this.rejected.has(word)) return [];
    const n = this.call('suggest', word, (p, l) => this.x.ms_suggest(p, l));
    if (n <= 0) return [];
    const ptr = this.x.ms_out_ptr();
    const len = this.x.ms_out_len();
    const list = dec.decode(new Uint8Array(this.x.memory.buffer, ptr, len).slice()).split('\n');
    // Coupures en deux mots dont un fragment d'une lettre (« journal s », « quelqu n ») : écartées.
    return list.filter((s) => !s.includes(' ') || s.split(' ').every((p) => p.length > 1 || /^[aàyô]$/i.test(p)));
  }

  /** Ajoute `word` ; refusé par le moteur (espace, « \\ ») : accepté quand même, tel quel, côté JavaScript. */
  add(word: string): boolean {
    const ok = this.call('add', word, (p, l) => this.x.ms_add(p, l)) === 1;
    if (!ok) this.local.add(word);
    return ok;
  }

  /** Mots acceptés côté JavaScript (refusés par le moteur : espace, « \\ », ou mot qui l'a fait planter). */
  private local = new Set<string>();
  addLocal(word: string): void {
    this.local.add(word);
  }
}
