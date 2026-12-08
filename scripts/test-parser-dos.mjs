// Déni de service des analyseurs de fichiers reçus (audit de fuzzing : F2, F3, F4, F5, F8, F9).
// Chaque petit fichier hostile (fabriqué en code, voir parser-dos-samples.mjs) doit être ouvert ou
// refusé (ReaderError, message en français) en moins de 2 s ; les gros fichiers légitimes (EPUB de
// 400 chapitres, sommaire de 5 000 entrées, page-list de 3 000 repères, spine à documents répétés,
// chapitre de 6 Mo…) doivent toujours s'ouvrir, avec le bon nombre de chapitres / entrées / pages.
//
// Lancer : timeout 600 node scripts/test-parser-dos.mjs
//   --base <réf git> : mesure (sans rien affirmer) les mêmes cas sur les analyseurs de cette révision
//   (copies temporaires *.__base.ts, effacées à la fin) — pour comparer avant / après.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { cmsHtml, guardConstructs, hostileSamples, legitSamples, referenceEpub, wordHtml } from './parser-dos-samples.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = Number(process.env.PARSER_DOS_PORT) || 5910;
const LIMIT_MS = 2000;
const baseAt = process.argv.indexOf('--base');
const BASE = baseAt > 0 ? process.argv[baseAt + 1] : null;

const MODULES = {
  parse: 'src/features/reader/html/parse.ts',
  meta: 'src/features/library/metadata.ts',
  merge: 'src/features/collab/docxMerge.ts',
};
const baseCopies = [];
if (BASE) {
  for (const [k, rel] of Object.entries(MODULES)) {
    const copy = rel.replace(/\.ts$/, '.__base.ts');
    fs.writeFileSync(path.join(ROOT, copy), execFileSync('git', ['show', `${BASE}:${rel}`], { cwd: ROOT }));
    baseCopies.push(path.join(ROOT, copy));
    MODULES[k] = copy;
  }
}
const cleanup = () => baseCopies.forEach((f) => fs.rmSync(f, { force: true }));
process.on('exit', cleanup);

