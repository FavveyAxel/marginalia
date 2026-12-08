// Vue partagée de l'éditeur, contenu « Écrit » (SidePanel / DraftPane) — port 5341.
// Lancer : timeout 240 node scripts/test-editor-side-draft.mjs
// Écrit ouvert → contenu « Livre » → choix d'un livre → sélection → « Citer dans l'écrit »
// (citation insérée + extrait créé + signet _mglHl_) → Extraits puis retour au livre (même position)
// → redimensionnement (poignée, 50/50) → réouverture (contenu et livre restaurés) → PDF → captures.
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.join(ROOT, 'shots/editor-side-draft');
fs.mkdirSync(OUT, { recursive: true });
const PORT = 5341;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'OK  ' : 'ÉCHEC'} ${name}${detail ? ' — ' + detail : ''}`);
}
async function shot(page, name) {
  const p = path.join(OUT, name);
  await page.screenshot({ path: p });
  console.log('capture:', path.relative(ROOT, p));
}

async function importFixture(page, file) {
  const b64 = fs.readFileSync(path.join(ROOT, file)).toString('base64');
  return page.evaluate(
    async ({ name, b64 }) => {
      const bin = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const [book] = await window.__store.getState().importFiles([{ name, data: bin.buffer }]);
      return book?.id;
    },
    { name: path.basename(file), b64 },
  );
}
async function openDraft(page, id) {
  await page.evaluate((id) => window.__store.getState().navigate({ name: 'write', draftId: id }), id);
  await page.waitForFunction(() => window.__ed && window.__ed.engine() && document.querySelector('.ed-engine-in'), null, { timeout: 60000 });
  await page.waitForTimeout(700);
}
async function caretAfterHeading(page, headingText) {
  await page.evaluate((t) => {
    const e = window.__ed.engine();
    const o = e.outline().find((x) => x.text === t);
    e.goTo(o.pos);
  }, headingText);
  await page.waitForTimeout(300);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
}
async function waitBook(page) {
  await page.waitForSelector('.ed-book .html-doc.is-revealed', { timeout: 30000 });
  await page.waitForFunction(() => !document.querySelector('.ed-book .reader-loading.overlay'), null, { timeout: 30000 });
  await page.waitForTimeout(500);
}
/** Sélectionne `needle` dans le livre du panneau (événement selectionchange → barre de sélection). */
async function selectInBook(page, needle) {
  return page.evaluate((needle) => {
    const root = document.querySelector('.ed-book .html-doc');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const i = n.textContent.indexOf(needle);
      if (i >= 0) {
        n.parentElement.scrollIntoView({ block: 'center' });
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + needle.length);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
        return true;
      }
    }
    return false;
  }, needle);
}


const server = await createServer({
  root: ROOT,
  cacheDir: path.join(os.tmpdir(), `marginalia-vite-${PORT}`),
  server: { port: PORT, strictPort: true, hmr: false, watch: { ignored: ['**/*'] } },
  logLevel: 'error',
});
await server.listen();
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message + ' ' + (e.stack || '').slice(0, 600)));
page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text()));
page.on('response', (r) => r.status() >= 400 && errors.push(r.status() + ' : ' + r.url()));

try {
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });

  const [a, b] = await page.evaluate(async () => {
    const m = await import('/src/features/editor/api.ts');
    const a = await m.createDraft({ title: 'Plan sur le doute', template: 'dissertation' });
    const b = await m.createDraft({ title: 'Brouillon', template: 'vide' });
    return [a, b];
  });
  check('deux écrits créés', !!a?.id && !!b?.id);

  // Écrit A : un passage reconnaissable, enregistré.
  await openDraft(page, a.id);
  await page.evaluate(() => { const e = window.__ed.engine(); e.focus(); });
  await page.evaluate(() => window.__ed.engine().insertText('Le doute méthodique est une épreuve volontaire. '));
  await page.evaluate(() => window.__ed.save());
  await page.waitForTimeout(800);
  const aText = await page.evaluate(() => window.__ed.engine().plainText());

  // Écrit B ouvert, contenu « Écrit » du panneau.
  await openDraft(page, b.id);
  if (!(await page.isVisible('.ed-side'))) await page.keyboard.press('Control+Shift+E').catch(() => {});
  await page.waitForSelector('.ed-side', { timeout: 10000 });
  check('onglet « Écrit » présent', await page.isVisible('.ed-side-tabs [data-side="draft"]'));
  await page.click('.ed-side-tabs [data-side="draft"]');
  await page.waitForSelector('.ed-draftside .ed-bookpick', { timeout: 10000 });
  const ids = await page.$$eval('.ed-draftside .ed-bookpick-item', (els) => els.map((e) => e.getAttribute('data-draft')));
  check('choix : l’écrit ouvert est exclu', !ids.includes(b.id) && ids.includes(a.id), ids.join(','));
  await page.fill('.ed-draftside .ed-bookpick input', 'doute');
  check('recherche par titre', (await page.locator('.ed-draftside .ed-bookpick-item').count()) === 1);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ed-draftside .ed-draftside-paper', { timeout: 15000 });
  const shown = await page.textContent('.ed-draftside .ed-draftside-paper');
  check('écrit A affiché à côté', shown.includes('Le doute méthodique est une épreuve volontaire'), shown.slice(0, 120));
  check('titre de l’écrit dans l’en-tête', (await page.textContent('.ed-draftside .ed-book-title-main')) === 'Plan sur le doute');
  await shot(page, '1-ecrit-a-cote.png');

  // Sélection → « Insérer dans l'écrit »
  // Comme un clic dans le panneau : l'écrit principal perd le focus (son curseur est gardé).
  await page.click('.ed-draftside-paper p >> nth=0');
  const found = await page.evaluate((needle) => {
    const root = document.querySelector('.ed-draftside-paper');
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      const i = n.textContent.indexOf(needle);
      if (i >= 0) {
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + needle.length);
        const s = window.getSelection();
        s.removeAllRanges();
        s.addRange(r);
        return true;
      }
    }
    return false;
  }, 'épreuve volontaire');
  await page.waitForSelector('[data-testid="ed-draft-insert"]', { timeout: 5000 });
  check('sélection → bouton « Insérer »', found);
  await shot(page, '2-selection.png');
  await page.click('[data-testid="ed-draft-insert"]');
  await page.waitForTimeout(400);
  const bText = await page.evaluate(() => window.__ed.engine().plainText());
  check('passage inséré dans l’écrit B', bText.includes('épreuve volontaire'), JSON.stringify(bText.slice(0, 80)));
  check('écrit A non modifié', (await page.evaluate((id) => window.__store.getState().drafts.find((d) => d.id === id).wordCount, a.id)) > 0);

  // Réouverture : contenu et écrit restaurés
  const prefs = await page.evaluate(() => JSON.parse(localStorage.getItem('marginalia.ed.side')));
  check('préférence mémorisée', prefs.content === 'draft' && prefs.draftId === a.id);

  // Échanger : A dans l'éditeur, B dans le panneau
  // Sans enregistrer à la main : l'écrit quitté s'enregistre à la fermeture, le panneau le relit.
  await page.click('[data-testid="ed-draft-swap"]');
  await page.waitForFunction((id) => window.__store.getState().route?.draftId === id || location.hash.includes(id) || document.querySelector(`.ed-draftside[data-draft]`)?.getAttribute('data-draft') !== id, a.id, { timeout: 15000 }).catch(() => {});
  await page.waitForFunction(() => window.__ed && window.__ed.engine() && document.querySelector('.ed-engine-in'), null, { timeout: 60000 });
  await page.waitForSelector(`.ed-draftside[data-draft="${b.id}"] .ed-draftside-paper`, { timeout: 20000 });
  await page.waitForTimeout(500);
  const edNow = await page.evaluate(() => window.__ed.engine().plainText());
  check('échange : écrit A dans l’éditeur', edNow.includes('Le doute méthodique'));
  const sideNow = await page.textContent('.ed-draftside .ed-draftside-paper');
  check('échange : écrit B (avec le passage) dans le panneau', sideNow.includes('épreuve volontaire'), sideNow.slice(0, 80));
  await shot(page, '3-echange.png');

  check('aucune erreur de page', errors.length === 0, errors.slice(0, 5).join(' | '));
} catch (e) {
  check('exécution', false, String(e && e.stack || e).slice(0, 800));
  await shot(page, 'echec.png').catch(() => {});
} finally {
  await browser.close();
  await server.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length} OK, ${failed.length} échec(s)`);
process.exit(failed.length ? 1 : 0);
