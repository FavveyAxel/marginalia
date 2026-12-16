// Fichiers reçus piégés (audit des importeurs) : bornes de taille et de champs.
//  - F1  ODT : <text:s text:c="…"/> en masse → refus clair (et plus de document vide en silence) ; content.xml plafonné ;
//  - F6  bombes de décompression : parties XML plafonnées (50 Mo), total par archive, normalizeDocx sans RangeError brute ;
//        plafond XML pour les fichiers importés ou reçus seulement (un long écrit de l'utilisateur s'ouvre et s'enregistre) ;
//        les médias (image, police, audio) et les livres joints d'un paquet ne sont PAS soumis au plafond XML ;
//  - F7  paquet de partage : bombe refusée avant décompression, aperçu sans garder les fichiers en mémoire,
//        gros paquet légitime encore reçu ;
//  - F10 import d'un partage : champs connus seulement (champs inconnus écartés sans refuser le paquet, noms réservés
//        jamais copiés), carte (doc, kind), livre (isbn, readingSync) validés ; un paquet normal s'importe à l'identique ;
//  - F11 marques de l'éditeur : un nom de police ne sort plus de son attribut style.
// Les entrées piégées sont fabriquées ici, dans la page (aucun binaire versionné).
// Lancer : timeout 900 node scripts/test-import-limits.mjs   (ports 5940-5944)
// Facultatif : OUT=/chemin node scripts/test-import-limits.mjs → écrit les empreintes de résultats (comparaison avant/après).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import JSZip from 'jszip';
import { withApp } from './harness.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = process.env.OUT;
if (OUT) fs.mkdirSync(OUT, { recursive: true });
let passed = 0;
const SOFT = !!process.env.SOFT; // SOFT=1 : continue après un échec (pour voir le comportement d'une version sans les correctifs)
const ok = (name, cond, extra = '') => {
  if (SOFT && !cond) return console.log('  ÉCHEC', name, typeof extra === 'string' ? extra : JSON.stringify(extra));
  assert.ok(cond, `ÉCHEC : ${name} ${typeof extra === 'string' ? extra : JSON.stringify(extra)}`);
  passed++;
  console.log('  ok', name, typeof extra === 'string' || extra === '' ? (extra ? '— ' + extra : '') : '— ' + JSON.stringify(extra));
};
const b64 = (f) => fs.readFileSync(path.join(ROOT, f)).toString('base64');
const fixDocxLen = fs.statSync(path.join(ROOT, 'fixtures/discours.docx')).size;
const dump = (name, text) => OUT && fs.writeFileSync(path.join(OUT, name), text);

// ── Archives anormales (fabriquées ici, sans binaire versionné) ──
const CONTAINER = '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';
const EOCD = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
/** EPUB de `n` petites entrées stockées (JSZip écrit le compte modulo 65 536 : au-delà, compte annoncé faux). */
async function epubOfEntries(n) {
  const z = new JSZip();
  z.file('mimetype', 'application/epub+zip');
  z.file('META-INF/container.xml', CONTAINER);
  for (let i = 0; i < n; i++) z.file(`OEBPS/f${i}.txt`, 'x');
  return z.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
}
/** Compte d'entrées annoncé par la fin du répertoire central, remplacé (archive inchangée par ailleurs). */
const withDeclaredCount = (buf, n) => {
  const b = Buffer.from(buf);
  const i = b.lastIndexOf(EOCD);
  b.writeUInt16LE(n, i + 8);
  b.writeUInt16LE(n, i + 10);
  return b;
};
/** Fixture réécrite sans compression (les données des entrées apparaissent telles quelles dans le fichier). */
const stored = async (fixture) => (await JSZip.loadAsync(fs.readFileSync(path.join(ROOT, 'fixtures', fixture)))).generateAsync({ type: 'nodebuffer', compression: 'STORE' });
/** Un octet de texte modifié après `marker` (même longueur) : seule la somme de contrôle le révèle. */
const flipAfter = (buf, marker, skip) => {
  const b = Buffer.from(buf);
  const at = b.indexOf(marker);
  if (at < 0) throw new Error('repère introuvable : ' + marker);
  const i = at + Buffer.byteLength(marker) + skip;
  b[i] ^= 0x20;
  return b;
};
/** Taille décompressée annoncée (répertoire central) de l'entrée `name` augmentée d'un octet. */
const lyingSize = (buf, name) => {
  const b = Buffer.from(buf);
  for (let p = b.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); p >= 0; p = b.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), p + 4)) {
    const n = b.readUInt16LE(p + 28);
    if (b.toString('utf8', p + 46, p + 46 + n) === name) {
      b.writeUInt32LE(b.readUInt32LE(p + 24) + 1, p + 24);
      return b;
    }
  }
  throw new Error('entrée introuvable : ' + name);
};

