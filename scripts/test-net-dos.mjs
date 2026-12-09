// Bornes contre l'inondation sur le Wi-Fi (audit réseau, déni de service), en Node pur :
//  A. défis de /open SANS ÉTAT (share-net.cjs, handshakeTokens) : rien n'est gardé à l'ouverture (aucune
//     table à remplir) ; un défi falsifié, d'une autre session, expiré ou déjà servi est refusé ;
//  B. débit des preuves fausses (rateGate) : par provenance et au total, avant toute vérification ;
//     borne mesurée (débit réel du seau global, pas une comparaison de constantes) ;
//  C. connexions (wifi.cjs, guardConnections) : délai des en-têtes, éviction des connexions muettes puis
//     aux en-têtes inachevés (un octet n'achète pas la place), client lent servi, plafond par adresse ;
//     une connexion authentifiée sort du compte ;
//  C bis. débit d'ouverture par adresse : un appareil honnête n'est jamais refusé ; au-delà du débit, refus
//     immédiat sans place ni éviction ni jeton pris ; 127.0.0.1 et connexions authentifiées hors débit ;
//     table bornée, entrées périmées retirées ;
//  C ter. côté client : « trouvé, mais n'a pas pu répondre » seulement si l'indice correspondait (preuve
//     coupée) ; ouverture coupée ou offre morte avec un code faux → « introuvable », délai de 10 s gardé ;
//  D. de bout en bout, réglages de production (aucun délai raccourci) : un vrai destinataire et un vrai
//     invité réussissent du premier coup pendant qu'un attaquant renouvelle sans cesse des /open (16
//     adresses), des connexions muettes (4 adresses × 16) et des preuves fausses (64 adresses), avec, tour
//     à tour, des connexions qui envoient un octet (16 × 16, renouvelées toutes les 2,5 s) puis des requêtes
//     au corps jamais envoyé (17 × 16, idem), puis les deux à la fois ;
//  E. seau global VIDÉ (débit réduit à 10 par seconde pour le vider avec 200 adresses) : débit vérifié
//     mesuré, code jamais fermé, et un vrai destinataire passe dès que l'attaque cesse (risque résiduel).
// Ports 6136 à 6139. Lancer : node scripts/test-net-dos.mjs
import path from 'node:path';
import net from 'node:net';
import dgram from 'node:dgram';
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
  const fresh = T.issue(id);
  ok(T.check(id, fresh.hs, H.hsNow() + H.HS_TTL_MS + 1) === null && T.check(id, T.issue(id, H.hsNow() + 60000).hs) === null, 'jeton expiré (plus de 60 s) ou daté du futur : refusé');
  ok(T.check(id, fresh.hs, H.hsNow() + H.HS_TTL_MS - 1000) !== null, 'jeton de 59 s : encore valable');
  {
    // Horloge monotone : reculer ou avancer l'heure du système ne change rien à la validité d'un jeton.
    const realNow = Date.now;
    Date.now = () => realNow() + 3600_000;
    const ahead = T.check(id, fresh.hs);
    Date.now = () => realNow() - 3600_000;
    const behind = T.issue(id);
    Date.now = realNow;
    ok(ahead !== null && T.check(id, behind.hs) !== null, 'heure du système avancée ou reculée d’une heure : jetons toujours valables (horloge monotone)');
  }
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
  // Borne MESURÉE sur le seau par défaut : un attaquant aux provenances illimitées (une neuve à chaque
  // essai) essaie toutes les 2 ms pendant 120 s (horloge simulée) ; on compte les preuves admises.
  const P = H.PROOF_RATE;
  const gate = H.rateGate(P);
  const T0 = Date.now() + 2000;
  const SECS = 120;
  let admitted = 0;
  let src = 0;
  for (let ms = 0; ms <= SECS * 1000; ms += 2) {
    for (;;) {
      const k = 's' + src++;
      if (gate.wait(k, T0 + ms)) break;
      gate.charge(k, T0 + ms);
      admitted++;
    }
  }
  const rate = (admitted - P.global.cap) / SECS;
  ok(rate <= 100.01 && rate >= 99, `débit mesuré du seau global : ${rate.toFixed(2)} preuves vérifiées par seconde (rafale ${P.global.cap})`, { admitted, SECS });
  const perDay = P.global.cap + rate * 86400;
  const log2p = Math.log2(perDay) - (12 * Math.log2(31) - 4);
  ok(log2p < -32.3, `borne mesurée : ≤ ${Math.round(perDay)} preuves vérifiées par jour ; réussite ≤ 2^${log2p.toFixed(1)} par jour (indice déduit, 2^55,45 codes)`, P);
  const perShare = P.global.cap + rate * 120;
  ok(Math.log2(perShare) - (12 * Math.log2(31) - 4) < -41.8, `un envoi (code de 2 min) : ≤ ${Math.round(perShare)} essais, réussite ≤ 2^${(Math.log2(perShare) - (12 * Math.log2(31) - 4)).toFixed(1)}`);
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
    const reply = () => {
      res.writeHead(200, { connection: 'keep-alive' });
      res.end('ok');
    };
    // Comme readJson : un POST attend son corps avant de répondre.
    if (req.method === 'POST') (req.resume(), req.on('end', reply));
    else reply();
  });
  const sockets = W.guardConnections(srv, { perAddress: 4, preTotal: 8, total: 12, quietMs: 100, partialMs: 600, busyMs: 400, keepMs: 1500, headersMs: 1200, bodyMs: 1000 });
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
  // Délai des en-têtes : toutes les muettes sont coupées.
  await wait(1300);
  ok(alive(a).length + alive(b).length === 0 && sockets.stats().pre === 0, 'connexions muettes coupées après le délai des en-têtes', sockets.stats());
  // Client lent (en-têtes commencés, pas finis) : garde sa place partialMs, même adresse pleine ; une muette cède.
  const talk = await idle(6136, '127.0.0.4', 1);
  let answer = '';
  talk[0].on('data', (d) => (answer += d));
  talk[0].write('GET /lent HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  await wait(150);
  await idle(6136, '127.0.0.4', 3);
  await wait(150);
  const more = await idle(6136, '127.0.0.4', 1);
  await wait(50);
  ok(alive(talk).length === 1 && alive(more).length === 1, 'adresse pleine : une muette cède sa place, pas un client lent (en-têtes commencés depuis 350 ms)', { talk: alive(talk).length });
  talk[0].write('\r\n');
  await wait(100);
  ok(/^HTTP\/1\.1 200/.test(answer), 'client lent : en-têtes finis à 450 ms → servi');
  // Après la réponse (connexion gardée ouverte) : de nouveau en attente d'en-têtes, coupée au délai.
  await wait(1300);
  ok(alive(talk).length === 0, 'connexion gardée ouverte après une réponse, sans nouvelle requête : coupée au délai des en-têtes');
  for (const s of [...talk, ...more]) s.destroy();
  await wait(1300);
  // Un octet n'achète plus la place (attaque des connexions « qui parlent ») : au-delà de partialMs, une
  // connexion aux en-têtes inachevés cède sa place ; et le délai des en-têtes la coupe de toute façon.
  const one = await idle(6136, '127.0.0.6', 4);
  for (const k of one) k.write('G');
  await wait(300);
  const tooSoon = await idle(6136, '127.0.0.6', 1);
  await wait(50);
  ok(alive(one).length === 4 && alive(tooSoon).length === 0, 'en-têtes inachevés depuis 300 ms (< partialMs) : gardés, la nouvelle connexion est refusée', { one: alive(one).length });
  await wait(400);
  const later = await idle(6136, '127.0.0.6', 1);
  await wait(50);
  ok(alive(one).length === 3 && alive(later).length === 1, 'en-têtes inachevés depuis 750 ms (> partialMs) : le plus ancien cède sa place', { one: alive(one).length });
  await wait(1300);
  ok(alive(one).length === 0, 'en-têtes jamais finis : coupés au délai des en-têtes');
  for (const s of [...tooSoon, ...later]) s.destroy();
  await wait(1300);
  // Connexion gardée ouverte qui enchaîne les requêtes sans jamais s'authentifier : toujours occupée, elle
  // cède pourtant sa place une fois ouverte depuis plus de keepMs (un vrai client fait une requête par connexion).
  const chatty = await idle(6136, '127.0.0.7', 4);
  const timers = chatty.map((k) => setInterval(() => !k.destroyed && k.write('GET /x HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'), 40));
  for (const k of chatty) k.on('data', () => {});
  await wait(700);
  const early2 = await idle(6136, '127.0.0.7', 1);
  await wait(50);
  ok(alive(chatty).length === 4 && alive(early2).length === 0, 'requêtes enchaînées, connexions ouvertes depuis 700 ms (< keepMs) : gardées', { chatty: alive(chatty).length });
  await wait(1000);
  const late2 = await idle(6136, '127.0.0.7', 1);
  await wait(50);
  ok(alive(chatty).length === 3 && alive(late2).length === 1, 'requêtes enchaînées sans authentification, ouvertes depuis 1,7 s (> keepMs) : la plus ancienne cède sa place', { chatty: alive(chatty).length });
  for (const t of timers) clearInterval(t);
  for (const k of [...chatty, ...early2, ...late2]) k.destroy();
  await wait(1300);
  // En-têtes complets, corps annoncé jamais envoyé (requête « en cours » sans fin) : la place se libère
  // au-delà de busyMs sous pression, et la requête est coupée au délai de la requête (bodyMs) de toute façon.
  const POST = 'POST /lent HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n';
  const held = await idle(6136, '127.0.0.8', 4);
  for (const k of held) k.write(POST);
  await wait(200);
  const early3 = await idle(6136, '127.0.0.8', 1);
  await wait(50);
  ok(alive(held).length === 4 && alive(early3).length === 0, 'corps jamais envoyé, requêtes en cours depuis 250 ms (< busyMs) : gardées, la nouvelle connexion est refusée', { held: alive(held).length });
  await wait(300);
  const late3 = await idle(6136, '127.0.0.8', 1);
  await wait(50);
  ok(alive(held).length === 3 && alive(late3).length === 1, 'corps jamais envoyé depuis 600 ms (> busyMs) : la plus ancienne requête cède sa place', { held: alive(held).length });
  await wait(600);
  ok(alive(held).length === 0, 'corps jamais envoyé : coupé au délai de la requête (bodyMs), même sans pression', { held: alive(held).length });
  for (const k of [...early3, ...late3]) k.destroy();
  await wait(1300);
  // Téléphone lent hors inondation : corps envoyé 700 ms après les en-têtes (> busyMs, < bodyMs) → servi.
  const slowp = await idle(6136, '127.0.0.9', 1);
  let ans2 = '';
  slowp[0].on('data', (d) => (ans2 += d));
  slowp[0].write(POST);
  await wait(700);
  slowp[0].write('x'.repeat(100));
  await wait(150);
  ok(/^HTTP\/1\.1 200/.test(ans2), 'hors inondation, corps lent (700 ms) : servi, jamais coupé avant le délai de la requête');
  slowp[0].destroy();
  await wait(300);
  ok(W.GUARD_LAN.headersMs === 2000 && W.GUARD_LAN.partialMs === 250 && W.GUARD_LAN.busyMs === 500 && W.GUARD_LAN.bodyMs === 5000 && W.GUARD_IROH.headersMs === 10000 && W.GUARD_IROH.partialMs === 1000 && W.GUARD_IROH.busyMs === 2000, 'délais par défaut : réseau local 250 ms / 500 ms (place), 2 s / 5 s (coupure) ; iroh plus longs', { lan: W.GUARD_LAN, iroh: W.GUARD_IROH });
  // Connexion authentifiée : sort des places d'avant l'accès (une provenance peut alors en rouvrir).
  const ka = new http.Agent({ keepAlive: true, maxSockets: 1, localAddress: '127.0.0.5' });
  const g = await new Promise((res) => http.get({ host: '127.0.0.1', port: 6136, path: '/grant', agent: ka }, (x) => (x.resume(), x.on('end', () => res(x.statusCode)))).on('error', () => res(0)));
  await wait(50);
  const st = sockets.stats();
  ok(g === 200 && st.total === 1 && st.pre === 0, 'connexion authentifiée : comptée en tout, plus dans les places d’avant l’accès', st);
  await wait(1300);
  ok(sockets.stats().total === 1, 'connexion authentifiée : jamais coupée par le délai des en-têtes', sockets.stats());
  ka.destroy();
  await new Promise((r) => srv.close(r));
}

