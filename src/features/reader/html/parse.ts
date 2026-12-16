// Parseurs du moteur HTML : EPUB (JSZip), DOCX (mammoth), Markdown (marked), HTML, TXT.
// Sortie commune : des chapitres assainis (DOMPurify) et canonisés (espaces, séparateurs
// de blocs) dont le textContent sert de référence aux ancrages.
import DOMPurify from 'dompurify';
import type { Book, TocItem } from '../../../lib/types';
import { isBlockEl } from './anchoring';
import { looksBinary } from '../../../lib/sniff';
import { isSizeError, zipErrorKind, ZipTooManyEntriesError } from '../../../lib/zipLimits';
import { bracesTooDeep, MAX_ELEMENTS, MAX_OPEN_DEPTH_XML, MAX_SOURCE_CHARS, sourceTooComplex, type GuardOptions } from './sourceGuard';

export interface Chapter {
  /** Conteneur détaché (.html-chapter-text) prêt à être inséré. */
  el: HTMLElement;
  /** textContent canonique (référence des offsets). */
  text: string;
  label: string;
  /** Chemin de la ressource d'origine (EPUB) pour la réécriture des liens. */
  path: string;
}

export interface PageMark {
  chapter: number;
  offset: number;
  label: string;
}

export interface ParsedDoc {
  chapters: Chapter[];
  toc: TocItem[];
  /** Page-list EPUB triée (vide si absente). */
  pages: PageMark[];
  /** Blob URLs à révoquer au démontage. */
  urls: string[];
  lang: string;
}

/** Erreur à montrer telle quelle (en français). */
export class ReaderError extends Error {}

export const DRM_MESSAGE =
  'Ce livre est protégé par un DRM (verrou numérique) : Marginalia ne peut pas l’ouvrir. Importez une version sans DRM du même texte (EPUB libre ou vendu sans verrou).';

/** Taille cible d'une partie de TXT très long. */
export const TXT_PART = 40000;

const XHTML_NS = 'http://www.w3.org/1999/xhtml';
/** Classes / epub:type des vers (mise en page livre : alignés à gauche, sans alinéa). */
const VERSE_RE = /(^|[\s:_-])(poem|poetry|poesie|poésie|verse|vers|stanza|strophe|linegroup|line-group|lg)($|[\s_-])/i;
const OPS_NS = 'http://www.idpf.org/2007/ops';

// ── Utilitaires ──────────────────────────────────────────────

const squash = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();

function decodeText(data: ArrayBuffer, charset = 'utf-8'): string {
  try {
    return new TextDecoder(charset, { fatal: true }).decode(data);
  } catch {
    try {
      return new TextDecoder('windows-1252').decode(data);
    } catch {
      return new TextDecoder().decode(data);
    }
  }
}