// Zips écrits à la main (variantes que JSZip n'écrit pas : sommes fausses, descripteurs de données, ZIP64…).
const CRC_T = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = (b) => {
  let c = -1;
  for (const x of b) c = CRC_T[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
/** Entrées d'une fixture (mimetype en tête). */
async function entriesOf(fixture) {
  const z = await JSZip.loadAsync(fs.readFileSync(path.join(ROOT, 'fixtures', fixture)));
  const out = [];
  for (const [name, f] of Object.entries(z.files)) if (!f.dir) out.push({ name, data: Buffer.from(await f.async('uint8array')) });
  return out.sort((a, b) => (a.name === 'mimetype' ? -1 : b.name === 'mimetype' ? 1 : 0));
}
/**
 * Zip écrit octet par octet. Par entrée : method, crcCentral, crcLocal, dd (descripteur de données), flags,
 * nameBytes. Options : prepend, relOffsets, append, comment, zip64, declared, declaredThisDisk, disk, diskCd, madeBy.
 */
function writeZip(entries, o = {}) {
  const parts = [];
  const cds = [];
  let off = 0;
  const push = (b) => {
    parts.push(b);
    off += b.length;
  };
  if (o.prepend) push(o.prepend);
  const base = o.relOffsets && o.prepend ? o.prepend.length : 0;
  for (const e of entries) {
    const method = e.method ?? (e.name === 'mimetype' ? 0 : 8);
    const comp = method === 8 ? zlib.deflateRawSync(e.data) : e.data;
    const crc = crc32(e.data);
    const flags = (e.flags ?? 0) | (e.dd ? 8 : 0) | (e.utf8 ? 0x800 : 0);
    const name = e.nameBytes ?? Buffer.from(e.name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(e.dd ? 0 : (e.crcLocal ?? e.crcCentral ?? crc) >>> 0, 14);
    lh.writeUInt32LE(e.dd ? 0 : comp.length, 18);
    lh.writeUInt32LE(e.dd ? 0 : e.data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    const lhOff = off - base;
    push(lh);
    push(name);
    push(comp);
    if (e.dd) {
      const d = Buffer.alloc(16);
      d.writeUInt32LE(0x08074b50, 0);
      d.writeUInt32LE((e.crcLocal ?? crc) >>> 0, 4);
      d.writeUInt32LE(comp.length, 8);
      d.writeUInt32LE(e.data.length, 12);
      push(d);
    }
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(o.madeBy ?? 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE((e.crcCentral ?? crc) >>> 0, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(lhOff, 42);
    cds.push(cd, name);
  }
  const cdOff = off - base;
  const cdBuf = Buffer.concat(cds);
  push(cdBuf);
  const n = o.declared ?? entries.length;
  if (o.zip64) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0);
    z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12);
    z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(n), 24);
    z.writeBigUInt64LE(BigInt(n), 32);
    z.writeBigUInt64LE(BigInt(cdBuf.length) + (o.z64SizeHigh ? 1n << 32n : 0n), 40);
    z.writeBigUInt64LE(BigInt(cdOff) + (o.z64OffsetHigh ? 1n << 32n : 0n), 48);
    const zOff = off - base;
    push(z);
    const l = Buffer.alloc(20);
    l.writeUInt32LE(0x07064b50, 0);
    l.writeBigUInt64LE(BigInt(zOff), 8);
    l.writeUInt32LE(1, 16);
    push(l);
  }
  const comment = o.comment ?? Buffer.alloc(0);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(o.disk ?? 0, 4);
  e.writeUInt16LE(o.diskCd ?? 0, 6);
  const rec = o.zip64 ? 0xffff : n & 0xffff;
  e.writeUInt16LE(o.declaredThisDisk ?? rec, 8);
  e.writeUInt16LE(rec, 10);
  e.writeUInt32LE(o.zip64 ? 0xffffffff : cdBuf.length, 12);
  e.writeUInt32LE(o.zip64 ? 0xffffffff : (o.cdOffset ?? cdOff), 16);
  e.writeUInt16LE(comment.length, 20);
  push(e);
  push(comment);
  if (o.append) push(o.append);
  return Buffer.concat(parts);
}
/** `n` entrées stockées d'un octet (mimetype en tête), pour les formes ZIP64 du contournement. */
const tinyEntries = (n) => [{ name: 'mimetype', data: Buffer.from('application/epub+zip') }, ...Array.from({ length: n - 1 }, (_, i) => ({ name: `f${i}`, data: Buffer.from('x'), method: 0 }))];

// Aides communes injectées dans la page : JSZip (la même instance que l'application, lue dans le code servi
// par Vite), construction de zips, mesure.
const PAGE = `
window.__jszip = async () => {
  if (window.__JSZip) return window.__JSZip;
  const src = await (await fetch('/src/lib/zipLimits.ts')).text();
  const url = src.match(/from\\s+["']([^"']*jszip[^"']*)["']/)[1];
  window.__JSZip = (await import(url)).default;
  return window.__JSZip;
};
window.__b64tou8 = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
window.__zip = async (entries, level = 1) => {
  const JSZip = await window.__jszip();
  const z = new JSZip();
  for (const [n, d] of Object.entries(entries)) z.file(n, d);
  return z.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE', compressionOptions: { level } });
};
window.__sha = async (u8) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)), (b) => b.toString(16).padStart(2, '0')).join('');
window.__time = async (fn) => {
  const t = performance.now();
  try {
    return { ok: true, value: await fn(), ms: Math.round(performance.now() - t) };
  } catch (e) {
    return { ok: false, name: e && e.name, msg: String((e && e.message) || e), ms: Math.round(performance.now() - t) };
  }
};
window.__ODT_NS = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"';
window.__odt = (body) => window.__zip({ mimetype: 'application/vnd.oasis.opendocument.text', 'content.xml': '<?xml version="1.0" encoding="UTF-8"?><office:document-content ' + window.__ODT_NS + '><office:body><office:text>' + body + '</office:text></office:body></office:document-content>' });
`;

await withApp(5940, async (page, errors) => {
  await page.evaluate(PAGE);

  // ── F1 : ODT ───────────────────────────────────────────────
  console.log('F1 — ODT');
  // Reproducteur de l'audit : 200 000 éléments <text:s text:c="1000"/> (≈ 5 Mo de XML qui deviendraient 200 Mo de texte).
  const bomb = await page.evaluate(async () => {
    const { odtToHtml } = await import('/src/lib/odtImport.ts');
    const buf = await window.__odt('<text:p>' + '<text:s text:c="1000"/>'.repeat(200000) + '</text:p>');
    const r = await window.__time(async () => (await odtToHtml(buf)).html.length);
    return { ...r, zip: buf.byteLength };
  });
  ok('ODT à 200 000 <text:s c=1000> : refusé (pas de document vide)', !bomb.ok && /trop volumineux/.test(bomb.msg), bomb);
  ok('… en moins de 2 s', bomb.ms < 2000, `${bomb.ms} ms`);
  // Même fichier par l'import de l'application : aucun écrit créé, rien de vide non plus.
  const viaStore = await page.evaluate(async () => {
    const buf = await window.__odt('<text:p>' + '<text:s text:c="1000"/>'.repeat(100000) + '</text:p>');
    const before = window.__store.getState().drafts.length;
    const t = performance.now();
    await window.__store.getState().importFiles([{ name: 'piege.odt', data: buf }]);
    return { drafts: window.__store.getState().drafts.length - before, ms: Math.round(performance.now() - t) };
  });
  ok('importFiles : aucun écrit créé pour l’ODT piégé', viaStore.drafts === 0 && viaStore.ms < 2000, viaStore);
  // Texte démesuré sans <text:s> : même budget.
  const huge = await page.evaluate(async () => {
    const { odtToHtml } = await import('/src/lib/odtImport.ts');
    const buf = await window.__odt('<text:p>' + 'x'.repeat(20_000_000) + '</text:p>');
    return window.__time(async () => (await odtToHtml(buf)).html.length);
  });
  ok('texte brut de 20 M de caractères : refusé', !huge.ok && /trop volumineux/.test(huge.msg), huge);
  // content.xml au-delà du plafond de 50 Mo : refusé (par le plafond XML de l'archive).
  const bigXml = await page.evaluate(async () => {
    const { odtToHtml } = await import('/src/lib/odtImport.ts');
    const buf = await window.__odt('<text:p>' + 'a'.repeat(120 * 1024 * 1024) + '</text:p>');
    return { ...(await window.__time(async () => (await odtToHtml(buf)).html.length)), zip: buf.byteLength };
  });
  ok('content.xml de 120 Mo (archive de quelques centaines de Ko) : refusé en < 2 s', !bigXml.ok && bigXml.ms < 2000 && /volumineuse|volumineux/.test(bigXml.msg), bigXml);

  // Légitimes : la fixture, un grand roman, de vraies indentations.
  const legit = await page.evaluate(async (fix) => {
    const { odtToHtml } = await import('/src/lib/odtImport.ts');
    const out = {};
    const r = await odtToHtml(window.__b64tou8(fix).buffer);
    out.fixture = { len: r.html.length, title: r.title, sha: await window.__sha(new TextEncoder().encode(r.html)) };
    const para = (i) => '<text:p>Phrase numéro ' + i + ' du chapitre, assez longue pour ressembler à un vrai paragraphe de roman, avec <text:s text:c="4"/>des espaces alignés.</text:p>';
    let body = '';
    for (let i = 0; i < 40000; i++) body += para(i);
    const big = await window.__odt(body);
    const t = await window.__time(async () => (await odtToHtml(big)).html.length);
    out.novel = { ok: t.ok, len: t.value, ms: t.ms, msg: t.msg };
    const sp = await window.__odt('<text:p>a<text:s/>b<text:s text:c="3"/>c<text:s text:c="1000"/>d</text:p>');
    const sh = (await odtToHtml(sp)).html;
    out.spaces = { text: new DOMParser().parseFromString(sh, 'text/html').body.textContent.length, sha: await window.__sha(new TextEncoder().encode(sh)) };
    return out;
  }, b64('fixtures/temps-libre.odt'));
  ok('fixtures/temps-libre.odt : même titre, contenu non vide', legit.fixture.title === 'Le temps libre est-il une liberté ?' && legit.fixture.len > 1000, legit.fixture);
  ok('roman de 40 000 paragraphes (≈ 5 M de caractères) : importé', legit.novel.ok && legit.novel.len > 5_000_000, legit.novel);
  ok('<text:s> : 1 espace par défaut, c exact, plafond par élément à 1000 (comportement inchangé)', legit.spaces.text === 1008, JSON.stringify(legit.spaces));
  dump('odt-fixture.txt', legit.fixture.sha + ' ' + legit.fixture.len + '\n' + legit.spaces.sha + '\n');

  // ── F6 : bombes sous le plafond par entrée ─────────────────
  console.log('F6 — bombes de décompression');
  const lim = await page.evaluate(async () => {
    const m = await import('/src/lib/zipLimits.ts');
    return { entry: m.MAX_ZIP_ENTRY_BYTES, xml: m.MAX_ZIP_XML_BYTES ?? null, total: m.MAX_ZIP_TOTAL_BYTES ?? null };
  });
  ok('plafonds : entrée 512 Mo, partie XML 50 Mo, total 2 Go', lim.entry === 512 * 1024 ** 2 && lim.xml === 50 * 1024 ** 2 && lim.total === 2 * 1024 ** 3, lim);

  // DOCX dont document.xml fait 300 Mo : normalizeDocx échoue proprement (plus de RangeError « Invalid array length »).
  // (normalizeDocx enregistre les écrits de l'utilisateur : plafond XML des écrits, 128 Mo, au lieu de 50 Mo.)
  const docxBomb = await page.evaluate(async () => {
    const { normalizeDocx } = await import('/src/features/editor/ooxml.ts');
    const buf = await window.__zip({
      '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' + 'a'.repeat(300 * 1024 * 1024) + '</w:t></w:r></w:p></w:body></w:document>',
    });
    return { ...(await window.__time(() => normalizeDocx(buf))), zip: buf.byteLength };
  });
  ok('normalizeDocx, document.xml de 300 Mo : erreur lisible, pas de RangeError brute', !docxBomb.ok && docxBomb.name !== 'RangeError' && /trop volumineux/.test(docxBomb.msg), docxBomb);
  ok('… en moins de 2 s', docxBomb.ms < 2000, `${docxBomb.ms} ms`);
  // Un XML de 40 Mo (sous le plafond) ne plante pas en RangeError : soit traité, soit message lisible.
  const docx40 = await page.evaluate(async () => {
    const { normalizeDocx } = await import('/src/features/editor/ooxml.ts');
    const buf = await window.__zip({
      '[Content_Types].xml': '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' + 'a'.repeat(40 * 1024 * 1024) + '</w:t></w:r></w:p></w:body></w:document>',
    });
    return window.__time(async () => (await normalizeDocx(buf)).byteLength);
  });
  ok('document.xml de 40 Mo (sous le plafond) : pas de RangeError brute', docx40.ok || (docx40.name !== 'RangeError' && !/Invalid array length/.test(docx40.msg)), docx40);
  // Plafond XML (50 Mo) : fichiers importés ou reçus seulement. Les écrits de l'utilisateur s'ouvrent et
  // s'enregistrent au-delà ; le lecteur refuse proprement ; une bombe dans styles.xml est refusée à l'import.
  const own = await page.evaluate(async () => {
    const ox = await import('/src/features/editor/ooxml.ts');
    const dx = await import('/src/features/editor/docx.ts');
    const zl = await import('/src/lib/zipLimits.ts');
    const { draftOptionsFromFile } = await import('/src/lib/draftImport.ts');
    const { parseBook, ReaderError } = await import('/src/features/reader/html/parse.ts');
    const fix = (await (await fetch('/fixtures/discours.docx')).arrayBuffer());
    const JSZip = await window.__jszip();
    const withPart = async (name, xml) => {
      const z = await JSZip.loadAsync(fix);
      z.file(name, xml);
      return z.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE', compressionOptions: { level: 1 } });
    };
    const out = {};
    // Long écrit : document.xml de 60 Mo de vrais paragraphes.
    const z0 = await JSZip.loadAsync(fix);
    const docXml = await z0.file('word/document.xml').async('string');
    const para = (i) => `<w:p><w:r><w:t xml:space="preserve">Paragraphe ${i} : la raison et le jugement conduisent l’esprit vers la vérité, une idée claire et distincte après l’autre. </w:t></w:r></w:p>`;
    const parts = [];
    let len = 0;
    for (let i = 0; len < 60 * 1024 * 1024; i++) { const p = para(i); parts.push(p); len += p.length; }
    const at = docXml.indexOf('<w:body>') + '<w:body>'.length;
    const big = await withPart('word/document.xml', docXml.slice(0, at) + parts.join('') + docXml.slice(at));
    out.bigZip = big.byteLength;
    const step = async (name, fn) => { const r = await window.__time(fn); out[name] = r.ok ? { ok: true, ms: r.ms } : r; };
    await step('ouverture : ensureA4SectPr', async () => (await dx.ensureA4SectPr(big)).data.byteLength);
    await step('ouverture : parseDocx', async () => (await dx.parseDocx(big)).bodyWords);
    await step('ouverture : prepareDocxForEditor', async () => (await ox.prepareDocxForEditor(big)).byteLength);
    await step('enregistrement : normalizeDocx', async () => (await ox.normalizeDocx(big)).byteLength);
    await step('enregistrement : checkDocxXml', async () => (await ox.checkDocxXml(big)).length);
    // Le même fichier venu de l'extérieur : plafond XML ordinaire (import refusé, lecteur refusé proprement).
    out.import60 = await window.__time(() => draftOptionsFromFile('long.docx', big));
    const rb = await window.__time(() => parseBook({ id: 'x', title: 't', author: '', format: 'docx', fileName: 'source.docx', originalName: 'x.docx', size: big.byteLength }, big));
    let isReader = false;
    try { await parseBook({ id: 'x', title: 't', author: '', format: 'docx', fileName: 'source.docx', originalName: 'x.docx', size: big.byteLength }, big); } catch (e) { isReader = e instanceof ReaderError; }
    out.reader60 = { ...rb, isReader };
    // Bombe dans word/styles.xml (partie que Marginalia ne lit pas, mais que l'éditeur décompresserait).
    const bomb = await withPart('word/styles.xml', '<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><!--' + 'z'.repeat(120 * 1024 * 1024) + '--></w:styles>');
    out.stylesBomb = await window.__time(() => draftOptionsFromFile('piege.docx', bomb));
    const before = window.__store.getState().drafts.length;
    await window.__store.getState().importFiles([{ name: 'piege.docx', data: bomb }]);
    out.stylesBombDrafts = window.__store.getState().drafts.length - before;
    // L'import d'un DOCX ordinaire n'est pas changé.
    out.importLegit = await window.__time(async () => (await draftOptionsFromFile('discours.docx', fix)).docx.byteLength);
    // prepareDocxForEditor : une partie au-delà des plafonds n'est plus passée telle quelle à l'éditeur.
    zl.installZipLimits(4 * 1024 * 1024);
    try {
      out.prepareOver = await window.__time(() => ox.prepareDocxForEditor(big));
    } finally {
      zl.installZipLimits();
    }
    // Seules les erreurs de taille deviennent « trop volumineux ».
    out.sizeErr = { stack: zl.isSizeError(new RangeError('Maximum call stack size exceeded')), str: zl.isSizeError(new RangeError('Invalid string length')), arr: zl.isSizeError(new RangeError('Invalid array length')), zip: zl.isSizeError(new zl.ZipTooBigError()) };
    return out;
  });
  for (const k of ['ouverture : ensureA4SectPr', 'ouverture : parseDocx', 'ouverture : prepareDocxForEditor', 'enregistrement : normalizeDocx', 'enregistrement : checkDocxXml']) ok(`écrit de 60 Mo de document.xml (${(own.bigZip / 1024 / 1024).toFixed(1)} Mo compressé) — ${k}`, own[k].ok === true, own[k]);
  ok('… le même fichier importé : refusé (plafond XML des fichiers reçus), message lisible', !own.import60.ok && /trop volumineux/.test(own.import60.msg), own.import60);
  ok('lecteur : DOCX à document.xml de 60 Mo → ReaderError en français, pas ZipTooBigError', !own.reader60.ok && own.reader60.isReader && own.reader60.name !== 'ZipTooBigError' && /trop volumineux/.test(own.reader60.msg), own.reader60);
  ok('bombe de 120 Mo dans word/styles.xml : import refusé en < 2 s', !own.stylesBomb.ok && /trop volumineux/.test(own.stylesBomb.msg) && own.stylesBomb.ms < 2000, own.stylesBomb);
  ok('… importFiles : aucun écrit créé', own.stylesBombDrafts === 0, String(own.stylesBombDrafts));
  ok('import d’un DOCX ordinaire : inchangé', own.importLegit.ok && own.importLegit.value === fixDocxLen, own.importLegit);
  ok('prepareDocxForEditor au-delà des plafonds : refus lisible, pas les octets d’origine', !own.prepareOver.ok && /trop volumineux/.test(own.prepareOver.msg), own.prepareOver);
  ok('erreurs de taille seulement (pas une pile dépassée)', own.sizeErr.stack === false && own.sizeErr.str && own.sizeErr.arr && own.sizeErr.zip, own.sizeErr);

  // DOCX légitime : normalizeDocx rend la même chose.
  const docxLegit = await page.evaluate(async (fix) => {
    const { normalizeDocx } = await import('/src/features/editor/ooxml.ts');
    const data = window.__b64tou8(fix).buffer;
    const out = await normalizeDocx(data);
    return { same: out === data, len: out.byteLength };
  }, b64('fixtures/discours.docx'));
  ok('fixtures/discours.docx : normalizeDocx fonctionne', docxLegit.len > 1000, docxLegit);
  dump('docx-normalize.txt', JSON.stringify(docxLegit));

  // EPUB dont l'OPF fait 120 Mo : parseBook refuse vite.
  const epubBomb = await page.evaluate(async () => {
    const { parseBook } = await import('/src/features/reader/html/parse.ts');
    const buf = await window.__zip({
      mimetype: 'application/epub+zip',
      'META-INF/container.xml': '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      'OEBPS/content.opf': '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata/><manifest/><spine/></package><!--' + 'z'.repeat(120 * 1024 * 1024) + '-->',
    });
    const book = { id: 'x', title: 't', author: '', format: 'epub', fileName: 'source.epub', originalName: 'x.epub', size: buf.byteLength };
    return { ...(await window.__time(() => parseBook(book, buf))), zip: buf.byteLength };
  });
  ok('EPUB à OPF de 120 Mo : refusé en < 2 s', !epubBomb.ok && epubBomb.ms < 2000, epubBomb);

  // ── Nombre d'entrées, somme de contrôle, erreurs de bibliothèque ─────────
  console.log('Archives : nombre d’entrées, CRC-32, messages');
  const opfName = Object.keys((await JSZip.loadAsync(fs.readFileSync(path.join(ROOT, 'fixtures/discours.epub')))).files).find((n) => n.endsWith('.opf'));
  const arch = {
    many: await epubOfEntries(65540), // compte annoncé : 65 540 mod 65 536 = 4
    liar: withDeclaredCount(await epubOfEntries(20001), 3),
    declared: withDeclaredCount(await epubOfEntries(3), 30000),
    under: await epubOfEntries(19990),
    crcEpub: flipAfter(await stored('discours.epub'), '<dc:title id="epub-title-1">', 0),
    cleanDocx: await stored('discours.docx'),
    crcStored: (() => {
      const b = Buffer.from('x');
      return writeZip([{ name: 'a.txt', data: Buffer.from('bonjour'), method: 0, crcCentral: crc32(b) }]);
    })(),
    crcDocx: flipAfter(await stored('discours.docx'), '<w:t xml:space="preserve">', 0),
    sizeEpub: lyingSize(await stored('discours.epub'), opfName),
  };
  const zipRes = await page.evaluate(async (a) => {
    const { parseBook, ReaderError } = await import('/src/features/reader/html/parse.ts');
    const { extractMetadata } = await import('/src/features/library/metadata.ts');
    const { odtToHtml } = await import('/src/lib/odtImport.ts');
    const { checkImportedDocx } = await import('/src/features/editor/ooxml.ts');
    const zl = await import('/src/lib/zipLimits.ts');
    const book = (format) => ({ id: 'x', title: 't', author: '', format, fileName: 'source.' + format, originalName: 'x.' + format, size: 0 });
    const run = async (fn) => {
      const heap0 = performance.memory.usedJSHeapSize;
      const r = await window.__time(fn);
      return { ...r, heapMB: Math.round((performance.memory.usedJSHeapSize - heap0) / 1048576) };
    };
    const reader = async (b64, format) => {
      const buf = window.__b64tou8(b64).buffer; // décodé hors mesure
      const r = await run(() => parseBook(book(format), buf));
      // (la ReaderError est-elle bien celle du lecteur ? sinon le lecteur affiche le message brut)
      try { await parseBook(book(format), buf); } catch (e) { r.isReader = e instanceof ReaderError; }
      return r;
    };
    // octets décodés avant toute mesure (atob de plusieurs Mo : des centaines de ms)
    const B = Object.fromEntries(['many', 'under', 'crcDocx'].map((k) => [k, () => window.__b64tou8(a[k]).buffer]));
    const out = {};
    // Mémoire : chaque entrée chargée par JSZip est un objet (ZipObject + données) créé par zip.file(nom, données) ;
    // une archive refusée avant JSZip n'en crée aucun.
    const JSZip = await window.__jszip();
    const fileAdd = JSZip.prototype.file;
    let created = 0;
    JSZip.prototype.file = function (...args) {
      if (args.length > 1) created++;
      return fileAdd.apply(this, args);
    };
    try {
      out.many = await reader(a.many, 'epub');
    } finally {
      JSZip.prototype.file = fileAdd;
    }
    out.many.created = created;
    let buf = B.many();
    out.manyMeta = await run(() => extractMetadata({ name: 'many.epub', data: buf }));
    out.manyDocx = await reader(a.many, 'docx');
    buf = B.many();
    out.manyOdt = await run(() => odtToHtml(buf));
    buf = B.many();
    out.manyDraft = await run(() => checkImportedDocx(buf));
    buf = B.many();
    out.manyOwn = await run(() => zl.loadOwnZip(buf));
    out.liar = await reader(a.liar, 'epub');
    out.declared = await reader(a.declared, 'epub');
    buf = B.under();
    out.under = await run(async () => Object.values((await zl.loadOwnZip(buf)).files).filter((f) => !f.dir).length);
    out.crcEpub = await reader(a.crcEpub, 'epub');
    buf = B.crcDocx();
    out.crcDocx = await run(() => checkImportedDocx(buf));
    // écrit de l'utilisateur : pas de contrôle (un écrit enregistré tel quel reste lisible)
    buf = B.crcDocx();
    out.crcOwn = await run(async () => (await (await zl.loadOwnZip(buf)).file('word/document.xml').async('string')).length);
    // … et partagé / fusionné en collaboration (écrit importé en 3.63 avec une somme fausse)
    const sp = await import('/src/features/share/sharePackage.ts');
    const dm = await import('/src/features/collab/docxMerge.ts');
    buf = B.crcDocx();
    out.crcRewrite = await run(async () => (await sp.rewriteDocxXml(buf, (x) => x.replace('<w:body>', '<w:body><!--x-->'))).byteLength);
    buf = B.crcDocx();
    out.crcCited = await run(() => sp.citedHighlightIds(buf));
    buf = B.crcDocx();
    out.crcMerge = await run(async () => (await dm.parseDocxBlocks(buf)).blocks.length);
    // lecture stricte (paquets reçus) : la même somme fausse est refusée
    const strictRead = async (bytes) => {
      const z = await zl.loadStrictZip(bytes);
      for (const f of Object.values(z.files)) if (!f.dir) await f.async('uint8array');
      return true;
    };
    buf = B.crcDocx();
    out.crcStrict = await run(() => strictRead(buf));
    out.crcStrictOk = await run(() => strictRead(window.__b64tou8(a.cleanDocx).buffer));
    out.crcStored = await run(() => strictRead(window.__b64tou8(a.crcStored).buffer));
    out.crcStoredLenient = await run(async () => (await (await JSZip.loadAsync(window.__b64tou8(a.crcStored).buffer)).file('a.txt').async('string')));
    out.sizeEpub = await reader(a.sizeEpub, 'epub');
    return out;
  }, Object.fromEntries(Object.entries(arch).map(([k, v]) => [k, v.toString('base64')])));
  const fr = (r) => r.isReader && !/[A-Za-z]+ ?: (?:uncompressed|Corrupted|End of data|invalid)/i.test(r.msg) && !/Bug|Corrupted|End of data|zip/i.test(r.msg);
  ok('EPUB de 65 540 entrées : refusé en < 200 ms, message du lecteur en français', !zipRes.many.ok && zipRes.many.ms < 200 && fr(zipRes.many) && /20 000 fichiers/.test(zipRes.many.msg), zipRes.many);
  ok('… mémoire bornée : aucune entrée chargée par JSZip (refus avant le répertoire central)', zipRes.many.created === 0, `${zipRes.many.created} entrées créées`);
  ok('… métadonnées à l’import : rendues en < 200 ms (titre tiré du nom)', zipRes.manyMeta.ok && zipRes.manyMeta.ms < 200, zipRes.manyMeta);
  ok('… ouvert comme DOCX : même refus, en français', !zipRes.manyDocx.ok && zipRes.manyDocx.ms < 200 && fr(zipRes.manyDocx) && /20 000 fichiers/.test(zipRes.manyDocx.msg), zipRes.manyDocx);
  ok('… importé comme ODT : refusé en < 200 ms, message en français', !zipRes.manyOdt.ok && zipRes.manyOdt.ms < 200 && zipRes.manyOdt.name === 'ZipTooManyEntriesError' && /20 000 fichiers/.test(zipRes.manyOdt.msg), zipRes.manyOdt);
  ok('… importé comme écrit Word : refusé en < 200 ms, message en français', !zipRes.manyDraft.ok && zipRes.manyDraft.ms < 200 && /20 000 fichiers/.test(zipRes.manyDraft.msg), zipRes.manyDraft);
  ok('… ouvert comme écrit de l’utilisateur (loadOwnZip) : même plafond', !zipRes.manyOwn.ok && zipRes.manyOwn.ms < 200 && zipRes.manyOwn.name === 'ZipTooManyEntriesError', zipRes.manyOwn);
  ok('compte annoncé menteur (3 annoncées, 20 001 présentes) : refusé', !zipRes.liar.ok && zipRes.liar.ms < 200 && fr(zipRes.liar) && /20 000 fichiers/.test(zipRes.liar.msg), zipRes.liar);
  ok('compte annoncé démesuré (30 000 annoncées, 3 présentes) : refusé', !zipRes.declared.ok && fr(zipRes.declared) && /20 000 fichiers/.test(zipRes.declared.msg), zipRes.declared);
  ok('19 990 entrées (sous le plafond) : lues', zipRes.under.ok && zipRes.under.value === 19992, zipRes.under);
  // Somme de contrôle fausse dans un fichier importé : il s'ouvrait en 3.63 (JSZip ne la vérifie pas), il s'ouvre.
  ok('EPUB à entrée modifiée (CRC-32 faux) : ouvert comme avant', zipRes.crcEpub.ok, zipRes.crcEpub);
  ok('écrit Word importé à entrée modifiée (CRC-32 faux) : importé comme avant', zipRes.crcDocx.ok, zipRes.crcDocx);
  ok('… le même fichier ouvert comme écrit de l’utilisateur : lisible', zipRes.crcOwn.ok && zipRes.crcOwn.value > 1000, zipRes.crcOwn);
  ok('… partagé : rewriteDocxXml et citedHighlightIds le lisent', zipRes.crcRewrite.ok && zipRes.crcRewrite.value > 1000 && zipRes.crcCited.ok, { r: zipRes.crcRewrite, c: zipRes.crcCited });
  ok('… fusion en collaboration (docxMerge) : lu', zipRes.crcMerge.ok && zipRes.crcMerge.value > 3, zipRes.crcMerge);
  ok('lecture stricte (loadStrictZip, paquets reçus) : même somme fausse refusée, ZipCrcError en français', !zipRes.crcStrict.ok && zipRes.crcStrict.name === 'ZipCrcError' && /somme de contrôle/.test(zipRes.crcStrict.msg), zipRes.crcStrict);
  ok('… archive juste en lecture stricte : lue', zipRes.crcStrictOk.ok, zipRes.crcStrictOk);
  ok('… entrée stockée (sans compression) à somme fausse : refusée en lecture stricte, lue sinon', !zipRes.crcStored.ok && zipRes.crcStored.name === 'ZipCrcError' && zipRes.crcStoredLenient.value === 'bonjour', { s: zipRes.crcStored, l: zipRes.crcStoredLenient });
  ok('taille annoncée fausse (« Bug : uncompressed data size mismatch » de JSZip) : ReaderError en français', !zipRes.sizeEpub.ok && fr(zipRes.sizeEpub) && /endommag/.test(zipRes.sizeEpub.msg), zipRes.sizeEpub);

  // ── Tableau de la revue : variantes honnêtes d'EPUB / DOCX / ODT, comparées à 3.63 ──
  // Chaque fixture réécrite à la main sous des formes qu'on trouve dans de vrais fichiers. Tout ce qui s'ouvrait
  // en 3.63 s'ouvre (archive lue entrée par entrée, et import identique à celui de la fixture réécrite) ; ce que
  // JSZip refusait déjà (méthode de compression inconnue, chiffrement) l'est toujours, avec un message exact.
  console.log('Archives : variantes honnêtes (tableau 3.63)');
  const variants = [];
  for (const [fmt, fixture] of [['epub', 'discours.epub'], ['docx', 'discours.docx'], ['odt', 'temps-libre.odt']]) {
    const E = await entriesOf(fixture);
    const map = (fn) => E.map((e) => ({ ...e, ...(fn(e) || {}) }));
    const isContent = (n) => (fmt === 'epub' ? /\.x?html$/.test(n) && !/nav|toc/.test(n) : fmt === 'docx' ? n === 'word/document.xml' : n === 'content.xml');
    const aux = E.find((e) => !/\.(xml|x?html|opf|ncx|rels)$/.test(e.name) && e.name !== 'mimetype');
    const image = E.find((e) => /\.(png|jpe?g|gif)$/i.test(e.name));
    const v = (name, buf, expect = 'open') => variants.push({ name: `${fmt}--${name}`, fmt, b64: buf.toString('base64'), expect });
    v('00-rewritten', writeZip(E));
    v('01-badcrc-content', writeZip(map((e) => isContent(e.name) && { crcCentral: crc32(e.data) ^ 1, crcLocal: crc32(e.data) ^ 1 })));
    v('02-badcrc-mimetype-stored', writeZip(map((e) => e.name === 'mimetype' && { crcCentral: 0x12345678 })));
    if (aux) v('03-badcrc-aux', writeZip(map((e) => e === aux && { crcCentral: crc32(e.data) ^ 0xff })));
    v('04-dd-bit3', writeZip(map((e) => e.name !== 'mimetype' && { dd: true })));
    v('05-dd-central-crc0', writeZip(map((e) => e.name !== 'mimetype' && { dd: true, crcCentral: 0 })));
    v('06-local-crc-wrong-central-ok', writeZip(map(() => ({ crcLocal: 0xdeadbeef }))));
    v('07-zip64', writeZip(E, { zip64: true }));
    v('08-all-stored', writeZip(map(() => ({ method: 0 }))));
    if (aux) v('09-unknown-method-99-aux', writeZip(map((e) => e === aux && { method: 99 })), 'unsupported');
    v('10-comment', writeZip(E, { comment: Buffer.from('Créé par OutilX v1.0') }));
    v('12-prepended-sfx-abs-offsets', writeZip(E, { prepend: Buffer.alloc(4096, 0x4d) }));
    v('13-prepended-sfx-rel-offsets', writeZip(E, { prepend: Buffer.alloc(4096, 0x4d), relOffsets: true }));
    v('14-appended-garbage', writeZip(E, { append: Buffer.alloc(100, 0) }));
    v('15-multidisk-fields', writeZip(E, { declaredThisDisk: 1 }));
    v('16-cp437-names', writeZip(map((e) => ({ nameBytes: Buffer.from(e.name, 'latin1') })), { madeBy: 0 }));
    v('17-utf8-flag', writeZip(map(() => ({ utf8: true }))));
    if (aux) v('18-encrypted-bit-aux', writeZip(map((e) => e === aux && { flags: 1 })), 'encrypted');
    v('19-declared-0', writeZip(E, { declared: 0 }));
    v('20-declared-more', writeZip(E, { declared: E.length + 5 }));
    v('21-zip64-with-prepend', writeZip(E, { zip64: true, prepend: Buffer.alloc(1000, 1) }));
    if (image) v('24-badcrc-image', writeZip(map((e) => e === image && { crcCentral: crc32(e.data) ^ 0xff, crcLocal: crc32(e.data) ^ 0xff })));
  }
  const table = await page.evaluate(async (list) => {
    const { parseBook } = await import('/src/features/reader/html/parse.ts');
    const { odtToHtml } = await import('/src/lib/odtImport.ts');
    const { checkImportedDocx } = await import('/src/features/editor/ooxml.ts');
    const { draftOptionsFromFile } = await import('/src/lib/draftImport.ts');
    const JSZip = await window.__jszip();
    const dec = (b64) => window.__b64tou8(b64).buffer;
    const errOf = (e) => ({ name: e && e.name, msg: String((e && e.message) || e) });
    const out = {};
    for (const { name, fmt, b64 } of list) {
      const r = { fmt };
      try {
        const z = await JSZip.loadAsync(dec(b64));
        let n = 0;
        for (const f of Object.values(z.files)) if (!f.dir) (await f.async('uint8array'), n++);
        r.zip = n;
      } catch (e) {
        r.zipErr = errOf(e);
      }
      // Import réel, et son empreinte (comparée à celle de la fixture réécrite).
      try {
        if (fmt === 'odt') {
          const h = await odtToHtml(dec(b64));
          r.imp = h.title + '|' + h.html.length;
        } else {
          const p = await parseBook({ id: 'x', format: fmt, fileName: 'source.' + fmt, title: 'L', author: '', size: 0 }, dec(b64));
          for (const u of p.urls) URL.revokeObjectURL(u);
          r.imp = p.chapters.length + '|' + p.chapters.map((c) => c.text).join('\u0001').length + '|' + p.urls.length;
          if (fmt === 'docx') await checkImportedDocx(dec(b64));
        }
      } catch (e) {
        r.impErr = errOf(e);
      }
      // Même fichier importé comme écrit (DOCX, ODT) : ce que voit l'utilisateur dans la boîte de réception.
      if (fmt !== 'epub') {
        try {
          await draftOptionsFromFile('x.' + fmt, dec(b64));
        } catch (e) {
          r.draftErr = errOf(e);
        }
      }
      out[name] = r;
    }
    return out;
  }, variants.map(({ name, fmt, b64 }) => ({ name, fmt, b64 })));
  const raw = (m) => /Corrupted|Encrypted zip|End of data|Bug :|unknown/i.test(m);
  for (const { name, fmt, expect } of variants) {
    const r = table[name];
    const ref = table[`${fmt}--00-rewritten`];
    if (expect === 'open') {
      ok(`${name} : s’ouvre (archive lue, import identique)`, r.zip > 0 && !r.impErr && r.imp === ref.imp && !r.draftErr, r);
    } else {
      const want = expect === 'encrypted' ? /mot de passe/ : /méthode .*ne prend pas en charge/;
      const msgs = [r.zipErr, r.impErr, r.draftErr].filter(Boolean).map((e) => e.msg);
      ok(`${name} : refusé comme en 3.63, message exact et neutre (${expect})`, !!r.zipErr && !!r.impErr && msgs.every((m) => want.test(m) && !/piégé/.test(m) && !raw(m)), r);
    }
  }

  // ── Contournement du plafond par les champs ZIP64 (JSZip n'en lit que les 32 bits de poids faible) ──
  console.log('Archives : formes ZIP64 du contournement');
  const z64 = {
    hiOffset200k: writeZip(tinyEntries(200000), { zip64: true, declared: 5, z64OffsetHigh: true }),
    hiOffset: writeZip(tinyEntries(65540), { zip64: true, declared: 5, z64OffsetHigh: true }),
    hiSize: writeZip(tinyEntries(65540), { zip64: true, declared: 5, z64SizeHigh: true }),
    honestDecl5: writeZip(tinyEntries(65540), { zip64: true, declared: 5 }),
    // entrées annoncées, aucune à l'emplacement indiqué (et un vrai répertoire central ailleurs)
    nowhere: writeZip(tinyEntries(3), { cdOffset: 0x10 }),
    // enregistrement ZIP64 de 50 octets : un champ « extensible » de longueur -6 (JSZip y bouclait sans fin)
    z64Ext: (() => {
      const b = writeZip(tinyEntries(3), { zip64: true });
      const z = b.lastIndexOf(Buffer.from([0x50, 0x4b, 6, 6]));
      const loc = b.lastIndexOf(Buffer.from([0x50, 0x4b, 6, 7]));
      const rec = Buffer.from(b.subarray(z, z + 56));
      rec.writeBigUInt64LE(50n, 4);
      const ext = Buffer.alloc(6);
      ext.writeUInt16LE(1, 0);
      ext.writeInt32LE(-6, 2);
      return Buffer.concat([b.subarray(0, z), rec, ext, b.subarray(loc)]);
    })(),
    small64: writeZip(tinyEntries(3), { zip64: true }),
  };
  const byp = await page.evaluate(async (a) => {
    const { parseBook } = await import('/src/features/reader/html/parse.ts');
    const JSZip = await window.__jszip();
    const fileAdd = JSZip.prototype.file;
    const out = {};
    for (const [k, b64] of Object.entries(a)) {
      const buf = window.__b64tou8(b64).buffer;
      let created = 0;
      JSZip.prototype.file = function (...args) {
        if (args.length > 1) created++;
        return fileAdd.apply(this, args);
      };
      try {
        out[k] = await window.__time(() => JSZip.loadAsync(buf).then((z) => Object.keys(z.files).length));
      } finally {
        JSZip.prototype.file = fileAdd;
      }
      out[k].created = created;
      const r = await window.__time(() => parseBook({ id: 'x', format: 'epub', fileName: 'source.epub', title: 'L', author: '', size: 0 }, window.__b64tou8(b64).buffer));
      out[k].reader = r.ok ? 'ok' : r.msg;
    }
    return out;
  }, Object.fromEntries(Object.entries(z64).map(([k, v]) => [k, v.toString('base64')])));
  for (const k of ['hiOffset200k', 'hiOffset', 'hiSize', 'honestDecl5'])
    ok(`ZIP64 ${k} (5 annoncées, ${k === 'hiOffset200k' ? '200 000' : '65 540'} présentes) : refusé en < 200 ms, aucune entrée créée`, !byp[k].ok && byp[k].name === 'ZipTooManyEntriesError' && byp[k].ms < 200 && byp[k].created === 0 && /20 000 fichiers/.test(byp[k].reader), byp[k]);
  ok('entrées annoncées, aucune à l’emplacement du répertoire central : refusé (ZipDamagedError), sans entrée créée', !byp.nowhere.ok && byp.nowhere.name === 'ZipDamagedError' && byp.nowhere.created === 0, byp.nowhere);
  ok('ZIP64 à champ « extensible » de longueur négative : refusé en < 200 ms (JSZip bouclait sans fin)', !byp.z64Ext.ok && byp.z64Ext.name === 'ZipDamagedError' && byp.z64Ext.ms < 200, byp.z64Ext);
  ok('ZIP64 honnête de 3 entrées : lu', byp.small64.ok && byp.small64.value === 3, byp.small64);

  // ── Messages : partage de plus de 20 000 entrées, compte seulement annoncé ──
  const msgs = await page.evaluate(async (a) => {
    const sp = await import('/src/features/share/sharePackage.ts');
    const { odtToHtml } = await import('/src/lib/odtImport.ts');
    const { checkImportedDocx } = await import('/src/features/editor/ooxml.ts');
    const out = {};
    for (const k of ['many', 'liar']) {
      const buf = window.__b64tou8(a[k]).buffer;
      const t = performance.now();
      try {
        await sp.openSharePackage(buf);
        out['share-' + k] = { ok: true };
      } catch (e) {
        out['share-' + k] = { ok: false, code: e.code, msg: String(e.message), ms: Math.round(performance.now() - t) };
      }
    }
    out.odtDeclared = await window.__time(() => odtToHtml(window.__b64tou8(a.declared).buffer));
    out.draftDeclared = await window.__time(() => checkImportedDocx(window.__b64tou8(a.declared).buffer));
    return out;
  }, { many: arch.many.toString('base64'), liar: arch.liar.toString('base64'), declared: arch.declared.toString('base64') });
  for (const k of ['share-many', 'share-liar'])
    ok(`paquet de partage de plus de 20 000 entrées (${k}) : « trop de fichiers » comme en 3.63, en < 200 ms`, !msgs[k].ok && msgs[k].code === 'too-big' && /trop de fichiers/.test(msgs[k].msg) && msgs[k].ms < 200, msgs[k]);
  ok('compte seulement annoncé (30 000, 3 présentes) : le message le dit (« annonce »)', /annonce plus de 20 000 fichiers/.test(zipRes.declared.msg) && /annonce plus de 20 000 fichiers/.test(msgs.odtDeclared.msg) && /annonce plus de 20 000 fichiers/.test(msgs.draftDeclared.msg), { r: zipRes.declared.msg, o: msgs.odtDeclared.msg, d: msgs.draftDeclared.msg });
  ok('compte réel au-delà (20 001 présentes, 3 annoncées) : « plus de 20 000 fichiers », sans « annonce »', /plus de 20 000 fichiers/.test(zipRes.liar.msg) && !/annonce/.test(zipRes.liar.msg), zipRes.liar.msg);

  // Médias : jamais soumis au plafond XML ; total par archive ; entrées relues comptées une fois.
  const media = await page.evaluate(async () => {
    const JSZip = await window.__jszip();
    const mb = 1024 * 1024;
    const mk = (extra) => window.__zip({ 'OEBPS/content.opf': '<package/>', ...extra });
    const out = {};
    const big = new Uint8Array(80 * mb); // 80 Mo > plafond XML
    const z1 = await JSZip.loadAsync(await mk({ 'OEBPS/audio/long.mp3': big, 'OEBPS/fonts/f.otf': big, 'OEBPS/images/p.png': big, 'word/media/image1.png': big, 'files/b1/livre.html': big, 'files/b1/livre.xml': big }));
    for (const n of ['OEBPS/audio/long.mp3', 'OEBPS/fonts/f.otf', 'OEBPS/images/p.png', 'word/media/image1.png', 'files/b1/livre.html', 'files/b1/livre.xml']) out[n] = (await z1.file(n).async('uint8array')).length === big.length;
    const z2 = await JSZip.loadAsync(await mk({ 'OEBPS/ch.xhtml': big, 'OEBPS/toc.ncx': big, 'OEBPS/content2.opf': big, 'word/document.xml': big, 'word/_rels/document.xml.rels': big }));
    for (const n of ['OEBPS/ch.xhtml', 'OEBPS/toc.ncx', 'OEBPS/content2.opf', 'word/document.xml', 'word/_rels/document.xml.rels']) {
      const r = await window.__time(() => z2.file(n).async('string'));
      out['refus ' + n] = !r.ok && r.name === 'ZipTooBigError';
    }
    // 49 Mo de XML : passe.
    const z3 = await JSZip.loadAsync(await mk({ 'OEBPS/ch.xhtml': new Uint8Array(49 * mb) }));
    out['xhtml 49 Mo'] = (await z3.file('OEBPS/ch.xhtml').async('uint8array')).length === 49 * mb;
    // Total par archive (limites réduites pour le test).
    const { installZipLimits } = await import('/src/lib/zipLimits.ts');
    installZipLimits(100 * mb, 150 * mb);
    try {
      const z4 = await JSZip.loadAsync(await mk({ 'a.bin': new Uint8Array(60 * mb), 'b.bin': new Uint8Array(60 * mb), 'c.bin': new Uint8Array(60 * mb) }));
      await z4.file('a.bin').async('uint8array');
      await z4.file('b.bin').async('uint8array');
      await z4.file('a.bin').async('uint8array'); // relue : pas recomptée
      out['total : 2 entrées + relecture'] = true;
      const r = await window.__time(() => z4.file('c.bin').async('uint8array'));
      out['total : 3e entrée refusée'] = !r.ok && r.name === 'ZipTooBigError';
      // Une autre archive repart de zéro.
      const z5 = await JSZip.loadAsync(await mk({ 'a.bin': new Uint8Array(60 * mb) }));
      out['total : autre archive indépendante'] = (await z5.file('a.bin').async('uint8array')).length === 60 * mb;
    } finally {
      installZipLimits();
    }
    return out;
  });
  for (const [k, v] of Object.entries(media)) ok(k, v === true);

  // ── F7 : paquet de partage ─────────────────────────────────
  console.log('F7 — paquet de partage');
  const hostile = await page.evaluate(async () => {
    const sp = await import('/src/features/share/sharePackage.ts');
    const { openSharePackage } = sp;
    // Paquet bien formé (manifeste, données, empreintes justes) : seule sa taille décompressée est piégée.
    const hundred = new Uint8Array(100 * 1024 * 1024);
    const sha = await sp.sha256Hex(hundred);
    const books = [0, 1, 2, 3, 4].map((i) => ({ id: 'b' + i, title: 'L' + i, author: '', format: 'epub', fileName: 'source.epub', originalName: 'x.epub', size: hundred.length, addedAt: 1, lastOpenedAt: null, progress: 0, position: null, cover: null, edition: {} }));
    const data = JSON.stringify({ books, highlights: [], concepts: [], arguments: [], studies: [], plans: [], drafts: [], cards: [], workspaces: [], groups: [], wsItems: [], maps: {} });
    const files = Object.fromEntries(books.map((b) => ['files/' + b.id + '/source.epub', sha]));
    const manifest = { format: 'marginalia-share', v: 1, createdAt: 1, title: 'Bombe', scope: 'items', shareId: 'sel-bombe', counts: {}, booksIncluded: true, books: books.map((b) => ({ id: b.id, sha256: sha, size: hundred.length, title: b.title, author: '', format: 'epub', included: true })), integrity: { data: await sp.sha256Hex(data), files } };
    const entries = { 'manifest.json': JSON.stringify(manifest), 'data.json': data };
    for (const b of books) entries['files/' + b.id + '/source.epub'] = hundred;
    const buf = await window.__zip(entries);
    const r = await window.__time(() => openSharePackage(buf));
    return { ...r, zip: buf.byteLength };
  });
  ok('5 × 100 Mo de zéros (≈ 500 Ko) : refusé « trop volumineux » en < 2 s', !hostile.ok && /trop volumineux/.test(hostile.msg) && hostile.ms < 2000, hostile);

  const share = await page.evaluate(async (fixDocx) => {
    const sp = await import('/src/features/share/sharePackage.ts');
    const mg = await import('/src/features/share/shareMerge.ts');
    const mb = 1024 * 1024;
    const rnd = (n) => {
      const u = new Uint8Array(n);
      for (let i = 0; i < n; i += 65536) crypto.getRandomValues(u.subarray(i, Math.min(n, i + 65536)));
      return u;
    };
    const mkPackage = async (book, fileBytes) => {
      const data = JSON.stringify({ books: [book], highlights: [], concepts: [], arguments: [], studies: [], plans: [], drafts: [], cards: [], workspaces: [], groups: [], wsItems: [], maps: {} });
      const sha = await sp.sha256Hex(fileBytes);
      const manifest = { format: 'marginalia-share', v: 1, createdAt: Date.now(), title: 'Gros livre', scope: 'items', shareId: 'sel-gros', counts: {}, booksIncluded: true, books: [{ id: book.id, sha256: sha, size: fileBytes.length, title: book.title, author: '', format: book.format, included: true }], integrity: { data: await sp.sha256Hex(data), files: { ['files/' + book.id + '/' + book.fileName]: sha } } };
      return window.__zip({ 'manifest.json': JSON.stringify(manifest), 'data.json': data, ['files/' + book.id + '/' + book.fileName]: fileBytes }, 1);
    };
    const book = (id, fmt, name, size) => ({ id, title: 'Gros livre ' + id, author: '', format: fmt, fileName: name, originalName: name, size, addedAt: 1, lastOpenedAt: null, progress: 0, position: null, cover: null, edition: { publisher: '', year: '', translator: '', place: '', pageOffset: 0 } });
    const out = {};
    // Livre de 70 Mo incompressible (EPUB avec beaucoup d'images) : aperçu et import passent.
    const big = rnd(70 * mb);
    const pkg = await mkPackage(book('big1', 'epub', 'source.epub', big.length), big);
    out.bigZip = pkg.byteLength;
    const prev = await window.__time(() => sp.readSharePackage(pkg));
    out.preview = prev.ok ? { books: prev.value.books.length, included: prev.value.books[0].included, ms: prev.ms } : prev;
    if (sp.inspectSharePackage) {
      const insp = await sp.inspectSharePackage(pkg);
      out.inspectKeepsNoFiles = !('files' in insp) && !!insp.manifest && !!insp.data;
    }
    const opened = await sp.openSharePackage(pkg);
    out.openKeeps = opened.files.size === 1 && opened.files.get('files/big1/source.epub').length === big.length;
    const imp = await window.__time(() => mg.importSharePackage(pkg));
    out.import = imp.ok ? { created: imp.value.created.books } : imp;
    const { host } = await import('/src/lib/platform.ts');
    const b = window.__store.getState().books.find((x) => x.shareOrigin && x.shareOrigin.srcId === 'big1');
    out.stored = b ? (await host.readFile(b.id, b.fileName)).byteLength === big.length : false;
    // Texte de 60 Mo (très compressible, ratio > 100 mais sous 64 Mo) : accepté.
    const txt = new TextEncoder().encode('Il était une fois, dans un pays lointain. '.repeat(Math.ceil((60 * mb) / 42)).slice(0, 60 * mb));
    const pkg2 = await mkPackage(book('txt1', 'txt', 'source.txt', txt.length), txt);
    const prev2 = await window.__time(() => sp.readSharePackage(pkg2));
    out.text60 = prev2.ok ? { ratio: Math.round(txt.length / pkg2.byteLength) } : prev2;
    return out;
  });
  ok('livre de 70 Mo : aperçu', share.preview.books === 1 && share.preview.included === true, share.preview);
  ok('inspectSharePackage ne garde aucun fichier', share.inspectKeepsNoFiles === undefined || share.inspectKeepsNoFiles === true, String(share.inspectKeepsNoFiles));
  ok('openSharePackage (import) garde bien les fichiers', share.openKeeps === true);
  ok('livre de 70 Mo : importé et relisible', share.import.created === 1 && share.stored === true, share);
  ok('texte de 60 Mo très compressible : encore accepté', !!share.text60.ratio, share.text60);

  // Taux de compression du paquet entier : des entrées chacune juste sous le seuil par entrée (63 Mo de zéros)
  // ne s'additionnent plus en Go ; des paquets de livres usuels restent reçus, à toutes les tailles admises.
  const ratio = await page.evaluate(async () => {
    const sp = await import('/src/features/share/sharePackage.ts');
    const mb = 1024 * 1024;
    const book = (id, fmt, name, size) => ({ id, title: 'Livre ' + id, author: '', format: fmt, fileName: name, originalName: name, size, addedAt: 1, lastOpenedAt: null, progress: 0, position: null, cover: null, edition: { publisher: '', year: '', translator: '', place: '', pageOffset: 0 } });
    const mkPackage = async (list, level) => {
      const books = [];
      const files = {};
      const entries = {};
      const mbooks = [];
      for (const [b, bytes] of list) {
        const sha = await sp.sha256Hex(bytes);
        books.push(b);
        files['files/' + b.id + '/' + b.fileName] = sha;
        entries['files/' + b.id + '/' + b.fileName] = bytes;
        mbooks.push({ id: b.id, sha256: sha, size: bytes.length, title: b.title, author: '', format: b.format, included: true });
      }
      const data = JSON.stringify({ books, highlights: [], concepts: [], arguments: [], studies: [], plans: [], drafts: [], cards: [], workspaces: [], groups: [], wsItems: [], maps: {} });
      const manifest = { format: 'marginalia-share', v: 1, createdAt: 1, title: 'Paquet', scope: 'items', shareId: 'sel-' + Math.random().toString(36).slice(2), counts: {}, booksIncluded: true, books: mbooks, integrity: { data: await sp.sha256Hex(data), files } };
      return window.__zip({ 'manifest.json': JSON.stringify(manifest), 'data.json': data, ...entries }, level);
    };
    const out = {};
    out.fn = sp.packageTooInflated ? { bomb: sp.packageTooInflated(1.45e9, 1.48e6), text60: sp.packageTooInflated(60 * mb, 62e3), books: sp.packageTooInflated(1.5 * 1024 * mb, 1024 * mb), text1g: sp.packageTooInflated(1024 * mb, 300 * mb) } : null;
    // Reproducteur : 6 entrées de 63 Mo de zéros (378 Mo pour quelques centaines de Ko), chacune sous le seuil par entrée.
    const zeros = new Uint8Array(63 * mb);
    const bomb = await mkPackage([0, 1, 2, 3, 4, 5].map((i) => [book('z' + i, 'txt', 'source.txt', zeros.length), zeros]), 1);
    const r1 = await window.__time(() => sp.readSharePackage(bomb));
    out.bomb = { ok: r1.ok, msg: r1.msg, ms: r1.ms, zip: bomb.byteLength };
    // Légitime : 12 livres EPUB/PDF incompressibles de 25 Mo (300 Mo, taux ~1).
    const rnd = (n, seed) => { const u = new Uint8Array(n); for (let i = 0; i < n; i += 65536) crypto.getRandomValues(u.subarray(i, Math.min(n, i + 65536))); u[0] = seed; return u; };
    const many = await mkPackage(Array.from({ length: 12 }, (_, i) => [book('e' + i, i % 2 ? 'pdf' : 'epub', i % 2 ? 'source.pdf' : 'source.epub', 25 * mb), rnd(25 * mb, i)]), 1);
    const r2 = await window.__time(() => sp.readSharePackage(many));
    out.many = { ok: r2.ok, books: r2.ok ? r2.value.books.length : 0, msg: r2.msg, ms: r2.ms, zip: many.byteLength };
    // Légitime : bibliothèque de textes bruts (160 Mo, vocabulaire varié, taux ~3).
    const vocab = Array.from({ length: 4000 }, (_, i) => Math.random().toString(36).slice(2, 4 + (i % 7)));
    const mkText = (n) => { const parts = []; let len = 0; while (len < n) { const w = vocab[(Math.random() * vocab.length) | 0] + ' '; parts.push(w); len += w.length; } return new TextEncoder().encode(parts.join('')).slice(0, n); };
    const texts = await mkPackage([0, 1, 2, 3].map((i) => [book('t' + i, 'txt', 'source.txt', 40 * mb), mkText(40 * mb)]), 6);
    const r3 = await window.__time(() => sp.readSharePackage(texts));
    out.texts = { ok: r3.ok, books: r3.ok ? r3.value.books.length : 0, msg: r3.msg, ms: r3.ms, zip: texts.byteLength, ratio: +((160 * mb) / texts.byteLength).toFixed(1) };
    return out;
  });
  ok('paquet entier : seuil de taux de compression (fonction)', !!ratio.fn && ratio.fn.bomb === true && ratio.fn.text60 === false && ratio.fn.books === false && ratio.fn.text1g === false, ratio.fn);
  ok('6 × 63 Mo de zéros (chacune sous le seuil par entrée) : refusé « trop volumineux » en < 2 s', !ratio.bomb.ok && /trop volumineux/.test(ratio.bomb.msg) && ratio.bomb.ms < 2000, ratio.bomb);
  ok('12 livres EPUB/PDF de 25 Mo (300 Mo, taux ~1) : aperçu', ratio.many.ok && ratio.many.books === 12, ratio.many);
  ok('4 livres texte de 40 Mo (160 Mo, taux ~3) : aperçu', ratio.texts.ok && ratio.texts.books === 4, ratio.texts);

  // ── F11 : marques de l'éditeur ─────────────────────────────
  console.log('F11 — marques');
  const mk = await page.evaluate(() => {
    const ff = `"x'; background-image: url(http://evil.example/p.png); '"`;
    const probe = document.createElement('i');
    probe.style.fontFamily = ff;
    const got = probe.style.fontFamily;
    // Ancienne construction (innerHTML + remplacement des guillemets).
    const old = document.createElement('div');
    old.innerHTML = `<i class="a" style="left:1px;font-family:${got.replace(/"/g, "'")}"></i>`;
    // Construction par le DOM.
    const neu = document.createElement('i');
    neu.style.left = '1px';
    neu.style.fontFamily = got;
    return { got, oldInjected: old.firstElementChild.style.backgroundImage !== '', newInjected: neu.style.backgroundImage !== '' };
  });
  ok('nom de police piégé : l’ancienne construction injectait du CSS, celle par le DOM non', mk.newInjected === false, mk);
  const marksSrc = fs.readFileSync(path.join(ROOT, 'src/features/editor/marks.tsx'), 'utf8');
  ok('marks.tsx : plus d’innerHTML pour la couche des marques', !/layer\.innerHTML/.test(marksSrc));

  const errs = errors.filter((e) => !/favicon|DevTools|ResizeObserver|Failed to load resource|ZipTooBig|trop volumineux|Impossible d/.test(e));
  ok('aucune erreur inattendue dans la page', errs.length === 0, errs.join('\n'));
});

// ── F10 : champs d'un paquet importé ─────────────────────────
console.log('F10 — champs connus seulement');
// Paquet riche : tous les types, tous les champs de src/lib/types.ts renseignés. `mode` : clean | extras | bad.
const RICH = async ({ mode, epub, docx, png }) => {
  const sp = await import('/src/features/share/sharePackage.ts');
  const mg = await import('/src/features/share/shareMerge.ts');
  const u8 = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
  const epubB = u8(epub);
  const docxB = u8(docx);
  const pngB = u8(png);
  const edition = { publisher: 'GF', year: '1998', translator: 'X', place: 'Paris', pageOffset: 3 };
  const base = { addedAt: 5, lastOpenedAt: null, progress: 0, position: null, cover: null, edition };
  const html = (c, s, e) => ({ kind: 'html', chapter: c, start: s, end: e, prefix: 'pre', suffix: 'suf' });
  const data = {
    books: [
      { id: 'b1', title: 'Discours', author: 'Descartes', format: 'epub', fileName: 'source.epub', originalName: 'discours.epub', size: epubB.length, readingSync: 'livres', ...base },
      { id: 'b2', title: 'Papier', author: 'Kant', format: 'paper', fileName: '', originalName: '', size: 0, paper: true, isbn: '9782070360024', ...base },
      { id: 'b3', title: 'Vidéo', author: 'Chaîne', format: 'video', fileName: '', originalName: '', size: 0, video: { provider: 'link', id: '', url: 'https://example.org/v', duration: 60, chapters: [{ s: 0, t: 'Début' }, { s: 10, t: 'Milieu' }, { s: 30, t: 'Fin' }] }, ...base },
      { id: 'b4', title: 'Photos', author: '', format: 'image', fileName: 'page-1.png', originalName: 'p.png', size: pngB.length * 2, pages: ['page-1.png', 'page-2.png'], ...base },
    ],
    highlights: [
      { id: 'h1', bookId: 'b1', category: 'these', text: 'Le bon sens', note: 'ma note', noteKind: 'question', conceptIds: ['c1'], anchor: html(1, 10, 20), locationLabel: 'p. 1', printedPage: '1', createdAt: 10, updatedAt: 11 },
      { id: 'h2', bookId: 'b1', category: null, plain: true, text: 'Simple', note: '', noteKind: null, conceptIds: [], anchor: html(2, 1, 5), locationLabel: '', printedPage: '', createdAt: 12, updatedAt: 12 },
      { id: 'h3', bookId: 'b2', category: 'objection', text: 'Papier', note: '', noteKind: 'critique', conceptIds: [], anchor: { kind: 'pdf', page: 3, rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.4 }] }, locationLabel: 'p. 3', printedPage: '3', createdAt: 13, updatedAt: 13 },
    ],
    concepts: [
      { id: 'c1', name: 'Raison', definition: 'def', senses: [{ id: 's1', author: 'Descartes', bookId: 'b1', definition: 'sens', highlightIds: ['h1'] }], links: [{ conceptId: 'c2', kind: 'oppose', note: 'n' }], programme: 'notion', createdAt: 1, updatedAt: 2 },
      { id: 'c2', name: 'Passion', definition: '', senses: [], links: [], programme: null, createdAt: 1, updatedAt: 2 },
    ],
    maps: {
      b1: {
        bookId: 'b1',
        nodes: [
          { id: 'n1', highlightId: 'h1', text: 'noeud', x: 1, y: 2, collapsed: true, color: '--cat-these', conceptId: 'c1', kind: 'question', folded: true, portal: 'board1', doc: { kind: 'draft', id: 'd1' }, w: 100, h: 50 },
          { id: 'n2', highlightId: null, text: 'autre', x: 5, y: 6, doc: { kind: 'book', id: 'b1' } },
        ],
        edges: [{ id: 'e1', source: 'n1', target: 'n2', relation: 'soutient', groupId: 'g', strength: 2, note: 'pourquoi' }],
        viewport: { x: 1, y: 2, zoom: 1.5 },
        zones: [{ id: 'z1', title: 'Zone', color: '--cat-these', x: 0, y: 0, w: 10, h: 10, collapsed: true, hiddenNodeIds: ['n2'] }],
        centralId: 'n1',
        title: 'Carte du livre',
        createdAt: 3,
        updatedAt: 4,
      },
      board1: { bookId: '', id: 'board1', kind: 'board', title: 'Libre', bookIds: ['b1'], nodes: [{ id: 'm1', highlightId: 'h1', text: 'copie', x: 0, y: 0, from: { mapKey: 'b1', nodeId: 'n1' } }], edges: [], viewport: null, createdAt: 3, updatedAt: 4 },
      mv1: { bookId: 'b1', id: 'mv1', kind: 'movement', studyId: 'st1', movementId: 'mo1', title: 'Mvt', nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
    },
    arguments: [{ id: 'a1', title: 'Arg', bookId: 'b1', premises: [{ id: 'p1', text: 'P1', highlightId: 'h1', implicit: false }, { id: 'p2', text: 'P2', highlightId: null, implicit: true }], conclusion: { id: 'cc', text: 'C', highlightId: null, implicit: false }, comment: 'ok', createdAt: 1, updatedAt: 2 }],
    studies: [{ id: 'st1', bookId: 'b1', title: 'Étude', probleme: 'pb', these: 'th', enjeu: 'en', movements: [{ id: 'mo1', anchor: html(1, 0, 4), startText: 'Début', title: 'Mvt 1', role: 'pose' }], createdAt: 1, updatedAt: 2 }],
    plans: [
      {
        id: 'pl1',
        title: 'Plan',
        sujet: 'S',
        definitions: 'D',
        problematique: 'P',
        parts: [{ id: 'pt1', title: 'I', note: 'idée', status: 'draft', goal: 500, items: [{ id: 'it1', ref: { kind: 'highlight', id: 'h1' } }, { id: 'it2', ref: { kind: 'text', text: 'libre' } }, { id: 'it3', ref: { kind: 'concept', id: 'c1' } }, { id: 'it4', ref: { kind: 'argument', id: 'a1' } }], children: [{ id: 'pt2', title: 'A', note: '', items: [], children: [] }] }],
        conclusion: 'C',
        draftId: 'd1',
        introProgress: { status: 'done', goal: 100 },
        conclusionProgress: { status: 'todo' },
        pendingOrder: true,
        pendingRenames: { pt1: 'Nouveau titre' },
        createdAt: 1,
        updatedAt: 2,
      },
    ],
    drafts: [{ id: 'd1', title: 'Écrit', fileName: 'document.docx', externalPath: null, wordCount: 12, wordGoal: 800, outline: [{ level: 1, text: 'Intro', words: 5 }], template: 'dissertation', createdAt: 1, updatedAt: 2 }],
    cards: [{ id: 'k1', kind: 'citation', front: 'Q', back: 'R', highlightId: 'h1', conceptId: 'c1', bookId: 'b1', suspended: true, fsrs: { due: 1, stability: 1, difficulty: 1, elapsed_days: 0, scheduled_days: 0, learning_steps: 0, reps: 0, lapses: 0, state: 0, last_review: null }, createdAt: 1 }],
    workspaces: [{ id: 'w1', name: 'Espace', tint: '--cat-these', order: 0, createdAt: 1 }],
    groups: [{ id: 'g1', workspaceId: 'w1', parentId: null, name: 'Groupe', order: 0, collapsed: false }, { id: 'g2', workspaceId: 'w1', parentId: 'g1', name: 'Sous-groupe', order: 1, collapsed: true }],
    wsItems: [
      { id: 'i1', workspaceId: 'w1', groupId: 'g1', kind: 'book', refId: 'b1', order: 0 },
      { id: 'i2', workspaceId: 'w1', groupId: null, kind: 'map', refId: 'b1', order: 1 },
      { id: 'i3', workspaceId: 'w1', groupId: 'g2', kind: 'draft', refId: 'd1', order: 2 },
      { id: 'i4', workspaceId: 'w1', groupId: null, kind: 'plan', refId: 'pl1', order: 3 },
      { id: 'i5', workspaceId: 'w1', groupId: null, kind: 'argument', refId: 'a1', order: 4 },
      { id: 'i6', workspaceId: 'w1', groupId: null, kind: 'study', refId: 'st1', order: 5 },
    ],
  };
  const files = { 'files/b1/source.epub': epubB, 'files/b4/page-1.png': pngB, 'files/b4/page-2.png': pngB, 'files/d1/document.docx': docxB };

  // Variantes : champs inconnus et noms réservés partout (extras), valeurs invalides (bad).
  const inject = (v, key, depth = 0) => {
    if (Array.isArray(v)) return v.map((x) => inject(x, key, depth + 1));
    if (v && typeof v === 'object') {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = inject(x, k, depth + 1);
      // Les dictionnaires (cartes par clé, renommages) n'ont pas de « champs » : leurs clés sont des ids.
      // `top` : seulement les enregistrements (livres, extraits, cartes…), là où l'import recopiait tout.
      if ((mode === 'extras' || (mode === 'top' && depth === 2)) && key !== 'maps' && key !== 'pendingRenames') {
        o.champFutur = { nouveau: [1, 2, 3] };
        o.constructor = { evil: 1 };
        o.prototype = 'x';
        Object.defineProperty(o, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true, writable: true });
      }
      return o;
    }
    return v;
  };
  let d = data;
  if (mode === 'extras' || mode === 'top') {
    d = inject(data);
    // viewport et anchor/edition restent des objets à champs connus : les inconnus y sont ignorés aussi.
  }
  if (mode === 'bad') {
    d = JSON.parse(JSON.stringify(data));
    d.books[0].isbn = '123';
    d.books[0].readingSync = 'bad';
    d.books[0].video = { provider: 'youtube', id: 'x', url: 'javascript:1' };
    d.books[0].paper = true;
    d.books[1].isbn = '12345';
    d.maps.b1.nodes[0].kind = 'zzz';
    d.maps.b1.nodes[0].doc = { kind: 'weird', id: 'x' };
    d.maps.b1.nodes[1].doc = { kind: 'book', id: '__proto__' };
    d.maps.b1.nodes[1].kind = { a: 1 };
    d.maps.b1.nodes[1].collapsed = 'oui';
    d.maps.b1.edges[0].strength = 9;
    d.maps.b1.kind = 'zzz';
    d.maps.b1.centralId = '__proto__';
    d.plans[0].parts[0].status = 'nope';
    d.plans[0].parts[0].goal = 'beaucoup';
    d.concepts[0].links[0].kind = 'zzz';
    d.highlights[0].plain = 'yes';
  }
  const dataJson = JSON.stringify(d);
  const sha = async (x) => sp.sha256Hex(x);
  const integrityFiles = {};
  for (const [n, b] of Object.entries(files)) integrityFiles[n] = await sha(b);
  const fp = {
    b1: await sha(epubB),
    b4: await sha(new TextEncoder().encode([await sha(pngB), await sha(pngB)].join('\n'))),
  };
  const entry = (b, sha256, included) => ({ id: b.id, sha256, size: b.size, title: b.title, author: b.author, format: b.format, included });
  const manifest = {
    format: 'marginalia-share',
    v: 1,
    createdAt: 99,
    title: 'Riche',
    scope: 'workspace',
    shareId: 'ws-riche',
    counts: {},
    booksIncluded: true,
    books: [entry(data.books[0], fp.b1, true), entry(data.books[1], null, false), entry(data.books[2], null, false), entry(data.books[3], fp.b4, true)],
    integrity: { data: await sha(dataJson), files: integrityFiles },
  };
  if (mode === 'extras') manifest.champFutur = 1;
  const pkg = await window.__zip({ 'manifest.json': JSON.stringify(manifest), 'data.json': dataJson, ...files }, 1);
  const res = await window.__time(() => mg.importSharePackage(pkg));
  if (!res.ok) return { error: res.msg };
  const s = window.__store.getState();
  // Instantané normalisé : clés triées, ids générés et dates du jour remplacés par des jetons stables.
  const seen = new Map();
  const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') return Object.fromEntries(Object.getOwnPropertyNames(v).sort().map((k) => [k, norm(v[k])]));
    return v;
  };
  let text = JSON.stringify(norm({ books: s.books, highlights: s.highlights, concepts: s.concepts, maps: Object.entries(s.maps).map(([k, m]) => ({ k, m })).sort((a, b) => String(a.m.title).localeCompare(String(b.m.title))), arguments: s.arguments, studies: s.studies, plans: s.plans, drafts: s.drafts, cards: s.cards, workspaces: s.workspaces, groups: s.groups, wsItems: s.wsItems }), null, 1);
  // Les clés de `maps` (ids générés) sont triées avant normalisation : on rend l'ordre stable après coup.
  text = text.replace(/\b[0-9a-z]{14}\b/g, (m) => {
    if (!seen.has(m)) seen.set(m, 'ID' + seen.size);
    return seen.get(m);
  });
  text = text.replace(/\b17\d{11}\b/g, '"NOW"');
  // Recherche de champs parasites dans les objets stockés.
  const stray = [];
  const walk = (v, p) => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, p + '[' + i + ']'));
    if (v && typeof v === 'object') {
      for (const k of Object.getOwnPropertyNames(v)) {
        if (['__proto__', 'constructor', 'prototype', 'champFutur'].includes(k)) stray.push(p + '.' + k);
        walk(v[k], p + '.' + k);
      }
    }
  };
  walk({ books: s.books, highlights: s.highlights, concepts: s.concepts, maps: s.maps, arguments: s.arguments, studies: s.studies, plans: s.plans, drafts: s.drafts, cards: s.cards, workspaces: s.workspaces, groups: s.groups, wsItems: s.wsItems }, '');
  return { text, stray, polluted: ({}).polluted === true, counts: { books: s.books.length, highlights: s.highlights.length, maps: Object.keys(s.maps).length } };
};

