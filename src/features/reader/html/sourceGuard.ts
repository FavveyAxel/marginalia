// Garde-fou de structure des documents reçus (HTML, XHTML, XML d'EPUB), AVANT toute analyse par
// Chromium : une source fabriquée peut figer l'onglet bien avant l'assainissement.
//
// 100 000 <b> non fermés (300 Ko) coûtent 20 s au seul analyseur HTML de Chromium, 5 000 tableaux
// imbriqués 3,7 s ; 20 000 éléments ouverts suivis de balises fermantes orphelines, 5 s (chaque balise
// reparcourt la pile des éléments ouverts) ; 70 000 balises <html aN> parasites, 12 s (chacune fusionne
// ses attributs avec ceux, toujours plus nombreux, de l'élément racine). Les plafonds sont très au-dessus
// des vrais livres : quelques dizaines de niveaux d'imbrication, une dizaine d'attributs par élément,
// quelques dizaines de milliers d'éléments pour un très gros livre en un seul fichier.
//
// Utilisé par le lecteur (parse.ts) et par les métadonnées d'un HTML (library/metadata.ts).

/** Niveaux d'éléments ouverts (non fermés) tolérés dans la source d'un document, avant l'analyse. */
export const MAX_OPEN_DEPTH = 1000;
/**
 * Niveaux tolérés dans un fichier XML de description d'EPUB (OPF, NCX…) mal formé, relu par
 * l'analyseur HTML : ses <item …/> n'y sont pas fermés (5 000 éléments ouverts : 80 ms d'analyse).
 */
export const MAX_OPEN_DEPTH_XML = 5000;
/** Éléments d'un document (ou d'un chapitre) analysé. */
export const MAX_ELEMENTS = 500_000;
/**
 * Travail estimé de l'analyseur HTML : somme, sur chaque balise, de la profondeur de pile qu'il
 * reparcourt (balise fermante, bloc qui ferme un <p>, <li> qui ferme le précédent…), plus le coût des
 * fusions d'attributs des <html> / <body> parasites. 5·10⁷ ≈ 0,7 s d'analyse au pire. Un vrai livre
 * (profondeur de quelques dizaines, balises fermantes appariées) reste sous 10⁷ même à 500 000 éléments.
 */