function sniffCharset(data: ArrayBuffer): string {
  const head = new TextDecoder('ascii').decode(data.slice(0, 4096));
  const m = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
  if (!m) return 'utf-8';
  try {
    new TextDecoder(m[1]);
    return m[1];
  } catch {
    return 'utf-8';
  }
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function parseXml(src: string, type: DOMParserSupportedType = 'application/xhtml+xml'): Document {
  // (sommaire, OPF, NCX… n'ont pas d'autre garde avant l'analyse XML : un <style> XHTML aux milliers
  // d'accolades imbriquées y figerait aussi l'onglet)
  if (bracesTooDeep(src)) throw new ReaderError(TOO_DEEP);
  const p = new DOMParser();
  const doc = p.parseFromString(src, type);
  if (type !== 'text/html' && doc.getElementsByTagName('parsererror').length) {
    // XML mal formé : relu par l'analyseur HTML, dont le coût dépend de la structure (voir sourceTooComplex).
    // Fichier de description (OPF, NCX…) : ses <item …/> n'y seront pas fermés, d'où la profondeur
    // tolérée plus grande (le travail de l'analyseur reste borné).
    checkSourceDepth(src, true, type === 'application/xml' ? { maxDepth: MAX_OPEN_DEPTH_XML } : undefined);
    return p.parseFromString(src, 'text/html');
  }
  return doc;
}

function bodyOf(doc: Document): Element {
  return doc.body ?? doc.getElementsByTagNameNS(XHTML_NS, 'body')[0] ?? doc.getElementsByTagName('body')[0] ?? doc.documentElement;
}

/** Résout un chemin relatif (href EPUB) par rapport au fichier `base`. */
export function resolvePath(base: string, href: string): { path: string; frag: string } {
  const hashAt = href.indexOf('#');
  let rel = hashAt >= 0 ? href.slice(0, hashAt) : href;
  let frag = hashAt >= 0 ? href.slice(hashAt + 1) : '';
  const q = rel.indexOf('?');
  if (q >= 0) rel = rel.slice(0, q);
  try {
    rel = decodeURIComponent(rel);
  } catch {
    /* garder tel quel */
  }
  try {
    frag = decodeURIComponent(frag);
  } catch {
    /* garder tel quel */
  }
  if (!rel) return { path: base, frag };
  const parts = rel.startsWith('/') ? [] : base.split('/').slice(0, -1);
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return { path: parts.join('/'), frag };
}

/** decodeURI qui rend null au lieu de lever une URIError (séquence « % » invalide). */
function safeDecodeURI(s: string): string | null {
  try {
    return decodeURI(s);
  } catch {
    return null;
  }
}

const isExternal = (href: string) => /^[a-z][a-z0-9+.-]*:/i.test(href);

/**
 * Numéro de la page imprimée annoncée par un repère pagebreak (EPUB 3 epub:type, ARIA
 * doc-pagebreak) : title, aria-label, texte du repère, sinon l'id (« page_12 », « pg12 », « p-xii »).
 */
function pagebreakLabel(el: Element, id: string | null): string {
  const t = squash(el.getAttribute('title')) || squash(el.getAttribute('aria-label')) || squash(el.textContent);
  if (t) return t.replace(/^(?:page|p\.)\s*/i, '');
  const m = id ? /(?:^|[^a-z])(?:page|pg|p)[_\-.]?([0-9]+|[ivxlcdm]+)$/i.exec(id) : null;
  return m ? m[1] : '';
}

// ── Préparation de la source (document inerte) puis assainissement ─────────

interface PrepareCtx {
  /** Chemin du document source (EPUB) ; '' pour les documents uniques. */
  path: string;
  /** EPUB : les images sont résolues dans l'archive. */
  epub: boolean;
}

// ── Plafonds de structure (documents reçus) ──
// Profondeur, travail estimé de l'analyseur et taille de la source : voir sourceGuard.ts. Un élément
// à 40 000 attributs coûte 12 s (chaque retrait d'attribut reparcourt la liste) : on n'en garde que
// MAX_ATTRS ; un vrai livre en a une dizaine par élément.
/** Attributs gardés par élément (les suivants sont abandonnés). */
const MAX_ATTRS = 100;
const TOO_DEEP = 'Ce document a une structure anormale (des milliers d’éléments imbriqués ou non fermés) : Marginalia ne peut pas l’ouvrir.';
const TOO_BIG = 'Ce document contient trop d’éléments pour être ouvert (plus de 500 000).';
const TOO_LONG = 'Ce document est trop long pour être ouvert (plus de 50 millions de caractères).';

/** Refuse (ReaderError lisible) une source trop longue ou trop complexe, avant toute analyse. */
function checkSourceDepth(src: string, html = true, opts?: GuardOptions) {
  if (src.length > MAX_SOURCE_CHARS) throw new ReaderError(TOO_LONG);
  if (sourceTooComplex(src, html, opts)) throw new ReaderError(TOO_DEEP);
}

/** Balises ouvrantes d'une source (« < » suivi d'une lettre) : estimation de son nombre d'éléments. */
function startTags(src: string): number {
  let n = 0;
  for (let i = src.indexOf('<'); i >= 0; i = src.indexOf('<', i + 1)) {
    const c = src.charCodeAt(i + 1) | 32;
    if (c >= 97 && c <= 122) n++;
  }
  return n;
}

/** Refuse un document analysé qui a trop d'éléments ; renvoie leur nombre. */
function checkElementCount(root: Element): number {
  const n = root.getElementsByTagName('*').length;
  if (n > MAX_ELEMENTS) throw new ReaderError(TOO_BIG);
  return n;
}

/**
 * Élément aux attributs trop nombreux remplacé par une copie qui n'en garde que MAX_ATTRS (mêmes
 * enfants) : retirer les autres un à un serait quadratique. Renvoie l'élément à utiliser.
 */
function capAttributes(el: Element): Element {
  if (el.attributes.length <= MAX_ATTRS) return el;
  const copy = el.ownerDocument.createElementNS(el.namespaceURI, el.prefix ? `${el.prefix}:${el.localName}` : el.localName);
  for (let i = 0; i < MAX_ATTRS; i++) {
    const a = el.attributes[i];
    try {
      copy.setAttributeNS(a.namespaceURI, a.name, a.value);
    } catch {
      /* nom refusé hors de l'analyseur : attribut abandonné */
    }
  }
  while (el.firstChild) copy.appendChild(el.firstChild);
  el.replaceWith(copy);
  return copy;
}

/**
 * Travail sur le document inerte (DOMParser) AVANT DOMPurify :
 * attributs data-* de l'éditeur retirés, id → data-fid (unicité par instance),
 * liens et images réécrits en attributs data-* (aucune navigation possible).
 * Renvoie la racine à assainir (une copie si la racine avait trop d'attributs).
 */
function prepareSource(root0: Element, ctx: PrepareCtx): Element {
  const root = capAttributes(root0);
  for (const el of Array.from(root.querySelectorAll('*'))) if (el.attributes.length > MAX_ATTRS) capAttributes(el);
  root.querySelectorAll('[hidden], script, style, link, template, noscript').forEach((el) => el.remove());
  // SVG de couverture (image unique) → <img>
  root.querySelectorAll('svg').forEach((svg) => {
    const img = svg.querySelector('image');
    if (!img || svg.querySelector('text')) return;
    const href = img.getAttribute('href') ?? img.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? img.getAttribute('xlink:href');
    if (!href) return;
    const doc = svg.ownerDocument;
    const el = doc.createElementNS(XHTML_NS, 'img');
    el.setAttribute('src', href);
    el.setAttribute('alt', '');
    svg.replaceWith(el);
  });
  const all = [root, ...Array.from(root.querySelectorAll('*'))];
  for (const el of all) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.startsWith('data-')) el.removeAttribute(attr.name);
    }
    const id = el.getAttribute('id') ?? (el.localName === 'a' ? el.getAttribute('name') : null);
    if (id) el.setAttribute('data-fid', id);
    el.removeAttribute('id');
    const epubType = el.getAttributeNS(OPS_NS, 'type') ?? el.getAttribute('epub:type');
    if ((epubType && /\bpagebreak\b/.test(epubType)) || /\bdoc-pagebreak\b/.test(el.getAttribute('role') ?? '')) el.setAttribute('data-pagebreak', pagebreakLabel(el, id));
    // Mise en page livre : poèmes et strophes repérés à la source (DOMPurify retire les classes).
    if (VERSE_RE.test(`${el.getAttribute('class') ?? ''} ${epubType ?? ''}`)) el.setAttribute('data-verse', '');
    // Aucun lien cliquable ne survit, quel que soit l'élément : un <a> de SVG (xlink:href) étalé en
    // transparent sur la page faisait ouvrir une adresse au premier clic sur le texte.
    const htmlA = el.localName === 'a' && el.namespaceURI === 'http://www.w3.org/1999/xhtml';
    for (const a of [...el.attributes]) {
      const isHref = a.localName === 'href' || /^(xlink:)?href$/i.test(a.name);
      if (a.name === 'ping' || (isHref && !(htmlA && a.name === 'href'))) el.removeAttributeNode(a);
    }
    if (el.localName === 'a') {
      const href = el.getAttribute('href');
      el.removeAttribute('href');
      el.removeAttribute('ping');
      if (href) {
        if (isExternal(href)) {
          if (!/^javascript:/i.test(href)) el.setAttribute('data-ext', href);
        } else {
          const r = ctx.path ? resolvePath(ctx.path, href) : { path: '', frag: href.replace(/^#/, '') };
          el.setAttribute('data-link-path', r.path);
          if (r.frag) el.setAttribute('data-link-frag', r.frag);
        }
      }
    }
    if (el.localName === 'img') {
      const src = el.getAttribute('src') ?? '';
      el.removeAttribute('srcset');
      if (ctx.epub) {
        el.removeAttribute('src');
        if (src && !isExternal(src)) el.setAttribute('data-res', resolvePath(ctx.path, src).path);
      } else if (!/^(data:image\/|https?:|blob:)/i.test(src)) {
        // Chemin relatif d'un fichier isolé : introuvable, on retire l'image.
        el.remove();
      }
    }
  }
  return root;
}

const PURIFY_CFG = {
  RETURN_DOM_FRAGMENT: true as const,
  FORBID_TAGS: ['style', 'link', 'meta', 'base', 'form', 'input', 'button', 'select', 'textarea', 'iframe', 'object', 'embed', 'video', 'audio', 'source', 'track', 'canvas', 'noscript', 'template', 'font', 'center'],
  FORBID_ATTR: ['style', 'class', 'id', 'name', 'width', 'height', 'align', 'valign', 'bgcolor', 'color', 'face', 'size', 'border', 'tabindex', 'target', 'srcset', 'background', 'contenteditable', 'href', 'xlink:href', 'ping', 'formaction', 'action'],
  ALLOW_DATA_ATTR: true,
};

