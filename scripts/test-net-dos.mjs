// Bornes contre l'inondation sur le Wi-Fi (audit réseau, déni de service résiduel), en Node pur :
//  A. poignées de main en attente (share-net.cjs, keepHandshake) : un défi récent n'est jamais évincé,
//     ni par la même adresse (même box, même ordinateur) ni par d'autres ; une inondation depuis quelques
//     adresses ne prend que ses propres places ; plusieurs appareils derrière une même adresse sont servis ;
//  B. connexions (wifi.cjs, guardConnections) : des connexions muettes depuis quelques adresses ne
//     bloquent pas une nouvelle provenance ; plafond par adresse ; une connexion authentifiée sort du compte ;
//  C. de bout en bout : un vrai destinataire reçoit malgré des connexions muettes et des /open en rafale
//     (vagues de 20 s) ; si sa propre adresse a pris toutes les places, il reçoit un message clair (réessayer).
// Ports 6136 à 6139. Lancer : node scripts/test-net-dos.mjs
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { createRequire } from 'node:module';

process.env.MARGINALIA_E2E = '1';
process.env.MARGINALIA_E2E_LAN = '127.0.0.1';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(import.meta.url);
const S = require(path.join(ROOT, 'electron/share-net.cjs'));
const W = require(path.join(ROOT, 'electron/wifi.cjs'));
const H = S.handshake;
const { keepHandshake, HS_KEEP_MS, HS_PER_SOURCE, HS_TOTAL } = H;
const COST = { N: 16, r: 1, p: 1 };

const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const errOf = (p) => p.then(() => null, (e) => e);

// ═════════════ A. keepHandshake ═════════════
{
  ok(HS_PER_SOURCE === 8 && HS_TOTAL === 128 && HS_KEEP_MS === 15000, 'bornes : 8 défis par adresse, 128 en tout, 15 s de garde', { HS_PER_SOURCE, HS_TOTAL, HS_KEEP_MS });
  let t = 1_000_000;
  let k = 0;
  const m = new Map();
  const put = (from, at = t) => keepHandshake(m, `k${k++}`, { from, at }, at);
  const has = (key) => m.has(key);
  // Même adresse : l'appareil légitime ouvre, puis quelqu'un derrière la même box inonde.
  ok(put('10.0.0.1'), 'défi de l’appareil légitime (adresse 10.0.0.1)');
  const legit = 'k0';
  let refused = 0;
  for (let i = 0; i < 30; i++) if (!put('10.0.0.1', t + 10 + i)) refused++;
  ok(has(legit) && refused === 30 - (HS_PER_SOURCE - 1), 'même adresse, 30 /open de plus en rafale : défi légitime gardé, le surplus refusé (« busy »)', { refused });
  // Après 15 s, la même adresse peut reprendre une place : la plus ancienne des siennes (dont le défi légitime, trop vieux pour servir encore).
  ok(put('10.0.0.1', t + HS_KEEP_MS + 1) && !has(legit), 'après 15 s : la même adresse reprend sa place la plus ancienne (un défi de 15 s n’est plus utile)');
  // Plusieurs appareils derrière une même adresse : 8 places.
  m.clear();
  let served = 0;
  for (let i = 0; i < HS_PER_SOURCE; i++) if (put('10.0.0.9')) served++;
  ok(served === HS_PER_SOURCE, `${HS_PER_SOURCE} appareils derrière une même adresse : tous servis`);
  // Inondation depuis 16 adresses (8 défis chacune) : la table est pleine ; un invité d'une autre adresse a ouvert avant.
  m.clear();
  t += 100000;
  ok(put('192.168.1.50'), 'défi de l’invité (192.168.1.50)');
  const victim = `k${k - 1}`;
  let flood = 0;
  for (let s = 0; s < 40; s++) for (let i = 0; i < HS_PER_SOURCE; i++) if (put(`192.168.1.${100 + s}`, t + 1)) flood++;
  ok(has(victim) && m.size === HS_TOTAL && flood === HS_TOTAL - 1, 'inondation depuis 40 adresses (320 /open) : défi de l’invité gardé, la table plafonne à 128', { flood, size: m.size });
  // Un nouvel invité pendant l'inondation récente : refusé (réessaiera), sans évincer personne.
  const before = new Set(m.keys());
  ok(!put('192.168.1.60', t + 2) && [...before].every(has), 'table pleine de défis récents : le nouveau venu est refusé (« busy »), rien n’est évincé');
  // 15 s plus tard (vague suivante) : le nouveau venu prend la place la plus ancienne de l'adresse qui en a le plus — jamais celle de l'invité (1 défi).
  ok(put('192.168.1.60', t + HS_KEEP_MS + 5) && has(victim), 'après 15 s : le nouveau venu prend la place d’une adresse inondante, pas celle de l’invité');
  // Une adresse inondante ne prend pas la place d'une autre adresse inondante qui en a autant qu'elle.
  const s0 = [...m.values()].filter((x) => x.from === '192.168.1.101').length;
  ok(!put('192.168.1.101', t + HS_KEEP_MS + 6) || [...m.values()].filter((x) => x.from === '192.168.1.101').length <= HS_PER_SOURCE, 'une adresse inondante ne dépasse jamais 8 places', s0);
  // Expiration : 60 s plus tard, tout est vidé.
  put('192.168.1.70', t + HS_KEEP_MS + 6 + 60001);
  ok(m.size === 1, 'défis expirés après 60 s', m.size);
}