const results = {};
for (const [i, mode] of ['clean', 'extras', 'bad', 'top'].entries()) {
  await withApp(5941 + i, async (page) => {
    await page.evaluate(PAGE);
    const r = await page.evaluate(RICH, { mode, epub: b64('fixtures/discours.epub'), docx: b64('fixtures/discours.docx'), png: b64('fixtures/cover.png') });
    results[mode] = r;
  });
}
const stray = (m) => results[m].stray ?? ['(paquet refusé : ' + results[m].error + ')'];
const parse = (m) => JSON.parse(results[m].text);
ok('paquet riche (tous les types, tous les champs) : importé', !results.clean.error && results.clean.counts.books === 4 && results.clean.counts.highlights === 3 && results.clean.counts.maps === 3, results.clean.error ?? results.clean.counts);
dump('rich-clean.json', results.clean.text);
const c = parse('clean');
const book = (t) => c.books.find((b) => b.title === t);
ok('champs légitimes conservés : livre (readingSync, isbn, video, pages, édition)', book('Discours').readingSync === 'livres' && book('Papier').isbn === '9782070360024' && book('Papier').paper === true && book('Vidéo').video.chapters[0].t === 'Début' && book('Photos').pages.length === 2 && book('Discours').edition.pageOffset === 3);
ok('champs légitimes conservés : carte (doc, kind, portal, viewport, zones, centralId, w/h, strength, note)', (() => {
  const m = c.maps.map((x) => x.m).find((x) => x.title === 'Carte du livre');
  const n1 = m.nodes.find((n) => n.text === 'noeud');
  return n1.doc.kind === 'draft' && n1.kind === 'question' && n1.folded === true && n1.collapsed === true && n1.w === 100 && !!n1.portal && m.viewport.zoom === 1.5 && m.zones[0].hiddenNodeIds[0] === 'n2' && m.centralId === 'n1' && m.edges[0].strength === 2 && m.edges[0].note === 'pourquoi' && m.nodes[1].doc.kind === 'book';
})());
ok('champs légitimes conservés : extrait (plain, anchors), plan (status, goal, progress), écrit, carte de révision', c.highlights.some((h) => h.plain === true) && c.highlights.some((h) => h.anchor.kind === 'pdf' && h.anchor.rects.length === 1) && c.plans[0].parts[0].status === 'draft' && c.plans[0].parts[0].goal === 500 && c.plans[0].introProgress.goal === 100 && c.plans[0].pendingRenames && c.drafts[0].wordGoal === 800 && c.drafts[0].outline.length === 1 && c.cards[0].suspended === true && c.cards[0].kind === 'citation');

