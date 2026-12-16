// Limite de décompression pour toutes les archives lues par JSZip (EPUB, DOCX, ODT, paquets .marginalia).
// JSZip décompresse une entrée entière en mémoire, et la taille qu'une archive annonce pour ses entrées
// peut mentir : une « bombe » de quelques Mo (EPUB reçu du téléphone, brouillon d'un collaborateur)
// se déploie en centaines de Go et fait tomber la fenêtre. Ici, chaque lecture d'entrée compte les
// octets réellement produits et s'arrête net au-delà de MAX_ZIP_ENTRY_BYTES.
// Trois bornes : par entrée (512 Mo) ; une borne bien plus basse pour les parties XML (jamais des médias :
// une image, une police ou un fichier audio peut être gros, pas un fichier XML) ; et un total par archive,
// qui arrête l'accumulation de nombreuses entrées « un peu sous la limite ».
// En plus (avant décompression) : nombre d'entrées plafonné, lu dans le répertoire central avant que JSZip ne
// crée un objet par entrée. Somme de contrôle CRC-32 vérifiée à la lecture, mais seulement pour les archives
// que Marginalia produit elle-même et reçoit d'un pair (paquets de partage, collaboration : loadStrictZip) ;
// un EPUB / DOCX / ODT importé s'ouvre comme avant malgré une somme fausse (beaucoup de fichiers réels en ont).
// Toute erreur de JSZip ou de pako à la lecture devient une erreur en français (ZipDamagedError et ses
// variantes) : aucun message brut de bibliothèque (« Bug : uncompressed data size mismatch »…) n'atteint l'écran.
import JSZip from 'jszip';

export const MAX_ZIP_ENTRY_BYTES = 512 * 1024 ** 2; // 512 Mo décompressés par entrée
/** Parties XML (content.xml, document.xml, .opf, .ncx, .xhtml, .rels…) : un vrai document en fait quelques Mo. */
export const MAX_ZIP_XML_BYTES = 50 * 1024 ** 2;
/**
 * Parties XML d'une archive écrite par l'application elle-même (écrit de la bibliothèque, ouvert ou enregistré
 * par l'éditeur, voir loadOwnZip) : un long écrit peut dépasser MAX_ZIP_XML_BYTES, et l'utilisateur ne doit
 * jamais perdre l’accès à son propre texte. 128 Mo de XML : une dizaine de millions de mots.
 */
export const MAX_ZIP_OWN_XML_BYTES = 128 * 1024 ** 2;
/** Total décompressé lu dans une même archive (chaque entrée comptée une fois, même relue). */
export const MAX_ZIP_TOTAL_BYTES = 2 * 1024 ** 3;

/**
 * Entrée à plafond « XML ». Les entrées `files/…` d'un paquet de partage (livres joints : .html, .xml…) en
 * sont exclues : ce sont des fichiers de l'utilisateur, jamais interprétés ici, bornés par le paquet.
 */
const XML_ENTRY = /\.(?:xml|rels|opf|ncx|xhtml|smil|ncx)$/i;
const isXmlEntry = (name: string) => !name.startsWith('files/') && XML_ENTRY.test(name);

/**
 * Entrées au plus dans une archive. Les plus grosses archives légitimes mesurées : EPUB de 6 000 chapitres
 * (6 006 entrées, toujours ouvert par test-parser-dos), EPUB de 400 chapitres (407), DOCX (une vingtaine à
 * quelques centaines avec images). Le spine d'un EPUB est lui-même plafonné à 10 000 documents. Même borne que
 * les paquets de partage (sharePackage MAX_ENTRIES). Au-delà, JSZip coûtait ~50 µs et ~15 Ko par entrée avant
 * toute lecture (65 540 entrées : 3,4 s et 1 Go).
 */
export const MAX_ZIP_ENTRIES = 20_000;

export class ZipTooBigError extends Error {
  constructor() {
    super('Archive trop volumineuse une fois décompressée (fichier piégé ou endommagé).');
    this.name = 'ZipTooBigError';
  }
}

export class ZipTooManyEntriesError extends Error {
  /** `declared` : seul le nombre annoncé par l'archive dépasse la borne (ses entrées n'ont pas été comptées). */
  constructor(readonly declared = false) {
    super(declared ? 'Archive anormale (elle annonce plus de 20 000 fichiers) : fichier piégé ou endommagé.' : 'Archive anormale (plus de 20 000 fichiers) : fichier piégé ou endommagé.');
    this.name = 'ZipTooManyEntriesError';
  }
}