// ═════════════ B. guardConnections ═════════════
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
  const sockets = W.guardConnections(srv, { perAddress: 4, preTotal: 8, total: 12, keepMs: 1500 });
  await new Promise((r) => srv.listen(6136, '127.0.0.1', r));
  const a = await idle(6136, '127.0.0.2', 10);
  await wait(150);
  ok(alive(a).length === 4 && sockets.stats().pre === 4, 'plafond par adresse : 10 connexions muettes de 127.0.0.2 → 4 gardées', sockets.stats());
  const b = await idle(6136, '127.0.0.3', 4);
  await wait(150);
  ok(alive(b).length === 4 && sockets.stats().pre === 8, 'deuxième adresse : ses 4 places (avant l’accès : 8 en tout)', sockets.stats());
  // Nouvelle provenance tout de suite : les connexions muettes sont trop récentes (moins de keepMs) → refusée.
  ok((await get(6136, '127.0.0.9')) === 0, 'toutes les places récentes : une nouvelle provenance attend (aucune connexion récente n’est coupée)');
  await wait(1600);
  // Après keepMs : une nouvelle provenance prend la place d'une connexion muette d'une adresse qui en a plus qu'elle.
  ok((await get(6136, '127.0.0.9')) === 200, 'après la garde : une nouvelle provenance est servie malgré 8 connexions muettes');
  ok(alive(a).length + alive(b).length === 7, 'une seule connexion muette a cédé sa place', { a: alive(a).length, b: alive(b).length });
  // Connexion authentifiée : sort des places d'avant l'accès (une provenance peut alors en rouvrir).
  const ka = new http.Agent({ keepAlive: true, maxSockets: 1, localAddress: '127.0.0.4' });
  await wait(1600);
  const g = await new Promise((res) => http.get({ host: '127.0.0.1', port: 6136, path: '/grant', agent: ka }, (x) => (x.resume(), x.on('end', () => res(x.statusCode)))).on('error', () => res(0)));
  await wait(50);
  const st = sockets.stats();
  ok(g === 200 && st.total === 8 && st.pre === 7, 'connexion authentifiée : comptée en tout, plus dans les places d’avant l’accès', st);
  for (const s of [...a, ...b]) s.destroy();
  ka.destroy();
  await wait(100);
  ok(sockets.stats().pre === 0, 'connexions fermées : places libérées', sockets.stats());
  await new Promise((r) => srv.close(r));
}

