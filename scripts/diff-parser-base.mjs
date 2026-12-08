// Contrôle différentiel des analyseurs : sur des fichiers LÉGITIMES (fixtures du dépôt, livres de
// fixtures-books.mjs, gros échantillons de parser-dos-samples.mjs, variantes HTML / EPUB réalistes), la
// sortie de parseBook (HTML des chapitres, texte, libellés, sommaire, pages, langue), d'extractMetadata
// et de merge3 doit être identique à l'octet près entre une révision de référence et l'arbre de travail.
//
// Lancer : timeout 900 node scripts/diff-parser-base.mjs <réf git>   (ex. la révision d'avant un correctif)
// Les analyseurs de la référence sont copiés temporairement à côté des actuels (*.__diffbase.ts).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import JSZip from 'jszip';
import { epub, fixtureSamples, legitSamples, OPF, XH } from './parser-dos-samples.mjs';
import { epubFrench, epubLong, epubPlain, epubPrinted } from './fixtures-books.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = Number(process.env.PARSER_DIFF_PORT) || 5912;
const REF = process.argv[2];
if (!REF) {
  console.log('usage : node scripts/diff-parser-base.mjs <réf git>');
  process.exit(2);
}
const MODULES = {
  parse: 'src/features/reader/html/parse.ts',
  meta: 'src/features/library/metadata.ts',
  merge: 'src/features/collab/docxMerge.ts',
};
const BASE = {};
for (const [k, rel] of Object.entries(MODULES)) {
  BASE[k] = rel.replace(/\.ts$/, '.__diffbase.ts');
  fs.writeFileSync(path.join(ROOT, BASE[k]), execFileSync('git', ['show', `${REF}:${rel}`], { cwd: ROOT }));
}
const cleanup = () => Object.values(BASE).forEach((f) => fs.rmSync(path.join(ROOT, f), { force: true }));
process.on('exit', cleanup);

