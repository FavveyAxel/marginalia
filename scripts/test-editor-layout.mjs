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
    ok(m.saveW >= 60 && m.saveRight <= m.vw, `${tag} : « Enregistrer » visible`, `${m.saveW} px`);
  }
  // Sélection : contraste avec la page, clair puis sombre.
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