// ═════════════ C. De bout en bout ═════════════
{
  const sev = [];
  const snd = S.createShareSender({ emit: (e) => sev.push(e), port: 6137, udpPort: 6138, scrypt: COST, connLimits: { perAddress: 16, preTotal: 64, total: 256, keepMs: 500 } });
  const st = await snd.start({ bytes: Buffer.from('à recevoir'), meta: { title: 't' } });
  // Connexions muettes depuis 6 adresses (16 chacune : 96, plus que les 64 places d'avant l'accès).
  const flood = [];
  for (let i = 0; i < 6; i++) flood.push(...(await idle(st.port, `127.0.3.${i + 1}`, 16)));
  await wait(200);
  // /open canoniques en rafale depuis 20 adresses (vague de défis : la table se remplit).
  const call = (src, p, body) =>
    new Promise((res) => {
      const b = Buffer.from(JSON.stringify(body));
      const r = http.request({ host: '127.0.0.1', port: st.port, path: '/mg-share/v2/' + p, method: 'POST', localAddress: src, agent: false, headers: { 'content-type': 'application/json', 'content-length': b.length } }, (x) => {
        let d = '';
        x.on('data', (c) => (d += c));
        x.on('end', () => res({ status: x.statusCode, json: (() => { try { return JSON.parse(d); } catch { return d; } })() }));
      });
      r.on('error', () => res({ status: 0 }));
      r.end(b);
    });
  await wait(600); // garde des connexions muettes passée : une nouvelle provenance peut entrer
  const hello = await new Promise((res, rej) => http.get({ host: '127.0.0.1', port: st.port, path: '/mg-share/v2/hello', localAddress: '127.0.4.1', agent: false }, (x) => { let d = ''; x.on('data', (c) => (d += c)); x.on('end', () => res(JSON.parse(d))); }).on('error', rej));
  const n = H.b64(H.canonicalN(Buffer.from(hello.id, 'base64url')));
  const opens = [];
  for (let s = 0; s < 20; s++) for (let i = 0; i < 8; i++) opens.push(call(`127.0.5.${s + 1}`, 'open', { id: hello.id, n }));
  const or = await Promise.all(opens);
  ok(or.filter((r) => r.status === 200).length === HS_TOTAL && or.filter((r) => r.status === 429 && r.json.error === 'busy').length === 160 - HS_TOTAL, '160 /open de 20 adresses : 128 défis gardés, le reste « busy »', [...new Set(or.map((r) => r.status))]);
  // Vrai destinataire (127.0.0.1) pendant l'inondation : il trouve, réessaie si besoin, et reçoit.
  await wait(600);
  const rcv = S.createShareReceiver({ scrypt: COST, udpPort: 6138, targets: () => ['127.0.0.1'], busyWaitMs: 6000 });
  const t0 = Date.now();
  const f = await errOf(rcv.findShare(st.code, { manualAddress: `127.0.0.1:${st.port}` }).then((x) => (snd.accept(), rcv.receiveShare(x.id))).then((b) => { if (b.toString() !== 'à recevoir') throw new Error('contenu'); }));
  ok(f === null, 'destinataire légitime : reçoit malgré 96 connexions muettes et une table de défis pleine', [f && (f.code || f.message), Date.now() - t0]);
  for (const s of flood) s.destroy();
  snd.stop();
  // Sa propre adresse a pris toutes ses places (8 défis récents) : message clair, rien n'est cassé.
  const snd2 = S.createShareSender({ emit: () => {}, port: 6137, udpPort: 6138, scrypt: COST });
  const st2 = await snd2.start({ bytes: Buffer.from('x'), meta: { title: 't' } });
  const h2 = await new Promise((res) => http.get({ host: '127.0.0.1', port: st2.port, path: '/mg-share/v2/hello', agent: false }, (x) => { let d = ''; x.on('data', (c) => (d += c)); x.on('end', () => res(JSON.parse(d))); }));
  const n2 = H.b64(H.canonicalN(Buffer.from(h2.id, 'base64url')));
  const mk = (p, body) =>
    new Promise((res) => {
      const b = Buffer.from(JSON.stringify(body));
      const r = http.request({ host: '127.0.0.1', port: st2.port, path: '/mg-share/v2/' + p, method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': b.length } }, (x) => { x.resume(); x.on('end', () => res(x.statusCode)); });
      r.on('error', () => res(0));
      r.end(b);
    });
  for (let i = 0; i < HS_PER_SOURCE; i++) await mk('open', { id: h2.id, n: n2 });
  const rcv2 = S.createShareReceiver({ scrypt: COST, udpPort: 6138, targets: () => ['127.0.0.1'], busyWaitMs: 20 });
  const e = await errOf(rcv2.findShare(st2.code, { manualAddress: `127.0.0.1:${st2.port}` }));
  ok(e && e.code === 'busy' && e.message === S.MSG.busyOpen, 'même adresse saturée (8 défis récents) : « réessayez dans un instant », après 3 nouvelles tentatives', e && e.message);
  ok(snd2.isOpen(), 'l’envoi reste ouvert');
  snd2.stop();
}
await wait(50);
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
process.exit(process.exitCode || 0);
