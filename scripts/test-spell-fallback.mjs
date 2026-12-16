// Correcteur : repli automatique sur nspell quand le moteur WebAssembly (par défaut) ne démarre pas (port 5308).
// Lancer : timeout 600 node scripts/test-spell-fallback.mjs
// Pannes simulées côté test seulement (interception des requêtes par Playwright : aucun code de panne dans
// l'app). Pour chaque cas : une vérification lancée avant la fin du démarrage aboutit (aucune frappe perdue),
// le correcteur marche (nspell), aucune erreur visible, un seul diagnostic en console, rien d'enregistré.
// Cas : .wasm absent (404), refusé (requête bloquée), mauvais type MIME (doit rester WebAssembly), module
// corrompu (compilation), module non instanciable (import manquant), worker illisible, dictionnaire
// introuvable au premier essai, démarrage bloqué (délai). Et moteur sain : jamais de worker nspell.
// Puis, une fois prêt : worker WebAssembly qui plante après « prêt » (deux pannes → nspell), worker nspell
// bloqué (chien de garde : suggestion abandonnée, lot revérifié paragraphe par paragraphe, paragraphe en
// cause mis de côté, arrêt pour la session après trois blocages), démarrage lent (nspell en parallèle après
// `raceAfterMs` : le premier prêt gagne, l'autre est arrêté). Chaque cas est indépendant : tous sont rapportés.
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
const isNspellWorker = (u) => u.pathname.endsWith('/spell.worker.ts');
/** Code ajouté en tête du script d'un worker (servi par Vite), pour simuler une panne côté test seulement. */
const inject = (ctx, match, code) => ctx.route(match, async (rt) => {
  const res = await rt.fetch();
  await rt.fulfill({ response: res, body: code + '\n' + (await res.text()) });
});
// worker qui plante (erreur non rattrapée) juste après chacun de ses messages une fois « prêt »
const CRASH_AFTER_READY = `const __pm = self.postMessage.bind(self); let __r = false;
self.postMessage = function (m, ...a) { __pm(m, ...a); if (__r) setTimeout(() => { throw new Error('panne simulée après prêt'); }); if (m && m.type === 'ready') __r = true; };`;
// worker nspell bloqué (boucle sans fin) sur une suggestion « zzsansfin… » ou un paragraphe contenant « zzboucle »
const NSPELL_HANG = `self.addEventListener('message', (ev) => { const d = ev.data;
  if ((d?.type === 'suggest' && d.word.startsWith('zzsansfin')) || (d?.type === 'check' && d.segments.some((s) => s.text.includes('zzboucle')))) for (;;) {} });`;

const server = await createServer({ root: ROOT, cacheDir: path.join(os.tmpdir(), `marginalia-vite-${PORT}`), server: { port: PORT, strictPort: true, hmr: false, watch: { ignored: ['**/*'] } }, logLevel: 'error' });
await server.listen();
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox'] });

/** Un cas : `setup(ctx)` installe la panne ; renvoie l'état observé. */
async function runCase(setup, { timeoutMs, engine = null, knobs = {}, scenario = null } = {}) {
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
  const closed = [];
  page.on('worker', (w) => {
    const name = new URL(w.url()).pathname.split('/').pop();
    workers.push(name);
    w.on('close', () => closed.push(name));
  });
  await page.goto(`http://localhost:${PORT}/?e2e`);
  await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });
  await page.evaluate((engine) => {
    if (engine) localStorage.setItem('marginalia.ed.spell.engine', engine);
    else localStorage.removeItem('marginalia.ed.spell.engine'); // moteur par défaut
    localStorage.removeItem('marginalia.ed.spell.personal');
  }, engine);
  if (scenario) {
    await page.evaluate(async (knobs) => {
      const { spellClient } = await import('/src/features/editor/spell/client.ts');
      const c = spellClient();
      Object.assign(c, knobs);
      const words = (x) => (typeof x === 'string' ? x : x.flatMap((y) => y.misses.map((m) => m.word)));
      const w = (p) => p.then((x) => x, (e) => 'ERR ' + (e?.message ?? e));
      window.__t = { c, words, w };
    }, knobs);
    // évalué par Playwright (protocole de débogage), pas par la page : la CSP de la page interdit eval
    const r = await page.evaluate(`(${scenario.toString()})(window.__t.c, window.__t.words, window.__t.w)`);
    // fermetures de workers : Chromium laisse jusqu'à 2 s à un worker occupé (analyse du dictionnaire) avant de l'arrêter de force
    await new Promise((res) => setTimeout(res, 2500));
    const closedBefore = [...closed]; // avant la fermeture du contexte (qui ferme tout)
    await ctx.close();
    return { ...r, warns, errors, workers, closed: closedBefore };
  }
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
  return { ...r, warns, errors, workers, closed };
}