ok('champs inconnus et noms réservés partout : le paquet est importé', !results.extras.error, results.extras.error ?? '');
ok('… rien d’inconnu n’est conservé (ni champFutur, ni __proto__, ni constructor, ni prototype)', stray('extras').length === 0, stray('extras').slice(0, 5));
ok('… aucune pollution de prototype', results.extras.polluted === false);
ok('champs inconnus au niveau des enregistrements seulement : importé, rien d’inconnu conservé, même résultat', !results.top.error && stray('top').length === 0 && results.top.text === results.clean.text, stray('top').slice(0, 6));
ok('… résultat identique à celui du paquet sans champ superflu', results.extras.text === results.clean.text);
dump('rich-extras.json', results.extras.text ?? '');


ok('valeurs invalides (isbn, readingSync, video/paper hors type, kind, doc, centralId, strength, status, goal, plain…) : importé', !results.bad.error, results.bad.error ?? '');
if (!results.bad.error) {
  const bd = parse('bad');
  const b0 = bd.books.find((b) => b.title === 'Discours');
  const m = bd.maps.map((x) => x.m).find((x) => x.title === 'Carte du livre');
  ok('… livre : isbn invalide, readingSync inconnu, video et paper hors type retirés', b0.isbn === undefined && b0.readingSync === undefined && b0.video === undefined && b0.paper === undefined && bd.books.find((b) => b.title === 'Papier').isbn === undefined);
  ok('… carte : kind inconnu, doc invalide, collapsed non booléen, strength, centralId retirés', m.nodes[0].kind === undefined && m.nodes[0].doc === undefined && m.nodes[1].doc === undefined && m.nodes[1].kind === undefined && m.nodes[1].collapsed === undefined && m.edges[0].strength === undefined && m.centralId === undefined && m.kind === 'book');
  ok('… plan : status et goal invalides retirés ; concept : lien de type inconnu → « proche » ; plain non booléen retiré', bd.plans[0].parts[0].status === undefined && bd.plans[0].parts[0].goal === undefined && bd.concepts.find((x) => x.name === 'Raison').links[0].kind === 'proche' && bd.highlights[0].plain !== 'yes');
}

console.log(`\n${passed} vérifications passées.`);