export const MAX_PARSE_WORK = 50_000_000;
/** Caractères d'une source unique (un document HTML, un chapitre d'EPUB) : 50 millions. */
export const MAX_SOURCE_CHARS = 50_000_000;

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'keygen', 'basefont', 'bgsound', 'frame', 'isindex', 'image']);
/**
 * Éléments à contenu brut (texte jusqu'à la balise fermante). <noscript> n'en est pas un pour
 * DOMParser (scripts désactivés : son contenu est analysé comme du HTML) ; il ne l'est qu'en XML.
 */
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'noembed', 'noframes', 'plaintext', 'iframe', 'noscript']);
/** Éléments de mise en forme, rouverts par l'analyseur HTML après chaque paragraphe tant qu'ils ne sont pas fermés. */
const FORMATTING_TAGS = new Set(['a', 'b', 'big', 'code', 'em', 'font', 'i', 'nobr', 's', 'small', 'strike', 'strong', 'tt', 'u']);
/** Éléments « spéciaux » de l'analyseur HTML : l'algorithme d'adoption ne les ferme pas, il les déplace. */
const SPECIAL = new Set(['address', 'applet', 'area', 'article', 'aside', 'base', 'basefont', 'bgsound', 'blockquote', 'body', 'br', 'button', 'caption', 'center', 'col', 'colgroup', 'dd', 'details', 'dir', 'div', 'dl', 'dt', 'embed', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header', 'hgroup', 'hr', 'html', 'iframe', 'img', 'input', 'keygen', 'li', 'link', 'listing', 'main', 'marquee', 'menu', 'meta', 'nav', 'noembed', 'noframes', 'noscript', 'object', 'ol', 'p', 'param', 'plaintext', 'pre', 'script', 'search', 'section', 'select', 'source', 'style', 'summary', 'table', 'tbody', 'td', 'template', 'textarea', 'tfoot', 'th', 'thead', 'title', 'tr', 'track', 'ul', 'wbr', 'xmp']);
/** Balises de bloc qui ferment un <p> ouvert (et les mises en forme qu'il contient). */
const P_CLOSERS = new Set(['address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'header', 'hgroup', 'main', 'menu', 'nav', 'ol', 'p', 'section', 'summary', 'ul', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'listing', 'form', 'table', 'hr', 'li', 'dd', 'dt']);
/**
 * Fins implicites : une nouvelle balise du même groupe ferme la précédente, mais seulement dans sa
 * portée (un <li> d'une liste imbriquée ne ferme pas celui de la liste englobante, ni un <td> d'un
 * tableau imbriqué celui du tableau englobant) : [balises fermées, limites de portée].
 */
const TABLE_SCOPE = ['table', 'template', 'html'];
const BUTTON_SCOPE = ['table', 'td', 'th', 'caption', 'marquee', 'object', 'applet', 'template', 'button', 'html'];
const SIBLING_CLOSE: Record<string, [string[], string[]]> = {
  li: [['li'], ['ul', 'ol', ...BUTTON_SCOPE]],
  dd: [['dd', 'dt'], ['dl', ...BUTTON_SCOPE]],
  dt: [['dd', 'dt'], ['dl', ...BUTTON_SCOPE]],
  td: [['td', 'th'], TABLE_SCOPE],
  th: [['td', 'th'], TABLE_SCOPE],
  tr: [['tr'], TABLE_SCOPE],
  tbody: [['tbody', 'thead', 'tfoot'], TABLE_SCOPE],
  thead: [['tbody', 'thead', 'tfoot'], TABLE_SCOPE],
  tfoot: [['tbody', 'thead', 'tfoot'], TABLE_SCOPE],
  option: [['option'], ['select', ...BUTTON_SCOPE]],
};

/** Blancs du tokeniseur HTML (le retour chariot est normalisé avant). */
const isWs = (c: string) => c === ' ' || c === '\n' || c === '\t' || c === '\f' || c === '\r';

/**
 * Fin d'une balise ouverte en `k` (juste après son nom), comme le tokeniseur HTML : un « > » dans une
 * valeur d'attribut entre guillemets ne la ferme pas. Renvoie l'indice du « > » (-1 : fin du fichier
 * dans la balise) et le nombre d'attributs.
 */
function tagEnd(src: string, k: number): { gt: number; attrs: number } {
  const n = src.length;
  let p = k;
  let attrs = 0;
  for (;;) {
    while (p < n && (isWs(src[p]) || src[p] === '/')) p++;
    if (p >= n) return { gt: -1, attrs };
    if (src[p] === '>') return { gt: p, attrs };
    // nom d'attribut (son premier caractère peut être « = »)
    attrs++;
    p++;
    while (p < n && !isWs(src[p]) && src[p] !== '/' && src[p] !== '>' && src[p] !== '=') p++;
    while (p < n && isWs(src[p])) p++;
    if (src[p] !== '=') continue;
    p++;
    while (p < n && isWs(src[p])) p++;
    const q = src[p];
    if (q === '"' || q === "'") {
      const e = src.indexOf(q, p + 1);
      if (e < 0) return { gt: -1, attrs };
      p = e + 1;
    } else while (p < n && !isWs(src[p]) && src[p] !== '>') p++;
  }
}

/**
 * Accolades ouvrantes non fermées tolérées. L'analyse CSS de Chromium, faite dès qu'un <style> (HTML,
 * SVG ou XHTML) est créé, même dans un document inerte, ne termine plus au-delà de ~5 000 blocs
 * imbriqués : un HTML de 4 Mo aux en-têtes <style> répétés (7 000 niveaux) figeait puis faisait planter
 * l'onglet. Compté sur toute la source, plus simple et plus sûr que de suivre chaque <style> : aucun vrai
 * texte, feuille de style ou script n'a des centaines d'accolades ouvertes à la fois.
 */
const MAX_BRACE_DEPTH = 1000;

/** Vrai si la source a plus de MAX_BRACE_DEPTH accolades « { » ouvertes à la fois (une « } » sans ouvrante est ignorée). */
export function bracesTooDeep(src: string): boolean {
  let d = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 123) {
      if (++d > MAX_BRACE_DEPTH) return true;
    } else if (c === 125 && d > 0) d--;
  }
  return false;
}

export interface GuardOptions {
  /** Profondeur tolérée (défaut MAX_OPEN_DEPTH). */
  maxDepth?: number;
}

/**
 * Modèle simplifié, en une passe sur la source, de la pile d'éléments ouverts de l'analyseur HTML :
 * fins implicites (p, li, td…), balises fermantes orphelines ignorées, « /> » ignoré en HTML hors
 * SVG/MathML, mises en forme non fermées rouvertes à chaque paragraphe (au plus 3 identiques, comme
 * l'analyseur). Vrai si la source dépasse la profondeur tolérée, si les réouvertures de mises en forme
 * produiraient plus de MAX_ELEMENTS éléments (« <p><b class="cN">x » × 4 000, 90 Ko : 8 millions
 * d'éléments, 5 s d'analyse), ou si le travail estimé de l'analyseur dépasse MAX_PARSE_WORK. Un document
 * mal fermé mais réel (<p><font size=3>… sans </font>) passe.
 *
 * Le balayage suit le tokeniseur là où une erreur ferait sauter du balisage réel (ce qui désarmait la
 * garde) : nom de balise jusqu'au blanc, « / » ou « > » ; « > » entre guillemets ; en HTML, un nom
 * préfixé (« x:title ») est un élément ordinaire, <noscript> n'a pas de contenu brut, ni <style> ou
 * <title> dans du SVG / MathML ; commentaires « <!--> » et « --!> », « <![CDATA[ » hors SVG / MathML
 * fermé au premier « > ». Un contenu brut sans balise fermante n'interrompt plus le balayage : la suite
 * est comptée comme du balisage (au pire une surestimation).
 */
export function sourceTooComplex(src: string, html: boolean, opts: GuardOptions = {}): boolean {
  if (bracesTooDeep(src)) return true;
  const maxDepth = opts.maxDepth ?? MAX_OPEN_DEPTH;
  const stack: string[] = [];
  // nombre d'éléments enfants de chaque élément de la pile (coût des déplacements de l'algorithme d'adoption)
  const kids: number[] = [];
  const open = new Map<string, number>();
  const has = (n: string) => (open.get(n) ?? 0) > 0;
  // Mises en forme actives (clé = balise complète ; au plus 3 entrées identiques comptées, comme l'analyseur)
  const afe = new Map<string, number>();
  const afeByName = new Map<string, string[]>();
  let afeSize = 0;
  // mises en forme sorties de la pile par une fin implicite, rouvertes au prochain texte ou élément en ligne
  let out: string[] = [];
  let reopened = 0;
  let work = 0;
  // attributs accumulés sur <html> et <body> (les balises parasites y fusionnent les leurs)
  let htmlAttrs = 0;
  let bodyAttrs = 0;
  // contenus bruts dont la balise fermante manque plus loin (recherche inutile à refaire : coût quadratique)
  const noClose = new Set<string>();
  const push = (n: string) => {
    if (kids.length) kids[kids.length - 1]++;
    stack.push(n);
    kids.push(0);
    open.set(n, (open.get(n) ?? 0) + 1);
    return stack.length > maxDepth;
  };
  /** Parcours de pile de l'analyseur jusqu'à la plus proche des balises `names` (toute la pile sinon). */
  const walk = (names: string[]) => {
    let d = stack.length;
    for (const n of names) if (has(n)) d = Math.min(d, stack.length - stack.lastIndexOf(n));
    work += d;
    return work > MAX_PARSE_WORK;
  };
  /** Ferme jusqu'à `n` compris ; les mises en forme fermées au passage (sauf `keep`) seront rouvertes. */
  const popThrough = (n: string, keep?: string) => {
    if (!has(n)) return;
    let kept = false;
    for (;;) {
      const t = stack.pop()!;
      kids.pop();
      open.set(t, open.get(t)! - 1);
      if (t === keep && !kept) kept = true;
      else if (FORMATTING_TAGS.has(t) && afeByName.get(t)?.length) out.push(t);
      if (t === n) break;
    }
    if (out.length > afeSize) out = out.slice(out.length - afeSize);
  };
  /** Ferme la plus proche des balises `targets` si elle est dans sa portée (recherche bornée à 64 niveaux). */
  const closeInScope = (targets: string[], limits: string[]) => {
    for (let d = stack.length - 1; d >= 0 && d >= stack.length - 64; d--) {
      if (targets.includes(stack[d])) return popThrough(stack[d]);
      if (limits.includes(stack[d])) return;
    }
  };
  const afeRemoveLast = (name: string) => {
    const key = afeByName.get(name)?.pop();
    if (key === undefined) return;
    const c = afe.get(key)!;
    afe.set(key, c - 1);
    if (c <= 3) afeSize--;
    const at = out.lastIndexOf(name);
    if (at >= 0) out.splice(at, 1);
    if (out.length > afeSize) out = out.slice(out.length - afeSize);
  };
  /**
   * Un tour de l'algorithme d'adoption (HTML : mise en forme mal imbriquée, lien dans un lien). Si un
   * élément spécial (bloc, liste…) est ouvert au-dessus de la mise en forme `name`, l'analyseur ne ferme
   * rien : il retire de la pile les éléments intermédiaires (sauf les trois mises en forme les plus
   * proches du bloc, recopiées), retire la mise en forme, en place une copie juste au-dessus de ce bloc
   * et y déplace tous les enfants du bloc. Renvoie l'indice de la copie, -1 s'il n'y a pas de tel bloc.
   */
  const adoptOnce = (name: string): number => {
    const fi = stack.lastIndexOf(name);
    if (fi < 0) return -1;
    let fb = fi + 1;
    while (fb < stack.length && !SPECIAL.has(stack[fb])) fb++;
    work += fb - fi;
    if (fb >= stack.length) return -1;
    work += kids[fb];
    for (let d = fb - 1, counter = 1; d > fi; d--, counter++) {
      const t = stack[d];
      const inAfe = FORMATTING_TAGS.has(t) && !!afeByName.get(t)?.length;
      if (inAfe && counter <= 3) continue;
      if (inAfe) afeRemoveLast(t);
      stack.splice(d, 1);
      kids.splice(d, 1);
      open.set(t, open.get(t)! - 1);
      fb--;
    }
    stack.splice(fi, 1);
    kids.splice(fi, 1);
    // le bloc est maintenant en fb - 1 : sa copie de la mise en forme juste au-dessus, avec ses enfants
    stack.splice(fb, 0, name);
    kids.splice(fb, 0, kids[fb - 1]);
    kids[fb - 1] = 1;
    return fb;
  };
  /**
   * Algorithme d'adoption complet : au plus 8 tours ; la copie est fermée dès qu'aucun bloc n'est ouvert
   * au-dessus d'elle. Renvoie l'indice de la copie restée ouverte après 8 tours, -1 si elle est fermée.
   * La pile garde sa profondeur pendant ces déplacements (l'ancien modèle la vidait jusqu'à la mise en
   * forme : un sommaire mutilé de 400 Ko montait à 1 700 niveaux et coûtait 14 s sans être refusé).
   */
  const adopt = (name: string): number => {
    for (let round = 0; round < 8; round++) {
      if (adoptOnce(name) < 0) {
        afeRemoveLast(name);
        popThrough(name, name);
        return -1;
      }
    }
    return stack.lastIndexOf(name);
  };
  const afeClear = () => {
    afe.clear();
    afeByName.clear();
    afeSize = 0;
    out = [];
  };
  /** Réouverture des mises en forme (vrai si la profondeur ou le total d'éléments rouverts dépasse les plafonds). */
  const reopen = () => {
    if (!out.length) return false;
    reopened += out.length;
    const names = out;
    out = [];
    for (const n of names) if (push(n)) return true;
    return reopened > MAX_ELEMENTS;
  };
  const foreign = () => has('svg') || has('math');
  // Prochaine occurrence connue de chaque fin de commentaire (-1 : plus aucune). Rechercher « --!> » jusqu'au
  // bout du fichier à chaque « <!-- » (un document qui n'en a pas) rendait le balayage quadratique : un HTML
  // de 20 Mo à un commentaire par section prenait 50 s. Une recherche n'est refaite qu'une fois la position
  // mémorisée dépassée : les zones parcourues ne se recouvrent pas, le coût total reste linéaire.
  const nextEnd = new Map<string, number>();
  const findFrom = (pat: string, from: number) => {
    const known = nextEnd.get(pat);
    if (known !== undefined && (known < 0 || known >= from)) return known;
    const at = src.indexOf(pat, from);
    nextEnd.set(pat, at);
    return at;
  };
  let textFrom = 0;
  for (let i = src.indexOf('<'); i >= 0; i = src.indexOf('<', i + 1)) {
    if (src.startsWith('<!--', i)) {
      // HTML : « <!--> » et « <!---> » sont des commentaires vides ; « --!> » ferme aussi un commentaire.
      let end: number;
      if (html && src[i + 4] === '>') end = i + 5;
      else if (html && src.startsWith('->', i + 4)) end = i + 6;
      else {
        const a = findFrom('-->', i + 4);
        const b = html ? findFrom('--!>', i + 4) : -1;
        end = a >= 0 && (b < 0 || a < b) ? a + 3 : b >= 0 ? b + 4 : -1;
      }
      // sans fin : tout le reste est un commentaire, pour l'analyseur aussi
      if (end < 0) break;
      if (/\S/.test(src.slice(textFrom, i)) && reopen()) return true;
      i = end - 1;
      textFrom = end;
      continue;
    }
    if (src.startsWith('<![CDATA[', i)) {
      // HTML hors SVG / MathML : faux commentaire fermé au premier « > » ; sinon section CDATA.
      let end: number;
      if (html && !foreign()) end = src.indexOf('>', i + 9) + 1;
      else {
        const e = src.indexOf(']]>', i + 9);
        end = e < 0 ? 0 : e + 3;
      }
      if (end <= 0) break;
      if (/\S/.test(src.slice(textFrom, i)) && reopen()) return true;
      i = end - 1;
      textFrom = end;
      continue;
    }
    const closing = src[i + 1] === '/';
    const j = i + (closing ? 2 : 1);
    if (!/[A-Za-z]/.test(src[j] ?? '')) continue;
    // nom de balise : jusqu'au blanc, « / » ou « > » (comme le tokeniseur)
    let k = j + 1;
    while (k < src.length && !isWs(src[k]) && src[k] !== '/' && src[k] !== '>') k++;
    const { gt, attrs } = tagEnd(src, k);
    if (gt < 0) break;
    // texte avant la balise : l'analyseur y rouvre les mises en forme fermées par un paragraphe
    if (/\S/.test(src.slice(textFrom, i)) && reopen()) return true;
    textFrom = gt + 1;
    const name = src.slice(j, k).toLowerCase();
    // HTML : « x:div » est un élément inconnu, pas un <div> ; XML : le préfixe d'espace de noms est retiré.
    const local = html ? name : name.slice(name.indexOf(':') + 1);
    i = gt;
    if (closing) {
      if (walk([local])) return true;
      if (local === 'td' || local === 'th' || local === 'caption' || local === 'table') afeClear();
      if (FORMATTING_TAGS.has(local)) {
        // copie restée dans la liste des mises en forme actives quand l'adoption a déplacé un bloc
        if (html && afeByName.get(local)?.length) {
          adopt(local);
          if (work > MAX_PARSE_WORK) return true;
          continue;
        }
        afeRemoveLast(local);
        popThrough(local, local);
      } else popThrough(local);
      continue;
    }
    if (P_CLOSERS.has(local)) {
      if (walk(['p'])) return true;
      closeInScope(['p'], BUTTON_SCOPE);
    }
    const sib = SIBLING_CLOSE[local];
    if (sib) {
      if (walk(sib[0])) return true;
      closeInScope(sib[0], sib[1]);
    }
    if (local === 'td' || local === 'th' || local === 'caption') afeClear();
    if (local === 'a') {
      // un lien dans un lien ferme le premier (algorithme d'adoption), puis le retire de la pile
      if (html && afeByName.get('a')?.length) {
        const at = adopt('a');
        if (at >= 0) {
          afeRemoveLast('a');
          stack.splice(at, 1);
          if (at > 0) kids[at - 1] += kids[at] - 1;
          kids.splice(at, 1);
          open.set('a', open.get('a')! - 1);
        }
        if (work > MAX_PARSE_WORK) return true;
      } else {
        afeRemoveLast('a');
        popThrough('a', 'a');
      }
    }
    // éléments en ligne : précédés de la réouverture des mises en forme
    if (!P_CLOSERS.has(local) && !SIBLING_CLOSE[local] && local !== 'table' && local !== 'caption' && reopen()) return true;
    if (local === 'html' || local === 'body') {
      // balise parasite : ses attributs sont comparés à ceux déjà portés par l'élément
      if (local === 'html') {
        work += attrs * htmlAttrs;
        htmlAttrs += attrs;
      } else {
        work += attrs * bodyAttrs;
        bodyAttrs += attrs;
      }
      if (work > MAX_PARSE_WORK) return true;
      continue;
    }
    if (VOID_TAGS.has(local) || local === 'head') continue;
    if (src[gt - 1] === '/' && (!html || foreign() || local === 'svg' || local === 'math')) continue;
    const raw =
      RAW_TEXT_TAGS.has(name) && !noClose.has(name) && !(html && (name === 'noscript' || foreign() || (has('select') && name !== 'script')));
    if (raw) {
      // contenu brut (« if (a<b) » d'un script) : sauté jusqu'après la balise fermante
      const re = new RegExp(`</${name}(?=[\\t\\n\\f\\r />]|$)`, 'ig');
      re.lastIndex = gt;
      const m = re.exec(src);
      if (m) {
        const e = tagEnd(src, m.index + m[0].length).gt;
        if (e < 0) break;
        i = e;
        textFrom = e + 1;
        continue;
      }
      // balise fermante absente : la suite est balayée comme du balisage (surestimation sans danger)
      noClose.add(name);
      continue;
    }
    if (push(local)) return true;
    if (FORMATTING_TAGS.has(local)) {
      const key = src.slice(j, gt).replace(/\s+/g, ' ').toLowerCase();
      const c = afe.get(key) ?? 0;
      afe.set(key, c + 1);
      if (c < 3) afeSize++;
      const l = afeByName.get(local);
      if (l) l.push(key);
      else afeByName.set(local, [key]);
      if (afeSize > maxDepth) return true;
    }
  }
  return false;
}