/** Un cas isolé : une exception n'empêche pas les cas suivants (chacun est rapporté). */
async function kase(name, fn) {
  try {
    // échéance du test : une requête restée sans réponse ne bloque pas les cas suivants
    let timer;
    await Promise.race([fn(), new Promise((_, rej) => (timer = setTimeout(() => rej(new Error('cas sans réponse après 120 s')), 120000)))]);
    clearTimeout(timer);
  } catch (e) {
    check(`${name} : exécution sans exception`, false, e.stack || String(e));
  }
}
const repli = (r) => r.warns.filter((x) => /repli sur nspell/.test(x)).length;
const count = (list, prefix) => list.filter((x) => x.startsWith(prefix)).length;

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
  await kase('Moteur sain', async () => {
    const r = await runCase(async () => {});
    check('Moteur sain : WebAssembly par défaut, aucun worker nspell chargé, aucun diagnostic', r.engine === 'wasm' && JSON.stringify(r.first) === '["consience"]' && r.workers.every((w) => w.startsWith('spell-wasm.worker')) && r.workers.length >= 1 && r.warns.length === 0 && r.errors.length === 0 && !r.failed, `workers=${JSON.stringify(r.workers)} ; ${r.ms} ms`);
  });
  // 1. .wasm absent
  await kase('.wasm absent', async () => expectFallback('.wasm absent (404)', await runCase((ctx) => ctx.route(isWasm, (rt) => rt.fulfill({ status: 404, body: '' })))));
  // 2. requête refusée (protocole de l'app ou CSP)
  await kase('.wasm refusé', async () => expectFallback('.wasm refusé (requête bloquée)', await runCase((ctx) => ctx.route(isWasm, (rt) => rt.abort('accessdenied')))));
  // 3. mauvais type MIME : le module est lu en ArrayBuffer, pas de dépendance à instantiateStreaming
  await kase('MIME', async () => {
    const r = await runCase((ctx) => ctx.route(isWasm, (rt) => rt.fulfill({ status: 200, contentType: 'text/plain', body: WASM })));
    check('.wasm servi en text/plain : moteur WebAssembly quand même (lecture en ArrayBuffer)', r.engine === 'wasm' && JSON.stringify(r.first) === '["consience"]' && r.warns.length === 0 && r.errors.length === 0, `${r.engine} ; ${JSON.stringify(r.first)}`);
  });
  // 4. module corrompu
  await kase('Module corrompu', async () => expectFallback('Module corrompu (compilation)', await runCase((ctx) => ctx.route(isWasm, (rt) => rt.fulfill({ status: 200, contentType: 'application/wasm', body: Buffer.concat([WASM.subarray(0, 4000), Buffer.alloc(64, 0xff)]) })))));
  // 5. module non instanciable
  await kase('Module non instanciable', async () => expectFallback('Module non instanciable (import manquant)', await runCase((ctx) => ctx.route(isWasm, (rt) => rt.fulfill({ status: 200, contentType: 'application/wasm', body: NEEDS_IMPORT })))));
  // 6. worker illisible
  await kase('Worker illisible', async () => expectFallback('Script du worker WebAssembly illisible', await runCase((ctx) => ctx.route(isWasmWorker, (rt) => rt.abort('failed')))));
  // 7. dictionnaire introuvable au premier essai (le worker nspell le relit ensuite)
  await kase('Dictionnaire introuvable', async () => {
    let n = 0;
    expectFallback('Dictionnaire introuvable au premier chargement', await runCase((ctx) => ctx.route(isAff, (rt) => (n++ === 0 ? rt.fulfill({ status: 404, body: '' }) : rt.continue()))));
  });
  // 8. démarrage bloqué : le .wasm ne répond jamais (délai ramené à 1,5 s pour le test)
  await kase('Démarrage bloqué', async () => {
    const hung = [];
    const r = await runCase((ctx) => ctx.route(isWasm, (rt) => void hung.push(rt)), { timeoutMs: 1500 });
    expectFallback('Démarrage bloqué (délai dépassé)', r);
    check('Démarrage bloqué : la vérification en attente aboutit peu après le délai', r.ms >= 1500 && r.ms < 15000, `${r.ms} ms`);
  });

  // 9. (F1) worker WebAssembly qui plante après « prêt », à chaque message : deux pannes → nspell, rien de perdu
  await kase('Plantage après prêt', async () => {
    const r = await runCase((ctx) => inject(ctx, isWasmWorker, CRASH_AFTER_READY), {
      scenario: async (c, words, w) => {
        const out = { checks: [] };
        for (let i = 0; i < 5; i++) out.checks.push(words(await w(c.check([{ id: 'a' + i, text: 'Une consience claire' + '.'.repeat(i + 1) }]))));
        // deux requêtes en même temps, pendant les relances
        const [x, y] = await Promise.all([w(c.check([{ id: 'x', text: 'La philosofie.' }])), w(c.suggest('philosofie'))]);
        c.addToDictionary('brouzouf');
        out.x = words(x);
        out.y = y;
        out.after = words(await w(c.check([{ id: 'b', text: 'Le brouzouf et la consience.' }])));
        Object.assign(out, { engine: c.timings.engine, deaths: c.wasmDeaths, failed: c.wasmFailed, live: c.liveWorkers, pending: c.pending.size, pref: localStorage.getItem('marginalia.ed.spell.engine') });
        return out;
      },
    });
    check('Plantage après « prêt » : chaque vérification aboutit (aucune frappe perdue)', r.checks.every((x) => JSON.stringify(x) === '["consience"]') && JSON.stringify(r.x) === '["philosofie"]' && r.y?.[0] === 'philosophie' && JSON.stringify(r.after) === '["consience"]', JSON.stringify({ checks: r.checks, x: r.x, y: r.y, after: r.after }));
    check('Plantage après « prêt » : deux pannes puis nspell, un seul diagnostic de repli, non enregistré', r.engine === 'nspell' && r.deaths === 2 && count(r.workers, 'spell-wasm.worker') === 2 && count(r.workers, 'spell.worker') === 1 && repli(r) === 1 && r.errors.length === 0 && r.pref === null && !!r.failed, JSON.stringify({ engine: r.engine, deaths: r.deaths, workers: r.workers, warns: r.warns, errors: r.errors }));
    check('Plantage après « prêt » : un seul worker vivant, aucune requête pendante', r.live === 1 && r.pending === 0 && count(r.closed, 'spell-wasm.worker') === 2, JSON.stringify({ live: r.live, pending: r.pending, closed: r.closed }));
  });

  // 10. (F2, nspell) suggestion bloquée : abandonnée après le délai, requête suivante renvoyée, pas de boucle
  const fastWatch = { requestTimeoutMs: 800, hangConfirmMs: 400 };
  await kase('nspell bloqué (suggestion)', async () => {
    const r = await runCase((ctx) => inject(ctx, isNspellWorker, NSPELL_HANG), {
      engine: 'nspell',
      knobs: fastWatch,
      scenario: async (c, words, w) => {
        await c.check([{ id: 'x', text: 'Bonjour.' }]);
        const t0 = performance.now();
        const [s1, k] = await Promise.all([w(c.suggest('zzsansfin')), w(c.check([{ id: 'k', text: 'Une consience claire.' }]))]);
        const ms = Math.round(performance.now() - t0);
        const t1 = performance.now();
        const s2 = await w(c.suggest('zzsansfin')); // mis de côté : réponse immédiate, aucun worker relancé
        const s2ms = Math.round(performance.now() - t1);
        const sug = await w(c.suggest('philosofie'));
        return { s1, k: words(k), ms, s2, s2ms, sug, engine: c.timings.engine, faults: c.nspellFaults, live: c.liveWorkers, pending: c.pending.size, disabled: c.disabled };
      },
    });
    check('nspell bloqué sur une suggestion : abandonnée (liste vide) après le délai, vérification en attente aboutie', Array.isArray(r.s1) && r.s1.length === 0 && JSON.stringify(r.k) === '["consience"]' && r.ms >= 1200 && r.ms < 15000, JSON.stringify({ s1: r.s1, k: r.k, ms: r.ms }));
    check('nspell bloqué : même suggestion mise de côté (aucune relance), worker relancé une fois, correcteur intact', Array.isArray(r.s2) && r.s2.length === 0 && r.s2ms < 200 && r.sug?.[0] === 'philosophie' && r.faults === 1 && count(r.workers, 'spell.worker') === 2 && count(r.workers, 'spell-wasm.worker') === 0 && r.live === 1 && r.pending === 0 && !r.disabled && r.errors.length === 0, JSON.stringify({ s2ms: r.s2ms, sug: r.sug, faults: r.faults, workers: r.workers, live: r.live, warns: r.warns }));
  });
  // 11. (F2, nspell) lot bloqué : revérifié paragraphe par paragraphe, paragraphe en cause mis de côté
  await kase('nspell bloqué (lot)', async () => {
    const r = await runCase((ctx) => inject(ctx, isNspellWorker, NSPELL_HANG), {
      engine: 'nspell',
      knobs: fastWatch,
      scenario: async (c, words, w) => {
        await c.check([{ id: 'x', text: 'Bonjour.' }]);
        const seg = [{ id: 'p1', text: 'Une consience claire.' }, { id: 'p2', text: 'Un zzboucle ici, la philosofie.' }, { id: 'p3', text: 'La philosofie est belle.' }];
        const first = await w(c.check(seg));
        const workersAfter = c.nspellFaults;
        const t0 = performance.now();
        const again = await w(c.check(seg.map((s) => ({ ...s, id: s.id + 'b' }))));
        const againMs = Math.round(performance.now() - t0);
        return { first: typeof first === 'string' ? first : first.map((x) => [x.id, x.misses.map((m) => m.word)]), again: typeof again === 'string' ? again : again.map((x) => [x.id, x.misses.map((m) => m.word)]), againMs, faults: workersAfter, faults2: c.nspellFaults, live: c.liveWorkers, pending: c.pending.size, disabled: c.disabled };
      },
    });
    const exp = (sfx) => JSON.stringify([['p1' + sfx, ['consience']], ['p2' + sfx, []], ['p3' + sfx, ['philosofie']]]);
    const sorted = (x) => (typeof x === 'string' ? x : JSON.stringify([...x].sort((a, b) => a[0].localeCompare(b[0]))));
    check('nspell bloqué sur un lot : les autres paragraphes sont vérifiés, celui en cause mis de côté', sorted(r.first) === exp(''), sorted(r.first));
    check('nspell bloqué sur un lot : nouvelle vérification immédiate, sans nouveau blocage ni relance', sorted(r.again) === exp('b') && r.faults === 2 && r.faults2 === 2 && count(r.workers, 'spell.worker') === 3 && r.live === 1 && r.pending === 0 && !r.disabled && r.errors.length === 0, JSON.stringify({ again: r.again, ms: r.againMs, faults: r.faults2, workers: r.workers }));
  });
  // 12. (F2, nspell) blocages répétés : correcteur arrêté pour la session, sans boucle
  await kase('nspell bloqué (arrêt)', async () => {
    const r = await runCase((ctx) => inject(ctx, isNspellWorker, NSPELL_HANG), {
      engine: 'nspell',
      knobs: fastWatch,
      scenario: async (c, words, w) => {
        await c.check([{ id: 'x', text: 'Bonjour.' }]);
        const s = [];
        for (let i = 1; i <= 3; i++) s.push(await w(c.suggest('zzsansfin' + i)));
        const t0 = performance.now();
        const k = await w(c.check([{ id: 'k', text: 'Une consience claire.' }]));
        return { s, k, kms: Math.round(performance.now() - t0), faults: c.nspellFaults, live: c.liveWorkers, pending: c.pending.size, disabled: c.disabled };
      },
    });
    check('nspell bloqué trois fois : correcteur arrêté pour la session (plus aucun worker, réponses vides immédiates)', r.s.every((x) => Array.isArray(x) && !x.length) && Array.isArray(r.k) && r.k.length === 0 && r.kms < 200 && r.faults === 3 && !!r.disabled && r.live === 0 && r.pending === 0 && count(r.workers, 'spell.worker') === 3 && r.warns.filter((x) => /arrêté pour la session/.test(x)).length === 1 && r.errors.length === 0, JSON.stringify({ k: r.k, kms: r.kms, faults: r.faults, workers: r.workers, warns: r.warns }));
  });

  // 13. (F3) démarrage WebAssembly lent : nspell démarre en parallèle et gagne ; le worker WebAssembly est arrêté
  const DELAY = (ms) => (ctx) => ctx.route(isWasm, (rt) => setTimeout(() => rt.fulfill({ status: 200, contentType: 'application/wasm', body: WASM }).catch(() => {}), ms));
  const race = async (c, words, w) => {
    const t0 = performance.now();
    const first = words(await w(c.check([{ id: 'a', text: 'Une consience claire.' }])));
    const ms = Math.round(performance.now() - t0);
    await new Promise((res) => setTimeout(res, 500));
    const live = c.liveWorkers;
    const sug = await w(c.suggest('philosofie'));
    return { first, ms, live, sug, engine: c.timings.engine, failed: c.wasmFailed, pending: c.pending.size, pref: localStorage.getItem('marginalia.ed.spell.engine') };
  };
  await kase('Démarrage lent (nspell gagne)', async () => {
    const r = await runCase(DELAY(10000), { knobs: { raceAfterMs: 500, initTimeoutMs: 60000 }, scenario: race });
    check('Démarrage WebAssembly lent : nspell lancé en parallèle répond avant (vérification aboutie, sans attendre le .wasm)', r.engine === 'nspell' && JSON.stringify(r.first) === '["consience"]' && r.ms < 9000 && r.sug?.[0] === 'philosophie', JSON.stringify({ engine: r.engine, first: r.first, ms: r.ms }));
    check('Démarrage lent : perdant (WebAssembly) arrêté, un seul worker vivant, un seul diagnostic, non enregistré', r.live === 1 && count(r.closed, 'spell-wasm.worker') === 1 && count(r.workers, 'spell.worker') === 1 && repli(r) === 1 && r.pending === 0 && r.pref === null && r.errors.length === 0, JSON.stringify({ live: r.live, workers: r.workers, closed: r.closed, warns: r.warns }));
  });
  await kase('Démarrage lent (WebAssembly gagne)', async () => {
    const r = await runCase(DELAY(1000), { knobs: { raceAfterMs: 300, initTimeoutMs: 60000 }, scenario: race });
    check('Démarrage WebAssembly un peu lent : il gagne la course, nspell (lancé en parallèle) arrêté aussitôt', r.engine === 'wasm' && JSON.stringify(r.first) === '["consience"]' && r.sug?.[0] === 'philosophie' && !r.failed && r.live === 1 && count(r.workers, 'spell.worker') === 1 && count(r.closed, 'spell.worker') === 1 && r.warns.length === 0 && r.pending === 0 && r.errors.length === 0, JSON.stringify({ engine: r.engine, ms: r.ms, live: r.live, workers: r.workers, closed: r.closed, warns: r.warns }));
  });
  // 14. (F4) préférence nspell : le moteur affiché n'est jamais « wasm », même avant le démarrage
  await kase('Moteur affiché', async () => {
    const r = await runCase(async () => {}, {
      engine: 'nspell',
      scenario: async (c, words, w) => {
        const before = c.timings.engine;
        await c.check([{ id: 'a', text: 'Une consience.' }]);
        return { before, after: c.timings.engine };
      },
    });
    check('Préférence nspell : moteur affiché « nspell » avant et après le démarrage', r.before === 'nspell' && r.after === 'nspell', JSON.stringify({ before: r.before, after: r.after }));
  });
} finally {
  await browser.close();
  await server.close();
}
const ok = results.filter((r) => r.ok).length;
console.log(`\n${ok}/${results.length} vérifications réussies`);
process.exit(ok === results.length ? 0 : 1);
