// Serveur HTTP de « Travailler à plusieurs » (electron/collab-net.cjs), en Node pur. Régressions de l'audit :
//  - en-tête Host vérifié (DNS rebinding) sur les requêtes et sur « Upgrade » ; les invités (par adresse IP)
//    passent toujours ;
//  - délais des requêtes avant l'accès au canal : un corps goutte à goutte ou une connexion muette sont
//    coupés ; le canal (connexion « Upgrade ») n'est pas concerné, même quand l'accord de l'hôte tarde.
// Délais raccourcis pour le test (o.headersTimeoutMs, o.requestTimeoutMs, o.httpCheckMs). Ports 5760 à 5763.
// Lancer : node scripts/test-collab-server-hardening.mjs
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createRequire } from 'node:module';

process.env.MARGINALIA_E2E = '1';
process.env.MARGINALIA_E2E_LAN = '127.0.0.1';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(import.meta.url);
const C = require(path.join(ROOT, 'electron/collab-net.cjs'));
const COST = { N: 2 ** 8, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await wait(25);
  }
  return false;
};
const get = (port, p, headers = {}) =>
  new Promise((res) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, headers, agent: false }, (x) => {
      let d = '';
      x.on('data', (c) => (d += c));
      x.on('end', () => res(x.statusCode));
    });
    r.on('error', (e) => res('ERR ' + e.code));
    r.end();
  });
/** Socket brut : envoie `text`, résout avec le temps écoulé à la fermeture par le serveur (ou null). */
const rawHold = (port, text, ms) =>
  new Promise((res) => {
    const t0 = Date.now();
    const s = net.connect(port, '127.0.0.1');
    let reply = '';
    s.on('data', (c) => (reply += c));
    s.on('error', () => {});
    s.on('close', () => res({ closedAfter: Date.now() - t0, reply: reply.slice(0, 40) }));
    s.on('connect', () => text && s.write(text));
    setTimeout(() => {
      s.destroy();
      res({ closedAfter: null });
    }, ms);
  });

const ev = [];
const host = C.createCollabHost({ emit: (e) => ev.push(e), port: 6126, udpPort: 6127, scrypt: COST, waitMs: 0, headersTimeoutMs: 1000, requestTimeoutMs: 1500, httpCheckMs: 200, awayMs: 60000 });
const st = await host.start({ meta: { title: 'Essai' }, profile: { name: 'Hôte' } });
const P = st.port;
const HELLO = '/mg-collab/v2/hello';

// ── 1. En-tête Host ──
ok((await get(P, HELLO)) === 200, 'Host « 127.0.0.1:port » (invité par adresse) → 200');
ok((await get(P, HELLO, { host: '192.168.1.20:47804' })) === 200, 'Host « adresse IP du réseau local:port » → 200');
ok((await get(P, HELLO, { host: '192.168.1.20' })) === 200, 'Host « adresse IP » sans port → 200');
ok((await get(P, HELLO, { host: '[fe80::1]:47804' })) === 200, 'Host « [IPv6]:port » → 200');
ok((await get(P, HELLO, { host: 'evil.example' })) === 403, 'Host « evil.example » (DNS rebinding) → 403');
ok((await get(P, HELLO, { host: 'evil.example:47804' })) === 403, 'Host « evil.example:port » → 403');
ok((await get(P, HELLO, { host: 'pc-de-lea.local:47804' })) === 403, 'Host nom mDNS → 403 (aucun invité ne s’en sert)');
// Ancien protocole (v1, code à 6 chiffres) : plus servi, réponse « mettez à jour » (426), y compris en « Upgrade ».
ok((await get(P, '/mg-collab/v1/hello')) === 426, 'ancien chemin /mg-collab/v1/hello → 426 (ancienne version)');
ok((await get(P, '/mg-collab/v1/open')) === 426, 'ancien chemin /mg-collab/v1/open → 426');
const upOld = await rawHold(P, 'GET /mg-collab/v1/link?hs=x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: mg-collab\r\n\r\n', 3000);
ok(/^HTTP\/1\.1 426/.test(upOld.reply), '« Upgrade » sur l’ancien chemin /mg-collab/v1/link → 426', upOld.reply);
const up = await rawHold(P, 'GET /mg-collab/v2/link?hs=x HTTP/1.1\r\nHost: evil.example\r\nConnection: Upgrade\r\nUpgrade: mg-collab\r\n\r\n', 3000);
ok(/^HTTP\/1\.1 403/.test(up.reply), '« Upgrade » avec Host « evil.example » → 403', up.reply);

// ── 2. Délais avant le canal ──
const slow = await rawHold(P, 'POST /mg-collab/v2/open HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{', 6000);
ok(slow.closedAfter !== null && slow.closedAfter < 4000, 'corps goutte à goutte sur /open : connexion coupée', slow);
const mute = await rawHold(P, '', 6000);
ok(mute.closedAfter !== null && mute.closedAfter < 4000, 'connexion muette : coupée', mute);
const halfHead = await rawHold(P, 'GET /mg-collab/v2/hello HTTP/1.1\r\nHost: 127.0.0.1\r\n', 6000);
ok(halfHead.closedAfter !== null && halfHead.closedAfter < 4000, 'en-têtes jamais terminés : coupée', halfHead);

// ── 3. Un vrai invité : accord tardif (plus long que les délais), puis canal qui dure ──
const gev = [];
const g = C.createCollabGuest({ emit: (e) => gev.push(e), scrypt: COST, waitMs: 0, deviceName: () => 'PC-Marc' });
const f = await g.find(st.code, { manualAddress: `127.0.0.1:${P}`, profile: { name: 'Marc' } });
await until(() => ev.some((e) => e.type === 'request'));
const req = ev.find((e) => e.type === 'request');
const joined = g.join(f.ticket);
await wait(3000); // « /link » en attente de l'accord : plus long que requestTimeout
host.accept(req.reqId);
const hello = await joined.catch((e) => ({ e }));
ok(hello && hello.you, 'invité accepté après 3 s d’attente (« /link » non coupé par les délais HTTP)', hello.e ? hello.e.message : hello.you);
await wait(4000);
const got = [];
const before = ev.length;
g.send('h', Buffer.from([0, 0, 0, 2, 123, 125]));
await until(() => ev.slice(before).some((e) => e.type === 'message'));
for (const e of ev.slice(before)) if (e.type === 'message') got.push(e.from);
ok(g.state().connected && got.length === 1, 'canal toujours ouvert 4 s plus tard (au-delà des délais HTTP), message reçu', { state: g.state(), got });
ok(!gev.some((e) => e.type === 'link' && e.state !== 'connected'), 'aucune coupure du canal', gev.filter((e) => e.type === 'link'));
g.leave();
host.stop();
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
process.exit(process.exitCode || 0);