// ═════════════ C bis. Débit d'ouverture par adresse ═════════════
{
  const mk = (opts) => {
    const box = {};
    box.srv = http.createServer((req, res) => {
      if (req.url === '/grant') box.sockets.grant(req.socket);
      res.writeHead(200, { connection: 'keep-alive' });
      res.end('ok');
    });
    box.sockets = W.guardConnections(box.srv, opts);
    return box;
  };
  const listen = (b) => new Promise((r) => b.srv.listen(6136, '127.0.0.1', r));
  const close = (b) => new Promise((r) => (b.srv.closeAllConnections?.(), b.srv.close(r)));
  ok(W.CONNECT_RATE.burst === 16 && W.CONNECT_RATE.perSec === 2 && W.CONNECT_RATE.table === 4096, 'débit par défaut : 16 d’un coup, puis 2 par seconde ; 4096 adresses suivies au plus', W.CONNECT_RATE);

  // Appareil honnête, réglages de production : recherche (bonjour, ouverture, preuve, réessais, données),
  // puis reconnexions d'un invité (reprise + canal toutes les secondes, 8 s), puis nouvelle recherche.
  {
    const b = mk();
    await listen(b);
    const codes = [];
    for (let i = 0; i < 8; i++) codes.push(await get(6136, '127.0.0.40'));
    for (let s = 0; s < 8; s++) {
      codes.push(await get(6136, '127.0.0.40'), await get(6136, '127.0.0.40'));
      await wait(1000);
    }
    for (let i = 0; i < 8; i++) codes.push(await get(6136, '127.0.0.40'));
    ok(codes.length === 32 && codes.every((c) => c === 200) && b.sockets.stats().rateRefused === 0, 'appareil honnête (8 requêtes, 8 s de reconnexions à 2 par seconde, 8 requêtes) : jamais refusé', { codes: codes.filter((c) => c !== 200).length, st: b.sockets.stats() });
    await close(b);
  }

  // Au-delà de son débit : refusée tout de suite, sans place ni éviction, sans jeton pris ; les autres
  // adresses, cet ordinateur (127.0.0.1) et les connexions authentifiées n'en souffrent pas.
  {
    const b = mk({ perAddress: 16, preTotal: 20, total: 64, quietMs: 100 });
    await listen(b);
    const y = await idle(6136, '127.0.0.31', 4);
    const x = await idle(6136, '127.0.0.30', 16);
    await wait(150); // toutes muettes depuis plus de quietMs : évinçables
    const r0 = b.sockets.stats().rateRefused;
    const over = await idle(6136, '127.0.0.30', 5);
    await wait(50);
    ok(alive(over).length === 0 && b.sockets.stats().rateRefused - r0 === 5, 'au-delà de 16 d’un coup : les 5 suivantes refusées tout de suite', b.sockets.stats());
    ok(alive(x).length === 16 && alive(y).length === 4 && b.sockets.stats().pre === 20, 'connexions refusées pour débit : aucune place prise, aucune connexion évincée (ni de l’adresse, ni d’une autre)', { x: alive(x).length, y: alive(y).length, st: b.sockets.stats() });
    for (const s of x) s.destroy();
    const z = await idle(6136, '127.0.0.32', 4);
    await wait(50);
    ok(alive(z).length === 4, 'une autre adresse n’en souffre pas', alive(z).length);
    for (const s of [...y, ...z]) s.destroy();
    // Refus répétés : ils ne coûtent pas de jeton ; 600 ms plus tard (2 par seconde), une connexion passe.
    await wait(50);
    for (let i = 0; i < 6; i++) await idle(6136, '127.0.0.30', 5);
    await wait(600);
    const again = await idle(6136, '127.0.0.30', 1);
    await wait(50);
    ok(alive(again).length === 1, 'après une rafale de refus, une connexion passe au rythme du débit (un refus ne coûte rien)', b.sockets.stats());
    for (const s of again) s.destroy();
    const r1 = b.sockets.stats().rateRefused;
    const lo = [];
    for (let i = 0; i < 30; i++) lo.push(await get(6136, '127.0.0.1'));
    const loRefused = b.sockets.stats().rateRefused;
    ok(lo.every((c) => c === 200) && loRefused === r1, 'cet ordinateur (127.0.0.1) : hors débit (30 requêtes d’affilée servies)', { lo: lo.filter((c) => c !== 200).length, st: b.sockets.stats() });
    // Connexion authentifiée d'une adresse ensuite au-delà de son débit : elle continue de servir.
    const ka = new http.Agent({ keepAlive: true, maxSockets: 1, localAddress: '127.0.0.33' });
    const ask = () => new Promise((res) => http.get({ host: '127.0.0.1', port: 6136, path: '/grant', agent: ka }, (x2) => (x2.resume(), x2.on('end', () => res(x2.statusCode)))).on('error', () => res(0)));
    const g1 = await ask();
    const flood = [];
    for (let i = 0; i < 3; i++) flood.push(...(await idle(6136, '127.0.0.33', 8)));
    await wait(100);
    const flooded = b.sockets.stats().rateRefused - loRefused;
    const g2 = await ask();
    ok(g1 === 200 && g2 === 200 && flooded > 0, 'connexion authentifiée : jamais touchée par le débit de son adresse', { g1, g2, flooded });
    for (const s2 of flood) s2.destroy();
    ka.destroy();
    await close(b);
  }

  // Table bornée : au plus `table` adresses ; les entrées périmées (seau de nouveau plein) sont retirées.
  {
    const b = mk({ perAddress: 4, preTotal: 64, total: 128, connectRate: { table: 8 } });
    await listen(b);
    const many = [];
    for (let i = 0; i < 20; i++) many.push(...(await idle(6136, `127.0.1.${i + 1}`, 1)));
    ok(b.sockets.stats().rateTable === 8, '20 adresses, table de 8 : 8 suivies au plus', b.sockets.stats());
    for (const s of many) s.destroy();
    await close(b);
    const e = mk({ perAddress: 4, preTotal: 64, total: 128, connectRate: { burst: 2, perSec: 20 } });
    await listen(e);
    const old = [];
    for (let i = 0; i < 5; i++) old.push(...(await idle(6136, `127.0.2.${i + 1}`, 1)));
    const before = e.sockets.stats().rateTable;
    await wait(200); // seaux de nouveau pleins (2 jetons à 20 par seconde : 100 ms)
    for (let i = 0; i < 3; i++) old.push(...(await idle(6136, `127.0.3.${i + 1}`, 1)));
    ok(before === 5 && e.sockets.stats().rateTable <= 4, 'entrées périmées retirées en passant (5 anciennes adresses, 3 nouvelles : 4 suivies au plus)', { before, after: e.sockets.stats().rateTable });
    for (const s of old) s.destroy();
    await close(e);
  }
}

