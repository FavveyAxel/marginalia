// Échantillons des tests de déni de service des analyseurs (scripts/test-parser-dos.mjs,
// scripts/diff-parser-base.mjs) : fichiers hostiles fabriqués en code (petits fichiers qui figeaient
// l'onglet) et gros fichiers légitimes qui doivent continuer de s'ouvrir à l'identique.
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const gen = (z) => z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
const fx = (n) => fs.readFileSync(path.join(ROOT, 'fixtures', n));

export const XH = (body, head = '<title>t</title>') =>
  `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="fr"><head>${head}</head><body>${body}</body></html>`;
export const OPF = (items, spine, meta = '<dc:title>t</dc:title>') =>
  `<?xml version="1.0"?><package version="3.0" xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/">${meta}</metadata><manifest>${items}</manifest><spine>${spine}</spine></package>`;

/** EPUB minimal : OPF (texte brut) et fichiers sous EPUB/. */
export async function epub(opf, files = {}) {
  const z = new JSZip();
  z.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  z.file('META-INF/container.xml', `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  z.file('EPUB/content.opf', opf);
  for (const [k, v] of Object.entries(files)) z.file('EPUB/' + k, v);
  return gen(z);
}
const item = (id, href, extra = '') => `<item id="${id}" href="${href}" media-type="application/xhtml+xml"${extra}/>`;
const NAV_ITEM = item('nav', 'nav.xhtml', ' properties="nav"');

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
async function docxWith(documentXml) {
  const z = await JSZip.loadAsync(fx('discours.docx'));
  z.file('word/document.xml', documentXml);
  return gen(z);
}

const WORDS = 'la raison le jugement la volonté une idée claire et distincte le doute méthodique conduit l’esprit vers la vérité car il faut une fois en sa vie se défaire de toutes les opinions reçues'.split(' ');
const words = (n, seed) => Array.from({ length: n }, (_, i) => WORDS[(i * 7 + seed * 13) % WORDS.length]).join(' ');

// ── Fichiers hostiles ────────────────────────────────────────
// kind 'book' : parseBook(format) ; 'meta' : extractMetadata(nom) ; 'merge' : merge3 sur N paragraphes.
export async function hostileSamples() {
  const out = [];
  const add = (finding, name, kind, data, extra = {}) => out.push({ finding, name, kind, data, ...extra });
  const html = (s) => Buffer.from(s);
  const DIVS = '<div>'.repeat(50000) + 'x';

  // F2 : spine qui renvoie N fois au même gros chapitre
  {
    const ch = XH(('<p>' + 'mot '.repeat(2000) + '</p>').repeat(25)); // ~200 Ko
    add('F2', 'spine : 1 500 renvois vers un chapitre de 200 Ko', 'book', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'.repeat(1500)), { 'c.xhtml': ch }), { format: 'epub' });
    const small = XH(('<p>' + 'mot '.repeat(500) + '</p>').repeat(15)); // ~30 Ko
    add('F2', 'spine : 9 000 renvois vers un chapitre de 30 Ko', 'book', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'.repeat(9000)), { 'c.xhtml': small }), { format: 'epub' });
    add('F2', 'spine : 12 000 renvois (au-delà du plafond)', 'book', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'.repeat(12000)), { 'c.xhtml': XH('<p>x</p>') }), { format: 'epub' });
  }

  // F3 : contournements de la garde de profondeur
  const f3 = {
    'balise préfixée <x:title> + 50 000 <div>': '<html><body><x:title>' + DIVS,
    '<noscript> + 50 000 <div>': '<html><body><noscript>' + DIVS,
    '<x:title> + <p><b class> × 10 000': '<html><body><x:title>' + '<p><b class="x">y'.repeat(10000),
    '<svg><style> + 50 000 <div> + </style>': '<html><body><svg><style>' + DIVS + '</style>',
    '<![CDATA[ hors SVG + 50 000 <div>': '<html><body><![CDATA[x>' + DIVS + ']]>',
    'commentaire vide <!--> + 50 000 <div>': '<html><body><!-->' + DIVS + '-->',
    'commentaire fermé par --!> + 50 000 <div>': '<html><body><!-- a --!>' + DIVS + '-->',
    '« > » entre guillemets + <!-- + 50 000 <div>': '<html><body><div title="x><!--">' + DIVS + '-->',
    '<style"x> (pas un <style>) + 50 000 <div>': '<html><body><style"x>' + DIVS + '</style>',
    '<x:p> × 50 000': '<html><body>' + '<x:p>'.repeat(50000) + 'x',
    '<x:br> × 50 000': '<html><body>' + '<x:br>'.repeat(50000) + 'x',
    '<x:html> × 50 000': '<html><body>' + '<x:html>'.repeat(50000) + 'x',
    '<style> non fermé + 50 000 <div>': '<html><body><style>' + DIVS,
    '<select><xmp> + 50 000 <div> + </xmp>': '<html><body><select><xmp>' + DIVS + '</xmp>',
    '900 <div> + 200 000 </x> orphelines': '<html><body>' + '<div>'.repeat(900) + '</x>'.repeat(200000),
    '900 <div> + 100 000 <section>': '<html><body>' + '<div>'.repeat(900) + '<section></section>'.repeat(100000),
  };
  // algorithme d'adoption : <a> jamais fermé puis liens dans des listes (sommaire mutilé par le fuzzing)
  f3['lien non fermé + 3 000 listes à liens (adoption)'] = '<html><body>' + '<a charset="x"/><nav><ol><li><a href="#">t</a><ol><li>x'.repeat(3000);
  for (const [name, s] of Object.entries(f3)) add('F3', 'HTML ' + name, 'book', html(s), { format: 'html' });
  add('F3', 'EPUB chapitre XHTML <x:title> + 50 000 <div>', 'book', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'), { 'c.xhtml': XH('<x:title>' + DIVS) }), { format: 'epub' });
  {
    // OPF dupliqué (XML mal formé, relu en HTML) : 3 Mo d'<item/> jamais fermés et de balises fermantes
    let items = '';
    for (let i = 0; i < 30; i++) items += item('c' + i, 'c.xhtml');
    const one = OPF(items, '<itemref idref="c0"/>');
    add('F3', 'EPUB OPF dupliqué de 3 Mo (relu en HTML)', 'book', await epub(one.repeat(Math.ceil(3e6 / one.length)), { 'c.xhtml': XH('<p>x</p>') }), { format: 'epub' });
  }

  // F4 : balises <html> / <body> parasites (fusion d'attributs quadratique)
  {
    const tags = (t) => '<html><body><p>Texte</p>' + Array.from({ length: 70000 }, (_, i) => `<${t} a${i}="b">`).join('');
    add('F4', 'HTML 70 000 <html aN> (1,2 Mo)', 'book', html(tags('html')), { format: 'html' });
    add('F4', 'HTML 70 000 <body aN> (1,2 Mo)', 'book', html(tags('body')), { format: 'html' });
    add('F4', 'Markdown 70 000 <html aN>', 'book', html('# T\n\nTexte\n\n' + Array.from({ length: 70000 }, (_, i) => `<html a${i}="b">`).join('')), { format: 'md' });
    add('F4', 'métadonnées HTML 70 000 <html aN>', 'meta', html(tags('html')), { file: 'x.html' });
    add('F4', 'métadonnées HTML 70 000 <body aN>', 'meta', html(tags('body')), { file: 'x.html' });
    add('F4', 'métadonnées HTML <head> de 70 000 <html aN>', 'meta', html('<html><head><title>T</title>' + Array.from({ length: 70000 }, (_, i) => `<html a${i}="b">`).join('') + '</head><body>x</body></html>'), { file: 'x.html' });
    const css = 'p { margin: 0 auto; color: #1a1a1a; }\n'.repeat(20);
    const chunk = `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8" /><meta name="author" content="R" /><title>T</title><style>${css}`;
    add('F4', 'HTML 4 Mo d’en-têtes <style> répétés', 'book', html(chunk.repeat(Math.ceil(4.1e6 / chunk.length)) + '</style></head><body><p>x</p></body></html>'), { format: 'html' });
    // feuille de style aux accolades imbriquées par milliers (cases-html/CRASH.html : 7 000 niveaux)
    const deepCss = '<style>' + 'a {\n'.repeat(7000) + '</style>';
    add('F4', 'HTML <style> de 7 000 accolades imbriquées', 'book', html(`<html><head>${deepCss}</head><body><p>x</p></body></html>`), { format: 'html' });
    add('F4', 'métadonnées HTML <style> de 7 000 accolades', 'meta', html(`<html><head><title>T</title>${deepCss}</head><body><p>x</p></body></html>`), { file: 'x.html' });
    add('F4', 'EPUB chapitre XHTML <style> de 7 000 accolades', 'book', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'), { 'c.xhtml': XH('<p>x</p>', `<title>t</title>${deepCss}`) }), { format: 'epub' });
    add('F4', 'EPUB sommaire XHTML <style> de 7 000 accolades', 'book', await epub(OPF(item('c', 'c.xhtml') + NAV_ITEM, '<itemref idref="c"/>'), { 'c.xhtml': XH('<p>x</p>'), 'nav.xhtml': XH('<nav epub:type="toc"><ol><li><a href="c.xhtml">C</a></li></ol></nav>', `<title>t</title>${deepCss}`) }), { format: 'epub' });
  }

  // R1 : commentaires en masse (fin « --!> » cherchée jusqu'au bout du fichier à chaque « <!-- » : 400 Ko, 32 s)
  {
    const cm = '<p>' + '<!---->x'.repeat(50000);
    add('R1', 'HTML 50 000 commentaires vides (400 Ko)', 'book', html(cm), { format: 'html', expect: { chapters: 1 } });
    add('R1', 'HTML 100 000 commentaires sans « --!> » (2 Mo)', 'book', html('<p>' + '<!-- section -->x'.repeat(100000)), { format: 'html', expect: { chapters: 1 } });
    add('R1', 'HTML 100 000 commentaires fermés par « --!> » (2 Mo)', 'book', html('<p>' + '<!-- section --!>x'.repeat(100000)), { format: 'html', expect: { chapters: 1 } });
    add('R1', 'métadonnées HTML 50 000 commentaires vides', 'meta', html(cm), { file: 'x.html' });
    add('R1', 'EPUB chapitre text/html à 100 000 commentaires', 'book', await epub(OPF('<item id="c" href="c.html" media-type="text/html"/>', '<itemref idref="c"/>'), { 'c.html': '<p>' + '<!-- c -->x'.repeat(100000) }), { format: 'epub', expect: { chapters: 1 } });
  }

  // R2 : éléments du livre entier (chapitres répétés ou distincts à 450 000 éléments vides)
  {
    const heavy = (k) => XH(`<p id="h${k}"><hr/>` + '<i></i>'.repeat(450000) + '</p>');
    add('R2', 'spine : 50 renvois vers un chapitre de 450 000 éléments', 'book', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'.repeat(50)), { 'c.xhtml': heavy(0) }), { format: 'epub' });
    add('R2', 'spine : 10 000 renvois vers un chapitre de 450 000 éléments', 'book', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'.repeat(10000)), { 'c.xhtml': heavy(0) }), { format: 'epub' });
    let items = '';
    let spine = '';
    const files = {};
    for (let k = 0; k < 20; k++) {
      items += item('c' + k, `c${k}.xhtml`);
      spine += `<itemref idref="c${k}"/>`;
      files[`c${k}.xhtml`] = heavy(k);
    }
    add('R2', '20 chapitres distincts de 450 000 éléments', 'book', await epub(OPF(items, spine), files), { format: 'epub' });
    add('R2', 'spine : 9 000 renvois vers un chapitre de 400 éléments', 'book', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'.repeat(9000)), { 'c.xhtml': XH('<p>x' + '<b>y</b>'.repeat(399) + '</p>') }), { format: 'epub' });
  }

  // F5 : XML mal formé dans un DOCX ouvert comme livre (xmldom de mammoth)
  {
    const hdr = `<?xml version="1.0" encoding="UTF-8"?><w:document ${W}><w:body>`;
    add('F5', 'DOCX 32 000 « <!-- » non fermés', 'book', await docxWith(hdr + '<!--'.repeat(32000)), { format: 'docx' });
    add('F5', 'DOCX 32 000 <w:p> non fermés', 'book', await docxWith(hdr + '<w:p>'.repeat(32000)), { format: 'docx' });
    // mêmes reproducteurs combinés aux écarts désormais tolérés (préfixe non déclaré, contrôles, blancs en tête)
    const bare = `<?xml version="1.0" encoding="UTF-8"?><w:document><w:body>`;
    add('F5', 'DOCX préfixe non déclaré + 32 000 « <!-- » non fermés', 'book', await docxWith(bare + '<!--'.repeat(32000)), { format: 'docx' });
    add('F5', 'DOCX préfixe non déclaré + 32 000 <w:p> non fermés', 'book', await docxWith(bare + '<w:p>'.repeat(32000)), { format: 'docx' });
    add('F5', 'DOCX contrôles + blancs en tête + 32 000 « <!-- »', 'book', await docxWith('\n ' + hdr + '<w:p><w:r><w:t>a\u000Bb&#x0B;</w:t></w:r></w:p>' + '<!--'.repeat(32000)), { format: 'docx' });
    add('F5', 'DOCX « <!-\u000B- » × 32 000 (le remplaçant ne forme pas de commentaire)', 'book', await docxWith(hdr + '<!-\u000B-'.repeat(32000) + '</w:body></w:document>'), { format: 'docx' });
    add('F5', 'DOCX 20 000 préfixes non déclarés distincts', 'book', await docxWith(bare + Array.from({ length: 20000 }, (_, i) => `<p${i}:x/>`).join('') + '</w:body></w:document>'), { format: 'docx' });
  }

  // F8 : page-list, pagebreak, sommaire × chapitres
  {
    const n = 20000;
    let body = '';
    let li = '';
    for (let i = 0; i < n; i++) {
      body += `<p id="a${i}">mot mot mot mot</p>`;
      li += `<li><a href="c.xhtml#a${i}">${i}</a></li>`;
    }
    const nav = XH(`<nav epub:type="toc"><ol><li><a href="c.xhtml">C</a></li></ol></nav><nav epub:type="page-list"><ol>${li}</ol></nav>`);
    add('F8', 'EPUB page-list de 20 000 repères', 'book', await epub(OPF(item('c', 'c.xhtml') + NAV_ITEM, '<itemref idref="c"/>'), { 'c.xhtml': XH(body), 'nav.xhtml': nav }), { format: 'epub', expect: { pages: n } });
    let pb = '';
    for (let i = 0; i < n; i++) pb += `<p>mot mot</p><span epub:type="pagebreak" id="p${i}" title="${i}"/>`;
    add('F8', 'EPUB 20 000 repères pagebreak', 'book', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'), { 'c.xhtml': XH(pb) }), { format: 'epub', expect: { pages: n } });
    // (6 000 chapitres : l'analyse, linéaire, de 6 000 documents prend à elle seule ~2,5 s, d'où le plafond
    // propre à ce cas ; le cas 2 000 × 100 000 isole le coût sommaire × chapitres sous les 2 s.)
    for (const [chs, m, limit] of [[6000, 40000, 4000], [2000, 100000, undefined]]) {
      let items = '';
      let spine = '';
      const files = {};
      for (let i = 0; i < chs; i++) {
        items += item('c' + i, `c${i}.xhtml`);
        spine += `<itemref idref="c${i}"/>`;
        files[`c${i}.xhtml`] = XH(`<p>c${i}</p>`);
      }
      let tl = '';
      for (let i = 0; i < m; i++) tl += `<li><a href="c${i % chs}.xhtml">L${i}</a></li>`;
      files['nav.xhtml'] = XH(`<nav epub:type="toc"><ol>${tl}</ol></nav>`);
      add('F8', `EPUB ${chs} chapitres × sommaire de ${m} entrées`, 'book', await epub(OPF(items + NAV_ITEM, spine), files), { format: 'epub', expect: { chapters: chs, toc: m }, limit });
    }
  }

  // F9 : fusion à trois d'un écrit reçu d'un pair
  add('F9', 'fusion : 2 000 paragraphes tous différents', 'merge', null, { n: 2000 });
  add('F9', 'fusion : 5 000 paragraphes tous différents', 'merge', null, { n: 5000 });
  add('F9', 'fusion sans base : 3 000 paragraphes tous différents', 'merge', null, { n: 3000, noBase: true });
  return out;
}

// ── Fichiers légitimes (gros mais réels) ─────────────────────

/** EPUB de 400 chapitres, sommaire de 5 000 entrées, page-list de 3 000 repères, NCX en double. */
export async function bigEpub({ chapters = 400, toc = 5000, pages = 3000 } = {}) {
  const files = {};
  let items = '';
  let spine = '';
  const perChapterToc = Math.ceil((toc - chapters) / chapters);
  let subCount = 0;
  const perChapterPages = Math.ceil(pages / chapters);
  const tocLi = [];
  const pageLi = [];
  const ncxPts = [];
  for (let c = 0; c < chapters; c++) {
    let body = `<h1>Chapitre ${c + 1}</h1>`;
    for (let s = 0; s < perChapterToc; s++) {
      body += `<h2 id="s${s}">Section ${c + 1}.${s + 1}</h2>`;
      for (let p = 0; p < 3; p++) {
        const k = s * 3 + p;
        if (k < perChapterPages) body += `<span epub:type="pagebreak" id="pg${k}" title="${c * perChapterPages + k + 1}"/>`;
        body += `<p>${words(60, c * 31 + k)} <em>${words(4, k)}</em> ${words(30, c + k)}.</p>`;
      }
    }
    files[`ch${c}.xhtml`] = XH(body, `<title>Chapitre ${c + 1}</title>`);
    items += item(`ch${c}`, `ch${c}.xhtml`);
    spine += `<itemref idref="ch${c}"/>`;
    const sub = [];
    for (let s = 0; s < perChapterToc && subCount < toc - chapters; s++, subCount++) sub.push(`<li><a href="ch${c}.xhtml#s${s}">Section ${c + 1}.${s + 1}</a></li>`);
    tocLi.push(`<li><a href="ch${c}.xhtml">Chapitre ${c + 1}</a>${sub.length ? `<ol>${sub.join('')}</ol>` : ''}</li>`);
    for (let k = 0; k < perChapterPages && pageLi.length < pages; k++) pageLi.push(`<li><a href="ch${c}.xhtml#pg${k}">${c * perChapterPages + k + 1}</a></li>`);
    ncxPts.push(`<navPoint id="n${c}" playOrder="${c + 1}"><navLabel><text>Chapitre ${c + 1}</text></navLabel><content src="ch${c}.xhtml"/></navPoint>`);
  }
  files['nav.xhtml'] = XH(`<nav epub:type="toc"><ol>${tocLi.join('')}</ol></nav><nav epub:type="page-list"><ol>${pageLi.join('')}</ol></nav>`);
  files['toc.ncx'] = `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap>${ncxPts.join('')}</navMap></ncx>`;
  items += NAV_ITEM + '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>';
  return epub(OPF(items, spine, '<dc:title>Gros livre</dc:title><dc:language>fr</dc:language><dc:creator>A</dc:creator>').replace('<spine>', '<spine toc="ncx">'), files);
}

export async function legitSamples() {
  const out = [];
  const add = (name, format, data, expect = {}) => out.push({ name, format, data, expect });
  // nombre d'entrées réel du sommaire : 400 chapitres + leurs sections, plafonné à 5 000
  add('EPUB 400 chapitres, sommaire 5 000, page-list 3 000', 'epub', await bigEpub(), { chapters: 400, toc: 5000, pages: 3000 });
  {
    // spine qui cite deux fois le même document (permis) : autant de chapitres que de renvois
    const files = { 'a.xhtml': XH('<h1>A</h1><p id="x">Texte A <img src="i.png" alt=""/></p>'), 'b.xhtml': XH('<h1>B</h1><p>Texte B</p>'), 'c.xhtml': XH('<p>Texte C</p>'), 'i.png': fx('cover.png') };
    const opf = OPF(item('a', 'a.xhtml') + item('b', 'b.xhtml') + item('c', 'c.xhtml') + '<item id="i" href="i.png" media-type="image/png"/>', '<itemref idref="a"/><itemref idref="b"/><itemref idref="a"/><itemref idref="c"/><itemref idref="c"/><itemref idref="a" linear="no"/>');
    add('EPUB spine avec documents répétés', 'epub', await epub(opf, files), { chapters: 5 });
  }
  {
    let body = '';
    for (let i = 0; body.length < 6e6; i++) body += `<p id="p${i}">${words(80, i)}</p>`;
    add('EPUB chapitre unique de 6 Mo', 'epub', await epub(OPF(item('c', 'c.xhtml'), '<itemref idref="c"/>'), { 'c.xhtml': XH(body) }), { chapters: 1 });
  }
  {
    // OPF mal formé (« & » nu), relu en HTML, avec 1 200 documents
    let items = '';
    let spine = '';
    const files = {};
    for (let i = 0; i < 1200; i++) {
      items += item('c' + i, `c${i}.xhtml`);
      spine += `<itemref idref="c${i}"/>`;
      files[`c${i}.xhtml`] = XH(`<p>Chapitre ${i}</p>`);
    }
    add('EPUB OPF mal formé (« & ») de 1 200 documents', 'epub', await epub(OPF(items, spine, '<dc:title>Tom & Jerry</dc:title>'), files), { chapters: 1200 });
  }
  {
    const doc = (t, lang) => `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8"><title>${t}</title><style>p{margin:0}</style></head><body class="b-${t}"><h1>${t}</h1><p>${words(40, t.length)}</p><noscript><p>Sans script</p></noscript><svg><title>figure</title><text>x</text></svg></body></html>`;
    add('HTML : trois documents concaténés', 'html', Buffer.from(doc('Un', 'fr') + doc('Deux', 'en') + doc('Trois', 'de')), { chapters: 3 });
  }
  {
    let body = '<!DOCTYPE html><html lang="fr"><head><title>Grand</title><script>for (var i=0;i<n;i++) if (a<b && c>d) x="<p>";</script></head><body>';
    for (let i = 0; body.length < 3e6; i++) body += `<h2>Partie ${i}</h2><div class="sec"><p title="a > b">${words(70, i)}</p><ul><li>${words(5, i)}<li>${words(6, i)}</ul><table><tr><td>a<td>b</table></div>`;
    add('HTML de 3 Mo (titres, listes, tableaux)', 'html', Buffer.from(body + '</body></html>'));
  }
  {
    // HTML « négligé » réel : mises en forme mal imbriquées autour de blocs (algorithme d'adoption)
    let body = '<html><head><title>N</title></head><body>';
    for (let i = 0; i < 1500; i++) {
      body += `<font face="Times"><p>${words(20, i)}</font><b><p>${words(8, i)}</b> suite</p>`;
      body += `<a href="#n${i}"><div>${words(6, i)}</a></div><p><i>${words(5, i)}<p>${words(5, i + 1)}</i></p>`;
      body += `<b><div>${words(4, i)}</div><div>${words(4, i + 2)}</div></b><ul><li><a href="#m${i}">${words(3, i)}<li>${words(3, i + 3)}</ul></a><span><blockquote>${words(4, i)}</span></blockquote>`;
    }
    add('HTML négligé (mises en forme mal imbriquées)', 'html', Buffer.from(body + '</body></html>'), { chapters: 1 });
  }
  // documents riches en commentaires : CMS (un commentaire avant et après chaque section), export Word (mso)
  add('HTML de CMS de 2 Mo (commentaires par section)', 'html', Buffer.from(cmsHtml(2e6)));
  add('HTML exporté de Word de 1 Mo (commentaires conditionnels mso)', 'html', Buffer.from(wordHtml(1e6)));
  add('DOCX discours (fixture)', 'docx', fx('discours.docx'));
  {
    // écarts au XML que mammoth tolère (ces DOCX s'ouvraient) : la prévalidation native doit les accepter
    const doc = await (await JSZip.loadAsync(fx('discours.docx'))).file('word/document.xml').async('string');
    const at = doc.indexOf('<w:body>') + '<w:body>'.length;
    const ins = (x) => doc.slice(0, at) + x + doc.slice(at);
    const P = (t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
    add('DOCX blancs avant la déclaration XML', 'docx', await docxWith('\n  ' + doc));
    add('DOCX caractère de contrôle brut (U+000B)', 'docx', await docxWith(ins(P('a\u000Bb\u0001c'))));
    add('DOCX références &#x0B; et &#11;', 'docx', await docxWith(ins(P('a&#x0B;b&#11;c&#x1F;d'))));
    add('DOCX préfixe d’espace de noms non déclaré', 'docx', await docxWith(ins('<w:p><w14:foo/><w:r><w:t>x</w:t></w:r></w:p><w:p><w:r w99:rsid="1"><w:t>y</w:t></w:r></w:p>')));
  }
  return out;
}

/** Fixtures du dépôt lisibles par parseBook. */
export function fixtureSamples() {
  return [
    ['discours.epub', 'epub'],
    ['discours.docx', 'docx'],
    ['discours.html', 'html'],
    ['discours.md', 'md'],
    ['discours-notes.md', 'md'],
    ['premiere-partie.txt', 'txt'],
  ].map(([n, format]) => ({ name: 'fixture ' + n, format, data: fx(n) }));
}

/**
 * Ouvrage de référence de `pages` pages (dictionnaire) : 50 chapitres, une douzaine d'articles balisés
 * par page (vedette, catégorie, numéros de sens, exemples, renvois), un repère pagebreak par page.
 */
export async function referenceEpub(pages = 5000) {
  const files = {};
  let items = '';
  let spine = '';
  const chapters = 50;
  const per = Math.ceil(pages / chapters);
  let n = 0;
  for (let c = 0; c < chapters; c++) {
    let body = `<h1>Lettre ${c + 1}</h1>`;
    for (let pg = 0; pg < per && c * per + pg < pages; pg++) {
      body += `<span epub:type="pagebreak" id="pg${c * per + pg + 1}" title="${c * per + pg + 1}"/>`;
      for (let e = 0; e < 12; e++, n++) {
        body += `<div class="entry" id="e${n}"><p class="hw"><b>${WORDS[n % WORDS.length]}${n}</b> <span class="pos">n. m.</span> <span class="pron">[mo]</span></p><p class="def"><span class="num">1.</span> ${words(18, n)} <i>${words(4, n + 1)}</i>. <span class="num">2.</span> ${words(10, n + 2)} <a href="ch${(c + 1) % chapters}.xhtml#e${n + 600}">voir</a>.</p></div>`;
      }
    }
    files[`ch${c}.xhtml`] = XH(body, `<title>Lettre ${c + 1}</title>`);
    items += item(`ch${c}`, `ch${c}.xhtml`);
    spine += `<itemref idref="ch${c}"/>`;
  }
  return epub(OPF(items, spine, '<dc:title>Dictionnaire</dc:title><dc:language>fr</dc:language>'), files);
}

/** HTML de CMS d'environ `size` caractères : un commentaire d'ouverture et de fermeture par section. */
export function cmsHtml(size) {
  let s = '<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Gros document</title><!-- generator: cms --></head><body><!-- header --><main>';
  for (let i = 0; s.length < size; i++) {
    s += `<!-- section ${i} --><section class="s"><h2 id="h${i}">Section ${i}</h2><div class="row"><div class="col"><p class="n">${words(60, i)} <a href="#h${i}">lien</a> <em>${words(8, i)}</em></p><ul><li>${words(9, i)}</li><li>${words(7, i + 1)}</li></ul></div></div></section><!-- /section ${i} -->\n`;
  }
  return s + '</main><!-- footer --></body></html>';
}

/** HTML « Enregistrer sous… page web » de Word d'environ `size` caractères : commentaires conditionnels mso. */
export function wordHtml(size) {
  let s = `<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"><head><meta http-equiv=Content-Type content="text/html; charset=utf-8"><meta name=ProgId content=Word.Document><title>Export Word</title><!--[if gte mso 9]><xml><o:DocumentProperties><o:Author>Moi</o:Author></o:DocumentProperties></xml><![endif]--><style><!-- /* Font Definitions */ @font-face {font-family:"Cambria Math";} p.MsoNormal {margin:0cm; font-size:12.0pt;} @page WordSection1 {size:595.3pt 841.9pt;} div.WordSection1 {page:WordSection1;} --></style><!--[if gte mso 10]><style>table.MsoNormalTable {mso-style-name:"Tableau Normal";}</style><![endif]--></head><body lang=FR style='tab-interval:35.4pt'><div class=WordSection1>`;
  for (let i = 0; s.length < size; i++) {
    s += `<p class=MsoListParagraphCxSpFirst style='text-indent:-18.0pt;mso-list:l0 level1 lfo1'><![if !supportLists]><span style='font-family:Symbol'><span style='mso-list:Ignore'>·<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp; </span></span></span><![endif]><span style='mso-bidi-font-size:11.0pt'>Item ${i}<o:p></o:p></span></p>`;
    s += `<p class=MsoNormal><font face=Arial size=2><span style='font-size:10.0pt'>${words(40, i)}</span></font><!--[if supportFields]><span style='mso-element:field-begin'></span> PAGE <![endif]--><o:p>&nbsp;</o:p></p>`;
  }
  return s + '</div></body></html>';
}

// ── Linéarité de la garde de structure (sourceGuard.sourceTooComplex) ──
// Chaque construction est répétée jusqu'à la taille voulue (préfixe + motif × n + suffixe) ; le temps de la
// garde doit croître linéairement avec la taille. Une recherche relancée jusqu'à la fin du fichier à chaque
// occurrence (fin de commentaire « --!> » cherchée à chaque « <!-- ») la rendait quadratique.
export function guardConstructs() {
  const c = (name, html, unit, pre = '', post = '') => ({ name, html, unit, pre, post });
  return [
    c('commentaires vides <!---->', true, '<!---->x', '<p>'),
    c('commentaires sans « --!> »', true, '<!-- section -->x', '<p>'),
    c('commentaires fermés par « --!> » seulement', true, '<!-- section --!>x', '<p>'),
    c('« <!-- » × n puis une seule fin', true, '<!-- x ', '<p>', '-->'),
    c('commentaire non fermé en fin de fichier', true, '<p>texte</p>', '', '<!-- '),
    c('commentaires conditionnels Word (mso)', true, '<!--[if gte mso 9]><xml><o:p>x</o:p></xml><![endif]--><p class=MsoNormal>t<o:p></o:p></p><![if !supportLists]>·<![endif]>'),
    c('<![CDATA[ hors SVG', true, '<![CDATA[x>y', '<p>'),
    c('<![CDATA[ dans du SVG', true, '<![CDATA[x]]>', '<svg>'),
    c('<![CDATA[ non fermé dans du SVG', true, '<text>x</text>', '<svg>', '<![CDATA['),
    c('<script> non fermés', true, '<script>a<b ', '<p>'),
    c('contenus bruts non fermés variés', true, '<script>x<style>y<textarea>z<title>t<xmp>u<noembed>v<noframes>w<iframe>i', '<p>'),
    c('<script> fermés', true, '<script>if (a<b) x="<p>";</script>t', '<p>'),
    c('<title> en SVG (pas de contenu brut)', true, '<title>x', '<svg>'),
    c('guillemet d’attribut non fermé en fin de fichier', true, '<p class="a">t</p>', '', '<p title="x'),
    c('attributs entre guillemets en série', true, '<p title="a > b" data-x=\'c\'>t</p>'),
    c('valeurs d’attribut qui enchaînent les balises', true, '<p title="'),
    c('balise non fermée en fin de fichier', true, '<p>t</p>', '', '<p a=b'),
    c('déclarations <!DOCTYPE> et <?xml ?>', true, '<!DOCTYPE html><?xml version="1.0"?>t'),
    c('déclarations <!x> et <?x>', true, '<!x><?x>t<!'),
    c('« < » dans le texte', true, 'a < b <= c <1 '),
    c('balises fermantes orphelines', true, '</x>', '<p>'),
    c('mises en forme fermées', true, '<b>x</b><i>y</i>'),
    c('mises en forme mal imbriquées (adoption)', true, '<a href=x><div>y</a></div>'),
    c('XML : commentaires', false, '<!-- c -->x', '<r>'),
    c('XML : CDATA', false, '<![CDATA[x]]>', '<r>'),
    c('XML : balises préfixées auto-fermées', false, '<x:p a="1"/>', '<r>'),
  ];
}
