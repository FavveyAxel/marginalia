// Correcteur, moteur WebAssembly : pannes simulées du module (port 5317).
// Lancer : timeout 600 node scripts/test-spell-wasm-faults.mjs   (nécessite cargo : construit une variante
// du .wasm avec la fonction « fault-injection », jamais livrée, qui panique sur des mots piégés).
// Vérifie : panne à l'ajout d'un mot personnel (mot écarté du moteur mais accepté, correcteur intact),
// relance de session avec ce mot enregistré, panne pendant une suggestion (pas de nouvel essai),
// panne pendant la vérification d'un mot (mot retenu, signalé, sans nouvelle panne), panne pendant un
// préchargement (comptée une fois), retour automatique à nspell après des pannes répétées (mots
// distincts), et quand le module ne se charge pas. Boucle sans fin dans le module (chien de garde du
// client) : pendant une suggestion (mot écarté, moteur WebAssembly gardé), pendant une vérification
// (lot revérifié paragraphe par paragraphe, mot repéré, puis nspell à la deuxième panne), pendant un
// préchargement (mot annoncé écarté, requête suivante servie).
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = 5317;
const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'OK  ' : 'ÉCHEC'} ${name}${detail ? ' — ' + detail : ''}`);
}

// Variante à pannes : même source, fonction « fault-injection » (zzpoison à l'ajout, zzpiege… en suggestion,
// zzcrash… en vérification ; boucle sans fin : zzsansfin… en suggestion, zzboucle… en vérification).
const target = path.join(os.tmpdir(), 'marginalia-spell-faults');
execFileSync('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown', '--features', 'fault-injection'], {
  cwd: path.join(ROOT, 'native/spell'),
  env: { ...process.env, CARGO_TARGET_DIR: target },
  stdio: 'inherit',
});
const FAULTY = fs.readFileSync(path.join(target, 'wasm32-unknown-unknown/release/marginalia_spell.wasm'));

const server = await createServer({ root: ROOT, cacheDir: path.join(os.tmpdir(), `marginalia-vite-${PORT}`), server: { port: PORT, strictPort: true, hmr: false, watch: { ignored: ['**/*'] } }, logLevel: 'error' });
await server.listen();
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium', args: ['--no-sandbox'] });

/** Nouveau contexte : le .wasm servi est `body` (variante à pannes), ou une erreur 404 si `body` est nul. */
async function session(body) {
  const ctx = await browser.newContext();
  let served = 0;
  // le fichier lui-même, pas le module « ?import&url » qui donne son adresse
  await ctx.route((u) => u.pathname.endsWith('/marginalia_spell.wasm') && !u.search, (r) => {
    served++;
    return body ? r.fulfill({ status: 200, contentType: 'application/wasm', body }) : r.fulfill({ status: 404, body: '' });
  });
  const page = await ctx.newPage();
  page.on('console', (m) => /correcteur/.test(m.text()) && console.log('  [console]', m.text()));
  const open = async () => {
    await page.goto(`http://localhost:${PORT}/`);
    await page.waitForFunction(() => window.__store && window.__store.getState().ready, null, { timeout: 60000 });
  };
  await open();
  await page.evaluate(() => {
    localStorage.removeItem('marginalia.ed.spell.personal');
    localStorage.removeItem('marginalia.ed.spell.engine'); // moteur par défaut
  });
  // fonction de test exécutée dans la page avec { c: client, w: erreur → « ERR … », words: mots fautifs }
  const run = async (fn) => {
    await page.evaluate(async () => {
      const { spellClient } = await import('/src/features/editor/spell/client.ts');
      window.__t = {
        c: spellClient(),
        w: (p) => p.then((x) => x, (e) => 'ERR ' + (e?.message ?? e)),
        words: (r) => (typeof r === 'string' ? r : r.flatMap((x) => x.misses.map((m) => m.word))),
        // échéance côté test : sans chien de garde, une requête bloquée ne répondrait jamais
        t: (p, ms = 20000) => Promise.race([p, new Promise((res) => setTimeout(() => res('DÉLAI DU TEST DÉPASSÉ'), ms))]),
      };
      // chien de garde accéléré pour le test (1,2 s au lieu de 15 s)
      Object.assign(window.__t.c, { requestTimeoutMs: 800, hangConfirmMs: 400 });
    });
    return page.evaluate(fn);
  };
  return { ctx, page, open, run, served: () => served };
}

