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


  // ── Plan replié : languette et plan rouvert en superposition ──
  await page.evaluate(() => {
    const n = (id, title, children = []) => ({ id, title, note: '', items: [], children });
    window.__store.setState({ plans: [{ id: 'pl1', title: 'Le temps libre', sujet: 'Le temps libre', definitions: 'Temps libre : temps soustrait au travail.', problematique: 'Est-il une liberté ?', parts: [n('a', 'Le loisir conquis', [n('a1', 'La journée de huit heures'), n('a2', 'Le dimanche')]), n('b', 'Le loisir occupé', [n('b1', 'L’industrie du divertissement')])], conclusion: 'Il se conquiert deux fois.', draftId: null, createdAt: 1, updatedAt: 1 }] });
    window.__store.getState().navigate({ name: 'plans', planId: 'pl1' });
  });
  await page.waitForSelector('[data-testid="plan-send"]');
  await page.click('[data-testid="plan-send"]');
  await page.waitForSelector('[data-testid="plan-open-draft"]');
  await page.click('[data-testid="plan-open-draft"]');
  await page.waitForFunction(() => window.__ed && window.__ed.engine() && document.querySelector('.ed-engine-in'), null, { timeout: 60000 });
  await page.waitForFunction(() => window.__ed.engine().outline().length >= 7, null, { timeout: 15000 });
  await page.evaluate(() => localStorage.removeItem('marginalia.ed.zoom'));
  const ovState = () =>
    page.evaluate(() => {
      const pr = document.querySelector('.superdoc-page').getBoundingClientRect();
      const ol = document.querySelector('.ed-outline');
      const cs = ol && getComputedStyle(ol);
      const tab = document.querySelector('.ed-outline-tab');
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; };
      return {
        zoom: window.__ed.engine().zoom(), pl: Math.round(pr.left), pt: Math.round(pr.top),
        tab: !!tab && !!tab.offsetParent, expanded: tab?.getAttribute('aria-expanded'), label: tab?.getAttribute('aria-label'),
        shown: !!ol && cs.display !== 'none', overlay: !!ol && cs.position === 'absolute',
        rows: [...document.querySelectorAll('.ed-ol-row')].filter(vis).length, st: [...document.querySelectorAll('.ed-ol-st')].filter(vis).length,
        current: document.querySelector('.ed-outline-item[aria-current="location"]')?.textContent?.trim() ?? null,
      };
    });
  const same = (a, b) => a.zoom === b.zoom && Math.abs(a.pl - b.pl) <= 1 && Math.abs(a.pt - b.pt) <= 1;
  // Saut par clic sur le dernier titre : le plan se referme, la cible est visible et rien ne la recouvre.
  const jumpCheck = async (tag) => {
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(500);
    const rowsTxt = await page.$$eval('.ed-outline-item', (els) => els.map((e) => e.textContent.trim()));
    const target = rowsTxt[rowsTxt.length - 1];
    await page.locator('.ed-outline-item', { hasText: target }).last().click();
    await page.waitForTimeout(900);
    const st = await ovState();
    const hit = await page.evaluate((target) => {
      const w = document.createTreeWalker(document.querySelector('.superdoc-page'), NodeFilter.SHOW_TEXT);
      let n, r = null;
      while ((n = w.nextNode())) { const i = n.data.indexOf(target.slice(0, 8)); if (i >= 0) { const g = document.createRange(); g.setStart(n, i); g.setEnd(n, i + 1); r = g.getBoundingClientRect(); break; } }
      if (!r) return null;
      const sc = document.querySelector('.ed-scroll').getBoundingClientRect();
      const el = document.elementFromPoint(r.left + 1, r.top + r.height / 2);
      return { x: Math.round(r.left), y: Math.round(r.top), inView: r.left >= sc.left && r.right <= sc.right && r.top >= sc.top && r.bottom <= sc.bottom, covered: !!el?.closest('.ed-outline, .ed-outline-tab') };
    }, target);
    ok(st.current === target && !st.shown && st.expanded === 'false', `${tag} : un clic sur un titre saute au titre puis referme le plan`, `${st.current}`);
    ok(hit && hit.inView && !hit.covered, `${tag} : la cible du saut (« ${target} ») est visible et non recouverte`, JSON.stringify(hit));
    // La frappe suivante atterrit dans la page, au début de la ligne visée.
    await page.keyboard.type('x');
    await page.keyboard.press('Backspace');
    return st;
  };
  for (const [w, h] of [[1280, 720], [1366, 768]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(1300);
    const tag = `${w}×${h}`;
    const a = await ovState();
    ok(a.tab && a.expanded === 'false' && a.label === 'Afficher le plan' && !a.shown, `${tag} : plan replié, languette « Afficher le plan » visible (aria-expanded=false)`, JSON.stringify(a));
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(600);
    const b = await ovState();
    ok(b.shown && b.overlay && b.expanded === 'true' && b.rows >= 7 && b.st >= 7, `${tag} : ouvert, le plan est superposé avec ses lignes et ses statuts`, JSON.stringify({ rows: b.rows, st: b.st, overlay: b.overlay }));
    ok(same(a, b), `${tag} : la page ne bouge pas et le zoom ne change pas à l’ouverture`, `${a.zoom}→${b.zoom} %, ${a.pl},${a.pt}→${b.pl},${b.pt}`);
    // Entrée au clavier sur une ligne : le plan reste ouvert (navigation au clavier).
    await page.locator('.ed-outline-item').first().focus();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(500);
    ok((await ovState()).shown, `${tag} : Entrée sur un titre saute sans refermer le plan (navigation au clavier)`);
    // Le compteur de mots, en bas à gauche, reste cliquable plan ouvert.
    const cnt = await page.evaluate(() => {
      const b = document.querySelector('.ed-count');
      const r = b.getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { covered: !(el === b || b.contains(el)), el: el?.className?.toString?.() };
    });
    ok(!cnt.covered, `${tag} : plan ouvert, le compteur de mots n’est pas recouvert`, JSON.stringify(cnt));
    // La languette passe sous la recherche seulement si le plan est refermé : ouvrir la recherche referme le plan.
    await page.keyboard.press('Control+KeyF');
    await page.waitForSelector('.ed-find', { timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(400);
    const fnd = await page.evaluate(() => {
      const t = document.querySelector('.ed-outline-tab').getBoundingClientRect();
      const el = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
      return { tabHit: !!el?.closest('.ed-outline-tab'), open: !!document.querySelector('.ed-outline') && getComputedStyle(document.querySelector('.ed-outline')).display !== 'none' };
    });
    ok(fnd.tabHit && !fnd.open, `${tag} : la recherche referme le plan et la languette reste atteignable`, JSON.stringify(fnd));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    // Échap pendant une composition (IME) ne ferme pas le plan.
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__ed.engine().focus());
    await page.evaluate(() => {
      const pm = document.querySelector('.ProseMirror');
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(300);
    ok((await ovState()).shown, `${tag} : Échap pendant une composition ne ferme pas le plan`);
    // Frappe dans le texte : le plan se referme.
    await page.keyboard.type('a');
    await page.waitForTimeout(300);
    ok(!(await ovState()).shown, `${tag} : taper dans le texte referme le plan`);
    await page.keyboard.press('Backspace');
    // Modes concentration et machine à écrire : le plan se referme et la languette disparaît.
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(300);
    await page.keyboard.press('Control+Shift+KeyF');
    await page.waitForTimeout(600);
    const fm = await page.evaluate(() => ({ tab: !!document.querySelector('.ed-outline-tab'), ol: getComputedStyle(document.querySelector('.ed-outline')).display, pop: document.querySelector('.ed-root').classList.contains('ed-outline-pop'), focus: document.querySelector('.ed-root').classList.contains('ed-focus') }));
    ok(fm.focus && !fm.tab && !fm.pop, `${tag} : le mode concentration referme le plan et masque la languette`, JSON.stringify(fm));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
    ok((await ovState()).tab, `${tag} : la languette revient en quittant le mode concentration`);
    // Saut par clic (dernier titre) : plan refermé, cible visible.
    await jumpCheck(tag);
    // Échap en deux temps depuis la page : le plan d'abord, puis le reste.
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(300);
    await page.evaluate(() => window.__ed.engine().focus());
    let seen = await page.evaluate(() => { window.__escSeen = 0; document.addEventListener('keydown', (e) => { if (e.key === 'Escape') window.__escSeen++; }); return 0; });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const two = await page.evaluate(() => window.__escSeen);
    ok(!(await ovState()).shown && two === 0, `${tag} : Échap depuis la page ferme le plan seul (la touche n’atteint pas le reste de l’éditeur)`, `vue ${two}`);
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    const d = await ovState();
    ok(!d.shown && d.expanded === 'false', `${tag} : Échap (depuis la page) referme le plan`);
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(300);
    await page.locator('.ed-outline-item').first().focus();
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    ok(!(await ovState()).shown && (await page.evaluate(() => document.activeElement?.classList.contains('ed-outline-tab'))), `${tag} : Échap depuis le plan le referme et rend le focus à la languette`);
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(400);
    await page.mouse.click(w / 2 + 40, h / 2);
    await page.waitForTimeout(400);
    ok(!(await ovState()).shown, `${tag} : un clic dans la page referme le plan`);
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(300);
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(300);
    ok(!(await ovState()).shown, `${tag} : la languette referme le plan`);
    // Choix manuel respecté pendant un redimensionnement qui laisse le plan replié.
    await page.click('[data-testid="ed-outline-tab"]');
    await page.waitForTimeout(300);
    await page.setViewportSize({ width: w - 60, height: h });
    await page.waitForTimeout(1200);
    const e = await ovState();
    ok(e.shown && e.overlay, `${tag} : rétrécir la fenêtre ne referme pas un plan ouvert à la main`);
    await page.setViewportSize({ width: 1536, height: 864 });
    await page.waitForTimeout(1300);
    const f = await ovState();
    ok(!f.tab && f.shown && !f.overlay && f.rows >= 7, `${tag} → 1536 : le plan reprend sa place, la languette disparaît`, JSON.stringify({ tab: f.tab, overlay: f.overlay }));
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
    ed.state.doc.descendants((n, pos) => { if (r === null && n.isText && n.text.length > 12) r = pos; return r === null; });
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
  // Saut par clic avec la colonne de commentaires : la cible n'est pas sous le plan superposé.
  for (const [w, h] of [[1280, 720], [1366, 768]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(1300);
    if (await page.$('[data-testid="ed-outline-tab"]')) await jumpCheck(`${w}×${h} + commentaires`);
    else ok(false, `${w}×${h} + commentaires : languette absente`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(700);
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