let pass = 0;
let fail = 0;
const ok = (cond, label, detail = '') => {
  if (BASE) return console.log(`  ·  ${label}${detail ? ' — ' + detail : ''}`);
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? '  ✓' : '  ✗'} ${label}${detail ? ' — ' + detail : ''}`);
};

const PAGE_FNS = `
window.__dos = {
  dec(b64) { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u.buffer; },
  async book(b64, format, mod) {
    const p = await import(mod);
    const data = this.dec(b64);
    const t0 = performance.now();
    try {
      const r = await p.parseBook({ id: 'x', format, fileName: 'source.' + format, title: 'Livre', author: '', size: 0 }, data);
      const ms = performance.now() - t0;
      for (const u of r.urls) URL.revokeObjectURL(u);
      return { ms, ok: true, chapters: r.chapters.length, toc: r.toc.length, pages: r.pages.length, chars: r.chapters.reduce((s, c) => s + c.text.length, 0) };
    } catch (e) {
      return { ms: performance.now() - t0, ok: false, reader: e instanceof p.ReaderError, err: String(e && e.message || e).slice(0, 160) };
    }
  },
  async meta(b64, name, mod) {
    const m = await import(mod);
    const data = this.dec(b64);
    const t0 = performance.now();
    const r = await m.extractMetadata({ name, data });
    return { ms: performance.now() - t0, ok: true, title: r.title };
  },
  async guard(c, sizes, mod) {
    const g = await import(mod);
    const res = [];
    for (const size of sizes) {
      const src = c.pre + c.unit.repeat(Math.ceil(size / c.unit.length)) + c.post;
      let ms = Infinity, refused;
      for (let k = 0; k < 3; k++) { const t0 = performance.now(); refused = g.sourceTooComplex(src, c.html); ms = Math.min(ms, performance.now() - t0); }
      res.push({ size: src.length, ms, refused });
    }
    return res;
  },
  async overhead(src, guardMod, parseMod) {
    const g = await import(guardMod), p = await import(parseMod);
    let guard = Infinity, parse = Infinity, ok = true, chapters = 0;
    for (let k = 0; k < 3; k++) { const t0 = performance.now(); ok = !g.sourceTooComplex(src, true) && ok; guard = Math.min(guard, performance.now() - t0); }
    const data = new TextEncoder().encode(src).buffer;
    for (let k = 0; k < 2; k++) {
      const t0 = performance.now();
      const r = await p.parseBook({ id: 'x', format: 'html', fileName: 'source.html', title: 'Livre', author: '', size: 0 }, data);
      parse = Math.min(parse, performance.now() - t0);
      chapters = r.chapters.length;
      for (const u of r.urls) URL.revokeObjectURL(u);
    }
    return { guard, parse, ok, chapters };
  },
  async merge(n, noBase, mod) {
    const m = await import(mod);
    const mk = (tag) => Array.from({ length: n }, (_, i) => ({ xml: '', text: tag + ' paragraphe numero ' + i + ' avec une vingtaine de mots pour faire un peu de texte realiste ici et la ' + tag + i }));
    const mine = mk('a'), theirs = mk('b'), base = mk('c').map((b) => b.text);
    const t0 = performance.now();
    const out = m.merge3(noBase ? null : base, mine, theirs);
    const blocks = out.reduce((s, c) => s + (c.kind === 'same' ? c.blocks.length : c.mine.length + c.theirs.length), 0);
    return { ms: performance.now() - t0, ok: true, chunks: out.length, blocks };
  },
};`;

const server = await createServer({ root: ROOT, cacheDir: path.join(os.tmpdir(), `marginalia-vite-${PORT}`), server: { port: PORT, strictPort: true, hmr: false }, logLevel: 'error' });
await server.listen();
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox', '--js-flags=--max-old-space-size=4096'] });
let page;
async function newPage() {
  if (page) await page.close().catch(() => {});
  page = await browser.newPage();
  await page.addInitScript(PAGE_FNS);
  page.on('pageerror', (e) => console.log('   [pageerror]', String(e.message).slice(0, 160)));
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });
  await page.evaluate((mods) => Promise.all(mods.map((m) => import(m))), Object.values(MODULES).map((m) => '/' + m));
}
await newPage();

/** Un appel dans la page, abandonné (page recréée) après `wall` ms. */
async function call(fn, args, wall) {
  let timer;
  let crashed = false;
  const onCrash = () => (crashed = true);
  page.once('crash', onCrash);
  const r = await Promise.race([
    page.evaluate(([fn, args]) => window.__dos[fn](...args), [fn, args]).catch((e) => ({ ok: false, err: String(e.message || e).slice(0, 160), crash: crashed })),
    new Promise((res) => (timer = setTimeout(() => res({ ok: false, timeout: true, ms: wall }), wall))),
  ]);
  clearTimeout(timer);
  page.off('crash', onCrash);
  if (r.timeout || r.crash || crashed) await newPage();
  return r;
}
const fmtR = (r) =>
  r.timeout ? `ABANDON après ${(r.ms / 1000).toFixed(0)} s` : r.crash ? 'PLANTAGE de la page' : `${Math.round(r.ms)} ms, ${r.ok ? `ouvert${r.chapters !== undefined ? ` (${r.chapters} ch., ${r.toc} somm., ${r.pages} p.)` : r.chunks !== undefined ? ` (${r.chunks} morceaux)` : ''}` : `refusé : ${r.err}`}`;

try {
  console.log(BASE ? `Mesure sur ${BASE} (sans assertion)` : 'Fichiers hostiles : ouverts ou refusés en moins de 2 s');
  for (const s of await hostileSamples()) {
    const wall = BASE ? 120000 : 30000;
    const b64 = s.data ? s.data.toString('base64') : '';
    const r =
      s.kind === 'book' ? await call('book', [b64, s.format, '/' + MODULES.parse], wall) : s.kind === 'meta' ? await call('meta', [b64, s.file, '/' + MODULES.meta], wall) : await call('merge', [s.n, !!s.noBase, '/' + MODULES.merge], wall);
    const limit = s.limit ?? LIMIT_MS;
    const fast = !r.timeout && !r.crash && r.ms < limit;
    const clean = r.ok || r.reader === true;
    const counts = !s.expect || !r.ok || Object.entries(s.expect).every(([k, v]) => r[k] === v);
    ok(fast && clean && counts, `${s.finding} ${s.name} (${s.data ? (s.data.length / 1024).toFixed(0) + ' Ko' : 'n=' + s.n})`, fmtR(r) + (limit !== LIMIT_MS ? ` [plafond ${limit} ms]` : '') + (counts ? '' : ` attendu ${JSON.stringify(s.expect)}`));
  }
  console.log('Fichiers légitimes : toujours ouverts');
  for (const s of await legitSamples()) {
    const r = await call('book', [s.data.toString('base64'), s.format, '/' + MODULES.parse], 120000);
    const counts = Object.entries(s.expect).every(([k, v]) => r[k] === v);
    ok(r.ok && counts, `${s.name} (${(s.data.length / 1024).toFixed(0)} Ko)`, fmtR(r) + (counts ? '' : ` attendu ${JSON.stringify(s.expect)}`));
  }
  {
    // Très gros livre légitime : ouvrage de référence de 5 000 pages (plafond d'éléments du livre entier)
    const data = await referenceEpub(5000);
    const r = await call('book', [data.toString('base64'), 'epub', '/' + MODULES.parse], 120000);
    const els = r.ok ? await page.evaluate(async ([b64, mod]) => {
      const p = await import(mod);
      const b = await p.parseBook({ id: 'x', format: 'epub', fileName: 'source.epub', title: 'Livre', author: '', size: 0 }, window.__dos.dec(b64));
      return b.chapters.reduce((s, c) => s + c.el.getElementsByTagName('*').length + 1, 0);
    }, [data.toString('base64'), '/' + MODULES.parse]) : 0;
    ok(r.ok && r.chapters === 50 && r.pages === 5000, `EPUB ouvrage de référence de 5 000 pages (${(data.length / 1024).toFixed(0)} Ko)`, fmtR(r) + (els ? `, ${els} éléments (plafond 3 000 000 : marge ×${(3e6 / els).toFixed(1)})` : ''));
  }
  if (!BASE) {
    // Garde de structure : temps linéaire en la taille de la source, pour chaque construction (3 tailles,
    // ×4 à chaque fois : le temps ne doit pas être multiplié par plus de ~6 ; plancher de 3 ms contre le bruit).
    console.log('Garde de structure : temps linéaire (1, 4 et 16 millions de caractères)');
    const sizes = [1e6, 4e6, 16e6];
    for (const c of guardConstructs()) {
      let r = await call('guard', [c, sizes, '/src/features/reader/html/sourceGuard.ts'], 60000);
      if (!Array.isArray(r)) {
        ok(false, `garde linéaire : ${c.name}`, fmtR(r));
        continue;
      }
      const ratiosOf = (x) => [Math.max(3, x[1].ms) / Math.max(3, x[0].ms), Math.max(3, x[2].ms) / Math.max(3, x[1].ms)];
      if (!ratiosOf(r).every((q) => q < 6)) {
        // une mesure bruitée (ramasse-miettes) : nouvelle série, meilleur temps de chaque taille
        const again = await call('guard', [c, sizes, '/src/features/reader/html/sourceGuard.ts'], 60000);
        if (Array.isArray(again)) r = r.map((x, i) => (again[i].ms < x.ms ? again[i] : x));
      }
      const ratios = ratiosOf(r);
      ok(ratios.every((q) => q < 6) && r[2].ms < 2000, `garde linéaire : ${c.name}`, r.map((x) => `${(x.size / 1e6).toFixed(0)} M : ${x.ms.toFixed(0)} ms${x.refused ? ' (refusé)' : ''}`).join(', ') + ` — ×${ratios.map((q) => q.toFixed(1)).join(', ×')}`);
    }
    // Surcoût de la garde sur de gros documents légitimes riches en commentaires : moins de 10 % de l'ouverture.
    console.log('Garde de structure : surcoût sur de gros documents à commentaires');
    for (const [name, src] of [['HTML de CMS de 20 Mo (commentaire par section)', cmsHtml(20e6)], ['HTML exporté de Word de 5 Mo (mso)', wordHtml(5e6)]]) {
      const r = await call('overhead', [src, '/src/features/reader/html/sourceGuard.ts', '/' + MODULES.parse], 120000);
      ok(r.ok && r.guard < 0.1 * r.parse, name, r.parse ? `garde ${Math.round(r.guard)} ms pour ${Math.round(r.parse)} ms d'ouverture (${((100 * r.guard) / r.parse).toFixed(1)} %), ${r.chapters} ch.` : fmtR(r));
    }
  }
  {
    // fusion ordinaire : 400 paragraphes, quelques retouches de chaque côté, rapide et sans perte
    const r = await page.evaluate(async (mod) => {
      const m = await import(mod);
      const base = Array.from({ length: 400 }, (_, i) => `Paragraphe ${i} : la raison et le jugement conduisent l’esprit vers la vérité numéro ${i}.`);
      const blk = (t) => ({ xml: `<w:p>${t}</w:p>`, text: t });
      const mine = base.map((t, i) => blk(i % 37 === 0 ? t + ' (retouche mienne)' : t));
      const theirs = base.map((t, i) => blk(i % 53 === 0 ? t.replace('raison', 'Raison') : t));
      theirs.splice(200, 0, blk('Paragraphe ajouté par l’autre.'));
      const t0 = performance.now();
      const out = m.merge3(base, mine, theirs);
      const conflicts = out.filter((c) => c.kind === 'conflict').length;
      const blocks = out.reduce((s, c) => s + (c.kind === 'same' ? c.blocks.length : c.mine.length), 0);
      return { ms: performance.now() - t0, conflicts, blocks };
    }, '/' + MODULES.merge);
    ok(r.ms < 1000 && r.conflicts === 1 && r.blocks === 401, 'fusion ordinaire de 400 paragraphes', `${Math.round(r.ms)} ms, ${r.conflicts} conflit(s), ${r.blocks} paragraphes`);
  }
} finally {
  await browser.close();
  await server.close();
  cleanup();
}
if (!BASE) {
  console.log(`\n${pass} réussis, ${fail} échoués`);
  process.exit(fail ? 1 : 0);
}