function sanitize(root: Element): HTMLElement {
  const frag = DOMPurify.sanitize(root, PURIFY_CFG);
  const div = document.createElement('div');
  // Échec fermé : sans fragment assaini (null, ou le nœud d'entrée rendu tel quel quand DOMPurify
  // n'est pas pris en charge), on n'insère rien — le bloc reste vide, comme un chapitre sans contenu.
  if (!frag || frag.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return div;
  div.appendChild(frag);
  // Liens : classe d'affichage (les href ont été retirés).
  div.querySelectorAll('a[data-link-path], a[data-link-frag]').forEach((a) => a.classList.add('html-link'));
  div.querySelectorAll('a[data-ext]').forEach((a) => {
    a.classList.add('html-link', 'html-link-ext');
    a.setAttribute('title', a.getAttribute('data-ext') ?? '');
  });
  return div;
}

// ── Canonisation : la forme finale du texte, donc des offsets ─────────────

function insidePre(n: Node, stop: Node): boolean {
  for (let p = n.parentNode; p && p !== stop; p = p.parentNode) {
    if (p.nodeType === 1 && /^(PRE|TEXTAREA)$/i.test((p as Element).tagName)) return true;
  }
  return false;
}

/**
 * Espaces fusionnées, blancs inter-blocs supprimés, un « \n » entre blocs voisins et après <br>.
 * Rend le textContent lisible (citations propres) et stable d'une ouverture à l'autre.
 */
export function canonicalize(root: HTMLElement) {
  // Sections CDATA (XHTML) → texte ordinaire : textContent les compte mais les parcours
  // SHOW_TEXT les ignoreraient, ce qui décalerait tous les offsets suivants.
  const cdata: Node[] = [];
  const wc = document.createTreeWalker(root, NodeFilter.SHOW_CDATA_SECTION);
  while (wc.nextNode()) cdata.push(wc.currentNode);
  for (const c of cdata) c.parentNode?.replaceChild(document.createTextNode(c.nodeValue ?? ''), c);
  root.normalize();
  const texts: Text[] = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let n: Node | null;
  while ((n = w.nextNode())) texts.push(n as Text);
  for (const t of texts) {
    if (insidePre(t, root)) continue;
    t.data = t.data.replace(/[ \t\n\r\f]+/g, ' ');
  }
  for (const t of texts) {
    if (insidePre(t, root)) continue;
    const parent = t.parentNode;
    const blockCtx = parent === root || isBlockEl(parent);
    if (!blockCtx) continue;
    const prev = t.previousSibling;
    const next = t.nextSibling;
    const atStart = !prev || isBlockEl(prev) || (prev.nodeType === 1 && (prev as Element).tagName === 'BR');
    const atEnd = !next || isBlockEl(next);
    if (atStart) t.data = t.data.replace(/^ +/, '');
    if (atEnd) t.data = t.data.replace(/ +$/, '');
    if (!t.data) t.remove();
  }
  const blocks = Array.from(root.querySelectorAll('*')).filter((el) => isBlockEl(el) || el.tagName === 'BR');
  for (const el of blocks) {
    if (insidePre(el, root) || el.tagName === 'PRE') {
      if (el.tagName !== 'PRE') continue;
    }
    const parent = el.parentNode;
    if (!parent) continue;
    if (el.tagName !== 'BR') {
      const prev = el.previousSibling;
      if (prev && !(prev.nodeType === 3 && (prev as Text).data.endsWith('\n'))) parent.insertBefore(document.createTextNode('\n'), el);
    }
    const next = el.nextSibling;
    if (next && !(next.nodeType === 3 && (next as Text).data.startsWith('\n'))) parent.insertBefore(document.createTextNode('\n'), next);
  }
  root.normalize();
}

function makeChapterEl(content: Node[] | DocumentFragment): HTMLElement {
  const el = document.createElement('div');
  el.className = 'html-chapter-text';
  if (content instanceof DocumentFragment) el.appendChild(content);
  else for (const c of content) el.appendChild(c);
  canonicalize(el);
  // Mise en page livre : paragraphe vide (ou d'espaces insécables) = blanc typographique,
  // pas d'alinéa après. Un attribut seulement : le textContent ne change pas.
  el.querySelectorAll('p').forEach((p) => {
    if (!/[^\s\u00a0]/.test(p.textContent ?? '') && !p.querySelector('img, svg, table, hr')) p.setAttribute('data-blank', '');
  });
  return el;
}

const hasContent = (el: HTMLElement) => /\S/.test(el.textContent ?? '') || !!el.querySelector('img, hr, table');

// ── Découpage aux titres (documents uniques) ─────────────────

const UNWRAPPABLE = /^(DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|NAV|ASIDE|HGROUP|BODY|SPAN)$/;

/**
 * Fait remonter les titres de découpe au premier niveau (déballe section, div…).
 *
 * Un titre est « remontable » si tous ses ancêtres sous `root` sont déballables ; chacun de ces ancêtres
 * finit déballé (remplacé par ses enfants), et l'ordre des déballages ne change pas l'arbre obtenu. On
 * les repère donc en un seul parcours, puis on les déballe du plus haut au plus bas (chaque nœud ne
 * bouge qu'une fois). L'ancienne version relançait querySelectorAll après chaque déballage :
 * 10 000 × <div><h1>a</h1></div> (210 Ko) prenaient 11 s, et elle s'arrêtait à 10 000 déballages.
 */
function hoistHeadings(root: HTMLElement, tag: string) {
  // ok(p) : p et tous ses ancêtres jusqu'à root (exclu) sont déballables (mémorisé : parcours linéaire).
  const okMemo = new Map<Element, boolean>();
  const ok = (start: Element): boolean => {
    const chain: Element[] = [];
    let res = true;
    for (let p: Element | null = start; p && p !== root; p = p.parentElement) {
      const known = okMemo.get(p);
      if (known !== undefined) {
        res = known;
        break;
      }
      chain.push(p);
      if (!UNWRAPPABLE.test(p.tagName)) {
        res = false;
        break;
      }
    }
    // un maillon non déballable rend faux tout ce qui est au-dessous de lui dans la chaîne
    let r = res;
    for (let i = chain.length - 1; i >= 0; i--) {
      if (!UNWRAPPABLE.test(chain[i].tagName)) r = false;
      okMemo.set(chain[i], r);
    }
    return okMemo.get(start) ?? res;
  };
  const unwrap = new Set<Element>();
  for (const h of Array.from(root.querySelectorAll(tag))) {
    const parent = h.parentElement;
    if (!parent || parent === root || !ok(parent)) continue;
    for (let p: Element | null = parent; p && p !== root && !unwrap.has(p); p = p.parentElement) unwrap.add(p);
  }
  if (!unwrap.size) return;
  // ordre du document : un ancêtre avant ses descendants
  for (const el of Array.from(root.querySelectorAll('*'))) {
    if (!unwrap.has(el)) continue;
    const parent = el.parentNode!;
    while (el.firstChild) parent.insertBefore(el.firstChild, el);
    el.remove();
  }
}

function headingLabel(el: Element | null): string {
  return squash(el?.textContent).slice(0, 120);
}

function splitAtHeadings(root: HTMLElement, fallbackLabel: string): { el: HTMLElement; label: string }[] {
  const tag = root.querySelector('h1') ? 'H1' : root.querySelector('h2') ? 'H2' : null;
  if (!tag) {
    const el = makeChapterEl(Array.from(root.childNodes));
    return [{ el, label: headingLabel(el.querySelector('h1, h2, h3')) || fallbackLabel }];
  }
  hoistHeadings(root, tag.toLowerCase());
  const chunks: Node[][] = [[]];
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType === 1 && (node as Element).tagName === tag && chunks[chunks.length - 1].length) chunks.push([]);
    chunks[chunks.length - 1].push(node);
  }
  const out: { el: HTMLElement; label: string }[] = [];
  for (const nodes of chunks) {
    const el = makeChapterEl(nodes);
    if (!hasContent(el)) continue;
    const first = el.firstElementChild;
    const label = first && first.tagName === tag ? headingLabel(first) : headingLabel(el.querySelector('h1, h2, h3')) || fallbackLabel;
    out.push({ el, label: label || fallbackLabel });
  }
  return out;
}

// ── TOC depuis les titres ────────────────────────────────────

function tocFromHeadings(chapters: Chapter[]): TocItem[] {
  const items: { label: string; level: number; chapter: number; fragment: string }[] = [];
  chapters.forEach((ch, i) => {
    let n = 0;
    ch.el.querySelectorAll('h1, h2, h3').forEach((h) => {
      const label = headingLabel(h);
      if (!label) return;
      let fid = h.getAttribute('data-fid');
      if (!fid) {
        fid = `mg-h-${i}-${n}`;
        h.setAttribute('data-fid', fid);
      }
      n++;
      items.push({ label, level: Number(h.tagName[1]), chapter: i, fragment: fid });
    });
  });
  // (boucle plutôt que Math.min(...tableau) : au-delà de ~130 000 titres, l'étalement dépasse la pile)
  const min = items.reduce((m, x) => Math.min(m, x.level), 9);
  return items.map((x, k) => ({ id: `toc-${k}`, label: x.label, depth: x.level - min, target: { kind: 'html', chapter: x.chapter, fragment: x.fragment } }));
}

function finishSingle(parts: { el: HTMLElement; label: string }[], lang: string): ParsedDoc {
  const chapters: Chapter[] = parts.map((p) => ({ el: p.el, label: p.label, text: p.el.textContent ?? '', path: '' }));
  if (!chapters.length || !chapters.some((c) => hasContent(c.el))) throw new ReaderError('Ce document ne contient aucun texte lisible.');
  return { chapters, toc: tocFromHeadings(chapters), pages: [], urls: [], lang };
}