/** Archive illisible : structure, données compressées ou somme de contrôle fausses. Cause d'origine dans `cause`. */
export class ZipDamagedError extends Error {
  constructor(cause?: unknown, message = 'Archive endommagée (fichier abîmé ou piégé).') {
    super(message);
    this.name = 'ZipDamagedError';
    (this as { cause?: unknown }).cause = cause;
  }
}

/** Somme de contrôle CRC-32 d'une entrée différente de celle du répertoire central. */
export class ZipCrcError extends ZipDamagedError {
  constructor() {
    super(undefined, 'Archive endommagée (somme de contrôle fausse) : fichier abîmé ou modifié.');
    this.name = 'ZipCrcError';
  }
}

/** Archive chiffrée (protégée par un mot de passe) : JSZip ne sait pas la lire. Rien d'anormal ni de piégé. */
export class ZipEncryptedError extends ZipDamagedError {
  constructor(cause?: unknown) {
    super(cause, 'Archive protégée par un mot de passe : Marginalia ne peut pas l’ouvrir.');
    this.name = 'ZipEncryptedError';
  }
}

/** Entrée compressée avec une méthode que JSZip ne connaît pas (ni « stored » ni « deflate »). */
export class ZipUnsupportedError extends ZipDamagedError {
  constructor(cause?: unknown) {
    super(cause, 'Archive compressée avec une méthode que Marginalia ne prend pas en charge.');
    this.name = 'ZipUnsupportedError';
  }
}

/** Erreur de la couche d'archive (taille, nombre d'entrées, archive endommagée), déjà en français. */
export const isZipError = (e: unknown): boolean => e instanceof ZipTooBigError || e instanceof ZipTooManyEntriesError || e instanceof ZipDamagedError;

/** Erreur à laisser telle quelle (taille, nombre d'entrées, déjà convertie) ; tout le reste devient ZipDamagedError. */
const keepAsIs = (e: unknown) => isZipError(e) || isSizeError(e);
function damaged(e: unknown): unknown {
  if (keepAsIs(e)) return e;
  const msg = e instanceof Error ? e.message : String(e);
  // Messages de JSZip (zipEntry.js) : bit « chiffré » posé, méthode de compression inconnue.
  if (/^Encrypted zip are not supported/.test(msg)) return new ZipEncryptedError(e);
  if (/^Corrupted zip : compression .* unknown/.test(msg)) return new ZipUnsupportedError(e);
  return new ZipDamagedError(e);
}

/** Nature d'une erreur d'archive, pour un message précis à l'écran ; null si ce n'en est pas une. */
export function zipErrorKind(e: unknown): 'entries' | 'size' | 'encrypted' | 'unsupported' | 'damaged' | null {
  if (e instanceof ZipTooManyEntriesError) return 'entries';
  if (isSizeError(e)) return 'size';
  if (e instanceof ZipEncryptedError) return 'encrypted';
  if (e instanceof ZipUnsupportedError) return 'unsupported';
  if (e instanceof ZipDamagedError) return 'damaged';
  return null;
}

// ── Nombre d'entrées, lu avant JSZip ──
// Lecture identique à celle de JSZip 3.10 (zipEntries.js), champ par champ : dernière fin de répertoire central
// du fichier, ZIP64 au besoin, données en tête éventuelles, puis entrées du répertoire central tant que leur
// signature est là. JSZip lit chaque entier avec DataReader.readInt : entier SIGNÉ de 32 bits, et un champ de
// 8 octets (ZIP64) réduit à ses 4 octets de poids faible ; on fait de même (sinon un décalage de 2^32 + X
// passait ici pour « hors du fichier » alors que JSZip lit ses entrées en X). Le compte annoncé ET les entrées
// réellement présentes sont bornés : un compte annoncé menteur ne contourne rien.
const SIG_EOCD = 0x06054b50;
const SIG_Z64_LOC = 0x07064b50;
const SIG_Z64_EOCD = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;

function lastSig(d: Uint8Array, sig: number): number {
  const b0 = sig & 0xff, b1 = (sig >>> 8) & 0xff, b2 = (sig >>> 16) & 0xff, b3 = sig >>> 24;
  for (let i = d.length - 4; i >= 0; i--) if (d[i] === b0 && d[i + 1] === b1 && d[i + 2] === b2 && d[i + 3] === b3) return i;
  return -1;
}

