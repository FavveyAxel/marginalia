// Tests typographie française + rechercher/remplacer du module Écrire — port 5311.
// Lancer : timeout 300 node scripts/test-editor-typo-find.mjs
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = 5311;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? 'OK  ' : 'ÉCHEC'} ${name}${detail ? ' — ' + detail : ''}`);
}
const vis = (s) => s.replace(/ /g, '⍽').replace(/ /g, '␣');

const server = await createServer({ root: ROOT, cacheDir: path.join(os.tmpdir(), `marginalia-vite-${PORT}`), server: { port: PORT, strictPort: true }, logLevel: 'error' });
await server.listen();
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message + (process.env.STACK ? ' ' + String(e.stack).slice(0, 900) : '')));
page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text()));
try {
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });
  const d = await page.evaluate(async () => {
    const m = await import('/src/features/editor/api.ts');
    return m.createDraft({ title: 'Test typo', html: '<p>Début</p>' });
  });
  await page.evaluate((id) => window.__store.getState().navigate({ name: 'write', draftId: id }), d.id);
  await page.waitForFunction(() => window.__ed && window.__ed.engine() && document.querySelector('.ed-engine-in'), null, { timeout: 60000 });
  await page.waitForTimeout(1800); // laisse le temps à l'installation du plugin (1 s)
  const text = () => page.evaluate(() => window.__ed.engine().plainText());
  const lastPara = async () => {
    const t = (await text()).split('\n').filter((x) => x !== '');
    return t[t.length - 1] ?? '';
  };
  const newPara = async () => {
    // Le curseur doit être dans un NOUVEAU paragraphe vide (machine chargée : on revérifie).
    for (let i = 0; i < 4; i++) {
      const n0 = (await text()).split('\n').length;
      await page.evaluate(() => window.__ed.engine().focus());
      await page.waitForTimeout(200);
      await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(150);
      if ((await text()).split('\n').length > n0) return;
    }
  };
  const type = async (s, delay = 12) => page.keyboard.type(s, { delay });

  // ── Entrée juste après un déplacement du curseur par le navigateur (Fin, Ctrl+Fin…) ──
  // Fil de l'interface occupé : la touche suivante peut arriver avant « selectionchange ». Reproduit ici
  // sans dépendre de la charge : le curseur est mis en fin de document dans le DOM, et Entrée est envoyée
  // dans la même tâche (avant tout selectionchange). Le paragraphe doit être créé APRÈS « Début ».
  {
    await page.evaluate(() => window.__ed.engine().focus());
    await page.waitForTimeout(200);
    const r = await page.evaluate(() => {
      const pm = document.activeElement?.closest?.('.ProseMirror');
      if (!pm) return 'pas de ProseMirror actif';
      const w = document.createTreeWalker(pm, NodeFilter.SHOW_TEXT);
      let last = null;
      for (let n = w.nextNode(); n; n = w.nextNode()) if (n.data.trim()) last = n;
      if (!last) return 'pas de texte';
      getSelection().collapse(last, last.data.length);
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      return 'ok';
    });
    await page.waitForTimeout(150);
    await type('Suite');
    const paras = (await text()).split('\n').filter((x) => x !== '');
    check('Entrée juste après un déplacement du curseur (selectionchange pas encore reçu) : nouveau paragraphe après le texte, frappe dedans', r === 'ok' && paras[paras.length - 2] === 'Début' && paras[paras.length - 1] === 'Suite', `${r} ${JSON.stringify(paras.slice(-3))}`);
  }

  // ── Typographie ──
  await newPara();
  await type('Bonjour !');
  check('espace fine insécable avant « ! » (espace tapée)', (await lastPara()) === 'Bonjour !', vis(await lastPara()));
  await newPara();
  await type('Vraiment?');
  check('insertion automatique avant « ? » (sans espace)', (await lastPara()) === 'Vraiment ?', vis(await lastPara()));
  await newPara();
  await type('Voici : un;deux');
  check('insécable avant « : », fine avant « ; »', (await lastPara()) === 'Voici : un ;deux', vis(await lastPara()));
  await newPara();
  await type('Il dit "bonjour" ok');
  check('guillemets « » avec insécables', (await lastPara()) === 'Il dit « bonjour » ok', vis(await lastPara()));
  await newPara();
  await type("l'été d'hier");
  check('apostrophe typographique', (await lastPara()) === 'l’été d’hier', await lastPara());
  await newPara();
  await type('Alors... bon -- non');
  check('… et –', (await lastPara()) === 'Alors… bon – non', await lastPara());
  await newPara();
  await type('-- Salut');
  check('espace insécable après le tiret de dialogue', (await lastPara()) === '– Salut', vis(await lastPara()));
  await newPara();
  await type('Voir https://exemple.fr/a?b=1&c=2 ou http://x.fr/it\'s...');
  check('URL non touchées', (await lastPara()) === "Voir https://exemple.fr/a?b=1&c=2 ou http://x.fr/it's...", vis(await lastPara()));
  await newPara();
  await type('Il est 12:30');
  check('heure 12:30 non touchée', (await lastPara()) === 'Il est 12:30', vis(await lastPara()));

  // Caractère tapé dans un nouveau « run » (début de paragraphe, gras / italique qui vient de changer) :
  // la correction remplace ce caractère au lieu de s'ajouter à côté.
  await newPara();
  await type('"Bonjour"', 40);
  check('guillemets en début de paragraphe', (await lastPara()) === '«\u00a0Bonjour\u00a0»', vis(await lastPara()));
  await newPara();
  await type("'a", 40);
  check('apostrophe en début de paragraphe', (await lastPara()) === '’a', vis(await lastPara()));
  await newPara();
  await type('dit ', 40);
  await page.keyboard.press('Control+b');
  await type('"fort', 40);
  await page.keyboard.press('Control+b');
  check('guillemet ouvrant juste après ⌘B', (await lastPara()) === 'dit «\u00a0fort', vis(await lastPara()));
  await newPara();
  await page.keyboard.press('Control+b');
  await type('Vraiment', 40);
  await page.keyboard.press('Control+b');
  await type('?', 40);
  check('« ? » juste après la fin du gras', (await lastPara()) === 'Vraiment\u202f?', vis(await lastPara()));
  await newPara();
  await type('"', 40);
  await page.keyboard.press('Control+i');
  await type('mot', 40);
  await page.keyboard.press('Control+i');
  await type('"', 40);
  check('guillemet fermant juste après un mot en italique', (await lastPara()) === '«\u00a0mot\u00a0»', vis(await lastPara()));
  await newPara();
  await type('"Bonjour "', 40);
  check('guillemet tapé après une espace, « ouvert : il le ferme', (await lastPara()) === '«\u00a0Bonjour\u00a0»', vis(await lastPara()));
  await newPara();
  await type('"', 40);
  await page.keyboard.press('Control+z');
  check('Cmd+Z après « en début de paragraphe : le guillemet tapé reste', (await lastPara()) === '"', vis(await lastPara()));

  // Citations imbriquées : un guillemet tapé après une espace ne ferme que provisoirement le « ouvert ;
  // si la frappe suivante colle au guillemet, c'est une citation dans la citation.
  const N = '\u00a0';
  await newPara();
  await type(`"Il m'a dit "non" hier."`, 40);
  check('citation imbriquée : « Il m’a dit « non » hier. »', (await lastPara()) === `«${N}Il m’a dit «${N}non${N}» hier.${N}»`, vis(await lastPara()));
  await newPara();
  await type('"Il part. "Reviens"', 40);
  check('seconde citation ouverte dans la première : « Il part. « Reviens »', (await lastPara()) === `«${N}Il part. «${N}Reviens${N}»`, vis(await lastPara()));
  await newPara();
  await type('"Descartes écrit : "je pense" "', 40);
  check('fermeture après une citation imbriquée et une espace', (await lastPara()) === `«${N}Descartes écrit${N}: «${N}je pense${N}»${N}»`, vis(await lastPara()));
  await newPara();
  const LONG = 'Une phrase assez longue pour dépasser la fenêtre de lecture du paragraphe, '.repeat(3);
  await type(`"${LONG}fin "`, 2);
  check('citation de plus de 160 caractères : le guillemet après l’espace la ferme', (await lastPara()) === `«${N}${LONG}fin${N}»`, vis((await lastPara()).slice(-20)));
  // Annulation, pas à pas
  await newPara();
  await type('"Bonjour "', 40);
  await page.keyboard.press('Control+z');
  check('⌘Z après la fermeture : retour à l’état d’avant la touche (pas de guillemet droit)', (await lastPara()) === `«${N}Bonjour `, vis(await lastPara()));
  await newPara();
  await type('"Il dit "n', 40);
  await page.keyboard.press('Control+z');
  check('⌘Z après la réouverture : retour à « … » fermé provisoirement', (await lastPara()) === `«${N}Il dit${N}»`, vis(await lastPara()));
  await page.keyboard.press('Control+z');
  check('second ⌘Z : retour à l’état d’avant le guillemet', (await lastPara()) === `«${N}Il dit `, vis(await lastPara()));
  // Premier guillemet d'un élément de liste
  await newPara();
  await page.evaluate(() => window.__ed.engine().toggleList('bullet'));
  await page.waitForTimeout(200);
  await type('"Point"', 40);
  check('premier guillemet d’un élément de liste', (await lastPara()) === `«${N}Point${N}»`, vis(await lastPara()));
  await page.evaluate(() => window.__ed.engine().toggleList('bullet'));

  // Annulation : ⌘Z juste après une correction n'annule que la correction
  await newPara();
  await type('Fin...');
  const before = await lastPara();
  await page.keyboard.press('Control+z');
  const after = await lastPara();
  check('Cmd+Z annule la correction seulement', before === 'Fin…' && after === 'Fin...', `${before} -> ${after}`);
  await newPara();
  await type('Hé !');
  await page.keyboard.press('Control+z');
  check('Cmd+Z sur espace fine : le « ! » reste', (await lastPara()) === 'Hé !', vis(await lastPara()));

  // Interrupteur
  const btn = page.locator('[data-tb="typo"]');
  check('interrupteur présent et actif', (await btn.count()) === 1 && (await btn.getAttribute('aria-pressed')) === 'true');
  await btn.click();
  await newPara();
  await type('Off !...');
  check('interrupteur désactivé : texte inchangé', (await lastPara()) === 'Off !...', vis(await lastPara()));
  check('préférence persistée', (await page.evaluate(() => localStorage.getItem('marginalia.ed.frTypography'))) === '0');
  await btn.click();

  // ── Rechercher / remplacer ──
  await newPara();
  await type('le chat et le chien. Le Chat, CHAT, école ecole Ecole, chatte, chat-bot.', 2);
  await page.evaluate(() => window.__ed.engine().focus());
  await page.keyboard.press('Control+f');
  await page.waitForSelector('[data-find="bar"]');
  check('⌘F ouvre la barre (sans champ remplacer)', (await page.locator('[data-find="replacement"]').count()) === 0);
  await page.fill('[data-find="query"]', 'chat');
  await page.waitForTimeout(400);
  const count = () => page.locator('[data-find="count"]').innerText();
  check('compteur « 1 sur N » (insensible à la casse)', /^1 sur 5$/.test(await count()), await count());
  const hl = await page.evaluate(() => document.querySelectorAll('.ProseMirror-search-match, .ProseMirror-active-search-match').length);
  check('toutes les occurrences surlignées', hl >= 5, String(hl));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  check('Entrée : occurrence suivante', /^2 sur 5$/.test(await count()), await count());
  check('le focus reste dans le champ', await page.evaluate(() => document.activeElement?.getAttribute('data-find') === 'query'));
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('Shift+Enter');
  await page.waitForTimeout(200);
  check('Maj+Entrée : précédente (boucle)', /^5 sur 5$/.test(await count()), await count());
  await page.click('[data-find="case"]');
  await page.waitForTimeout(300);
  check('sensible à la casse', /^1 sur 3$/.test(await count()), await count());
  await page.click('[data-find="case"]');
  await page.click('[data-find="word"]');
  await page.waitForTimeout(300);
  check('mot entier', /^1 sur 4$/.test(await count()), await count());
  await page.click('[data-find="word"]');
  await page.fill('[data-find="query"]', 'ecole');
  await page.waitForTimeout(300);
  check('accents distingués par défaut', /^1 sur 1$/.test(await count()) || (await count()).includes('sur 2'), await count());
  const before1 = await count();
  await page.click('[data-find="accents"]');
  await page.waitForTimeout(300);
  check('ignorer les accents', /^1 sur 3$/.test(await count()), `${before1} -> ${await count()}`);
  await page.click('[data-find="accents"]');

  // Remplacer
  await page.keyboard.press('Escape');
  check('Échap ferme la barre', (await page.locator('[data-find="bar"]').count()) === 0);
  check('Échap efface le surlignage', (await page.evaluate(() => document.querySelectorAll('.ProseMirror-search-match,.ProseMirror-active-search-match').length)) === 0);
  await page.evaluate(() => window.__ed.engine().focus());
  await page.keyboard.press('Control+Shift+h');
  await page.waitForSelector('[data-find="replacement"]');
  check('⌘⇧H ouvre avec le champ remplacer', true);
  const nBefore = (await text()).length;
  await page.fill('[data-find="query"]', 'chat');
  await page.fill('[data-find="replacement"]', 'renard');
  await page.waitForTimeout(300);
  await page.click('[data-find="replace"]');
  await page.waitForTimeout(300);
  let t = await lastPara();
  check('Remplacer : une occurrence', (t.match(/renard/g) ?? []).length === 1 && /^1 sur 4$/.test(await count()), `${t} | ${await count()}`);
  await page.click('[data-find="replace-all"]');
  await page.waitForTimeout(400);
  t = await lastPara();
  check('Tout remplacer', !/chat/i.test(t.replace(/chat-bot/g, '')) || (t.match(/renard/g) ?? []).length >= 6, t);
  await page.evaluate(() => window.__ed.engine().focus());
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(300);
  t = await lastPara();
  const rn = (t.match(/renard/g) ?? []).length;
  check('Tout remplacer = une seule étape d’annulation', rn === 1, `${rn} « renard » restant(s) : ${t}`);
  void nBefore;

  // ── Rechercher dans un long écrit : chaque occurrence atteinte est VISIBLE à l'écran ──
  {
    await page.keyboard.press('Escape');
    const PHRASE = 'La philosophie ne commence pas avec l’étonnement seulement, elle commence avec la question que l’on se pose à soi-même lorsque l’habitude se défait. ';
    const ps = [];
    for (let k = 0; k < 120; k++) ps.push(`<p>${PHRASE.repeat(4)}${k % 15 === 14 ? ` ZORGLUB${(k + 1) / 15}` : ''}</p>`);
    const dl = await page.evaluate(async (html) => (await import('/src/features/editor/api.ts')).createDraft({ title: 'Long', html }), ps.join(''));
    await page.evaluate((id) => window.__store.getState().navigate({ name: 'write', draftId: id }), dl.id);
    await page.waitForFunction((t) => document.querySelector('.ed-engine-in') && window.__ed?.engine()?.plainText().includes('ZORGLUB8'), null, { timeout: 60000 });
    await page.waitForTimeout(1500);
    /** La k-ième occurrence (1…8) est peinte entièrement dans la zone visible de .ed-scroll. */
    const shown = (k) =>
      page.evaluate((k) => {
        const ed = window.__ed.engine().debugEditor().editor;
        let pos = -1;
        ed.state.doc.descendants((n, p) => {
          if (pos >= 0) return false;
          if (n.isText && n.text.includes(`ZORGLUB${k}`)) pos = p + n.text.indexOf(`ZORGLUB${k}`);
          return true;
        });
        const sc = document.querySelector('.ed-scroll').getBoundingClientRect();
        for (const el of document.querySelectorAll('.ed-engine [data-pm-start]')) {
          if (el.closest('.ProseMirror') || el.children.length) continue;
          const a = +el.dataset.pmStart;
          const b = +el.dataset.pmEnd;
          if (!(a <= pos && pos < b)) continue;
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.top >= sc.top - 2 && r.bottom <= sc.bottom + 2) return true;
        }
        return false;
      }, k);
    await page.evaluate(() => window.__ed.engine().focus());
    await page.keyboard.press('Control+f');
    await page.waitForSelector('[data-find="bar"]');
    await page.fill('[data-find="query"]', 'ZORGLUB');
    await page.waitForTimeout(1200);
    const seen = [await shown(1)];
    for (let k = 2; k <= 8; k++) {
      await page.keyboard.press('Enter');
      await page.waitForTimeout(900);
      seen.push(await shown(k));
    }
    check('rechercher, long écrit : la première occurrence (loin dans le texte) est visible', seen[0], JSON.stringify(seen));
    check('rechercher, long écrit : Entrée amène chaque occurrence suivante à l’écran (8)', seen.every(Boolean), JSON.stringify(seen));
    await page.keyboard.press('Shift+Enter');
    await page.waitForTimeout(900);
    check('rechercher, long écrit : Maj+Entrée ramène la précédente à l’écran', await shown(7), await count());
    await page.keyboard.press('Escape');
  }
  await page.screenshot({ path: path.join(ROOT, 'shots/editor-typo-find.png') }).catch(() => {});
} catch (e) {
  check('exécution du test', false, String(e).slice(0, 400));
} finally {
  if (errors.length) console.log('ERREURS NAVIGATEUR:\n' + [...new Set(errors)].join('\n'));
  await browser.close();
  await server.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} vérifications réussies`);
process.exit(failed.length ? 1 : 0);