function fromHtmlString(html: string, book: Book): ParsedDoc {
  checkSourceDepth(html);
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const lang = doc.documentElement.getAttribute('lang') ?? '';
  const body = bodyOf(doc);
  checkElementCount(body);
  const root = sanitize(prepareSource(body, { path: '', epub: false }));
  return finishSingle(splitAtHeadings(root, book.title || 'Document'), lang);
}

// ── TXT ──────────────────────────────────────────────────────

function looksLikeHeading(block: string, i: number, total: number): boolean {
  if (total < 2 || block.includes('\n')) return false;
  const s = block.trim();
  if (s.length < 2 || s.length > 70) return false;
  if (/[.,;:!?…»"')\]\-–—]$/.test(s)) return false;
  return /^[\p{Lu}\d§IVXLC]/u.test(s) && /\p{L}/u.test(s) && i < total - 1;
}

function fromTxt(data: ArrayBuffer, book: Book): ParsedDoc {
  const raw = decodeText(data).replace(/\r\n?/g, '\n').replace(/^﻿/, '');
  let blocks = raw.split(/\n[ \t]*\n+/).map((b) => b.replace(/^\n+|\n+$/g, '')).filter((b) => b.trim());
  const lines = raw.split('\n').filter((l) => l.trim()).length;
  if (blocks.length <= 1 && lines > 1) blocks = raw.split('\n').filter((l) => l.trim());
  const html = blocks.map((b, i) => {
    if (looksLikeHeading(b, i, blocks.length)) return { len: b.length, html: `<h2>${escapeHtml(b.trim())}</h2>` };
    const ls = b.split('\n').map((l) => l.trim()).filter(Boolean);
    const verse = ls.length >= 2 && ls.every((l) => l.length < 50);
    return { len: b.length, html: `<p>${ls.map(escapeHtml).join(verse ? '<br>' : ' ')}</p>` };
  });
  // Parties d'environ TXT_PART caractères, coupées entre deux paragraphes.
  const groups: string[][] = [[]];
  let size = 0;
  for (const b of html) {
    if (size >= TXT_PART && groups[groups.length - 1].length) {
      groups.push([]);
      size = 0;
    }
    groups[groups.length - 1].push(b.html);
    size += b.len;
  }
  const parts = groups.map((g, i) => {
    const doc = new DOMParser().parseFromString(`<body>${g.join('\n')}</body>`, 'text/html');
    const el = makeChapterEl(Array.from(sanitize(bodyOf(doc)).childNodes));
    const label = groups.length === 1 ? book.title || 'Texte' : headingLabel(el.querySelector('h2')) || `Partie ${i + 1}`;
    return { el, label };
  });
  return finishSingle(parts, '');
}

// ── Markdown ─────────────────────────────────────────────────

export function stripFrontMatter(src: string): string {
  return src.replace(/^﻿?(---|\+\+\+)[ \t]*\r?\n[\s\S]*?\r?\n(---|\.\.\.|\+\+\+)[ \t]*(\r?\n|$)/, '');
}

/**
 * Garde-fous du Markdown. `marked` (bibliothèque tierce) a des coûts quadratiques sur certaines formes
 * (40 000 « * » d'affilée : 5 s ; 40 000 « ![a]( » : 7,7 s) et s'appelle récursivement pour chaque niveau
 * de citation ou de liste (4 000 « > » sur une ligne : RangeError, pile dépassée). Ces formes n'existent
 * pas dans un vrai texte ; on les refuse avant l'analyse, avec un message lisible :
 *  - plus de MD_MAX_CHARS caractères (un essai, même long, en fait bien moins de 2 millions) ;
 *  - plus de MD_MAX_NESTING marques de bloc (« > », « - », « 1. ») en tête d'une même ligne ;
 *  - un coût estimé des contextes en ligne (paragraphe, titre, cellule) au-delà de MD_INLINE_BUDGET :
 *    somme, sur chaque contexte, du carré du nombre de délimiteurs non échappés (* _ [ !). Un paragraphe
 *    ordinaire en a quelques dizaines (quelques centaines au carré) ; le budget en admet ~3 000 dans
 *    un seul paragraphe, et borne le pire cas à moins d'une seconde.
 * Toute exception de marked devient elle aussi une ReaderError.
 */
const MD_MAX_CHARS = 2_000_000;
const MD_MAX_NESTING = 100;
const MD_INLINE_BUDGET = 1e7;
const MD_TOO_COMPLEX = 'Ce fichier Markdown a une structure anormale (imbrications ou marques de mise en forme par milliers) : Marginalia ne peut pas l’ouvrir.';

/**
 * Plus grand nombre de marques de bloc (> - * + 1.) en tête d'une ligne. Une indentation de plus de
 * 4 × MD_MAX_NESTING colonnes compte comme une imbrication excessive (listes emboîtées par retrait :
 * 1 400 niveaux coûtent 3 s à marked).
 */
function markdownNesting(src: string): number {
  let max = 0;
  for (let i = 0; i < src.length; ) {
    let n = 0;
    let j = i;
    for (;;) {
      const s0 = j;
      while (src[j] === ' ' || src[j] === '\t') j++;
      if (j - s0 > 4 * MD_MAX_NESTING) return Infinity;
      const c = src[j];
      if (c === '>') j++;
      else if ((c === '-' || c === '*' || c === '+') && (src[j + 1] === ' ' || src[j + 1] === '\t')) j += 2;
      else if (c >= '0' && c <= '9') {
        let k = j;
        while (k - j < 9 && src[k] >= '0' && src[k] <= '9') k++;
        if ((src[k] === '.' || src[k] === ')') && (src[k + 1] === ' ' || src[k + 1] === '\t')) j = k + 2;
        else break;
      } else break;
      n++;
    }
    if (n > max) max = n;
    const nl = src.indexOf('\n', j);
    if (nl < 0) break;
    i = nl + 1;
  }
  return max;
}

/** Coût estimé de l'analyse en ligne : somme des carrés des délimiteurs non échappés par contexte. */
function markdownInlineCost(src: string, Lexer: typeof import('marked').Lexer): number {
  const lexer = new Lexer({ gfm: true });
  lexer.blockTokens(src, []);
  // file des contextes en ligne remplie par l'analyse des blocs (interne à marked ; absente : pas d'estimation)
  const queue = (lexer as unknown as { inlineQueue?: { src: string }[] }).inlineQueue;
  if (!Array.isArray(queue)) return 0;
  let cost = 0;
  for (const { src: t } of queue) {
    let c = 0;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === '\\') i++;
      else if (ch === '*' || ch === '_' || ch === '[' || ch === '!') c++;
    }
    cost += c * c;
    if (cost > MD_INLINE_BUDGET) break;
  }
  return cost;
}

/** Markdown → HTML (non assaini) par marked, avec les garde-fous ci-dessus ; erreurs en ReaderError. */
export async function markdownToHtml(src: string): Promise<string> {
  if (src.length > MD_MAX_CHARS) throw new ReaderError('Ce fichier Markdown est trop long pour être ouvert (plus de 2 millions de caractères).');
  if (markdownNesting(src) > MD_MAX_NESTING) throw new ReaderError(MD_TOO_COMPLEX);
  const { marked, Lexer } = await import('marked');
  try {
    if (markdownInlineCost(src, Lexer) > MD_INLINE_BUDGET) throw new ReaderError(MD_TOO_COMPLEX);
    return (await marked.parse(src, { async: false, gfm: true })) as string;
  } catch (e) {
    if (e instanceof ReaderError) throw e;
    throw new ReaderError(e instanceof RangeError ? MD_TOO_COMPLEX : 'Ce fichier Markdown est illisible.');
  }
}