try {
  // ── 1. Panne à l'ajout d'un mot personnel, puis relance ──
  {
    const s = await session(FAULTY);
    const r = await s.run(async () => {
      const { c, w, words } = window.__t;
      await c.check([{ id: 'x', text: 'Bonjour.' }]);
      c.addToDictionary('zzpoison');
      const chk = words(await w(c.check([{ id: 'a', text: 'Une consience claire et zzpoison.' }])));
      const sug = await w(c.suggest('philosofie'));
      c.addToDictionary('zzpoison'); // doublon : ignoré
      c.addToDictionary('brouzouf');
      const chk2 = words(await w(c.check([{ id: 'b', text: 'Le brouzouf et zzpoison, la consience.' }])));
      return { chk, sug, chk2, engine: c.timings.engine, personal: localStorage.getItem('marginalia.ed.spell.personal') };
    });
    check('Panne à l’ajout : le correcteur continue (faute signalée, mot ajouté accepté)', JSON.stringify(r.chk) === '["consience"]', JSON.stringify(r.chk));
    check('Panne à l’ajout : suggestions toujours disponibles, moteur WebAssembly gardé', Array.isArray(r.sug) && r.sug[0] === 'philosophie' && r.engine === 'wasm', `${JSON.stringify(r.sug)} / ${r.engine}`);
    check('Ajouts suivants et doublon sans effet de bord', JSON.stringify(r.chk2) === '["consience"]', JSON.stringify(r.chk2));
    // relance : le mot fautif est dans le dictionnaire personnel enregistré
    await s.open();
    const r2 = await s.run(async () => {
      const { c, w, words } = window.__t;
      const chk = words(await w(c.check([{ id: 'a', text: 'Une consience claire et zzpoison, le brouzouf.' }])));
      const sug = await w(c.suggest('consience'));
      return { chk, sug, engine: c.timings.engine, ready: c.timings.readyMs };
    });
    check('Relance avec le mot fautif enregistré : correcteur prêt, mot accepté, moteur WebAssembly', JSON.stringify(r2.chk) === '["consience"]' && Array.isArray(r2.sug) && r2.sug[0] === 'conscience' && r2.engine === 'wasm', `${JSON.stringify(r2)}`);
    await s.ctx.close();
  }

  // ── 2. Panne pendant une suggestion : erreur pour cette requête, moteur recréé, pas de nouvel essai ──
  {
    const s = await session(FAULTY);
    const r = await s.run(async () => {
      const { c, w, words } = window.__t;
      await c.check([{ id: 'x', text: 'Bonjour.' }]);
      const t1 = await w(c.suggest('zzpiege'));
      const chk = words(await w(c.check([{ id: 'a', text: 'La philosofie est belle.' }])));
      const t0 = performance.now();
      const t2 = await w(c.suggest('zzpiege'));
      const t2ms = performance.now() - t0;
      // panne et vérification en même temps
      const [t3, chk3] = await Promise.all([w(c.suggest('zzpiege')), w(c.check([{ id: 'b', text: 'Une consience claire.' }]))]);
      const sug = await w(c.suggest('philosofie'));
      return { t1, chk, t2, t2ms, t3, chk3: words(chk3), sug, engine: c.timings.engine };
    });
    check('Panne en suggestion : la requête échoue, la vérification suivante marche', /^ERR/.test(String(r.t1)) && JSON.stringify(r.chk) === '["philosofie"]', `${r.t1} / ${JSON.stringify(r.chk)}`);
    check('Même mot : pas de nouvel essai (réponse vide immédiate), requêtes simultanées servies', Array.isArray(r.t2) && r.t2.length === 0 && Array.isArray(r.t3) && JSON.stringify(r.chk3) === '["consience"]' && r.sug[0] === 'philosophie' && r.engine === 'wasm', `${JSON.stringify(r.t2)} en ${Math.round(r.t2ms)} ms / ${JSON.stringify(r.chk3)} / ${r.engine}`);
    await s.ctx.close();
  }

  // ── 2 bis. Panne pendant la vérification d'un mot, puis pendant un préchargement ──
  {
    const s = await session(FAULTY);
    const r = await s.run(async () => {
      const { c, w, words } = window.__t;
      await c.check([{ id: 'x', text: 'Bonjour.' }]);
      const first = await w(c.check([{ id: 'a', text: 'Un zzcrashx ici, la consience.' }]));
      const again = [];
      for (let i = 0; i < 4; i++) again.push(words(await w(c.check([{ id: 'a' + i, text: 'Un zzcrashx ici, la consience' + ' '.repeat(i) + '.' }]))));
      const sugCrash = await w(c.suggest('zzcrashx'));
      // préchargement : faute suivie d'autres mots (pas en cours de frappe), puis inactivité
      const pre = words(await w(c.check([{ id: 'p', text: 'Le zzpiegex est là, fin.' }])));
      await new Promise((res) => setTimeout(res, 1500));
      const t0 = performance.now();
      const sugPiege = await w(c.suggest('zzpiegex'));
      const sugPiegeMs = Math.round(performance.now() - t0);
      const after = words(await w(c.check([{ id: 'q', text: 'Le zzpiegex est là, la philosofie.' }])));
      const sug = await w(c.suggest('philosofie'));
      return { first: typeof first === 'string' ? 'ERR' : words(first), again, sugCrash, pre, sugPiege, sugPiegeMs, after, sug, engine: c.timings.engine };
    });
    const flaggedEach = r.again.every((x) => JSON.stringify(x) === '["zzcrashx","consience"]');
    check('Panne en vérification : mot retenu et signalé, vérifications suivantes sans panne, pas de suggestion', r.first === 'ERR' && flaggedEach && Array.isArray(r.sugCrash) && r.sugCrash.length === 0 && r.engine === 'wasm', JSON.stringify({ first: r.first, again: r.again[3], sugCrash: r.sugCrash, engine: r.engine }));
    check('Panne en préchargement (sans action) : comptée une fois, mot sans suggestion, moteur WebAssembly gardé', JSON.stringify(r.pre) === '["zzpiegex"]' && Array.isArray(r.sugPiege) && r.sugPiege.length === 0 && JSON.stringify(r.after) === '["zzpiegex","philosofie"]' && r.sug[0] === 'philosophie' && r.engine === 'wasm', JSON.stringify({ sugPiege: r.sugPiege, ms: r.sugPiegeMs, after: r.after, engine: r.engine }));
    await s.ctx.close();
  }

  // ── 3. Pannes répétées : passage au worker nspell en cours de session, sans rien perdre ──
  {
    const s = await session(FAULTY);
    const r = await s.run(async () => {
      const { c, w, words } = window.__t;
      await c.check([{ id: 'x', text: 'Bonjour.' }]);
      c.addToDictionary('brouzouf'); // dictionnaire personnel (enregistré)
      c.addToDictionary('zorglub', 'espace-ferme'); // mot d'un espace (session seulement, jamais en clair)
      const errs = [];
      for (let i = 0; i < 2; i++) errs.push(await w(c.check([{ id: 'z' + i, text: 'Mot zzcrash' + 'ab'[i] + ' numéro.' }])));
      // troisième panne et, en même temps, une vérification « frappe » : elle doit aboutir (renvoyée à nspell)
      const [e3, inflight] = await Promise.all([w(c.check([{ id: 'z2', text: 'Mot zzcrashc numéro.' }])), w(c.check([{ id: 'k', text: 'La consience et le brouzouf du zorglub.' }]))]);
      errs.push(e3);
      const chk = words(await w(c.check([{ id: 'a', text: 'Une consience claire, la philosofie, le brouzouf et le zorglub.' }])));
      const sug = await w(c.suggest('philosofie'));
      c.addToDictionary('flibuste');
      const added = words(await w(c.check([{ id: 'b', text: 'La flibuste et la consience.' }])));
      return { errs: errs.map((e) => (typeof e === 'string' ? 'ERR' : 'ok')), inflight: words(inflight), chk, sug, added, engine: c.timings.engine, failed: c.wasmFailed, pref: localStorage.getItem('marginalia.ed.spell.engine') };
    });
    check('3 pannes sur 3 mots distincts : passage au worker nspell, correcteur intact', r.engine === 'nspell' && JSON.stringify(r.chk) === '["consience","philosofie"]' && r.sug[0] === 'philosophie', JSON.stringify(r));
    check('Passage en cours de session : vérification en vol aboutie, mots personnels et d’espace gardés, ajout suivant pris', JSON.stringify(r.inflight) === '["consience"]' && JSON.stringify(r.added) === '["consience"]', JSON.stringify({ inflight: r.inflight, added: r.added }));
    check('Repli non enregistré (le prochain lancement réessaie le moteur WebAssembly)', r.pref === null && !!r.failed, `préférence=${r.pref}`);
    await s.ctx.close();
  }

  // ── 5. Boucle sans fin pendant une suggestion : mot écarté, moteur WebAssembly gardé ──
  {
    const s = await session(FAULTY);
    const r = await s.run(async () => {
      const { c, w, words, t } = window.__t;
      await c.check([{ id: 'x', text: 'Bonjour.' }]);
      const t0 = performance.now();
      const [s1, k] = await Promise.all([t(w(c.suggest('zzsansfin'))), t(w(c.check([{ id: 'k', text: 'Une consience claire.' }])))]);
      const ms = Math.round(performance.now() - t0);
      const t1 = performance.now();
      const s2 = await t(w(c.suggest('zzsansfin')));
      const s2ms = Math.round(performance.now() - t1);
      const sug = await t(w(c.suggest('philosofie')));
      const chk = words(await t(w(c.check([{ id: 'b', text: 'La philosofie.' }]))));
      return { s1, k: words(k), ms, s2, s2ms, sug, chk, engine: c.timings.engine, deaths: c.wasmDeaths, live: c.liveWorkers, pending: c.pending.size };
    });
    check('Boucle sans fin en suggestion : arrêt du worker après le délai, suggestion vide, vérification en attente servie', Array.isArray(r.s1) && r.s1.length === 0 && JSON.stringify(r.k) === '["consience"]' && r.ms >= 1200, JSON.stringify({ s1: r.s1, k: r.k, ms: r.ms }));
    check('Boucle en suggestion : mot écarté (réponse immédiate ensuite), moteur WebAssembly gardé, un seul worker', Array.isArray(r.s2) && r.s2.length === 0 && r.s2ms < 500 && r.sug?.[0] === 'philosophie' && JSON.stringify(r.chk) === '["philosofie"]' && r.engine === 'wasm' && r.deaths === 1 && r.live === 1 && r.pending === 0, JSON.stringify({ s2ms: r.s2ms, sug: r.sug, engine: r.engine, deaths: r.deaths, live: r.live }));
    await s.ctx.close();
  }

  // ── 6. Boucle sans fin pendant une vérification : lot revérifié paragraphe par paragraphe, mot repéré, nspell ──
  {
    const s = await session(FAULTY);
    const r = await s.run(async () => {
      const { c, w, t } = window.__t;
      await c.check([{ id: 'x', text: 'Bonjour.' }]);
      const seg = [{ id: 'p1', text: 'Une consience claire.' }, { id: 'p2', text: 'Un zzboucle ici, la philosofie.' }, { id: 'p3', text: 'La philosofie est belle.' }];
      const res = await t(w(c.check(seg)), 30000);
      const flat = typeof res === 'string' ? res : JSON.stringify([...res].sort((a, b) => a.id.localeCompare(b.id)).map((x) => [x.id, x.misses.map((m) => m.word)]));
      return { flat, engine: c.timings.engine, deaths: c.wasmDeaths, failed: c.wasmFailed, live: c.liveWorkers, pending: c.pending.size, pref: localStorage.getItem('marginalia.ed.spell.engine') };
    });
    check('Boucle sans fin en vérification : tous les paragraphes vérifiés (nspell après la 2e panne), rien de perdu', r.flat === JSON.stringify([['p1', ['consience']], ['p2', ['zzboucle', 'philosofie']], ['p3', ['philosofie']]]) && r.engine === 'nspell' && r.deaths === 2 && /zzboucle/.test(r.failed ?? '') && r.live === 1 && r.pending === 0 && r.pref === null, JSON.stringify(r));
    await s.ctx.close();
  }

  // ── 7. Boucle sans fin pendant un préchargement (sans requête) : mot annoncé écarté, requête suivante servie ──
  {
    const s = await session(FAULTY);
    const r = await s.run(async () => {
      const { c, w, words, t } = window.__t;
      await c.check([{ id: 'x', text: 'Bonjour.' }]);
      const pre = words(await t(w(c.check([{ id: 'p', text: 'Le zzsansfinx est là, fin.' }]))));
      await new Promise((res) => setTimeout(res, 1500)); // préchargement après 800 ms d'inactivité : le worker boucle
      const t0 = performance.now();
      const k = words(await t(w(c.check([{ id: 'k', text: 'Une consience claire.' }]))));
      const ms = Math.round(performance.now() - t0);
      const sug = await t(w(c.suggest('zzsansfinx')));
      const sug2 = await t(w(c.suggest('philosofie')));
      return { pre, k, ms, sug, sug2, engine: c.timings.engine, deaths: c.wasmDeaths, live: c.liveWorkers };
    });
    check('Boucle en préchargement : la requête suivante est servie par un worker relancé, mot écarté, moteur WebAssembly gardé', JSON.stringify(r.pre) === '["zzsansfinx"]' && JSON.stringify(r.k) === '["consience"]' && Array.isArray(r.sug) && r.sug.length === 0 && r.sug2?.[0] === 'philosophie' && r.engine === 'wasm' && r.deaths === 1 && r.live === 1, JSON.stringify(r));
    await s.ctx.close();
  }

  // ── 4. Module introuvable : nspell d'emblée ──
  {
    const s = await session(null);
    const r = await s.run(async () => {
      const { c, w, words } = window.__t;
      const chk = words(await w(c.check([{ id: 'a', text: 'Une consience claire.' }])));
      return { chk, engine: c.timings.engine };
    });
    check('Module WebAssembly introuvable : nspell, fautes signalées', r.engine === 'nspell' && JSON.stringify(r.chk) === '["consience"]' && s.served() > 0, JSON.stringify(r));
    await s.ctx.close();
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
