// Mise en page de l'éditeur : page jamais coupée à gauche, barre du haut complète jusqu'à la largeur minimale,
// sélection lisible en thème sombre et clair.
// Lancer : timeout 300 node scripts/test-editor-layout.mjs   (port 5455)
import { withApp } from './harness.mjs';

let failed = 0, passed = 0;
const ok = (c, m, extra = '') => { console.log(`${c ? 'OK  ' : 'FAIL'} ${m}${extra !== '' ? ' — ' + extra : ''}`); c ? passed++ : failed++; };

const SHORT = '<h1>Introduction</h1><p>La philosophie ne commence pas avec l’étonnement seulement, elle commence avec la question que l’on se pose à soi-même.</p><p>Montaigne écrit que philosopher, c’est apprendre à mourir.</p>';

async function open(page) {
  const id = await page.evaluate(async (html) => {
    window.__store.getState().updateSettings({ tourDone: true });
    const api = await import('/src/features/editor/api.ts');
    return (await api.createDraft({ title: 'Un écrit pour la mise en page', html })).id;
  }, SHORT);
  await page.evaluate((id) => window.__store.getState().navigate({ name: 'write', draftId: id }), id);
  await page.waitForFunction(() => window.__ed && window.__ed.engine() && document.querySelector('.ed-engine-in'), null, { timeout: 60000 });
  await page.waitForTimeout(900);
}

const measure = (page) =>
  page.evaluate(() => {
    const eng = document.querySelector('.ed-engine');
    eng.scrollLeft = 0;
    const er = eng.getBoundingClientRect();
    const pr = document.querySelector('.superdoc-page').getBoundingClientRect();
    // premier glyphe du premier paragraphe : l'élément sous ce point est-il bien dans la page ?
    const w = document.createTreeWalker(document.querySelector('.superdoc-page'), NodeFilter.SHOW_TEXT);
    let n, glyph = null;
    while ((n = w.nextNode())) if (n.data.trim()) { const r = document.createRange(); r.setStart(n, 0); r.setEnd(n, 1); glyph = r.getBoundingClientRect(); break; }
    const hit = glyph ? document.elementFromPoint(glyph.left + 1, glyph.top + glyph.height / 2) : null;
    const top = document.querySelector('.ed-topbar');
    const tr = top.getBoundingClientRect();
    const ctl = [...top.querySelectorAll('button, input')].filter((b) => b.offsetParent);
    const rect = (b) => b.getBoundingClientRect();
    const outside = ctl.filter((b) => rect(b).right > Math.min(innerWidth, tr.right) + 0.5 || rect(b).left < tr.left - 0.5).map((b) => b.dataset.tb || b.getAttribute('aria-label') || b.textContent.trim() || b.className);
    const back = document.querySelector('[data-testid="ed-back"]');
    const save = [...top.querySelectorAll('.btn-primary')].pop();
    return {
      planLabel: !!document.querySelector('.ed-plan-label')?.offsetParent,
      pageLeftGap: Math.round(pr.left - er.left), pageRightGap: Math.round(er.right - pr.right), reach: eng.scrollWidth - eng.clientWidth,
      glyphClipped: glyph ? glyph.left < er.left - 0.5 : true, hitInPage: !!hit && !!hit.closest('.ed-engine'),
      topOverflow: top.scrollWidth - top.clientWidth, outside, backW: Math.round(rect(back).width), backRight: Math.round(rect(back).right), saveRight: Math.round(rect(save).right), saveW: Math.round(rect(save).width), vw: innerWidth, topRight: Math.round(tr.right),
    };
  });

