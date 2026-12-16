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

  // 3. Fenêtre sans focus : zéro réveil, puis reprise au retour du focus.
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await sleep(300);
  check((await wakes(3000)) === 0, 'fenêtre sans focus : ni image ni minuteur');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await sleep(1000);
  check((await wakes(2000)) >= 4, 'focus de retour : il reprend');

  // 4. Plus d'entrée depuis plus de 30 s : il se fige, plus rien ne tourne.
  await page.mouse.move(320, 320);
  await sleep(33000);
  const fs0 = await frame();
  check((await wakes(5000)) === 0, 'sans entrée depuis 30 s : ni image ni minuteur');
  check((await frame()) === fs0, 'sans entrée : la pose reste figée');
  check(await page.evaluate(() => getComputedStyle(document.querySelector('.mascot')).visibility === 'visible'), 'sans entrée : il reste affiché, immobile');

  // 5. Réveil à la première entrée.
  await page.mouse.move(500, 500);
  const w5 = await wakes(1500);
  check(w5 >= 2, 'première entrée : il se réveille tout de suite', w5);
  await sleep(1000);
  check((await frame()) !== fs0, 'après réveil : les images de la pose avancent de nouveau');
  check(await page.evaluate(() => getComputedStyle(document.querySelector('.mascot')).visibility === 'visible'), 'après réveil : toujours affiché');
  // un appui clavier réveille aussi
  await sleep(33000);
  check((await wakes(2000)) === 0, 'de nouveau figé après 30 s');
  await page.keyboard.press('Shift');
  check((await wakes(1500)) >= 2, 'une touche le réveille aussi');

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
  check(wr <= 8, 'mouvement réduit : au plus ~1 réveil par seconde', wr);
  check((await frame()) === fr0, 'mouvement réduit : pose fixe');

  check(errors.length === 0, 'aucune erreur dans la console', errors);
});
console.log(`\n${passed} réussis, ${failed} échoués`);
process.exit(failed ? 1 : 0);
