// Bornes contre l'inondation sur le Wi-Fi (audit réseau, déni de service), en Node pur :
//  A. défis de /open SANS ÉTAT (share-net.cjs, handshakeTokens) : rien n'est gardé à l'ouverture (aucune
//     table à remplir) ; un défi falsifié, d'une autre session, expiré ou déjà servi est refusé ;
//  B. débit des preuves fausses (rateGate) : par provenance et au total, avant toute vérification ;
//  C. connexions (wifi.cjs, guardConnections) : délai du premier octet, éviction des connexions muettes,
//     plafond par adresse ; une connexion authentifiée sort du compte ;
//  D. de bout en bout, réglages de production (aucun délai raccourci) : un vrai destinataire et un vrai
//     invité réussissent du premier coup pendant qu'un attaquant renouvelle sans cesse des /open (16
//     adresses), des connexions muettes (4 adresses × 16) et des preuves fausses (4 adresses).
// Ports 6136 à 6139. Lancer : node scripts/test-net-dos.mjs
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

process.env.MARGINALIA_E2E = '1';
process.env.MARGINALIA_E2E_LAN = '127.0.0.1';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(import.meta.url);
const S = require(path.join(ROOT, 'electron/share-net.cjs'));
const C = require(path.join(ROOT, 'electron/collab-net.cjs'));
const W = require(path.join(ROOT, 'electron/wifi.cjs'));
const H = S.handshake;
const COST = { N: 16, r: 1, p: 1 };

const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const errOf = (p) => p.then(() => null, (e) => e);

// ═════════════ A. Défis sans état ═════════════
{
  const T = H.handshakeTokens();
  const id = crypto.randomBytes(12);
  for (let i = 0; i < 10000; i++) T.issue(id);
  ok(T.size() === 0, '10 000 /open : rien n’est gardé (aucune table à remplir)', T.size());
  const a = T.issue(id);
  const c = T.check(id, a.hs);
  ok(c && c.challenge.equals(a.challenge) && c.eph.pub.equals(a.eph.pub), 'défi recalculé du jeton à la preuve (même défi, même clé éphémère)');
  const peer = H.x25519();
  ok(H.x25519Shared(c.eph.privateKey, peer.pub).equals(H.x25519Shared(peer.privateKey, a.eph.pub)), 'clé éphémère recalculée : même secret X25519 que celle annoncée');
  const raw = Buffer.from(a.hs, 'base64url');
  const flip = (i) => {
    const b = Buffer.from(raw);
    b[i] ^= 1;
    return b.toString('base64url');
  };
  ok([0, 15, 16, 23, 24, 39].every((i) => T.check(id, flip(i)) === null), 'jeton modifié (nonce, heure ou étiquette) : refusé');
  ok(T.check(crypto.randomBytes(12), a.hs) === null, 'jeton d’une autre session (identifiant) : refusé');
  ok(T.check(id, T.issue(id, Date.now() - H.HS_TTL_MS - 1).hs) === null && T.check(id, T.issue(id, Date.now() + 60000).hs) === null, 'jeton expiré (plus de 60 s) ou daté du futur : refusé');
  T.consume(c);
  ok(T.check(id, a.hs) === null && T.size() === 1, 'jeton déjà servi à une preuve vérifiée : refusé (rejeu)');
  const b = T.issue(id);
  T.reset();
  ok(T.check(id, b.hs) === null && T.size() === 0, 'reset (nouveau code, fin) : tous les jetons tombent');
  ok(H.HS_TTL_MS === 60000, 'validité d’un défi : 60 s');
}

// ═════════════ B. Débit des preuves fausses ═════════════
{
  const t = Date.now() + 1000;
  const g = H.rateGate({ perSource: { cap: 3, perSec: 0.1 }, global: { cap: 5, perSec: 1 } });
  for (let i = 0; i < 3; i++) g.charge('a', t);
  const wa = g.wait('a', t);
  ok(wa && wa.scope === 'source' && wa.retryIn === 10, 'provenance : 3 d’affilée, puis 10 s d’attente', wa);
  ok(g.wait('b', t) === 0, 'une autre provenance n’attend pas');
  ok(g.wait('a', t + 10000) === 0, 'provenance : un essai de plus 10 s plus tard');
  const g2 = H.rateGate({ perSource: { cap: 3, perSec: 0.1 }, global: { cap: 5, perSec: 1 } });
  for (const src of ['a', 'b', 'c', 'd', 'e']) g2.charge(src, t);
  const wg = g2.wait('f', t);
  ok(wg && wg.scope === 'all' && wg.retryIn === 1, 'au total : 5 en rafale (5 provenances), puis une par seconde (seau global)', wg);
  ok(g2.wait('f', t + 1000) === 0, 'au total : un essai de plus une seconde plus tard');
  const free = H.rateGate({ perSource: null, global: { cap: 2, perSec: 1 } });
  free.charge('a', t);
  free.charge('a', t);
  ok(free.wait('a', t).scope === 'all', 'sans limite par provenance (tests) : le seau global reste');
  const P = H.PROOF_RATE;
  const perDay = P.global.cap + P.global.perSec * 86400;
  const log2p = Math.log2(perDay) - (12 * Math.log2(31) - 4);
  ok(log2p < -36.5, `borne par défaut : ≤ ${perDay} preuves vérifiées par jour ; réussite ≤ 2^${log2p.toFixed(1)} par jour (indice déduit)`, P);
  ok(S.code.CODE_BITS > 59.4, 'code : ≈ 59,45 bits', S.code.CODE_BITS);
}