async function fromMarkdown(data: ArrayBuffer, book: Book): Promise<ParsedDoc> {
  const src = stripFrontMatter(decodeText(data));
  return fromHtmlString(await markdownToHtml(src), book);
}

// ── DOCX ─────────────────────────────────────────────────────

const DOCX_UNREADABLE = 'Ce fichier Word est illisible (DOCX endommagé ou protégé par mot de passe).';
const DOCX_TOO_BIG = 'Ce fichier Word est trop volumineux pour être ouvert (une partie de plus de 50 Mo une fois décompressée).';
const RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OFFICE_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';

/**
 * Vérifie, avec l'analyseur XML natif (linéaire), les parties XML que mammoth va lire. Son analyseur
 * (xmldom, en JavaScript) est quadratique sur du XML mal formé : 10 Ko de « <!-- » non fermés coûtaient
 * 5 s, 32 000 <w:p> non fermés 21 s, avant qu'il ne rejette le fichier de toute façon (mammoth refuse
 * toute partie où xmldom signale une erreur). Mêmes chemins que mammoth (lib/docx/docx-reader.js) :
 * types de contenu, relations du paquet, document principal, styles, numérotation, notes, commentaires
 * et leurs relations. Une partie mal formée : ReaderError, comme l'aurait donnée mammoth, sans attendre.
 */
async function checkDocxXml(data: ArrayBuffer) {
  const { default: JSZip } = await import('jszip');
  let zip: InstanceType<typeof JSZip>;
  try {
    zip = await JSZip.loadAsync(data);
  } catch (e) {
    if (zipErrorKind(e) !== 'damaged') throw e; // nombre d'entrées, chiffrement, compression : message précis (fromArchive)
    throw new ReaderError(DOCX_UNREADABLE);
  }
  const read = async (name: string): Promise<Document | null> => {
    const f = zip.file(name);
    if (!f) return null;
    let bytes: Uint8Array;
    try {
      bytes = await f.async('uint8array');
    } catch (e) {
      // partie au-delà des plafonds de décompression (zipLimits) : message du lecteur, pas l'erreur brute
      throw new ReaderError(isSizeError(e) ? DOCX_TOO_BIG : DOCX_UNREADABLE);
    }
    const xml = xmlForCheck(new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, ''));
    // (accolades : un <style> XHTML glissé dans la partie figerait l'analyse native, voir sourceGuard)
    if (bracesTooDeep(xml)) throw new ReaderError(DOCX_UNREADABLE);
    const p = new DOMParser();
    let doc = p.parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) {
      // Préfixe d'espace de noms non déclaré (toléré par mammoth) : la partie est relue avec une déclaration
      // ajoutée sur l'élément racine pour chaque préfixe sans déclaration. Rien d'autre ne change : si cette
      // copie est du XML bien formé, la structure lue par xmldom l'est aussi (commentaires, CDATA et
      // instructions fermés, éléments équilibrés) ; sinon la partie reste refusée.
      const declared = declareMissingPrefixes(xml);
      if (declared !== null) doc = p.parseFromString(declared, 'application/xml');
      if (doc.getElementsByTagName('parsererror').length) throw new ReaderError(DOCX_UNREADABLE);
    }
    return doc;
  };
  // zipfile.joinPath de mammoth : concaténation (un chemin absolu repart de zéro), sans résoudre « .. »
  const join = (base: string, target: string) => (target.startsWith('/') ? target : base ? `${base}/${target}` : target).replace(/^\//, '');
  const dirOf = (p: string) => (p.lastIndexOf('/') < 0 ? '' : p.slice(0, p.lastIndexOf('/')));
  const relsOf = (p: string) => join(dirOf(p), `_rels/${p.slice(p.lastIndexOf('/') + 1)}.rels`);
  const partPath = (rels: Document | null, type: string, base: string, fallback: string) => {
    if (rels) {
      for (const r of Array.from(rels.documentElement.children)) {
        if (r.namespaceURI !== RELS_NS || r.localName !== 'Relationship' || r.getAttribute('Type') !== type) continue;
        const p = join(base, r.getAttribute('Target') ?? '');
        if (zip.file(p)) return p;
      }
    }
    return fallback;
  };
  await read('[Content_Types].xml');
  const main = partPath(await read('_rels/.rels'), `${OFFICE_REL}officeDocument`, '', 'word/document.xml');
  const docRels = await read(relsOf(main));
  await read(main);
  for (const name of ['comments', 'endnotes', 'footnotes', 'numbering', 'styles']) {
    const p = partPath(docRels, OFFICE_REL + name, dirOf(main), `word/${name}.xml`);
    await read(p);
    if (name !== 'numbering' && name !== 'styles') await read(relsOf(p));
  }
}

/** Caractères interdits en XML 1.0 (contrôles C0 hors tabulation et fins de ligne, U+FFFE, U+FFFF). */
const XML_BAD_CHAR = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
/** Références à ces caractères, décimales ou hexadécimales. */
const XML_BAD_REF = /&#(?:x0*(?:[0-8bBcCeEfF]|1[0-9a-fA-F]|[fF]{3}[eEfF])|0*(?:[0-8]|1[1-24-9]|2[0-9]|3[01]|6553[45]));/g;

/**
 * Copie d'une partie XML de DOCX pour la seule vérification (mammoth lit, lui, la partie d'origine) :
 * blancs avant la déclaration XML retirés ; caractères interdits en XML 1.0, et références à ces caractères,
 * remplacés par U+FFFD. Le remplaçant n'est ni « < », ni « > », ni « - », ni « ? », ni un guillemet : il ne
 * peut ni ouvrir ni fermer une balise, un commentaire ou une section CDATA, et il est valide dans un nom ;
 * la structure vérifiée est donc celle de la partie d'origine.
 */
function xmlForCheck(xml: string): string {
  return xml.replace(/^\s+(?=<\?xml[\s?])/, '').replace(XML_BAD_CHAR, '�').replace(XML_BAD_REF, '�');
}

/**
 * Ajoute sur l'élément racine une déclaration pour chaque préfixe d'espace de noms employé (éléments ou
 * attributs) mais déclaré nulle part. null si rien n'est à ajouter (ou trop). Recherches linéaires seulement.
 */
function declareMissingPrefixes(xml: string): string | null {
  const used = new Set<string>();
  const declared = new Set(['xml', 'xmlns']);
  for (const m of xml.matchAll(/<\/?([A-Za-z_][\w.\-]*):[A-Za-z_]/g)) used.add(m[1]);
  for (const m of xml.matchAll(/\s([A-Za-z_][\w.\-]*):([A-Za-z_][\w.\-]*)\s*=/g)) {
    if (m[1] === 'xmlns') declared.add(m[2]);
    else used.add(m[1]);
  }
  const missing = [...used].filter((p) => !declared.has(p));
  // (un vrai document n'en a que quelques-uns ; des milliers d'attributs sur la racine coûteraient à l'analyse)
  if (!missing.length || missing.length > 64) return null;
  // racine : première balise ouvrante après le prologue (déclaration, commentaires, DOCTYPE)
  const root = /<[A-Za-z_][\w.\-:]*/g;
  const prolog = /^(?:\s|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)*/.exec(xml);
  root.lastIndex = prolog ? prolog[0].length : 0;
  const r = root.exec(xml);
  if (!r) return null;
  const at = r.index + r[0].length;
  return xml.slice(0, at) + missing.map((p) => ` xmlns:${p}="urn:marginalia:prefixe-non-declare:${p}"`).join('') + xml.slice(at);
}

