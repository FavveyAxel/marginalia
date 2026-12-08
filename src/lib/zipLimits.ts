// Limite de décompression pour toutes les archives lues par JSZip (EPUB, DOCX, ODT, paquets .marginalia).
// JSZip décompresse une entrée entière en mémoire, et la taille qu'une archive annonce pour ses entrées
// peut mentir : une « bombe » de quelques Mo (EPUB reçu du téléphone, brouillon d'un collaborateur)
// se déploie en centaines de Go et fait tomber la fenêtre. Ici, chaque lecture d'entrée compte les
// octets réellement produits et s'arrête net au-delà de MAX_ZIP_ENTRY_BYTES.
// Trois bornes : par entrée (512 Mo) ; une borne bien plus basse pour les parties XML (jamais des médias :
// une image, une police ou un fichier audio peut être gros, pas un fichier XML) ; et un total par archive,
// qui arrête l'accumulation de nombreuses entrées « un peu sous la limite ».
import JSZip from 'jszip';

export const MAX_ZIP_ENTRY_BYTES = 512 * 1024 ** 2; // 512 Mo décompressés par entrée
/** Parties XML (content.xml, document.xml, .opf, .ncx, .xhtml, .rels…) : un vrai document en fait quelques Mo. */
export const MAX_ZIP_XML_BYTES = 50 * 1024 ** 2;
/** Total décompressé lu dans une même archive (chaque entrée comptée une fois, même relue). */
export const MAX_ZIP_TOTAL_BYTES = 2 * 1024 ** 3;

/**
 * Entrée à plafond « XML ». Les entrées `files/…` d'un paquet de partage (livres joints : .html, .xml…) en
 * sont exclues : ce sont des fichiers de l'utilisateur, jamais interprétés ici, bornés par le paquet.
 */
const XML_ENTRY = /\.(?:xml|rels|opf|ncx|xhtml|smil|ncx)$/i;
const isXmlEntry = (name: string) => !name.startsWith('files/') && XML_ENTRY.test(name);

export class ZipTooBigError extends Error {
  constructor() {
    super('Archive trop volumineuse une fois décompressée (fichier piégé ou endommagé).');
    this.name = 'ZipTooBigError';
  }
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
    return orig.apply(this, args).then((zip) => {
      const budget: Budget = { total: 0, per: new Map() };
      for (const f of Object.values(zip.files)) if (!f.dir) (f as unknown as ZipObjectProto).__mgBudget = budget;
      return zip;
    });
  };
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
    const entryLimit = isXmlEntry(entryName) ? Math.min(limit, MAX_ZIP_XML_BYTES) : limit;
    const budget = (this as unknown as ZipObjectProto).__mgBudget;
    let helper: Helper;
    try {
      helper = this.internalStream(type);
    } catch (e) {
      return Promise.reject(e);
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
      helper.accumulate(onUpdate).then(resolve, reject);
    });
  };
}

installZipLimits();