// ═════════════ C ter. Connexion refusée ou coupée ≠ « aucun envoi avec ce code » ═════════════
// « Trouvé » seulement si l'indice correspondait au code (étape de la preuve) ; une ouverture sans réponse ne
// dit rien du code : « introuvable pour l'instant, vérifiez le code ou réessayez », délai de 10 s gardé.
for (const [kind, mg, prefix] of [['envoi', 'share!', '/mg-share/v2/'], ['session', 'collab!', '/mg-collab/v2/']]) {
  for (const mode of ['ouverture coupée', 'ouverture inconnue (404)', 'preuve coupée (indice juste)']) {
    const code = S.code.newCode();
    const id = crypto.randomBytes(12);
    const salt = crypto.randomBytes(16);
    const keys = await H.codeKeys(code, salt, COST);
    const srv = http.createServer((req, res) => {
      const reply = (st, o) => (res.writeHead(st, { 'content-type': 'application/json' }), res.end(JSON.stringify(o)));
      if (req.url === prefix + 'hello') return void reply(200, { mg, v: 2, id: H.b64(id), port: 6136, salt: H.b64(salt) });
      if (mode === 'ouverture coupée') return void req.socket.destroy();
      if (mode === 'ouverture inconnue (404)') return void reply(404, { error: 'route' });
      if (req.url === prefix + 'open') return void (req.resume(), req.on('end', () => reply(200, { state: 'open', hs: 'x', challenge: H.b64(crypto.randomBytes(32)), eph: H.b64(H.x25519().pub), hint: H.hintOf(keys, id, H.canonicalN(id)) })));
      req.socket.destroy();
    });
    await new Promise((r) => srv.listen(6136, '127.0.0.1', r));
    let e, wl = 0;
    if (mg === 'share!') e = await errOf(S.createShareReceiver({ scrypt: COST, udpPort: 6138, targets: () => ['127.0.0.1'] }).findShare(code, { manualAddress: '127.0.0.1:6136' }));
    else {
      const g = C.createCollabGuest({ emit: () => {}, scrypt: COST });
      e = await errOf(g.find(code, { manualAddress: '127.0.0.1:6136', profile: { name: 'L' } }));
      wl = g.waitLeft();
    }
    const tenS = mg === 'collab!' ? wl === 10 : true;
    if (mode === 'ouverture coupée') ok(e && e.code === 'not-found' && /pour l’instant.*Vérifiez le code, ou réessayez/.test(e.message) && !/trouvée?, mais/.test(e.message) && tenS, `${kind}, ${mode} : « introuvable pour l’instant, vérifiez le code ou réessayez », jamais « trouvé »${mg === 'collab!' ? ' (délai de 10 s gardé)' : ''}`, e && [e.code, e.message, wl]);
    else if (mode === 'ouverture inconnue (404)') ok(e && e.code === 'not-found' && !/pour l’instant/.test(e.message) && tenS, `${kind}, ${mode} : toujours « introuvable »`, e && [e.code, e.message, wl]);
    else ok(e && e.code === 'refused' && /a été trouvée?, mais/.test(e.message) && wl === 0, `${kind}, ${mode} : « trouvé, mais n’a pas pu répondre, réessayez »${mg === 'collab!' ? ' (sans délai de 10 s)' : ''}`, e && [e.code, e.message, wl]);
    await new Promise((r) => (srv.closeAllConnections?.(), srv.close(r)));
  }
}
// Code mal saisi, et un autre ordinateur du réseau qui annonce une offre mais coupe toute connexion (scripts
// de revue, mask.mjs) : jamais « trouvé » ; le bon code passe toujours.
{
  const dead = net.createServer((s) => s.destroy());
  await new Promise((r) => dead.listen(6136, '127.0.0.9', r));
  const send0 = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function (buf, ...rest) {
    try {
      const q = JSON.parse(Buffer.from(buf).toString());
      if ((q.mg === 'share?' || q.mg === 'collab?') && q.v === 2) {
        const mg = q.mg === 'share?' ? 'share!' : 'collab!';
        setTimeout(() => this.emit('message', Buffer.from(JSON.stringify({ mg, v: 2, id: H.b64(crypto.randomBytes(12)), salt: H.b64(crypto.randomBytes(16)), port: 6136 })), { address: '127.0.0.9', port: 6135 }), 5);
      }
    } catch {
      /* pas une demande de découverte */
    }
    return send0.call(this, buf, ...rest);
  };
  // Code faux dont l'indice (4 bits) diffère de celui du bon code : sinon la preuve répondrait « code incorrect ».
  const wrongFor = async (port, prefix, right) => {
    const h = await new Promise((res) => http.get({ host: '127.0.0.1', port, path: prefix + 'hello' }, (x) => { let d = ''; x.on('data', (c) => (d += c)); x.on('end', () => res(JSON.parse(d))); }));
    const id = Buffer.from(h.id, 'base64url');
    const salt = Buffer.from(h.salt, 'base64url');
    const hintFor = async (c) => H.hintOf(await H.codeKeys(c, salt, COST), id, H.canonicalN(id));
    const good = await hintFor(right);
    for (;;) {
      const c = S.code.newCode();
      if (c !== right && (await hintFor(c)) !== good) return c;
    }
  };
  const snd = S.createShareSender({ emit: () => {}, port: 6137, udpPort: 6138, scrypt: COST });
  const st = await snd.start({ bytes: Buffer.from('x'), meta: { title: 't' } });
  const wrong = await wrongFor(st.port, '/mg-share/v2/', st.code);
  const rcv = S.createShareReceiver({ scrypt: COST, udpPort: 6138, targets: () => ['127.0.0.1'] });
  const e1 = await errOf(rcv.findShare(wrong));
  ok(e1 && e1.code === 'not-found' && !/trouvée?, mais/.test(e1.message), 'envoi, code mal saisi + offre morte sur le réseau : « introuvable » (jamais « trouvé, mais n’a pas pu répondre »)', e1 && [e1.code, e1.message]);
  const r1 = await errOf(rcv.findShare(st.code));
  ok(r1 === null, 'envoi, bon code malgré l’offre morte : trouvé', r1 && [r1.code, r1.message]);
  snd.stop();
  await wait(200);
  const host = C.createCollabHost({ emit: () => {}, port: 6139, udpPort: 6138, scrypt: COST });
  const hs = await host.start({ meta: { title: 't' }, profile: { name: 'H' } });
  const w2 = await wrongFor(hs.port, '/mg-collab/v2/', hs.code);
  const g = C.createCollabGuest({ emit: () => {}, scrypt: COST, udpPort: 6138, targets: () => ['127.0.0.1'] });
  const e2 = await errOf(g.find(w2, { profile: { name: 'L' } }));
  ok(e2 && e2.code === 'not-found' && !/trouvée?, mais/.test(e2.message) && g.waitLeft() === 10, 'session, code mal saisi + offre morte : « introuvable », délai de 10 s gardé', e2 && [e2.code, e2.message, g.waitLeft()]);
  const g2 = C.createCollabGuest({ emit: () => {}, scrypt: COST, udpPort: 6138, targets: () => ['127.0.0.1'] });
  const r2 = await errOf(g2.find(hs.code, { profile: { name: 'M' } }));
  ok(r2 === null, 'session, bon code malgré l’offre morte : trouvée', r2 && [r2.code, r2.message]);
  for (const q of host.info().requests) host.reject(q.reqId);
  g2.leave();
  host.stop();
  dgram.Socket.prototype.send = send0;
  await new Promise((r) => dead.close(r));
  await wait(200);
}