// ═════════════ C. guardConnections ═════════════
const idle = (port, src, n) =>
  Promise.all(
    Array.from({ length: n }, () =>
      new Promise((res) => {
        const s = net.connect({ port, host: '127.0.0.1', localAddress: src });
        s.on('error', () => {});
        s.on('connect', () => res(s));
        s.on('close', () => res(s));
      }),
    ),
  );
const alive = (socks) => socks.filter((s) => !s.destroyed && s.readyState === 'open');
const get = (port, src, p = '/') =>
  new Promise((res) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, localAddress: src, agent: false }, (x) => {
      x.resume();
      x.on('end', () => res(x.statusCode));
    });
    r.on('error', () => res(0));
    r.end();
  });
{
  const srv = http.createServer((req, res) => {
    if (req.url === '/grant') sockets.grant(req.socket);
    res.writeHead(200, { connection: 'keep-alive' });
    res.end('ok');
  });
  const sockets = W.guardConnections(srv, { perAddress: 4, preTotal: 8, total: 12, quietMs: 100, keepMs: 1500, silentMs: 800 });
  await new Promise((r) => srv.listen(6136, '127.0.0.1', r));
  const a = await idle(6136, '127.0.0.2', 10);
  await wait(50);
  ok(alive(a).length === 4 && sockets.stats().pre === 4, 'plafond par adresse : 10 connexions muettes simultanées de 127.0.0.2 → 4 gardées', sockets.stats());
  const b = await idle(6136, '127.0.0.3', 4);
  await wait(150);
  ok(sockets.stats().pre === 8, 'deuxième adresse : places d’avant l’accès toutes prises (8)', sockets.stats());
  // Places toutes prises par des connexions muettes de plus de quietMs : une nouvelle provenance passe.
  ok((await get(6136, '127.0.0.9')) === 200, 'places pleines de connexions muettes : une nouvelle provenance est servie (une muette cède sa place)');
  ok(alive(a).length + alive(b).length === 7, 'une seule connexion muette a cédé sa place', { a: alive(a).length, b: alive(b).length });
  // Délai du premier octet : toutes les muettes sont coupées.
  await wait(900);
  ok(alive(a).length + alive(b).length === 0 && sockets.stats().pre === 0, 'connexions muettes coupées après le délai du premier octet', sockets.stats());
  // Une connexion qui a parlé (en-têtes en cours) n'est pas coupée avant keepMs, même place prise.
  const talk = await idle(6136, '127.0.0.4', 1);
  talk[0].write('GET /lent HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  await wait(150);
  await idle(6136, '127.0.0.4', 3);
  await wait(150);
  const more = await idle(6136, '127.0.0.4', 1);
  await wait(50);
  ok(alive(talk).length === 1 && alive(more).length === 1, 'adresse pleine : une muette cède sa place, pas la requête en cours', { talk: alive(talk).length });
  for (const s of [...talk, ...more]) s.destroy();
  await wait(900);
  // Connexion authentifiée : sort des places d'avant l'accès (une provenance peut alors en rouvrir).
  const ka = new http.Agent({ keepAlive: true, maxSockets: 1, localAddress: '127.0.0.5' });
  const g = await new Promise((res) => http.get({ host: '127.0.0.1', port: 6136, path: '/grant', agent: ka }, (x) => (x.resume(), x.on('end', () => res(x.statusCode)))).on('error', () => res(0)));
  await wait(50);
  const st = sockets.stats();
  ok(g === 200 && st.total === 1 && st.pre === 0, 'connexion authentifiée : comptée en tout, plus dans les places d’avant l’accès', st);
  await wait(900);
  ok(sockets.stats().total === 1, 'connexion authentifiée : jamais coupée par le délai du premier octet', sockets.stats());
  ka.destroy();
  await new Promise((r) => srv.close(r));
}

// ═════════════ D. De bout en bout, réglages de production ═════════════
async function attack(port, prefix, { opens = true, conns = true, proofs = true } = {}) {
  let stop = false;
  const stats = { opens: 0, conns: 0, proofs: 0 };
  const req = (src, method, p, body) =>
    new Promise((res) => {
      const b = body ? Buffer.from(JSON.stringify(body)) : null;
      const r = http.request({ host: '127.0.0.1', port, path: prefix + p, method, localAddress: src, agent: false, headers: b ? { 'content-type': 'application/json', 'content-length': b.length } : {} }, (x) => {
        let d = '';
        x.on('data', (c) => (d += c));
        x.on('end', () => res({ status: x.statusCode, json: (() => { try { return JSON.parse(d); } catch { return null; } })() }));
      });
      r.on('error', () => res({ status: 0 }));
      r.end(b || undefined);
    });
  const hello = (await req('127.0.9.200', 'GET', 'hello')).json;
  const n = H.b64(H.canonicalN(Buffer.from(hello.id, 'base64url')));
  const loops = [];
  // /open renouvelés sans cesse depuis 16 adresses (≈ l'attaque qui bloquait la table de défis).
  if (opens) for (let s = 0; s < 16; s++) loops.push((async () => { while (!stop) { stats.opens++; await req(`127.0.9.${s + 1}`, 'POST', 'open', { id: hello.id, n }); await wait(20); } })());
  // 4 adresses × 16 connexions muettes, renouvelées toutes les 3 s.
  if (conns)
    for (let s = 0; s < 4; s++)
      loops.push((async () => {
        while (!stop) {
          const socks = await idle(port, `127.0.8.${s + 1}`, 16);
          stats.conns += socks.length;
          await wait(3000);
          for (const k of socks) k.destroy();
        }
      })());
  // Preuves fausses depuis 4 adresses, aussi vite que le serveur les accepte.
  if (proofs)
    for (let s = 0; s < 4; s++)
      loops.push((async () => {
        while (!stop) {
          const o = await req(`127.0.7.${s + 1}`, 'POST', 'open', { id: hello.id, n });
          if (o.json && o.json.hs) {
            const r = await req(`127.0.7.${s + 1}`, 'POST', 'prove', { hs: o.json.hs, eph: H.b64(H.x25519().pub), proof: H.b64(crypto.randomBytes(32)), dev: 'x' });
            if (r.status === 403) stats.proofs++;
          }
          await wait(100);
        }
      })());
  await wait(3500);
  return { stats, stop: async () => ((stop = true), await Promise.all(loops)) };
}
{
  const sev = [];
  const snd = S.createShareSender({ emit: (e) => sev.push(e), port: 6137, udpPort: 6138, scrypt: COST });
  const st = await snd.start({ bytes: Buffer.from('à recevoir'), meta: { title: 't' } });
  const atk = await attack(st.port, '/mg-share/v2/');
  const res = [];
  for (let i = 0; i < 5; i++) {
    const rcv = S.createShareReceiver({ scrypt: COST, udpPort: 6138, targets: () => ['127.0.0.1'] }); // délais de production
    const t0 = Date.now();
    const e = await errOf(rcv.findShare(st.code, { manualAddress: `127.0.0.1:${st.port}` }));
    res.push({ ok: !e, err: e && e.code, ms: Date.now() - t0 });
    if (!e) {
      snd.reject();
      await wait(100);
    }
    await wait(1000);
  }
  await atk.stop();
  ok(res.every((r) => r.ok && r.ms < 3000), `envoi : 5 destinataires sur 5 réussissent du premier coup pendant l’attaque (${atk.stats.opens} /open, ${atk.stats.conns} connexions muettes, ${atk.stats.proofs} preuves fausses)`, res);
  ok(snd.isOpen() && !sev.some((e) => e.type === 'stopped'), 'envoi : jamais fermé par les preuves fausses');
  snd.stop();
}
{
  const host = C.createCollabHost({ emit: () => {}, port: 6139, udpPort: 6138, scrypt: COST });
  const st = await host.start({ meta: { title: 't' }, profile: { name: 'H' } });
  const atk = await attack(st.port, '/mg-collab/v2/');
  const res = [];
  for (let i = 0; i < 5; i++) {
    const g = C.createCollabGuest({ emit: () => {}, scrypt: COST });
    const t0 = Date.now();
    const e = await errOf(g.find(st.code, { manualAddress: `127.0.0.1:${st.port}`, profile: { name: 'L' + i } }));
    res.push({ ok: !e, err: e && e.code, ms: Date.now() - t0 });
    for (const q of host.info().requests) host.reject(q.reqId);
    g.leave();
    await wait(1000);
  }
  await atk.stop();
  ok(res.every((r) => r.ok && r.ms < 3000), `travail à plusieurs : 5 invités sur 5 trouvent la session du premier coup pendant l’attaque (${atk.stats.opens} /open, ${atk.stats.conns} connexions muettes, ${atk.stats.proofs} preuves fausses)`, res);
  ok(host.info().codeState === 'open', 'travail à plusieurs : code jamais fermé par les preuves fausses');
  host.stop();
}
await wait(50);
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
process.exit(process.exitCode || 0);