/**
 * Refuse (ZipTooManyEntriesError) une archive de plus de MAX_ZIP_ENTRIES entrées, annoncées ou présentes.
 * Refuse aussi (ZipDamagedError) ce que JSZip refuserait de toute façon mais que cette lecture ne pourrait
 * pas compter avec certitude : entrées annoncées sans aucune entrée à l'emplacement calculé, enregistrement
 * ZIP64 à données « extensibles » (JSZip boucle dessus jusqu'à l'erreur, ou indéfiniment). Une structure que
 * JSZip rejette lui-même (fin de données, disques multiples…) lui est laissée : même refus qu'avant.
 */
export function checkZipEntryCount(d: Uint8Array, max = MAX_ZIP_ENTRIES): void {
  const v = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const has = (p: number, n: number) => p >= 0 && p + n <= d.length;
  const u16 = (p: number) => v.getUint16(p, true);
  const sig = (p: number) => (has(p, 4) ? v.getUint32(p, true) : -1);
  /** DataReader.readInt(4) ou readInt(8) de JSZip : 4 octets de poids faible, signés. */
  const int = (p: number) => v.getInt32(p, true);
  const eocd = lastSig(d, SIG_EOCD);
  if (eocd < 0 || !has(eocd, 22) || !has(eocd + 22, u16(eocd + 20))) return; // JSZip : fin de données
  let records = u16(eocd + 10);
  let cdSize = int(eocd + 12);
  let cdOffset = int(eocd + 16);
  let expectedEnd = 0;
  if (u16(eocd + 4) === 0xffff || u16(eocd + 6) === 0xffff || u16(eocd + 8) === 0xffff || records === 0xffff || cdSize === -1 || cdOffset === -1) {
    const loc = lastSig(d, SIG_Z64_LOC);
    if (loc < 0 || !has(loc, 20) || int(loc + 16) > 1) return; // JSZip : localisateur absent, tronqué, ou plusieurs disques
    let z = int(loc + 8);
    if (z < 0 || !has(z, 4)) return; // JSZip : fin de données
    if (sig(z) !== SIG_Z64_EOCD) z = lastSig(d, SIG_Z64_EOCD);
    if (z < 0 || !has(z, 56)) return;
    const z64Size = int(z + 4);
    // JSZip lit les données « extensibles » dans une boucle dont l'indice n'avance jamais : elle ne sort que
    // sur une erreur, ou jamais (longueur négative qui ramène en arrière). Aucune archive n'y survit.
    if (z64Size - 44 > 0) throw new ZipDamagedError();
    records = int(z + 32);
    cdSize = int(z + 40);
    cdOffset = int(z + 48);
    expectedEnd = 20 + 12 + z64Size;
  }
  if (records > max) throw new ZipTooManyEntriesError(true);
  expectedEnd += cdOffset + cdSize;
  const extra = eocd - expectedEnd;
  if (extra < 0) return; // JSZip : « missing bytes »
  // Données en tête : JSZip décale le « zéro » de sa lecture (et le décalage reste signé : négatif = refus).
  const p0 = cdOffset + extra;
  if (cdOffset < 0 || p0 > d.length) return; // JSZip : fin de données
  let p = p0;
  let n = 0;
  while (sig(p) === SIG_CENTRAL) {
    if (++n > max) throw new ZipTooManyEntriesError();
    if (!has(p, 46)) return;
    p += 46 + u16(p + 28) + u16(p + 30) + u16(p + 32);
  }
  // Entrées annoncées, aucune trouvée là où JSZip les cherchera : JSZip le refuse aussi (« expected N records ») ;
  // le refuser ici garantit que ce compte ne voit jamais moins d'entrées que JSZip n'en créera.
  if (n === 0 && records !== 0) throw new ZipDamagedError();
}

// ── CRC-32 (tables « slicing-by-8 » : ~1 Go/s, trois fois la version octet par octet) ──
const CRC_TABLE = (() => {
  const t = new Int32Array(256 * 8);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  for (let n = 0; n < 256; n++) for (let k = 1; k < 8; k++) t[k * 256 + n] = (t[(k - 1) * 256 + n] >>> 8) ^ t[t[(k - 1) * 256 + n] & 0xff];
  return t;
})();
function crc32Update(crc: number, b: Uint8Array): number {
  const t = CRC_TABLE;
  let c = crc;
  let i = 0;
  for (const n = b.length - 8; i <= n; i += 8) {
    const a = c ^ (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24));
    const d = b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | (b[i + 7] << 24);
    c =
      t[1792 + (a & 0xff)] ^ t[1536 + ((a >>> 8) & 0xff)] ^ t[1280 + ((a >>> 16) & 0xff)] ^ t[1024 + (a >>> 24)] ^
      t[768 + (d & 0xff)] ^ t[512 + ((d >>> 8) & 0xff)] ^ t[256 + ((d >>> 16) & 0xff)] ^ t[d >>> 24];
  }
  for (; i < b.length; i++) c = t[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return c;
}

