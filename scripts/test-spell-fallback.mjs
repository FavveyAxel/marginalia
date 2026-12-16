// Correcteur : repli automatique sur nspell quand le moteur WebAssembly (par défaut) ne démarre pas (port 5308).
// Lancer : timeout 600 node scripts/test-spell-fallback.mjs
// Pannes simulées côté test seulement (interception des requêtes par Playwright : aucun code de panne dans
// l'app). Pour chaque cas : une vérification lancée avant la fin du démarrage aboutit (aucune frappe perdue),
// le correcteur marche (nspell), aucune erreur visible, un seul diagnostic en console, rien d'enregistré.
// Cas : .wasm absent (404), refusé (requête bloquée), mauvais type MIME (doit rester WebAssembly), module
// corrompu (compilation), module non instanciable (import manquant), worker illisible, dictionnaire
// introuvable au premier essai, démarrage bloqué (délai). Et moteur sain : jamais de worker nspell.
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = 5308;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'OK  ' : 'ÉCHEC'} ${name}${detail ? ' — ' + detail : ''}`);
}
const WASM = fs.readFileSync(path.join(ROOT, 'src/features/editor/spell/wasm/marginalia_spell.wasm'));
// module valide qui importe env.f : compile, mais l'instanciation sans imports échoue
const NEEDS_IMPORT = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, 9, 1, 3, 0x65, 0x6e, 0x76, 1, 0x66, 0, 0]);
const isWasm = (u) => u.pathname.endsWith('/marginalia_spell.wasm') && !u.search; // pas le module « ?import&url »
const isWasmWorker = (u) => u.pathname.endsWith('/spell-wasm.worker.ts');
const isAff = (u) => u.pathname.endsWith('/index.aff') && !u.search;

const server = await createServer({ root: ROOT, cacheDir: path.join(os.tmpdir(), `marginalia-vite-${PORT}`), server: { port: PORT, strictPort: true, hmr: false, watch: { ignored: ['**/*'] } }, logLevel: 'error' });
await server.listen();
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox'] });

/** Un cas : `setup(ctx)` installe la panne ; renvoie l'état observé. */
async function runCase(setup, { timeoutMs } = {}) {
  const ctx = await browser.newContext();
  await setup(ctx);
  const page = await ctx.newPage();
  const warns = [];
  const errors = [];
  const workers = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
    if (m.type() === 'warning' && /\[correcteur\]/.test(m.text())) warns.push(m.text());
  });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('worker', (w) => workers.push(new URL(w.url()).pathname.split('/').pop()));
  await page.goto(`http://localhost:${PORT}/?e2e`);
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });
  await page.evaluate(() => {
    localStorage.removeItem('marginalia.ed.spell.engine'); // moteur par défaut
    localStorage.removeItem('marginalia.ed.spell.personal');
  });
  const r = await page.evaluate(async (timeoutMs) => {
    const { spellClient } = await import('/src/features/editor/spell/client.ts');
    const c = spellClient();
    if (timeoutMs) c.initTimeoutMs = timeoutMs;
    const words = (x) => x.flatMap((y) => y.misses.map((m) => m.word));
    const t0 = performance.now();
    // frappe pendant le démarrage : la vérification part tout de suite
    const first = c.check([{ id: 'a', text: 'Une consience claire.' }]).then(words, (e) => 'ERR ' + e.message);
    const out = { first: await first, ms: Math.round(performance.now() - t0) };
    c.addToDictionary('brouzouf');
    out.added = words(await c.check([{ id: 'b', text: 'Le brouzouf et la philosofie.' }]));
    out.sug = await c.suggest('philosofie');
    out.engine = c.timings.engine;
    out.failed = c.wasmFailed;
    out.pref = localStorage.getItem('marginalia.ed.spell.engine');
    return out;
  }, timeoutMs ?? 0);
  await ctx.close();
  return { ...r, warns, errors, workers };
}