// ── Variantes légitimes qui exercent les cas limites des correctifs ──
const item = (id, href, extra = '') => `<item id="${id}" href="${href}" media-type="application/xhtml+xml"${extra}/>`;
async function variants() {
  const out = [];
  const add = (name, format, data) => out.push({ name, format, data });
  // page-list NCX (pageTarget), ancres dupliquées, <a name>, fragment encodé, CDATA avant les ancres
  {
    let body = '<h1>Titre</h1><![CDATA[ texte CDATA ]]>';
    for (let i = 0; i < 300; i++) body += `<p id="p${i}">Paragraphe ${i} <b>gras</b> <a name="n${i}">ancre</a> <span id="p${i}">dup</span></p>`;
    body += '<p id="é">accent</p>';
    let pts = '';
    for (let i = 0; i < 300; i += 3) pts += `<pageTarget type="normal" value="${i}"><navLabel><text>${i + 1}</text></navLabel><content src="c.xhtml#${i % 2 ? 'p' : 'n'}${i}"/></pageTarget>`;
    pts += '<pageTarget value="x"><navLabel><text>Z</text></navLabel><content src="c.xhtml#%C3%A9"/></pageTarget><pageTarget value="y"><navLabel><text>absent</text></navLabel><content src="c.xhtml#nope"/></pageTarget>';
    const ncx = `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap><navPoint id="a"><navLabel><text>C</text></navLabel><content src="c.xhtml"/></navPoint></navMap><pageList>${pts}</pageList></ncx>`;
    add('EPUB page-list NCX, ancres dupliquées, CDATA', 'epub', await epub(OPF(item('c', 'c.xhtml') + '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>', '<itemref idref="c"/>').replace('<spine>', '<spine toc="ncx">'), { 'c.xhtml': XH(body), 'toc.ncx': ncx }));
  }
  // repères pagebreak (epub:type, role, sans libellé, libellé par l'id) dans plusieurs chapitres
  {
    const files = {};
    let items = '';
    let spine = '';
    for (let c = 0; c < 5; c++) {
      let body = `<h2>Partie ${c}</h2>`;
      for (let i = 0; i < 40; i++) body += `<p>Texte ${c}.${i} <span epub:type="pagebreak" id="page_${c * 40 + i}"/>suite <span role="doc-pagebreak" aria-label="p. ${i}"></span><span epub:type="pagebreak" title=""></span></p>`;
      files[`c${c}.xhtml`] = XH(body);
      items += item('c' + c, `c${c}.xhtml`);
      spine += `<itemref idref="c${c}"/>`;
    }
    add('EPUB repères pagebreak variés', 'epub', await epub(OPF(items, spine), files));
  }
  // spine répété avec titres (tocFromHeadings), images et liens internes
  {
    const png = fs.readFileSync(path.join(ROOT, 'fixtures/cover.png'));
    const files = { 'a.xhtml': XH('<h1>Un</h1><p>Avant <img src="img/i.png" alt=""/> <a href="b.xhtml#x">lien</a></p><h2>Sous</h2>'), 'b.xhtml': XH('<h1 id="x">Deux</h1><p>Texte</p>'), 'img/i.png': png };
    add('EPUB spine répété (titres, image, liens)', 'epub', await epub(OPF(item('a', 'a.xhtml') + item('b', 'b.xhtml') + '<item id="i" href="img/i.png" media-type="image/png"/>', '<itemref idref="a"/><itemref idref="b"/><itemref idref="a"/><itemref idref="b"/><itemref idref="a"/>'), files));
  }
  // chapitres en text/html (pas XHTML) avec scripts, commentaires, SVG, noscript, balises préfixées
  {
    const h = `<!DOCTYPE html><html lang="fr"><head><title>H</title><script>if (a<b) { x = "<div>"; }</script><style>p > b { color: red }</style></head><body><!-- commentaire --><!--> <p>vide</p><!-- a --!><p>après</p><p class="MsoNormal">Word<o:p></o:p></p><svg><title>t</title><style>x{}</style><text>svg</text></svg><noscript><p>ns</p></noscript><math><mi>x</mi></math><p title="a > b">q</p><![CDATA[x]]><p>fin</p></body></html>`;
    add('EPUB chapitre text/html (scripts, commentaires, SVG)', 'epub', await epub(OPF('<item id="c" href="c.html" media-type="text/html"/>', '<itemref idref="c"/>'), { 'c.html': h }));
    add('HTML (scripts, commentaires, SVG, Word)', 'html', Buffer.from(h));
  }
  // XHTML mal formé (<br> sans « / », « & » nu) relu en HTML
  add('EPUB XHTML mal formé', 'epub', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'), { 'c.xhtml': XH('<p>Tom & Jerry<br>ligne<br>ligne</p>'.repeat(1500)) }));
  // HTML avec balises <html>/<body> parasites ordinaires (documents collés)
  add('HTML documents collés', 'html', Buffer.from('<html lang="fr"><body><h1>A</h1><p>x</p></body></html><html dir="ltr"><body class="c"><h1>B</h1><p>y</p></body></html>'));
  // Markdown avec HTML en ligne
  add('Markdown avec HTML', 'md', Buffer.from('# Titre\n\nTexte *gras* <span title="a > b">s</span>\n\n<!-- note -->\n\n## Deux\n\n- a\n- b\n'));
  // DOCX légitime réécrit (notes, styles) : fixture recompressée
  {
    const z = await JSZip.loadAsync(fs.readFileSync(path.join(ROOT, 'fixtures/discours.docx')));
    add('DOCX recompressé', 'docx', await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  }
  return out;
}

const PAGE_FNS = `
window.__diff = {
  dec(b64) { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u.buffer; },
  async parse(b64, format, mod) {
    const p = await import(mod);
    try {
      const r = await p.parseBook({ id: 'x', format, fileName: 'source.' + format, title: 'Livre', author: '', size: 0 }, this.dec(b64));
      const blobs = new Map();
      const norm = (s) => s.replace(/blob:[^"'\\s)]+/g, (u) => { if (!blobs.has(u)) blobs.set(u, 'blob#' + blobs.size); return blobs.get(u); });
      const s = JSON.stringify({ chapters: r.chapters.map((c) => ({ html: norm(c.el.outerHTML), text: c.text, label: c.label, path: c.path })), toc: r.toc, pages: r.pages, urls: r.urls.length, lang: r.lang });
      for (const u of r.urls) URL.revokeObjectURL(u);
      return { s, n: r.chapters.length, toc: r.toc.length, pages: r.pages.length };
    } catch (e) {
      return { s: JSON.stringify({ err: String(e && e.message || e), reader: e instanceof p.ReaderError }) };
    }
  },
  async compare(b64, format, a, b) {
    const x = await this.parse(b64, format, a);
    const y = await this.parse(b64, format, b);
    let at = -1;
    if (x.s !== y.s) { at = 0; while (x.s[at] === y.s[at]) at++; }
    return { same: x.s === y.s, len: x.s.length, n: y.n, toc: y.toc, pages: y.pages, at, a: at >= 0 ? x.s.slice(Math.max(0, at - 80), at + 80) : '', b: at >= 0 ? y.s.slice(Math.max(0, at - 80), at + 80) : '', err: y.n === undefined ? y.s.slice(0, 200) : '' };
  },
  async meta(b64, name, a, b) {
    const ma = await import(a), mb = await import(b);
    const x = JSON.stringify(await ma.extractMetadata({ name, data: this.dec(b64) }));
    const y = JSON.stringify(await mb.extractMetadata({ name, data: this.dec(b64) }));
    return { same: x === y, x: x.slice(0, 200), y: y.slice(0, 200) };
  },
  async merge(a, b, seed, count) {
    const ma = await import(a), mb = await import(b);
    let s = seed;
    const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
    const W = 'la raison le jugement une idée claire et distincte le doute conduit esprit vers vérité car il faut une fois en sa vie défaire toutes opinions reçues'.split(' ');
    const sentence = () => Array.from({ length: 4 + Math.floor(rnd() * 20) }, () => W[Math.floor(rnd() * W.length)]).join(' ');
    const edit = (arr) => {
      const out = arr.slice();
      const k = Math.floor(rnd() * Math.max(1, out.length / 8));
      for (let e = 0; e < k; e++) {
        const i = Math.floor(rnd() * out.length);
        const r = rnd();
        if (r < 0.4) out[i] = out[i] + ' ' + W[Math.floor(rnd() * W.length)];
        else if (r < 0.6) out.splice(i, 1);
        else if (r < 0.85) out.splice(i, 0, sentence());
        else out[i] = sentence();
      }
      return out;
    };
    let diffs = 0;
    const first = [];
    for (let t = 0; t < count; t++) {
      const n = 5 + Math.floor(rnd() * (t % 10 === 0 ? 900 : 150));
      const base = Array.from({ length: n }, sentence);
      const blk = (x) => ({ xml: '<w:p>' + x + '</w:p>', text: x });
      const mine = edit(base).map(blk);
      const theirs = edit(base).map(blk);
      for (const B of [base, null]) {
        const x = JSON.stringify(ma.merge3(B, mine, theirs));
        const y = JSON.stringify(mb.merge3(B, mine, theirs));
        if (x !== y) { diffs++; if (first.length < 3) first.push({ t, n, base: !!B }); }
      }
    }
    return { diffs, first };
  },
};`;

const server = await createServer({ root: ROOT, cacheDir: path.join(os.tmpdir(), `marginalia-vite-${PORT}`), server: { port: PORT, strictPort: true, hmr: false }, logLevel: 'error' });
await server.listen();
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox', '--js-flags=--max-old-space-size=4096'] });
let same = 0;
let differ = 0;
try {
  const page = await browser.newPage();
  await page.addInitScript(PAGE_FNS);
  page.on('pageerror', (e) => console.log('   [pageerror]', String(e.message).slice(0, 160)));
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });
  const books = [
    ...fixtureSamples(),
    { name: 'fixtures-books epubFrench', format: 'epub', data: await epubFrench() },
    { name: 'fixtures-books epubLong', format: 'epub', data: await epubLong() },
    { name: 'fixtures-books epubLong (shy)', format: 'epub', data: await epubLong({ shy: true }) },
    { name: 'fixtures-books epubPrinted', format: 'epub', data: await epubPrinted() },
    { name: 'fixtures-books epubPrinted sans page-list', format: 'epub', data: await epubPrinted({ pageList: false }) },
    { name: 'fixtures-books epubPlain', format: 'epub', data: await epubPlain() },
    ...(await legitSamples()),
    ...(await variants()),
  ];
  console.log(`parseBook : référence ${REF} contre l'arbre de travail`);
  for (const b of books) {
    const r = await page.evaluate(([b64, f, x, y]) => window.__diff.compare(b64, f, x, y), [b.data.toString('base64'), b.format, '/' + BASE.parse, '/' + MODULES.parse]);
    if (r.same) same++;
    else differ++;
    console.log(`${r.same ? '  =' : '  ≠'} ${b.name} — ${r.n !== undefined ? `${r.n} ch., ${r.toc} somm., ${r.pages} p.` : r.err}, ${(r.len / 1024).toFixed(0)} Ko sérialisés${r.same ? '' : `\n      réf : …${r.a}…\n      new : …${r.b}…`}`);
  }
  console.log('extractMetadata');
  const metas = [
    ['discours.html', fs.readFileSync(path.join(ROOT, 'fixtures/discours.html'))],
    ['discours.epub', fs.readFileSync(path.join(ROOT, 'fixtures/discours.epub'))],
    ['discours.md', fs.readFileSync(path.join(ROOT, 'fixtures/discours.md'))],
    ['discours.docx', fs.readFileSync(path.join(ROOT, 'fixtures/discours.docx'))],
    ...books.filter((b) => b.format === 'html' || b.format === 'epub').map((b, i) => [`echantillon-${i}.${b.format}`, b.data]),
  ];
  for (const [name, data] of metas) {
    const r = await page.evaluate(([b64, n, x, y]) => window.__diff.meta(b64, n, x, y), [data.toString('base64'), name, '/' + BASE.meta, '/' + MODULES.meta]);
    if (r.same) same++;
    else differ++;
    console.log(`${r.same ? '  =' : '  ≠'} ${name} — ${r.y}${r.same ? '' : ` (réf : ${r.x})`}`);
  }
  console.log('merge3 : 400 fusions aléatoires (base connue et inconnue)');
  const m = await page.evaluate(([x, y]) => window.__diff.merge(x, y, 20261208, 400), ['/' + BASE.merge, '/' + MODULES.merge]);
  if (m.diffs) differ++;
  else same++;
  console.log(`${m.diffs ? '  ≠' : '  ='} ${m.diffs} différence(s) sur 800 fusions ${m.diffs ? JSON.stringify(m.first) : ''}`);
} finally {
  await browser.close();
  await server.close();
  cleanup();
}
console.log(`\n${same} identiques, ${differ} différents`);
process.exit(differ ? 1 : 0);