type Worker = { on(evt: string, fn: (arg: { data?: unknown }) => void): Worker };
type CompressedProto = { getContentWorker(this: CompressedProto): Worker; crc32?: number; __mgCrc?: boolean; __mgCrcPatched?: boolean };

/**
 * Vérifie la somme de contrôle de chaque entrée lue d'une archive chargée par loadStrictZip. L'option checkCRC32
 * de JSZip n'est PAS utilisée : elle décompresse toute l'archive au chargement, hors des plafonds ci-dessous
 * (une bombe serait déployée en entier).
 */
function patchCrc(proto: CompressedProto): void {
  if (proto.__mgCrcPatched || typeof proto.getContentWorker !== 'function') return;
  proto.__mgCrcPatched = true;
  const orig = proto.getContentWorker;
  proto.getContentWorker = function crcChecked(this: CompressedProto) {
    const w = orig.call(this);
    if (!this.__mgCrc || typeof this.crc32 !== 'number') return w;
    const expected = this.crc32 >>> 0;
    let crc = -1;
    let checkable = true;
    w.on('data', (chunk) => {
      if (chunk.data instanceof Uint8Array) crc = crc32Update(crc, chunk.data);
      else checkable = false;
    });
    w.on('end', () => {
      if (checkable && (crc ^ -1) >>> 0 !== expected) throw new ZipCrcError();
    });
    return w;
  };
}

type Helper = {
  on(evt: 'data', fn: (chunk: { length?: number; byteLength?: number }) => void): Helper;
  accumulate(cb?: (meta: unknown) => void): Promise<unknown>;
  pause(): Helper;
  _worker?: { error?: (e: Error) => void };
};
type ZipObjectProto = {
  async: (this: ZipObjectProto & { dir?: boolean }, type: string, onUpdate?: (meta: unknown) => void) => Promise<unknown>;
  internalStream: (this: unknown, type: string) => Helper;
  __mgCapped?: boolean;
  __mgBudget?: Budget;
  __mgOwn?: boolean;
};
type Budget = { total: number; per: Map<string, number> };

let installed = false;
let limit = MAX_ZIP_ENTRY_BYTES;
let totalLimit = MAX_ZIP_TOTAL_BYTES;

/**
 * Chaque archive chargée (JSZip.loadAsync, statique ou d'instance) reçoit son compteur : ses entrées le
 * partagent. Les entrées ajoutées ensuite par zip.file() (écriture) n'en ont pas et ne sont pas comptées.
 */
