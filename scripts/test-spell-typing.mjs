// Correcteur : réactivité pendant la frappe, nspell et WebAssembly (port 5309, sans éditeur : API du client).
// Lancer : timeout 600 node scripts/test-spell-typing.mjs
// Une phrase fautive tapée lettre à lettre (une vérification par frappe, 60 ms entre frappes), puis la
// frappe après un jeton de 287 caractères (collage) ; ensuite, après un temps d'inactivité, clic droit sur
// des mots déjà signalés. Le moteur WebAssembly précharge les suggestions seulement à l'arrêt : la frappe
// ne doit pas attendre derrière un préchargement.
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.env.MG_ROOT || path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = 5309;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'OK  ' : 'ÉCHEC'} ${name}${detail ? ' — ' + detail : ''}`);
}
const server = await createServer({ root: ROOT, cacheDir: path.join(os.tmpdir(), `marginalia-vite-${PORT}`), server: { port: PORT, strictPort: true, hmr: false, watch: { ignored: ['**/*'] } }, logLevel: 'error' });
await server.listen();
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox'] });
const m = {};
try {
  for (const eng of ['nspell', 'wasm']) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`http://localhost:${PORT}/`);
    await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });
    await page.evaluate((e) => {
      localStorage.removeItem('marginalia.ed.spell.personal');
      localStorage.setItem('marginalia.ed.spell.engine', e);
    }, eng);
    m[eng] = await page.evaluate(async () => {
      const { spellClient } = await import('/src/features/editor/spell/client.ts');
      const c = spellClient();
      await c.check([{ id: 'w', text: 'Bonjour.' }]);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
      const timed = async (f) => {
        const t = performance.now();
        await f();
        return performance.now() - t;
      };
      const sent = 'Le filosophe examinne la consience et la libertée dans un mondde incertainn ou les valleurs changent sanss cesse. ';
      const typ = [];
      for (let i = 10; i < sent.length; i++) {
        typ.push(await timed(() => c.check([{ id: 'p', text: sent.slice(0, i) }])));
        await sleep(60);
      }
      const garbage = 'x' + 'azertyuiopqsdfghjklmwxcvbn'.repeat(11);
      await c.check([{ id: 'g', text: 'Voici ' + garbage + ' fin.' }]);
      const typ2 = [];
      for (let i = 0; i < 20; i++) {
        typ2.push(await timed(() => c.check([{ id: 'q', text: 'Une phrase ' + 'abcdefghij'.slice(0, i % 10) }])));
        await sleep(60);
      }
      const longSuggest = await timed(() => c.suggest(garbage));
      await sleep(3000); // l'utilisateur relit
      const rc = [await timed(() => c.suggest('examinne')), await timed(() => c.suggest('mondde'))];
      const r = (x) => Math.round(x);
      return { typing: { med: r(med(typ)), max: r(Math.max(...typ)), n: typ.length }, afterLongToken: { med: r(med(typ2)), max: r(Math.max(...typ2)) }, longSuggest: r(longSuggest), rightClick: rc.map(r), engine: c.timings.engine };
    });
    console.log(eng, JSON.stringify(m[eng]));
    await ctx.close();
  }
  const n = m.nspell, w = m.wasm;
  check('Moteurs demandés utilisés', n.engine === 'nspell' && w.engine === 'wasm', `${n.engine} / ${w.engine}`);
  check('Frappe (WebAssembly) : pire vérification à 15 ms au plus de nspell', w.typing.max <= n.typing.max + 15, `wasm ${w.typing.max} ms, nspell ${n.typing.max} ms (médianes ${w.typing.med} / ${n.typing.med})`);
  check('Frappe après un jeton de 287 caractères : pire vérification à 15 ms au plus de nspell', w.afterLongToken.max <= n.afterLongToken.max + 15, `wasm ${w.afterLongToken.max} ms, nspell ${n.afterLongToken.max} ms`);
  check('Suggestion pour un jeton de 287 caractères : réponse immédiate (aucune), deux moteurs', w.longSuggest < 50 && n.longSuggest < 50, `wasm ${w.longSuggest} ms, nspell ${n.longSuggest} ms`);
  check('Clic droit sur un mot déjà signalé, après inactivité (WebAssembly) : suggestions préchargées', w.rightClick.every((x) => x <= 20), `${w.rightClick.join(' / ')} ms (nspell ${n.rightClick.join(' / ')} ms)`);
} catch (e) {
  check('Exécution sans exception', false, e.stack || String(e));
} finally {
  await browser.close();
  await server.close();
}
const ok = results.filter((r) => r.ok).length;
console.log(`\n${ok}/${results.length} vérifications réussies`);
process.exit(ok === results.length ? 0 : 1);