async function fromDocx(data: ArrayBuffer, book: Book): Promise<ParsedDoc> {
  await checkDocxXml(data);
  const mod: any = await import('mammoth');
  const mammoth = mod.convertToHtml ? mod : mod.default;
  let res: { value: string };
  try {
    res = await mammoth.convertToHtml(
      { arrayBuffer: data },
      {
        styleMap: [
          "p[style-name='Title'] => h1:fresh",
          "p[style-name='Titre'] => h1:fresh",
          "p[style-name='Block Text'] => blockquote > p:fresh",
          "p[style-name='Quote'] => blockquote > p:fresh",
          "p[style-name='Citation'] => blockquote > p:fresh",
        ],
      },
    );
  } catch (e) {
    throw new ReaderError(DOCX_UNREADABLE);
  }
  return fromHtmlString(res.value, book);
}

// ── HTML ─────────────────────────────────────────────────────

function fromHtml(data: ArrayBuffer, book: Book): ParsedDoc {
  return fromHtmlString(decodeText(data, sniffCharset(data)), book);
}

// ── EPUB ─────────────────────────────────────────────────────

interface ManifestItem {
  id: string;
  path: string;
  type: string;
  props: string;
}

// Plafonds d'un EPUB, très au-dessus des vrais livres (quelques centaines de documents dans le spine,
// quelques millions de caractères ; les plus grosses œuvres complètes en font une vingtaine de millions).
/** Documents du spine. */
const MAX_SPINE = 10_000;
/** Caractères du livre entier (somme des chapitres). */
const MAX_BOOK_CHARS = 100_000_000;
/** Caractères des chapitres répétés (document cité plusieurs fois dans le spine, au-delà de la première). */
const MAX_REPEATED_CHARS = 20_000_000;
/**
 * Éléments du livre entier : chapitres analysés et copies des chapitres répétés. Le coût d'ouverture suit
 * le nombre d'éléments, pas de caractères : un chapitre de 450 000 <i></i> vides (4 Ko compressé) cité
 * 50 fois coûtait 11 s, 20 chapitres distincts de ce genre (97 Ko) 49 s. Les plus gros livres réels
 * mesurés en ont moins de 300 000 (HTML de 20 Mo : 275 000, EPUB à grand tableau : 210 000), un
 * dictionnaire de 5 000 pages 605 000. Au plafond, l'ouverture coûte encore une quinzaine de secondes
 * (~5 µs par élément) : le livre est donc d'abord estimé sur ses sources, avant toute analyse.
 */
const MAX_BOOK_ELEMENTS = 3_000_000;
const SPINE_TOO_LONG = 'Ce livre a une structure anormale (plus de 10 000 chapitres) : Marginalia ne peut pas l’ouvrir.';
const SPINE_REPEATED = 'Ce livre a une structure anormale (un même chapitre répété un très grand nombre de fois) : Marginalia ne peut pas l’ouvrir.';
const BOOK_TOO_LONG = 'Ce livre est trop long pour être ouvert (plus de 100 millions de caractères).';
const BOOK_TOO_BIG = 'Ce livre contient trop d’éléments pour être ouvert (plus de 3 millions).';

function attrNS(el: Element, ns: string, name: string): string | null {
  return el.getAttributeNS(ns, name) ?? el.getAttribute(`epub:${name}`);
}

