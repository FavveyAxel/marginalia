// Typographie française automatique pendant la frappe (insécables, guillemets, apostrophe, …, –).
// Greffée sur l'éditeur ProseMirror de SuperDoc par un plugin (handleTextInput) : le caractère tapé est
// inséré normalement, puis la correction est appliquée dans une transaction SÉPARÉE (groupe d'historique
// distinct) — un ⌘Z juste après annule donc la correction seulement et laisse le caractère tapé.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

export const NNBSP = ' ';
export const NBSP = ' ';
const KEY = 'marginalia.ed.frTypography';

let enabled = true;
try {
  enabled = localStorage.getItem(KEY) !== '0';
} catch {
  /* stockage indisponible : activée par défaut */
}
const listeners = new Set<() => void>();
export const typographyEnabled = (): boolean => enabled;
export function setTypographyEnabled(on: boolean): void {
  enabled = on;
  try {
    localStorage.setItem(KEY, on ? '1' : '0');
  } catch {
    /* ignoré */
  }
  listeners.forEach((l) => l());
}
export function subscribeTypography(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

interface Ch {
  ch: string;
  pos: number;
}
/** Caractères du paragraphe avant `from`, avec leur position (texte uniquement). */
function charsBefore(doc: Any, from: number, max = 160): Ch[] {
  const $f = doc.resolve(from);
  let d = $f.depth;
  while (d > 0 && $f.node(d).type.name !== 'paragraph') d--;
  const start = Math.max($f.start(d), from - max * 3);
  const out: Ch[] = [];
  doc.nodesBetween(start, from, (n: Any, pos: number) => {
    if (n.isText) {
      const t: string = n.text ?? '';
      for (let i = 0; i < t.length && pos + i < from; i++) if (pos + i >= start) out.push({ ch: t[i], pos: pos + i });
    }
    return true;
  });
  return out.slice(-max);
}

function inCode(state: Any, from: number): boolean {
  const $f = state.doc.resolve(from);
  for (let d = $f.depth; d > 0; d--) {
    const n = $f.node(d);
    if (/code|pre/i.test(n.type.name)) return true;
    const rp = n.attrs?.runProperties;
    if (rp && /mono|courier|consolas|menlo/i.test(JSON.stringify(rp))) return true;
  }
  for (const m of $f.marks()) if (/code/i.test(m.type.name)) return true;
  return false;
}

const URL_TOKEN = /(^|[^\p{L}])(https?:|ftp:|www\.)|:\/\/|@|\/\/|\w\.\w{2,}\//iu;
const SCHEMES = /^(https?|ftp|mailto|file|tel|data|www)$/i;

function trailingToken(chars: Ch[]): string {
  let i = chars.length;
  while (i > 0 && !/[\s  ]/.test(chars[i - 1].ch)) i--;
  return chars
    .slice(i)
    .map((c) => c.ch)
    .join('');
}

/** Calcule la correction pour `text` tapé en `from` : [début à remplacer, remplacement] ou null. */
export interface Correction {
  start: number;
  text: string;
  /** » fermant tapé après une espace : redevient « si la frappe suivante colle (citation imbriquée). */
  provisional?: boolean;
}

/** Un « reste ouvert avant `from` dans le paragraphe (guillemets imbriqués comptés), et du texte le suit. */
function quoteOpen(doc: Any, from: number): boolean {
  const cs = charsBefore(doc, from, 6000);
  let depth = 0;
  for (const c of cs) {
    if (c.ch === '«') depth++;
    else if (c.ch === '»' && depth > 0) depth--;
  }
  if (depth <= 0) return false;
  for (let i = cs.length - 1; i >= 0; i--) if (!/\s/.test(cs[i].ch)) return cs[i].ch !== '«';
  return false;
}

export function correction(state: Any, from: number, text: string): Correction | null {
  if (text.length !== 1) return null;
  const chars = charsBefore(state.doc, from);
  const last = chars[chars.length - 1];
  const prev = chars[chars.length - 2];
  const token = trailingToken(chars);
  const contiguous = (a: Ch | undefined, b: number) => !!a && a.pos + 1 === b;
  const urlish = URL_TOKEN.test(token);
  if (urlish && text !== ' ') return null;

  switch (text) {
    case ';':
    case '!':
    case '?':
    case ':': {
      if (!last) return null;
      const sp = text === ':' ? NBSP : NNBSP;
      if (/[  ]/.test(last.ch)) return null;
      if (last.ch === ' ') {
        if (!prev || /\s/.test(prev.ch)) return null;
        return contiguous(last, from) ? { start: last.pos, text: sp + text } : null;
      }
      if (text === ':') {
        if (SCHEMES.test(token)) return null;
        if (!/[\p{L})\]»”]/u.test(last.ch)) return null;
      } else if (!/[\p{L}\p{N})\]»”’'%]/u.test(last.ch)) return null;
      return { start: from, text: sp + text };
    }
    case '"': {
      if (inCode(state, from)) return null;
      // Après une espace, un « encore ouvert dans le paragraphe se ferme (habitude « "Bonjour " ») ;
      // l'espace tapée devient l'insécable qui précède ». Provisoire : si la frappe suivante colle au
      // guillemet (« dit "non" »), c'était une citation dans la citation, et il redevient ouvrant.
      if (last && /\s/.test(last.ch) && contiguous(last, from) && quoteOpen(state.doc, from))
        return /[\u00a0\u202f]/.test(last.ch) ? { start: from, text: '»', provisional: true } : { start: last.pos, text: NBSP + '»', provisional: true };
      const opening = !last || /[\s  ([{–—‘«]/.test(last.ch);
      if (opening) return { start: from, text: '«' + NBSP };
      if (/[  ]/.test(last.ch)) return { start: from, text: '»' };
      return { start: from, text: NBSP + '»' };
    }
    case "'":
      return { start: from, text: '’' };
    case '.':
      if (last?.ch === '.' && prev?.ch === '.' && chars[chars.length - 3]?.ch !== '.' && contiguous(prev, last!.pos) && contiguous(last, from))
        return { start: prev.pos, text: '…' };
      return null;
    case '-':
      if (last?.ch === '-' && prev?.ch !== '-' && contiguous(last, from)) return { start: last.pos, text: '–' };
      if (last?.ch === '–' && contiguous(last, from)) return { start: last.pos, text: '—' };
      return null;
    case ' ':
      // Espace insécable après le tiret de dialogue en début de paragraphe.
      if (last && chars.length === 1 && /[–—]/.test(last.ch) && contiguous(last, from)) return { start: from, text: NBSP };
      return null;
    default:
      return null;
  }
}

/** Position du caractère `text` qui vient d'être tapé en `from` (ou null s'il est introuvable). */
function typedAt(state: Any, from: number, text: string): number | null {
  const doc = state.doc;
  const at = (p: number) => p >= 0 && p + 1 <= doc.content.size && doc.textBetween(p, p + 1, '', '') === text;
  const sel = state.selection;
  if (sel.empty && sel.from - 1 >= from && at(sel.from - 1)) return sel.from - 1;
  for (let p = from; p <= from + 4; p++) if (at(p)) return p;
  return null;
}

const done = new WeakSet<object>();
const HIST_CLOSE = 'closeHistory$';
/** Dernier » provisoire posé, par vue (valable tant que le document n'a pas changé). */
const pending = new WeakMap<object, { doc: Any; start: number; end: number; text: string; reopen: string }>();
/** Ferme le groupe d'annulation courant (transaction vide marquée) : l'étape suivante est à part. */
function closeGroup(view: Any): void {
  view.dispatch(view.state.tr.setMeta(HIST_CLOSE, true));
}

/** Installe la typographie sur un éditeur SuperDoc (idempotent). */
export function attachTypography(ed: Any): boolean {
  if (!ed || done.has(ed) || typeof ed.registerPlugin !== 'function' || !ed.state?.plugins?.length) return false;
  const PluginCtor = ed.state.plugins[0].constructor;
  const plugin = new PluginCtor({
    props: {
      // Paragraphe vide d'une liste : la frappe y passe par une mutation du DOM sans handleTextInput (le
      // premier guillemet d'un élément de liste restait droit). La touche est alors traitée ici.
      handleKeyPress(view: Any, event: KeyboardEvent) {
        const k = event.key;
        if (!enabled || view.composing || event.isComposing || k.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return false;
        const { $from, empty, from } = view.state.selection;
        if (!empty || $from.parent.content.size !== 0) return false;
        return input(view, from, from, k);
      },
      handleTextInput(view: Any, from: number, to: number, text: string) {
        return input(view, from, to, text);
      },
    },
  });
  function input(view: Any, from: number, to: number, text: string): boolean {
    if (!enabled || view.composing || text.length !== 1) return false;
    const state = view.state;
    if (!state.selection.empty || from !== to) return false;
    // « » » provisoire juste avant le curseur, et la frappe colle : guillemet ouvrant d'une citation imbriquée
    const pend = pending.get(view);
    pending.delete(view);
    if (pend && pend.doc === state.doc && pend.end === from && /[\p{L}\p{N}([{‘“]/u.test(text)) {
      closeGroup(view);
      view.dispatch(state.tr.insertText(text, from, to));
      const at = typedAt(view.state, from, text);
      if (at !== null && view.state.doc.textBetween(pend.start, pend.end, '', '') === pend.text) {
        view.dispatch(view.state.tr.insertText(pend.reopen, pend.start, pend.end));
      }
      closeGroup(view);
      return true;
    }
    // « Espace après un guillemet ouvrant » : déjà insérée → on l'avale.
    if (text === ' ') {
      const cs = charsBefore(state.doc, from, 2);
      const l = cs[cs.length - 1];
      if (l && l.ch === NBSP && cs[cs.length - 2]?.ch === '«' && l.pos + 1 === from) return true;
    }
    if (inCode(state, from) && text !== ' ') return false;
    let c: Correction | null;
    try {
      c = correction(state, from, text);
    } catch {
      return false;
    }
    if (!c) return false;
    // 1) le caractère tapé, normalement ; 2) la correction, dans un groupe d'historique à part
    // (⌘Z rend le caractère tapé, comme Word). Fermeture provisoire : un seul groupe pour les deux
    // (⌘Z rend l'état d'avant la touche, sans guillemet droit isolé).
    if (c.provisional) closeGroup(view);
    view.dispatch(state.tr.insertText(text, from, to));
    // Le caractère n'est pas toujours en `from` : SuperDoc ouvre un nouveau « run » (paragraphe vide,
    // gras / italique qui vient de changer) et le texte tombe une ou deux positions plus loin. On le
    // retrouve (juste avant le curseur), sinon la correction s'ajoutait à côté de lui (« "Bonjour »).
    const at = typedAt(view.state, from, text);
    if (at === null) return true;
    const doc = view.state.doc;
    // caractères d'avant remplacés aussi (… – espace devant « ? ») : inchangés et au même endroit
    const before = state.doc.textBetween(c.start, from, '', '');
    if (c.start < from && (at < from || doc.textBetween(c.start, from, '', '') !== before)) return true;
    const tr = view.state.tr.insertText(c.text, at, at + 1);
    if (c.start < from) tr.delete(c.start, from);
    if (!c.provisional) tr.setMeta(HIST_CLOSE, true);
    view.dispatch(tr);
    if (c.provisional) {
      closeGroup(view);
      // « » » posé : de c.start (ou de la position du caractère tapé) jusqu'au curseur
      const start = c.start < from ? c.start : at;
      const end = view.state.selection.from;
      const shown = view.state.doc.textBetween(start, end, '', '');
      if (shown === c.text)
        pending.set(view, {
          doc: view.state.doc,
          start,
          end,
          text: shown,
          reopen: c.start < from ? ' «' + NBSP : '«' + NBSP,
        });
    }
    return true;
  }
  ed.registerPlugin(plugin);
  done.add(ed);
  return true;
}