/** Attendu pour un cas de repli. */
function expectFallback(name, r) {
  const ok =
    r.engine === 'nspell' &&
    JSON.stringify(r.first) === '["consience"]' &&
    JSON.stringify(r.added) === '["philosofie"]' &&
    r.sug?.[0] === 'philosophie' &&
    r.warns.filter((w) => /repli sur nspell/.test(w)).length === 1 &&
    r.errors.length === 0 &&
    r.pref === null;
  check(`${name} : repli sur nspell`, ok, `1re vérification ${JSON.stringify(r.first)} en ${r.ms} ms ; diagnostic : ${r.warns.join(' | ') || 'aucun'}${r.errors.length ? ' ; erreurs : ' + r.errors.join(' | ') : ''}`);
}

try {
  // 0. Moteur sain : WebAssembly, jamais de worker nspell
  {
    const r = await runCase(async () => {});
    check('Moteur sain : WebAssembly par défaut, aucun worker nspell chargé, aucun diagnostic', r.engine === 'wasm' && JSON.stringify(r.first) === '["consience"]' && r.workers.every((w) => w.startsWith('spell-wasm.worker')) && r.workers.length >= 1 && r.warns.length === 0 && r.errors.length === 0 && !r.failed, `workers=${JSON.stringify(r.workers)} ; ${r.ms} ms`);
  }
  // 1. .wasm absent
  expectFallback('.wasm absent (404)', await runCase((ctx) => ctx.route(isWasm, (rt) => rt.fulfill({ status: 404, body: '' }))));
  // 2. requête refusée (protocole de l'app ou CSP)
  expectFallback('.wasm refusé (requête bloquée)', await runCase((ctx) => ctx.route(isWasm, (rt) => rt.abort('accessdenied'))));
  // 3. mauvais type MIME : le module est lu en ArrayBuffer, pas de dépendance à instantiateStreaming
  {
    const r = await runCase((ctx) => ctx.route(isWasm, (rt) => rt.fulfill({ status: 200, contentType: 'text/plain', body: WASM })));
    check('.wasm servi en text/plain : moteur WebAssembly quand même (lecture en ArrayBuffer)', r.engine === 'wasm' && JSON.stringify(r.first) === '["consience"]' && r.warns.length === 0 && r.errors.length === 0, `${r.engine} ; ${JSON.stringify(r.first)}`);
  }
  // 4. module corrompu
  expectFallback('Module corrompu (compilation)', await runCase((ctx) => ctx.route(isWasm, (rt) => rt.fulfill({ status: 200, contentType: 'application/wasm', body: Buffer.concat([WASM.subarray(0, 4000), Buffer.alloc(64, 0xff)]) }))));
  // 5. module non instanciable
  expectFallback('Module non instanciable (import manquant)', await runCase((ctx) => ctx.route(isWasm, (rt) => rt.fulfill({ status: 200, contentType: 'application/wasm', body: NEEDS_IMPORT }))));
  // 6. worker illisible
  expectFallback('Script du worker WebAssembly illisible', await runCase((ctx) => ctx.route(isWasmWorker, (rt) => rt.abort('failed'))));
  // 7. dictionnaire introuvable au premier essai (le worker nspell le relit ensuite)
  {
    let n = 0;
    expectFallback('Dictionnaire introuvable au premier chargement', await runCase((ctx) => ctx.route(isAff, (rt) => (n++ === 0 ? rt.fulfill({ status: 404, body: '' }) : rt.continue()))));
  }
  // 8. démarrage bloqué : le .wasm ne répond jamais (délai ramené à 1,5 s pour le test)
  {
    const hung = [];
    const r = await runCase((ctx) => ctx.route(isWasm, (rt) => void hung.push(rt)), { timeoutMs: 1500 });
    expectFallback('Démarrage bloqué (délai dépassé)', r);
    check('Démarrage bloqué : la vérification en attente aboutit peu après le délai', r.ms >= 1500 && r.ms < 15000, `${r.ms} ms`);
  }
} catch (e) {
  check('Exécution sans exception', false, e.stack || String(e));
} finally {
  await browser.close();
  await server.close();
}
const ok = results.filter((r) => r.ok).length;
console.log(`\n${ok}/${results.length} vérifications réussies`);
process.exit(ok === results.length ? 0 : 1);
