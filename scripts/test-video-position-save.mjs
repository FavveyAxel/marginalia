// Vidéo quittée : sa dernière position (encore seulement dans le lecteur) est enregistrée tout de suite,
// pas 20 s plus tard avec l'écriture espacée des positions.
// NB : aujourd'hui un changement de `video` (position comprise) entre aussi au journal (activity : le
// champ n'est pas parmi ceux qu'ignore features/history/engine.ts), ce qui déclenche une écriture
// normale ; le vidage au démontage de VideoBookView est donc une ceinture de sécurité que ce test ne
// distingue pas à lui seul. Il garantit le comportement attendu, quel qu'en soit le mécanisme.
// Faux lecteur : scripts/fake-video-player.html ; base du navigateur : IndexedDB « marginalia » / kv / db.
// Lancer : timeout 200 node scripts/test-video-position-save.mjs   (port 48661)
import { withApp } from './harness.mjs';

const PORT = 48661;
let failed = 0;
let passed = 0;
const ok = (m, c, extra = '') => {
  console.log(`${c ? 'OK  ' : 'FAIL'} ${m}${extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''}`);
  c ? passed++ : failed++;
};

await withApp(PORT, async (page) => {
  const S = (fn, a) => page.evaluate(fn, a);
  await page.waitForFunction(() => window.__store && window.__store.getState().ready);
  const id = await S(async () => {
    window.__mgVideoEmbed = (provider, vid, start) => `/scripts/fake-video-player.html?provider=${provider}&id=${vid}&start=${Math.floor(start)}&duration=600`;
    const { host } = await import('/src/lib/platform.ts');
    host.video = { setOnline: async (on) => on, meta: async () => ({ ok: false }), thumb: async () => null, transcript: async () => ({ ok: false }) };
    const s = window.__store.getState();
    s.updateSettings({ tourDone: true, mascot: 'off' });
    const vid = 'vid-pos-test';
    const now = Date.now();
    s.insert('books', { id: vid, title: 'Vidéo de test', author: '', format: 'video', video: { provider: 'youtube', id: 'AbCdEfGhIjK', url: 'https://www.youtube.com/watch?v=AbCdEfGhIjK' }, fileName: '', originalName: '', size: 0, addedAt: now, lastOpenedAt: null, progress: 0, position: null, cover: null, edition: { publisher: 'YouTube', year: '', translator: '', place: '', pageOffset: 0 } });
    s.openBook(vid);
    return vid;
  });
  const diskPos = () =>
    S(
      (vid) =>
        new Promise((resolve) => {
          const r = indexedDB.open('marginalia', 1);
          r.onsuccess = () => {
            const g = r.result.transaction('kv').objectStore('kv').get('db');
            g.onsuccess = () => resolve(g.result?.books?.find((b) => b.id === vid)?.video?.position ?? null);
            g.onerror = () => resolve(null);
          };
          r.onerror = () => resolve(null);
        }),
      id,
    );
  const storePos = () => S((vid) => window.__store.getState().books.find((b) => b.id === vid).video.position ?? null, id);
  const seek = (t) => S((x) => document.querySelector('[data-testid="video-frame"]').contentWindow.postMessage(JSON.stringify({ event: 'command', func: 'seekTo', args: [x, true], id: 1, channel: 'widget' }), '*'), t);

  await page.waitForSelector('[data-testid="video-frame"]');
  await page.waitForFunction(() => document.querySelector('[data-testid="video-now"]')?.textContent === '0:00', null, { timeout: 30000 });
  await page.waitForTimeout(1500);
  // 1er saut : retenu dans le store (≥ 5 s d'écart) et écrit (la durée apprise n'est pas une position)
  await seek(200);
  await page.waitForFunction((vid) => window.__store.getState().books.find((b) => b.id === vid).video.position === 200, id, { timeout: 10000 });
  let t0 = Date.now();
  while (Date.now() - t0 < 4000 && (await diskPos()) !== 200) await page.waitForTimeout(100);
  ok('premier saut (durée apprise) : écrit', (await diskPos()) === 200, await diskPos());
  // 2e saut de 3 s : reste dans le lecteur (seuil de 5 s), puis on quitte la page
  await seek(203);
  await page.waitForFunction(() => document.querySelector('[data-testid="video-now"]')?.textContent === '3:23', null, { timeout: 10000 });
  ok('petit saut : pas encore dans le store', (await storePos()) === 200, await storePos());
  await S(() => window.__store.getState().navigate({ name: 'library' }));
  await page.waitForTimeout(200);
  ok('vidéo quittée : dernière position dans le store', (await storePos()) === 203, await storePos());
  t0 = Date.now();
  let d = null;
  while (Date.now() - t0 < 2500 && (d = await diskPos()) !== 203) await page.waitForTimeout(100);
  ok('vidéo quittée : dernière position écrite tout de suite (pas 20 s plus tard)', d === 203, { disque: d, ms: Date.now() - t0 });
});

console.log(`\n${passed} OK, ${failed} échec(s)`);
process.exit(failed ? 1 : 0);
