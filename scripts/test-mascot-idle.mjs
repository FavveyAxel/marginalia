// Compagnon au repos : aucune image ni minuteur quand la fenêtre est cachée ou sans focus, ni après 30 s
// sans souris ni clavier ; réveil immédiat à la première entrée ; animation intacte quand on s'en sert ;
// mouvement réduit : plus de réveil d'animation (un par seconde au plus).
// Port 5431. Lancer : timeout 300 node scripts/test-mascot-idle.mjs
import { withApp } from './harness.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
const check = (ok, name, d) => { ok ? passed++ : failed++; console.log(`${ok ? 'OK    ' : 'ÉCHEC '} ${name}${!ok && d !== undefined ? ' — ' + JSON.stringify(d).slice(0, 300) : ''}`); };

await withApp(5431, async (page, errors) => {
  await page.evaluate(async () => {
    const enc = new TextEncoder();
    await window.__store.getState().importFiles(Array.from({ length: 3 }, (_, i) => ({ name: `Texte ${i + 1}.txt`, data: enc.encode(`Texte ${i + 1}\n\nUn paragraphe.`).buffer })), { asBook: true });
    await window.__store.getState().updateSettings({ mascot: 'often', theme: 'light', tourDone: true });
    window.__store.getState().navigate({ name: 'home' });
  });
  await sleep(800);
  // Compteurs de réveils (images demandées, minuteurs déclenchés) à partir de maintenant.
  await page.evaluate(() => {
    window.__cnt = { raf: 0, timer: 0 };
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => raf((t) => { window.__cnt.raf++; cb(t); });
    const st = window.setTimeout.bind(window);
    window.setTimeout = (cb, ms, ...a) => (typeof cb === 'function' ? st(() => { window.__cnt.timer++; cb(...a); }, ms) : st(cb, ms, ...a));
  });
  const wakes = async (ms) => {
    await page.evaluate(() => { window.__cnt.raf = 0; window.__cnt.timer = 0; });
    await sleep(ms);
    return page.evaluate(() => window.__cnt.raf + window.__cnt.timer);
  };
  const frame = () => page.evaluate(() => window.__mascot.state().frame);
  const settle = async () => {
    await page.evaluate(() => window.__mascot.appear());
    for (let i = 0; i < 100; i++) { const ok = await page.evaluate(() => { const s = window.__mascot.state(); return s.visible && s.pose !== 'puff'; }); if (ok) break; await sleep(150); }
    await page.evaluate(() => { window.__mascot.calm(); window.__mascot.act('read', 600000, undefined, 'front'); });
    await sleep(1200);
  };
  await settle();
  await page.mouse.move(300, 300);

  // 1. Actif : l'animation tourne (images de la pose qui changent, réveils réguliers).
  const f0 = await frame();
  const wActive = await wakes(3000);
  const f1 = await frame();
  check(wActive >= 6, 'actif : le compagnon se réveille régulièrement', wActive);
  check(f1 - f0 >= 6, 'actif : les images de la pose avancent (≈ 4 par seconde)', { f0, f1 });

  // 2. Fenêtre cachée (visibilitychange) : zéro réveil, puis reprise.
  const setHidden = (h) => page.evaluate((h) => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => h }); document.dispatchEvent(new Event('visibilitychange')); }, h);
  await setHidden(true);
  await sleep(300);
  check((await wakes(3000)) === 0, 'fenêtre cachée : ni image ni minuteur');
  await setHidden(false);
  await sleep(1000);
  check((await wakes(2000)) >= 4, 'fenêtre de nouveau visible : il reprend');

  // Fenêtre sans focus : on simule la perte de focus (hasFocus faux + événement blur).
  const setBlur = (b) => page.evaluate((b) => { if (b) document.hasFocus = () => false; else delete document.hasFocus; window.dispatchEvent(new Event(b ? 'blur' : 'focus')); }, b);
  /** Mise en page qui change sans aucune entrée : un bloc de 180 px inséré avant le premier enfant du parent de l'encadré. */
  const place = () => page.evaluate(() => {
    const st = window.__mascot.state();
    const perch = window.__mascot.perchEl();
    const m = document.querySelector('.mascot');
    if (!perch || !m) return null;
    const r = perch.getBoundingClientRect();
    const mr = m.getBoundingClientRect();
    return { dx: Math.abs(mr.left - (r.left + st.x)), dy: Math.abs(mr.top + (st.anchorUnits / st.vbH) * mr.height - r.top), perchLeft: r.left, perchTop: r.top, shown: getComputedStyle(m).visibility === 'visible' };
  });
  const shiftLayout = (on) => page.evaluate((on) => {
    const perch = window.__mascot.perchEl();
    if (!on) { document.querySelectorAll('.__shift').forEach((d) => d.remove()); return; }
    const d = document.createElement('div');
    d.className = '__shift';
    d.style.cssText = 'height:180px;grid-column:1/-1;';
    perch.parentElement.parentElement.insertBefore(d, perch.parentElement.parentElement.firstChild);
  }, on);
  /** Les deux cas de mise en page, dans l'état de veille actuel. */
  const layoutCases = async (label) => {
    const p0 = await place();
    await shiftLayout(true);
    const p1b = await place();
    await sleep(2800);
    const p1 = await place();
    check(p1 && p1b && (Math.abs(p1b.perchTop - p0.perchTop) > 50 || Math.abs(p1b.perchLeft - p0.perchLeft) > 50), `${label} : (condition) l'encadré a bien bougé`, { p0, p1b });
    check(p1 && p1.dx < 2 && p1.dy < 3 && p1.shown, `${label} : l'encadré a bougé sans entrée, le compagnon l'a suivi`, { p0, p1 });
    await shiftLayout(false);
    await sleep(2800);
    const p2 = await place();
    check(p2 && p2.dx < 2 && p2.dy < 3, `${label} : retour de la mise en page, il suit encore`, p2);
    await page.evaluate(() => { const el = window.__mascot.perchEl(); window.__hid = el; el.style.display = 'none'; });
    await sleep(3200);
    const gone = await page.evaluate(() => { const m = document.querySelector('.mascot'); return !window.__mascot.state().visible || !m || getComputedStyle(m).visibility === 'hidden'; });
    await page.evaluate(() => { window.__hid.style.display = ''; });
    check(gone, `${label} : encadré masqué sans entrée, le compagnon ne reste pas affiché dans le vide`);
  };

  // 3. Fenêtre sans focus : plus d'animation (au plus un coup d'œil toutes les 2 s), puis reprise au retour du focus.
  await setBlur(true);
  await sleep(300);
  const fb0 = await frame();
  const wb = await wakes(5000);
  check(wb <= 3, 'fenêtre sans focus : plus d’animation (un coup d’œil toutes les 2 s au plus)', wb);
  check((await frame()) === fb0, 'fenêtre sans focus : pose figée');
  // Réduite puis restaurée sans prendre le focus : le coup d'œil reprend.
  await setHidden(true);
  await sleep(500);
  await setHidden(false);
  await sleep(300);
  const wh = await wakes(6000);
  check(wh >= 2 && wh <= 5, 'caché puis visible, toujours sans focus : le coup d’œil reprend', wh);
  await layoutCases('sans focus');
  await setBlur(false);
  await sleep(1000);
  await settle();
  await page.mouse.move(305, 305);
  check((await wakes(2000)) >= 4, 'focus de retour : il reprend');

  // 3 bis. Le focus passe dans un cadre de la page : la fenêtre reste active, il continue.
  await page.evaluate(() => { const f = document.createElement('iframe'); f.id = '__f'; f.src = 'about:blank'; f.style.cssText = 'position:fixed;left:0;bottom:0;width:50px;height:50px'; document.body.appendChild(f); });
  await sleep(300);
  const hf = await page.evaluate(() => { document.getElementById('__f').contentWindow.focus(); return document.hasFocus(); });
  await sleep(500);
  check(hf && (await wakes(2000)) >= 4, 'focus dans un cadre de la page : le compagnon continue', hf);
  await page.evaluate(() => document.getElementById('__f')?.remove());

  // 4. Plus d'entrée depuis plus de 30 s : il se fige, plus rien ne tourne.
  await page.mouse.move(320, 320);
  await sleep(33000);
  const fs0 = await frame();
  const wi = await wakes(5000);
  check(wi <= 3, 'sans entrée depuis 30 s : plus d’animation (un coup d’œil toutes les 2 s au plus)', wi);
  check((await frame()) === fs0, 'sans entrée : la pose reste figée');
  check(await page.evaluate(() => getComputedStyle(document.querySelector('.mascot')).visibility === 'visible'), 'sans entrée : il reste affiché, immobile');
  await layoutCases('sans entrée');
  await settle();
  await page.mouse.move(330, 330);
  await sleep(300);
  await page.evaluate(() => window.__mascot.act('read', 600000, undefined, 'front'));

  // 5. Réveil à la première entrée.
  await page.mouse.move(500, 500);
  const w5 = await wakes(1500);
  check(w5 >= 2, 'première entrée : il se réveille tout de suite', w5);
  await sleep(1000);
  check((await frame()) !== fs0, 'après réveil : les images de la pose avancent de nouveau');
  check(await page.evaluate(() => getComputedStyle(document.querySelector('.mascot')).visibility === 'visible'), 'après réveil : toujours affiché');
  // un appui clavier réveille aussi
  await sleep(33000);
  check((await wakes(2000)) <= 1, 'de nouveau figé après 30 s');
  await page.keyboard.press('Shift');
  check((await wakes(1500)) >= 2, 'une touche le réveille aussi');

  // 5 bis. Visite programmée : elle a lieu à l'heure même si l'on n'a rien touché depuis plus de 30 s,
  // puis le compagnon se fige ; une visite en retard pendant que la fenêtre est cachée attend 1,5 s au retour.
  await page.mouse.move(340, 340);
  await page.evaluate(() => window.__mascot.visitIn(36000));
  await sleep(2000);
  check(await page.evaluate(() => !window.__mascot.state().visible), 'visite programmée : il est parti en attendant');
  await sleep(36000);
  check(await page.evaluate(() => window.__mascot.state().visible), 'visite programmée à 36 s, sans aucune entrée : elle a lieu');
  await sleep(5000);
  const wv = await wakes(4000);
  check(wv <= 3, 'visite faite, utilisateur absent : il se fige', wv);
  await page.mouse.move(350, 350);
  await sleep(500);
  await page.evaluate(() => window.__mascot.visitIn(500));
  await setHidden(true);
  await sleep(1500);
  await setHidden(false);
  await sleep(500);
  check(await page.evaluate(() => !window.__mascot.state().visible), 'visite en retard, fenêtre cachée : elle ne surgit pas d’un coup au retour');
  await sleep(3500);
  check(await page.evaluate(() => window.__mascot.state().visible), 'visite en retard : elle a lieu peu après le retour');

  // 6. Mouvement réduit : pas d'animation, au plus un réveil par seconde.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => window.__store.getState().updateSettings({ mascot: 'off' }));
  await sleep(300);
  await page.evaluate(() => window.__store.getState().updateSettings({ mascot: 'often' }));
  await sleep(500);
  await settle();
  await page.mouse.move(310, 310);
  const fr0 = await frame();
  const wr = await wakes(5000);
  check(wr <= 6, 'mouvement réduit : au plus ~1 réveil par seconde', wr);
  check((await frame()) === fr0, 'mouvement réduit : pose fixe');

  check(errors.length === 0, 'aucune erreur dans la console', errors);
});
console.log(`\n${passed} réussis, ${failed} échoués`);
process.exit(failed ? 1 : 0);