function tagLoadedEntries(): void {
  const jp = JSZip.prototype as unknown as { loadAsync: (this: JSZip, ...a: unknown[]) => Promise<JSZip> };
  const orig = jp.loadAsync;
  jp.loadAsync = function taggedLoad(this: JSZip, ...args: unknown[]) {
    const data = args[0];
    try {
      if (data instanceof ArrayBuffer) checkZipEntryCount(new Uint8Array(data));
      else if (ArrayBuffer.isView(data)) checkZipEntryCount(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    } catch (e) {
      return Promise.reject(e);
    }
    return orig.apply(this, args).then(
      (zip) => {
        const files = Object.values(zip.files);
        // (contenu d'un autre type que des octets : compte vérifié après coup)
        if (files.length > MAX_ZIP_ENTRIES) throw new ZipTooManyEntriesError();
        const budget: Budget = { total: 0, per: new Map() };
        for (const f of files) {
          if (f.dir) continue;
          (f as unknown as ZipObjectProto).__mgBudget = budget;
        }
        return zip;
      },
      (e) => {
        throw damaged(e);
      },
    );
  };
}

/**
 * Charge une archive que Marginalia a produite et reçoit d'un pair (paquet de partage .marginalia, paquet de
 * collaboration) : en plus des plafonds, la somme de contrôle CRC-32 de chaque entrée est vérifiée à sa
 * lecture (ZipCrcError). Pas pour un EPUB / DOCX / ODT importé, ni pour un écrit de la bibliothèque : une somme
 * fausse n'y empêche pas l'ouverture (comme dans JSZip par défaut), seules la décompression et la taille comptent.
 */
export async function loadStrictZip(data: Parameters<typeof JSZip.loadAsync>[0]): Promise<JSZip> {
  const zip = await JSZip.loadAsync(data);
  for (const f of Object.values(zip.files)) {
    if (f.dir) continue;
    const c = (f as unknown as { _data?: CompressedProto })._data;
    if (c && typeof c.getContentWorker === 'function') {
      c.__mgCrc = true;
      patchCrc(Object.getPrototypeOf(c) as CompressedProto);
    }
  }
  return zip;
}

/**
 * Charge une archive écrite par l'application elle-même (écrit de la bibliothèque, à l'ouverture ou à
 * l'enregistrement) : ses parties XML ont le plafond MAX_ZIP_OWN_XML_BYTES au lieu de MAX_ZIP_XML_BYTES ;
 * le plafond par entrée et le total par archive restent. Un fichier importé ou reçu se charge, lui, avec
 * JSZip.loadAsync (plafond XML ordinaire) ; voir aussi checkZipEntries.
 */
export async function loadOwnZip(data: Parameters<typeof JSZip.loadAsync>[0]): Promise<JSZip> {
  const zip = await JSZip.loadAsync(data);
  for (const f of Object.values(zip.files)) {
    if (f.dir) continue;
    (f as unknown as ZipObjectProto).__mgOwn = true;
  }
  return zip;
}

/**
 * Décompresse, sous les plafonds ordinaires, chaque entrée d'une archive reçue de l'extérieur (DOCX importé) :
 * ZipTooBigError si l'une d'elles est piégée, même une partie que l'application ne lit pas elle-même mais
 * qu'un autre composant décompresserait sans plafond (l'éditeur embarque son propre JSZip).
 */
export async function checkZipEntries(data: Parameters<typeof JSZip.loadAsync>[0]): Promise<void> {
  const zip = await JSZip.loadAsync(data);
  for (const f of Object.values(zip.files)) if (!f.dir) await f.async('uint8array');
}

/** Erreur de taille : archive au-delà des plafonds (taille, nombre d'entrées), ou chaîne / tableau trop grand pour le moteur JavaScript. */
export function isSizeError(e: unknown): boolean {
  return e instanceof ZipTooBigError || e instanceof ZipTooManyEntriesError || (e instanceof RangeError && /Invalid (?:string|array|typed array) length|Array buffer allocation failed/i.test(e.message));
}

/** Installe la limite (une fois, au démarrage) sur le prototype des entrées JSZip ; `max` : tests. */
export function installZipLimits(max = MAX_ZIP_ENTRY_BYTES, total = MAX_ZIP_TOTAL_BYTES): void {
  limit = max;
  totalLimit = total;
  if (installed) return;
  installed = true;
  let proto: ZipObjectProto;
  try {
    proto = Object.getPrototypeOf(new JSZip().file('a', '').file('a')) as ZipObjectProto;
  } catch {
    return;
  }
  if (!proto || typeof proto.internalStream !== 'function' || proto.__mgCapped) return;
  proto.__mgCapped = true;
  tagLoadedEntries();
  proto.async = function cappedAsync(type, onUpdate) {
    const entryName = String((this as unknown as { name?: string }).name ?? '');
    const budget = (this as unknown as ZipObjectProto).__mgBudget;
    // Plafond XML pour les entrées lues d'une archive (une entrée ajoutée par zip.file() est déjà en mémoire).
    const xmlCap = (this as unknown as ZipObjectProto).__mgOwn ? MAX_ZIP_OWN_XML_BYTES : MAX_ZIP_XML_BYTES;
    const entryLimit = budget && isXmlEntry(entryName) ? Math.min(limit, xmlCap) : limit;
    let helper: Helper;
    try {
      helper = this.internalStream(type);
    } catch (e) {
      return Promise.reject(damaged(e));
    }
    return new Promise((resolve, reject) => {
      let n = 0;
      let stopped = false;
      helper.on('data', (chunk) => {
        if (stopped) return;
        const len = Number(chunk?.byteLength ?? chunk?.length ?? 0);
        n += len;
        let over = n > entryLimit;
        if (budget && !over) {
          // Total de l'archive : seul le surplus par rapport à ce qui a déjà été lu de cette entrée compte.
          const seen = budget.per.get(entryName) ?? 0;
          if (n > seen) {
            budget.total += n - seen;
            budget.per.set(entryName, n);
          }
          over = budget.total > totalLimit;
        }
        if (over) {
          stopped = true;
          const err = new ZipTooBigError();
          reject(err);
          try {
            helper.pause();
            helper._worker?.error?.(err);
          } catch {
            /* déjà arrêté */
          }
        }
      });
      helper.accumulate(onUpdate).then(resolve, (e) => reject(damaged(e)));
    });
  };
}

installZipLimits();