await withApp(5455, async (page, errors) => {
  await open(page);
  for (const [w, h] of [[1280, 720], [1366, 768], [1000, 700], [900, 800]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(1100);
    const m = await measure(page);
    const tag = `${w}×${h}`;
    ok(m.pageLeftGap >= -1 && !m.glyphClipped, `${tag} : le bord gauche de la page n’est jamais coupé (défilement à 0)`, `écart ${m.pageLeftGap} px`);
    ok(m.hitInPage, `${tag} : un clic sur la première lettre atteint la page, pas un panneau`);
    if (w >= 1280) ok(m.pageLeftGap >= 0 && m.pageRightGap >= -1 && m.reach <= 1, `${tag} : la page tient entière, avec les panneaux par défaut`, `gauche ${m.pageLeftGap}, droite ${m.pageRightGap}, défilement ${m.reach}`);
    else ok(m.reach >= 0 && m.pageRightGap >= -1 - m.reach, `${tag} : le reste de la page est atteignable par défilement horizontal`, `défilement ${m.reach}, droite ${m.pageRightGap}`);
    ok(m.outside.length === 0 && m.topOverflow <= 0, `${tag} : aucun contrôle de la barre du haut hors de la fenêtre`, JSON.stringify({ outside: m.outside, overflow: m.topOverflow }));
    ok(m.backW >= 28 && m.backRight <= m.vw, `${tag} : « ‹ Écrits » visible`, `${m.backW} px`);
    if (w >= 1280) ok(m.backW >= 60 && m.planLabel, `${tag} : les libellés « Écrits » et « Plan » restent affichés`, `${m.backW} px, plan ${m.planLabel}`);
    ok(m.saveW >= 60 && m.saveRight <= m.vw, `${tag} : « Enregistrer » visible`, `${m.saveW} px`);
  }

  // ── Zoom automatique : tailles × dispositions ──
  const SIZES = [[1000, 700], [1280, 720], [1366, 768], [1440, 900], [1536, 864], [1920, 1080]];
  const FLOOR = 70;
  const cell = async () => {
    await page.evaluate(() => { document.querySelector('.ed-scroll').scrollLeft = 0; });
    await page.waitForTimeout(500);
    const m = await page.evaluate(() => {
      const sc = document.querySelector('.ed-scroll');
      const er = sc.getBoundingClientRect();
      const pr = document.querySelector('.superdoc-page').getBoundingClientRect();
      const ol = document.querySelector('.ed-outline');
      const w = document.createTreeWalker(document.querySelector('.superdoc-page'), NodeFilter.SHOW_TEXT);
      let n, glyph = null;
      while ((n = w.nextNode())) if (n.data.trim().length > 20) { const r = document.createRange(); r.setStart(n, 0); r.setEnd(n, 1); glyph = r.getBoundingClientRect(); break; }
      const z = window.__ed.engine().zoom();
      const root = document.querySelector('.ed-root');
      const cmW = root.classList.contains('ed-cm-on') ? parseFloat(getComputedStyle(root).getPropertyValue('--cm-col')) + 36 : 0;
      const shown = !!ol && getComputedStyle(ol).display !== 'none';
      const fitsWith = Math.round(((document.querySelector('.ed-center').clientWidth + (shown ? 212 : 0) - 212 - cmW - 40) / (pr.width / (z / 100))) * 100);
      return { fitsWith, zoom: z, left: Math.round(pr.left - er.left), outline: !!ol && getComputedStyle(ol).display !== 'none', glyph: Math.round(16 * z) / 100, lineH: glyph ? Math.round(glyph.height * 10) / 10 : 0, hs: sc.scrollWidth - sc.clientWidth, bubble: (() => { const b = document.querySelector('.cm-bubble'); const sd = document.querySelector('.ed-side'); if (!b) return null; const r = b.getBoundingClientRect(); return { over: Math.round(r.right - Math.min(er.right, sd ? sd.getBoundingClientRect().left : 1e9)), left: Math.round(r.left - er.left) }; })() };
    });
    // Au défilement maximal, la colonne de commentaires doit être entièrement dans la zone, à côté du panneau.
    await page.evaluate(() => { const sc = document.querySelector('.ed-scroll'); sc.scrollLeft = sc.scrollWidth; });
    await page.waitForTimeout(500);
    m.bubbleMax = await page.evaluate(() => { const b = document.querySelector('.cm-bubble'); const sc = document.querySelector('.ed-scroll'); const sd = document.querySelector('.ed-side'); if (!b) return null; const er = sc.getBoundingClientRect(); const r = b.getBoundingClientRect(); return { over: Math.round(r.right - Math.min(er.right, sd ? sd.getBoundingClientRect().left : 1e9)), left: Math.round(r.left - er.left) }; });
    return m;
  };
  const table = {};
  const record = async (cfg) => {
    table[cfg] = [];
    for (const [w, h] of SIZES) {
      await page.setViewportSize({ width: w, height: h });
      await page.waitForTimeout(1300);
      table[cfg].push({ w, ...(await cell()) });
    }
  };
  const toggleSide = async () => {
    await page.evaluate(() => { [...document.querySelectorAll('.ed-topbar .icon-btn')].find((x) => /panneau lat/i.test(x.getAttribute('aria-label') || ''))?.click(); });
    await page.waitForTimeout(500);
  };
  await page.evaluate(() => localStorage.removeItem('marginalia.ed.zoom'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(700);
  await record('défaut');
  await toggleSide();
  await record('panneau fermé');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    const ed = window.__ed.engine().debugEditor().editor;
    let r = null;
    ed.state.doc.descendants((n, pos) => { if (r === null && n.isText && n.text.includes('Introduction')) r = pos; return r === null; });
    ed.commands.setTextSelection({ from: r, to: r + 12 });
    ed.view.focus();
  });
  await page.waitForTimeout(300);
  await page.keyboard.press('Control+Alt+KeyM');
  await page.waitForSelector('.cm-bubble.pending textarea', { timeout: 5000 }).catch(() => {});
  await page.keyboard.type('Une remarque.');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  await record('commentaires');
  await toggleSide();
  await record('commentaires + panneau');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(600);
  const split = await page.$('.ed-side-head [aria-label="Partager l’écran à 50/50"]');
  if (split) { await split.click(); await page.waitForTimeout(800); await record('vue scindée'); await (await page.$('.ed-side-head [aria-label="Partager l’écran à 50/50"]'))?.click(); }
  console.log('\nzoom automatique (zoom % / texte px / plan) :');
  for (const [cfg, rows] of Object.entries(table)) console.log(`  ${cfg.padEnd(24)} ${rows.map((r) => `${r.w}: ${r.zoom}% ${r.glyph}px ${r.outline ? 'plan' : '----'}`).join(' | ')}`);
  for (const [cfg, rows] of Object.entries(table)) {
    ok(rows.every((r) => r.left >= -1), `${cfg} : page jamais coupée à gauche`, rows.map((r) => r.left).join(','));
    ok(rows.every((r, i) => i === 0 || r.zoom >= rows[i - 1].zoom - 3), `${cfg} : zoom automatique ne baisse jamais de plus de 3 points quand la fenêtre s’élargit`, rows.map((r) => r.zoom).join(' → '));
    ok(rows.every((r) => r.zoom >= FLOOR - 1), `${cfg} : texte lisible (zoom ≥ ${FLOOR} %, ≥ ${(16 * FLOOR) / 100} px)`, rows.map((r) => `${r.zoom}%/${r.glyph}px`).join(' '));
    ok(rows.every((r) => r.zoom >= 72 - 1 || !r.outline), `${cfg} : sous 72 %, le plan est déjà replié`, rows.map((r) => `${r.zoom}${r.outline ? '+plan' : ''}`).join(' '));
  }
  for (const [cfg, rows] of Object.entries(table)) ok(rows.every((r) => (r.fitsWith >= 72 + 3 ? r.outline : r.fitsWith < 72 - 1 ? !r.outline : true)), `${cfg} : le plan reste affiché dès que la page tient entière avec lui à 72 % au moins (3.63 : 73 % à 1440 px), replié sinon`, rows.map((r) => `${r.w}: ${r.fitsWith}% ${r.outline ? 'plan' : 'replié'}`).join(' | '));
  for (const cfg of ['commentaires', 'commentaires + panneau']) ok(table[cfg].every((r) => r.bubbleMax && r.bubbleMax.over <= 1 && r.bubbleMax.left >= -1), `${cfg} : la bulle de commentaire est entièrement visible, à côté du panneau latéral (défilement à droite)`, JSON.stringify(table[cfg].map((r) => r.bubbleMax)));
  ok(table['défaut'].find((r) => r.w === 1440).outline && table['panneau fermé'].every((r) => r.w < 1280 || r.outline), 'le plan est affiché à 1440 px par défaut (comme en 3.63) et dès 1280 px panneau fermé');
  ok(['défaut', 'panneau fermé', 'commentaires'].every((c) => table[c].every((r) => r.w < 1280 || r.zoom >= 75 - 1)), 'défaut, panneau fermé, commentaires seuls : ≥ 75 % dès 1280 px');
  ok([...table['défaut'].filter((r) => r.w >= 1280), ...table['panneau fermé']].every((r) => r.hs <= 1), 'aucun défilement horizontal inutile quand la page tient', JSON.stringify([...table['défaut'].map((r) => r.hs), ...table['panneau fermé'].map((r) => r.hs)]));
  // Sélection : contraste avec la page, clair puis sombre.
  await page.evaluate(() => localStorage.removeItem('marginalia.ed.zoom'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(800);
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: theme });
    await page.evaluate((t) => window.__store.getState().updateSettings({ theme: t }), theme);
    await page.waitForTimeout(700);
    await page.evaluate(() => window.__ed.engine().focus());
    await page.keyboard.press('Control+End'); await page.keyboard.press('Home'); await page.keyboard.press('Shift+End');
    await page.waitForTimeout(500);
    const r = await page.evaluate(() => {
      const rect = document.querySelector('.presentation-editor__selection-rect');
      const pg = document.querySelector('.superdoc-page');
      const px = (s) => s.match(/[\d.]+/g).map(Number);
      return rect && { sel: px(getComputedStyle(rect).backgroundColor), page: px(getComputedStyle(pg).backgroundColor), fg: px(getComputedStyle(document.querySelector('.ed-engine')).getPropertyValue('--ed-page-fg').startsWith('#') ? 'rgb(' + [1, 3, 5].map((i) => parseInt(getComputedStyle(document.querySelector('.ed-engine')).getPropertyValue('--ed-page-fg').trim().slice(i, i + 2), 16)).join(',') + ')' : 'rgb(0,0,0)') };
    });
    if (!r) { ok(false, `sélection ${theme} : rectangle de sélection absent`); continue; }
    const [sr, sg, sb, sa = 1] = r.sel; const bg = r.page;
    const comp = [sr, sg, sb].map((c, i) => c * sa + bg[i] * (1 - sa));
    const min = theme === 'dark' ? 1.8 : 1.5;
    ok(ratio(comp, bg) >= min, `sélection ${theme} : contraste sélection/page ≥ ${min}`, ratio(comp, bg).toFixed(2));
    ok(ratio(r.fg, comp) >= 4.5, `sélection ${theme} : texte lisible sur la sélection (≥ 4,5)`, ratio(r.fg, comp).toFixed(2));
  }
  ok(errors.length === 0, 'aucune erreur dans la console', errors.slice(0, 2).join(' | '));
});
console.log(`\n${passed} réussies, ${failed} échec(s)`);
process.exit(failed ? 1 : 0);