async function fromEpub(data: ArrayBuffer, book: Book): Promise<ParsedDoc> {
  const { default: JSZip } = await import('jszip');
  let zip: InstanceType<typeof JSZip>;
  try {
    zip = await JSZip.loadAsync(data);
  } catch (e) {
    if (zipErrorKind(e) !== 'damaged') throw e; // nombre d'entrées, chiffrement, compression : message précis (fromArchive)
    throw new ReaderError('Ce fichier EPUB est illisible (archive endommagée).');
  }
  // decodeURI lève une URIError sur « % » isolé (full-path="%", <img src="%25zz.png">) : chemin ignoré.
  const file = (p: string) => {
    const f = zip.file(p);
    if (f) return f;
    const d = safeDecodeURI(p);
    return (d !== null && zip.file(d)) || null;
  };
  const readText = async (p: string) => {
    const f = file(p);
    if (!f) return null;
    return decodeText(await f.async('arraybuffer'));
  };

  // DRM : Adobe ADEPT (rights.xml), Apple FairPlay (sinf.xml), Readium LCP (license.lcpl),
  // ou toute ressource chiffrée autrement que par l'obfuscation de polices.
  if (file('META-INF/rights.xml') || file('META-INF/sinf.xml') || file('META-INF/license.lcpl')) throw new ReaderError(DRM_MESSAGE);
  const encXml = await readText('META-INF/encryption.xml');
  if (encXml) {
    const enc = parseXml(encXml, 'application/xml');
    const fontObf = new Set(['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC']);
    for (const ed of Array.from(enc.getElementsByTagNameNS('*', 'EncryptedData'))) {
      const alg = ed.getElementsByTagNameNS('*', 'EncryptionMethod')[0]?.getAttribute('Algorithm') ?? '';
      if (!fontObf.has(alg)) throw new ReaderError(DRM_MESSAGE);
    }
  }

  const containerXml = await readText('META-INF/container.xml');
  if (!containerXml) throw new ReaderError('Ce fichier EPUB est illisible : META-INF/container.xml est introuvable.');
  const container = parseXml(containerXml, 'application/xml');
  const opfPath = container.getElementsByTagNameNS('*', 'rootfile')[0]?.getAttribute('full-path');
  const opfXml = opfPath ? await readText(opfPath) : null;
  if (!opfPath || !opfXml) throw new ReaderError('Ce fichier EPUB est illisible : le fichier OPF est introuvable.');
  const opf = parseXml(opfXml, 'application/xml');
  const lang = squash(opf.getElementsByTagNameNS('*', 'language')[0]?.textContent);

  const manifest = new Map<string, ManifestItem>();
  for (const it of Array.from(opf.getElementsByTagNameNS('*', 'item'))) {
    const id = it.getAttribute('id') ?? '';
    const href = it.getAttribute('href') ?? '';
    manifest.set(id, { id, path: resolvePath(opfPath, href).path, type: it.getAttribute('media-type') ?? '', props: it.getAttribute('properties') ?? '' });
  }
  const byPath = new Map<string, ManifestItem>();
  manifest.forEach((m) => byPath.set(m.path, m));
  const navItem = Array.from(manifest.values()).find((m) => /\bnav\b/.test(m.props)) ?? null;
  const spineEl = opf.getElementsByTagNameNS('*', 'spine')[0];
  const ncxItem = (spineEl?.getAttribute('toc') && manifest.get(spineEl.getAttribute('toc')!)) || Array.from(manifest.values()).find((m) => m.type === 'application/x-dtbncx+xml') || null;

  // Spine : documents linéaires, hors document de navigation (le sommaire est dans l'app).
  const spine: ManifestItem[] = [];
  for (const ref of Array.from(opf.getElementsByTagNameNS('*', 'itemref'))) {
    if (ref.getAttribute('linear') === 'no') continue;
    const m = manifest.get(ref.getAttribute('idref') ?? '');
    if (!m || (navItem && m.id === navItem.id)) continue;
    if (!/x?html|xml/.test(m.type)) continue;
    spine.push(m);
  }
  if (!spine.length) throw new ReaderError('Ce fichier EPUB ne contient aucun chapitre lisible.');
  if (spine.length > MAX_SPINE) throw new ReaderError(SPINE_TOO_LONG);

  // Un même document peut figurer plusieurs fois dans le spine (c'est permis, et le lecteur en fait
  // autant de chapitres) : il n'est analysé qu'une fois, les occurrences suivantes sont des copies.
  // 1 500 renvois vers un chapitre de 200 Ko coûtaient 13 s et 300 millions de caractères ; les copies
  // sont bornées (MAX_REPEATED_CHARS), et le livre entier aussi (MAX_BOOK_CHARS).
  const keyOf = (m: ManifestItem) => `${m.type.includes('html') && !m.type.includes('xhtml') ? 'h' : 'x'}:${m.path}`;
  const uses = new Map<string, number>();
  for (const m of spine) uses.set(keyOf(m), (uses.get(keyOf(m)) ?? 0) + 1);
  // Estimation avant toute analyse (balises ouvrantes de chaque source, autant de fois qu'elle est citée) :
  // un livre piégé est refusé sans payer l'analyse de millions d'éléments. Le décompte exact suit. Les
  // sources lues sont gardées pour l'analyse (jusqu'à 32 millions de caractères), sans seconde lecture.
  const sources = new Map<string, string>();
  {
    let estimate = 0;
    let kept = 0;
    const pathOf = new Map(spine.map((m) => [keyOf(m), m.path]));
    for (const [key, n] of uses) {
      const src = await readText(pathOf.get(key)!);
      if (src == null) continue;
      estimate += startTags(src) * n;
      if (estimate > MAX_BOOK_ELEMENTS) throw new ReaderError(BOOK_TOO_BIG);
      if (kept + src.length <= 32_000_000) {
        sources.set(key, src);
        kept += src.length;
      }
    }
  }
  const parsedOnce = new Map<string, { el: HTMLElement; text: string; elements: number } | null>();
  let bookChars = 0;
  let repeatedChars = 0;
  let bookElements = 0;
  const countElements = (n: number) => {
    bookElements += n;
    if (bookElements > MAX_BOOK_ELEMENTS) throw new ReaderError(BOOK_TOO_BIG);
  };
  const chapters: Chapter[] = [];
  for (const m of spine) {
    const key = keyOf(m);
    const known = parsedOnce.get(key);
    if (known !== undefined) {
      if (!known) continue;
      repeatedChars += known.text.length;
      bookChars += known.text.length;
      if (repeatedChars > MAX_REPEATED_CHARS) throw new ReaderError(SPINE_REPEATED);
      if (bookChars > MAX_BOOK_CHARS) throw new ReaderError(BOOK_TOO_LONG);
      countElements(known.elements);
      chapters.push({ el: known.el.cloneNode(true) as HTMLElement, text: known.text, label: '', path: m.path });
      continue;
    }
    const src = sources.get(key) ?? (await readText(m.path));
    sources.delete(key);
    if (src == null) {
      parsedOnce.set(key, null);
      continue;
    }
    const asHtml = m.type.includes('html') && !m.type.includes('xhtml');
    // XHTML : « /> » ferme vraiment l'élément (repères de page <span id="p12"/>) ; HTML : non.
    checkSourceDepth(src, asHtml);
    const doc = parseXml(src, asHtml ? 'text/html' : 'application/xhtml+xml');
    const body = bodyOf(doc);
    // compté avant le traitement (préparation, assainissement), qui coûte à chaque élément
    countElements(checkElementCount(body));
    const root = sanitize(prepareSource(body, { path: m.path, epub: true }));
    const el = makeChapterEl(Array.from(root.childNodes));
    if (!hasContent(el)) {
      parsedOnce.set(key, null);
      continue;
    }
    const text = el.textContent ?? '';
    bookChars += text.length;
    if (bookChars > MAX_BOOK_CHARS) throw new ReaderError(BOOK_TOO_LONG);
    // modèle intact gardé pour les copies (le chapitre lui-même sera modifié : images, titres)
    parsedOnce.set(key, (uses.get(key) ?? 0) > 1 ? { el: el.cloneNode(true) as HTMLElement, text, elements: el.getElementsByTagName('*').length + 1 } : null);
    chapters.push({ el, text, label: '', path: m.path });
  }
  if (!chapters.length) throw new ReaderError('Ce fichier EPUB ne contient aucun texte lisible.');
  const chapterOf = new Map<string, number>();
  chapters.forEach((c, i) => chapterOf.set(c.path, i));

  // Images → blob URLs
  const urls: string[] = [];
  const blobFor = new Map<string, string>();
  for (const c of chapters) {
    for (const img of Array.from(c.el.querySelectorAll('img[data-res]'))) {
      const p = img.getAttribute('data-res')!;
      let url = blobFor.get(p);
      if (url === undefined) {
        const f = file(p);
        if (f) {
          const bytes = await f.async('arraybuffer');
          const type = byPath.get(p)?.type || (p.endsWith('.svg') ? 'image/svg+xml' : '');
          url = URL.createObjectURL(new Blob([bytes], { type }));
          urls.push(url);
        } else url = '';
        blobFor.set(p, url);
      }
      if (url) img.setAttribute('src', url);
      else img.remove();
    }
  }

  // TOC et page-list : nav EPUB 3, sinon NCX.
  type Entry = { label: string; depth: number; path: string; frag: string };
  let tocEntries: Entry[] = [];
  let pageEntries: Entry[] = [];
  if (navItem) {
    const navSrc = await readText(navItem.path);
    if (navSrc) {
      const nav = parseXml(navSrc);
      const walk = (ol: Element, depth: number, out: Entry[]) => {
        for (const li of Array.from(ol.children).filter((x) => x.localName === 'li')) {
          const a = Array.from(li.children).find((x) => x.localName === 'a' || x.localName === 'span');
          if (a) {
            const href = a.getAttribute('href');
            const label = squash(a.textContent);
            if (href && label) out.push({ label, depth, ...resolvePath(navItem.path, href) });
          }
          const sub = Array.from(li.children).find((x) => x.localName === 'ol');
          if (sub) walk(sub, depth + 1, out);
        }
      };
      for (const navEl of Array.from(nav.getElementsByTagNameNS('*', 'nav'))) {
        const type = attrNS(navEl, OPS_NS, 'type') ?? '';
        const ol = Array.from(navEl.children).find((x) => x.localName === 'ol');
        if (!ol) continue;
        if (/\btoc\b/.test(type)) walk(ol, 0, tocEntries);
        else if (/\bpage-list\b/.test(type)) walk(ol, 0, pageEntries);
      }
    }
  }
  if ((!tocEntries.length || !pageEntries.length) && ncxItem) {
    const ncxSrc = await readText(ncxItem.path);
    if (ncxSrc) {
      const ncx = parseXml(ncxSrc, 'application/xml');
      const labelOf = (el: Element) => squash(Array.from(el.children).find((x) => x.localName === 'navLabel')?.textContent);
      const srcOf = (el: Element) => Array.from(el.children).find((x) => x.localName === 'content')?.getAttribute('src') ?? '';
      if (!tocEntries.length) {
        const walk = (parent: Element, depth: number) => {
          for (const np of Array.from(parent.children).filter((x) => x.localName === 'navPoint')) {
            const label = labelOf(np);
            const src = srcOf(np);
            if (label && src) tocEntries.push({ label, depth, ...resolvePath(ncxItem.path, src) });
            walk(np, depth + 1);
          }
        };
        const navMap = ncx.getElementsByTagNameNS('*', 'navMap')[0];
        if (navMap) walk(navMap, 0);
      }
      if (!pageEntries.length) {
        for (const pt of Array.from(ncx.getElementsByTagNameNS('*', 'pageTarget'))) {
          const label = labelOf(pt) || pt.getAttribute('value') || '';
          const src = srcOf(pt);
          if (label && src) pageEntries.push({ label, depth: 0, ...resolvePath(ncxItem.path, src) });
        }
      }
    }
  }

  const toc: TocItem[] = [];
  tocEntries.forEach((e) => {
    const chapter = chapterOf.get(e.path);
    if (chapter === undefined) return;
    toc.push({ id: `toc-${toc.length}`, label: e.label, depth: e.depth, target: { kind: 'html', chapter, ...(e.frag ? { fragment: e.frag } : {}) } });
  });
  // (pas de Math.min(...toc) : un sommaire de 130 000 entrées dépassait la pile d'appels)
  const minDepth = toc.reduce((m, t) => Math.min(m, t.depth), 0);
  toc.forEach((t) => (t.depth -= minDepth));

  // Libellés de chapitres : entrée du sommaire, sinon premier titre. (Entrées regroupées par chapitre
  // en un passage : filtrer tout le sommaire pour chaque chapitre était quadratique.)
  const tocOf = new Map<number, TocItem[]>();
  for (const t of toc) {
    if (t.target.kind !== 'html') continue;
    const list = tocOf.get(t.target.chapter);
    if (list) list.push(t);
    else tocOf.set(t.target.chapter, [t]);
  }
  chapters.forEach((c, i) => {
    const entries = tocOf.get(i) ?? [];
    const whole = entries.find((t) => t.target.kind === 'html' && !t.target.fragment);
    c.label =
      (whole ?? entries[0])?.label ||
      headingLabel(c.el.querySelector('h1, h2, h3')) ||
      (/\S/.test(c.text) ? squash(c.text).slice(0, 60) : i === 0 ? 'Couverture' : `Section ${i + 1}`);
  });

  // Offsets des ancres (data-fid) et des repères pagebreak, relevés en un seul parcours par chapitre :
  // une recherche et un calcul d'offset par repère étaient quadratiques (20 000 repères : 12 à 16 s).
  const marks = new Map<number, ChapterMarks>();
  const marksOf = (chapter: number) => {
    let mk = marks.get(chapter);
    if (!mk) marks.set(chapter, (mk = chapterMarks(chapters[chapter].el)));
    return mk;
  };
  const pages: PageMark[] = [];
  for (const e of pageEntries) {
    const chapter = chapterOf.get(e.path);
    if (chapter === undefined) continue;
    let offset = 0;
    if (e.frag) {
      const at = marksOf(chapter).fid.get(selectorValue(e.frag));
      if (at === undefined) continue;
      offset = at;
    }
    pages.push({ chapter, offset, label: e.label });
  }
  // Sans page-list : les repères pagebreak du texte lui-même (EPUB 3 epub:type, ARIA doc-pagebreak).
  if (!pages.length) {
    chapters.forEach((c, chapter) => {
      for (const b of marksOf(chapter).breaks) if (b.label) pages.push({ chapter, offset: b.offset, label: b.label });
    });
  }
  pages.sort((a, b) => a.chapter - b.chapter || a.offset - b.offset);

  return { chapters, toc: toc.length ? toc : tocFromHeadings(chapters), pages, urls, lang };
}