// ═════════════ D. De bout en bout, réglages de production ═════════════
async function attack(port, prefix, { opens = true, conns = true, proofs = true, talk = false, held = false } = {}) {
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
  // 16 adresses × 16 connexions qui envoient UN octet et vivent 2,5 s (l'attaque qui bloquait toutes les places).
  if (talk)
    for (let s = 0; s < 16; s++)
      for (let k = 0; k < 16; k++)
        loops.push((async () => {
          await wait((k * 2500) / 16);
          while (!stop) {
            const [sock] = await idle(port, `127.0.6.${s + 1}`, 1);
            if (!sock.destroyed) sock.write('G');
            stats.talk = (stats.talk || 0) + 1;
            await new Promise((r) => {
              const t = setTimeout(() => sock.destroy(), 2500);
              sock.on('close', () => (clearTimeout(t), r()));
              if (sock.destroyed) r();
            });
            await wait(100); // comme les scripts de revue : sans pause, l'attaquant (même processus) affame le serveur
          }
        })());
  // 17 adresses × 16 connexions aux en-têtes complets (POST /open, Content-Length 100) dont le corps ne vient
  // jamais, renouvelées toutes les 2,5 s (l'attaque qui gardait toutes les places « en cours »).
  if (held)
    for (let s = 0; s < 17; s++)
      for (let k = 0; k < 16; k++)
        loops.push((async () => {
          await wait((k * 2500) / 16);
          while (!stop) {
            const [sock] = await idle(port, `127.0.5.${s + 1}`, 1);
            if (!sock.destroyed) sock.write(`POST ${prefix}open HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n`);
            stats.held = (stats.held || 0) + 1;
            await new Promise((r) => {
              const t = setTimeout(() => sock.destroy(), 2500);
              sock.on('close', () => (clearTimeout(t), r()));
              if (sock.destroyed) r();
            });
            await wait(100);
          }
        })());
  // Preuves fausses depuis 64 adresses, aussi vite que le serveur les accepte : 192 en rafale puis 6,4 par
  // seconde, plus que l'ancien seau global (50, puis 5 par seconde) n'en laissait passer.
  if (proofs)
    for (let s = 0; s < 64; s++)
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
// Chaque attaque qui garde des places (un octet ; corps jamais envoyé) à l'échelle des scripts de revue,
// en plus des /open, connexions muettes et preuves fausses ; puis toutes à la fois (≈ 670 connexions
// d'avant l'accès voulues pour 256 places : le débit par adresse les borne, voir guardConnections).
const HOLDERS = { talk: 'connexions à un octet (16 × 16)', held: 'requêtes au corps jamais envoyé (17 × 16)', both: 'les deux à la fois (16 × 16 et 17 × 16)' };
const holderOpts = (h) => (h === 'both' ? { talk: true, held: true } : { [h]: true });
for (const holder of Object.keys(HOLDERS)) {
  const sev = [];
  const snd = S.createShareSender({ emit: (e) => sev.push(e), port: 6137, udpPort: 6138, scrypt: COST });
  const st = await snd.start({ bytes: Buffer.from('à recevoir'), meta: { title: 't' } });
  const atk = await attack(st.port, '/mg-share/v2/', holderOpts(holder));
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
  ok(res.every((r) => r.ok && r.ms < 3000), `envoi, ${HOLDERS[holder]} : 5 destinataires sur 5 réussissent du premier coup (${atk.stats.opens} /open, ${atk.stats.conns} connexions muettes, ${(atk.stats.talk || 0) + (atk.stats.held || 0)} connexions qui gardent une place, ${atk.stats.proofs} preuves fausses)`, res);
  ok(atk.stats.proofs > 50 + 5 * 10, 'envoi : plus de preuves fausses vérifiées que l’ancien seau global n’en admettait (il aurait bloqué les codes justes)', atk.stats.proofs);
  ok(snd.isOpen() && !sev.some((e) => e.type === 'stopped'), 'envoi : jamais fermé par les preuves fausses');
  snd.stop();
  await wait(300);
  const host = C.createCollabHost({ emit: () => {}, port: 6139, udpPort: 6138, scrypt: COST });
  const hst = await host.start({ meta: { title: 't' }, profile: { name: 'H' } });
  const atk2 = await attack(hst.port, '/mg-collab/v2/', holderOpts(holder));
  const res2 = [];
  for (let i = 0; i < 5; i++) {
    const g = C.createCollabGuest({ emit: () => {}, scrypt: COST });
    const t0 = Date.now();
    const e = await errOf(g.find(hst.code, { manualAddress: `127.0.0.1:${hst.port}`, profile: { name: 'L' + i } }));
    res2.push({ ok: !e, err: e && e.code, ms: Date.now() - t0 });
    for (const q of host.info().requests) host.reject(q.reqId);
    g.leave();
    await wait(1000);
  }
  await atk2.stop();
  ok(res2.every((r) => r.ok && r.ms < 3000), `travail à plusieurs, ${HOLDERS[holder]} : 5 invités sur 5 trouvent la session du premier coup (${atk2.stats.opens} /open, ${atk2.stats.conns} connexions muettes, ${(atk2.stats.talk || 0) + (atk2.stats.held || 0)} connexions qui gardent une place, ${atk2.stats.proofs} preuves fausses)`, res2);
  ok(atk2.stats.proofs >= 64, 'travail à plusieurs : 64 adresses de preuves fausses vérifiées', atk2.stats.proofs);
  ok(host.info().codeState === 'open', 'travail à plusieurs : code jamais fermé par les preuves fausses');
  host.stop();
  await wait(300);
}
// ═════════════ E. Seau global vidé (risque résiduel) ═════════════
{
  const sev = [];
  const RATE = { global: { cap: 20, perSec: 10 } }; // par provenance : production (3, puis 0,1 par seconde)
  const snd = S.createShareSender({ emit: (e) => sev.push(e), port: 6137, udpPort: 6138, scrypt: COST, rate: RATE, ttlMs: 600000 });
  const st = await snd.start({ bytes: Buffer.from('à recevoir'), meta: { title: 't' } });
  const prefix = '/mg-share/v2/';
  const post = (src, p, body) =>
    new Promise((res) => {
      const b = Buffer.from(JSON.stringify(body));
      const r = http.request({ host: '127.0.0.1', port: st.port, path: prefix + p, method: 'POST', localAddress: src, agent: false, headers: { 'content-type': 'application/json', 'content-length': b.length } }, (x) => {
        let d = '';
        x.on('data', (c) => (d += c));
        x.on('end', () => res({ status: x.statusCode, json: (() => { try { return JSON.parse(d); } catch { return {}; } })() }));
      });
      r.on('error', () => res({ status: 0, json: {} }));
      r.end(b);
    });
  const hello = await new Promise((res) => http.get({ host: '127.0.0.1', port: st.port, path: prefix + 'hello' }, (x) => { let d = ''; x.on('data', (c) => (d += c)); x.on('end', () => res(JSON.parse(d))); }));
  const n = H.b64(H.canonicalN(Buffer.from(hello.id, 'base64url')));
  let stop = false;
  const tally = { verified: 0, all: 0, source: 0 };
  const loops = [];
  for (let i = 0; i < 200; i++)
    loops.push((async () => {
      const src = `127.0.${30 + Math.floor(i / 250)}.${(i % 250) + 1}`;
      let hs = null;
      while (!stop) {
        if (!hs) hs = (await post(src, 'open', { id: hello.id, n })).json.hs;
        if (!hs) {
          await wait(50);
          continue;
        }
        const r = await post(src, 'prove', { hs, eph: H.b64(H.x25519().pub), proof: H.b64(crypto.randomBytes(32)), dev: 'x' });
        if (r.status === 403) (tally.verified++, (hs = null));
        else if (r.status === 429 && r.json.scope === 'all') (tally.all++, await wait(20));
        else if (r.status === 429) (tally.source++, await wait(200));
        else hs = null;
      }
    })());
  await wait(4000); // rafales par provenance épuisées : 200 × 0,1 = 20 par seconde demandées, 10 admises
  const v0 = tally.verified;
  const t0 = Date.now();
  const rcv = S.createShareReceiver({ scrypt: COST, udpPort: 6138, targets: () => ['127.0.0.1'] });
  const during = await errOf(rcv.findShare(st.code, { manualAddress: `127.0.0.1:${st.port}` }));
  if (!during) (snd.reject(), await wait(100));
  await wait(Math.max(0, 6000 - (Date.now() - t0)));
  const secs = (Date.now() - t0) / 1000;
  const vr = (tally.verified - v0) / secs;
  stop = true;
  await Promise.all(loops);
  ok(tally.all > 0 && vr <= 10 * 1.15, `seau global vidé par 200 adresses : ${vr.toFixed(1)} preuves fausses vérifiées par seconde (plafond 10), ${tally.all} refus « pour tout le monde »`, tally);
  ok(snd.isOpen() && !sev.some((e) => e.type === 'stopped'), 'seau global vidé : l’envoi reste ouvert, le code n’est jamais fermé');
  console.log(`     (risque résiduel mesuré : destinataire au bon code PENDANT l’attaque → ${during ? during.code : 'reçu'})`);
  ok(!during || during.code === 'busy', 'pendant l’attaque, un code juste n’est jamais refusé comme faux : il passe, ou « réessayez dans un instant »', during && during.code);
  await wait(2500); // le seau se remplit (10 par seconde)
  const t1 = Date.now();
  const after = await errOf(S.createShareReceiver({ scrypt: COST, udpPort: 6138, targets: () => ['127.0.0.1'] }).findShare(st.code, { manualAddress: `127.0.0.1:${st.port}` }));
  ok(!after && Date.now() - t1 < 3000, 'attaque arrêtée : un vrai destinataire passe aussitôt', after && after.code);
  snd.stop();
}
await wait(50);
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
process.exit(process.exitCode || 0);