interface ChapterMarks {
  /** Offset (textContent) de la première ancre portant chaque data-fid. */
  fid: Map<string, number>;
  /** Repères pagebreak dans l'ordre du texte. */
  breaks: { label: string; offset: number }[];
}

/**
 * Un parcours du chapitre : offset de chaque élément = longueur du texte qui le précède (ce que donne
 * offsetOf(root, el, 0) : les nœuds texte, sections CDATA comprises, situés avant lui).
 */
function chapterMarks(root: HTMLElement): ChapterMarks {
  const fid = new Map<string, number>();
  const breaks: { label: string; offset: number }[] = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION);
  let pos = 0;
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    if (n.nodeType !== 1) {
      pos += (n as CharacterData).data.length;
      continue;
    }
    const el = n as Element;
    const f = el.getAttribute('data-fid');
    if (f !== null && !fid.has(f)) fid.set(f, pos);
    if (el.hasAttribute('data-pagebreak')) breaks.push({ label: el.getAttribute('data-pagebreak') ?? '', offset: pos });
  }
  return { fid, breaks };
}

/**
 * Valeur d'attribut que retrouverait le sélecteur [data-fid="…"] construit avec CSS.escape : l'analyse
 * CSS remplace le caractère nul et les demi-codets isolés par U+FFFD.
 */
const selectorValue = (s: string) => s.replace(/\0|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');

// ── Accès bas niveau pour la synchro avec Livres (CFI → offsets) ──

/** Analyse un document du spine exactement comme le lecteur. */
export function parseSpineDoc(src: string, mediaType: string): Document {
  return parseXml(src, mediaType.includes('html') && !mediaType.includes('xhtml') ? 'text/html' : 'application/xhtml+xml');
}

/**
 * textContent canonique du corps d'un document EPUB, obtenu par les mêmes étapes que le lecteur
 * (préparation, assainissement, canonisation). Le document est modifié : passer une copie.
 */
export function canonicalBodyText(doc: Document, path: string): string {
  const body = bodyOf(doc);
  const root = sanitize(prepareSource(body, { path, epub: true }));
  return makeChapterEl(Array.from(root.childNodes)).textContent ?? '';
}

// ── Point d'entrée ───────────────────────────────────────────

const ARCHIVE_MESSAGES = {
  epub: {
    entries: 'Ce livre a une structure anormale (plus de 20 000 fichiers dans l’archive) : Marginalia ne peut pas l’ouvrir.',
    declared: 'Ce livre a une structure anormale (son archive annonce plus de 20 000 fichiers) : Marginalia ne peut pas l’ouvrir.',
    size: 'Ce livre est trop volumineux pour être ouvert (une partie démesurée une fois décompressée).',
    encrypted: 'Ce fichier EPUB est une archive protégée par un mot de passe : Marginalia ne peut pas l’ouvrir.',
    unsupported: 'Ce fichier EPUB est compressé avec une méthode que Marginalia ne prend pas en charge.',
    damaged: 'Ce fichier EPUB est illisible (archive endommagée).',
  },
  docx: {
    entries: 'Ce fichier Word a une structure anormale (plus de 20 000 fichiers dans l’archive) : Marginalia ne peut pas l’ouvrir.',
    declared: 'Ce fichier Word a une structure anormale (son archive annonce plus de 20 000 fichiers) : Marginalia ne peut pas l’ouvrir.',
    size: DOCX_TOO_BIG,
    encrypted: 'Ce fichier Word est une archive protégée par un mot de passe : Marginalia ne peut pas l’ouvrir.',
    unsupported: 'Ce fichier Word est compressé avec une méthode que Marginalia ne prend pas en charge.',
    damaged: DOCX_UNREADABLE,
  },
};

/**
 * Lecture d'un livre en archive (EPUB, DOCX) : toute erreur de la couche d'archive (JSZip, pako, plafonds,
 * somme de contrôle) devient une ReaderError en français, jamais le message brut d'une bibliothèque.
 */
async function fromArchive(format: 'epub' | 'docx', run: () => Promise<ParsedDoc>): Promise<ParsedDoc> {
  try {
    return await run();
  } catch (e) {
    const kind = zipErrorKind(e);
    if (e instanceof ReaderError || !kind) throw e;
    const m = ARCHIVE_MESSAGES[format];
    throw new ReaderError(kind === 'entries' && (e as ZipTooManyEntriesError).declared ? m.declared : m[kind]);
  }
}

export async function parseBook(book: Book, data: ArrayBuffer): Promise<ParsedDoc> {
  switch (book.format) {
    case 'epub':
      return fromArchive('epub', () => fromEpub(data, book));
    case 'docx':
      return fromArchive('docx', () => fromDocx(data, book));
    case 'md':
      return fromMarkdown(data, book);
    case 'txt':
      // Un fichier binaire (photo mal reconnue…) ne doit pas être affiché comme un texte : des
      // mégaoctets de caractères illisibles figeaient ou faisaient planter la fenêtre.
      if (looksBinary(data)) throw new ReaderError('Ce fichier n’est pas un texte lisible.');
      return fromTxt(data, book);
    case 'html':
      return fromHtml(data, book);
    default:
      throw new ReaderError('Format non pris en charge par le lecteur de texte.');
  }
}

/** Page imprimée (page-list EPUB) couvrant un offset ; '' si aucune. */
export function printedPageAt(pages: PageMark[], chapter: number, offset: number): string {
  let label = '';
  for (const p of pages) {
    if (p.chapter < chapter || (p.chapter === chapter && p.offset <= offset)) label = p.label;
    else break;
  }
  return label;
}
