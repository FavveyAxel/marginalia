// Durée de vie du code de « Travailler à plusieurs » (electron/collab-net.cjs), en Node pur. Régressions
// de l'audit réseau :
//  - le code expire (10 minutes ; ici raccourci par o.codeTtlMs) et il est remplacé automatiquement ;
//    l'ancien ne sert plus ; l'échéance est donnée à l'interface (info().codeExpiresAt, événement « code ») ;
//  - les présents restent connectés et reviennent après une coupure sans code (jeton de reconnexion) ;
//  - le débit des essais faux (plus de fermeture du code) se garde d'un code remplacé automatiquement à
//    l'autre (seul « Nouveau code » le remet à zéro) ; des essais faux n'arrêtent pas le remplacement ;
//  - retirer quelqu'un remplace le code ; sa nouvelle demande est signalée même avec un autre nom
//    d'appareil (même adresse IP) ;
//  - une demande déjà prouvée survit au remplacement ;
//  - Internet : le point d'accès de l'ancien code ne prend plus de nouvelle demande, sert encore à la
//    reconnexion de qui est venu par lui, puis est fermé quand il ne sert plus.
// Ports 5770 à 5779. Lancer : node scripts/test-collab-code-ttl.mjs
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

process.env.MARGINALIA_E2E = '1';
process.env.MARGINALIA_E2E_LAN = '127.0.0.1';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(import.meta.url);
// Une seconde adresse « du réseau local » pour l'invité : celle de l'interface du conteneur de test
// (192.0.2.x, adresse de documentation que isLocalAddress refuse d'ordinaire).
const os = require('node:os');
const LAN2 = Object.values(os.networkInterfaces()).flat().find((n) => n && n.family === 'IPv4' && !n.internal)?.address;
const W = require(path.join(ROOT, 'electron/wifi.cjs'));
const isLocal0 = W.isLocalAddress;
W.isLocalAddress = (a) => (LAN2 && String(a).replace(/^::ffff:/, '') === LAN2) || isLocal0(a);
const C = require(path.join(ROOT, 'electron/collab-net.cjs'));
const H = require(path.join(ROOT, 'electron/share-net.cjs')).handshake;
const COST = { N: 2 ** 8, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const TTL = 2500;

const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 10000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await wait(25);
  }
  return false;
};
const errOf = (p) => p.then(() => null, (e) => e);
const mkcall = (port, src = '127.0.0.1') => (method, p, body) =>
  new Promise((res, rej) => {
    const b = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: src, port, agent: false, path: '/mg-collab/v2/' + p, method, headers: b ? { 'content-type': 'application/json', 'content-length': b.length } : {} }, (x) => {
      let d = '';
      x.on('data', (c) => (d += c));
      x.on('end', () => res({ status: x.statusCode, json: (() => { try { return JSON.parse(d); } catch { return d; } })() }));
    });
    r.on('error', rej);
    r.end(b || undefined);
  });
/** Preuve fausse (code inconnu) : renvoie la réponse de /prove (refaite si le code a changé entre-temps). */
async function wrongProof(call) {
  for (let i = 0; ; i++) {
    const h = (await call('GET', 'hello')).json;
    const o = await call('POST', 'open', { id: h.id, n: H.b64(H.canonicalN(Buffer.from(h.id, 'base64url'))) });
    if (o.status === 400 && i < 3) continue; // remplacé entre « hello » et « open »
    const r = await call('POST', 'prove', { hs: o.json.hs, eph: H.b64(H.x25519().pub), proof: H.b64(crypto.randomBytes(32)), dev: 'x' });
    if (r.status === 400 && i < 3) continue; // défi effacé par un remplacement
    return r;
  }
}

const ev = [];
const host = C.createCollabHost({ emit: (e) => ev.push(e), port: 6120, udpPort: 6121, scrypt: COST, waitMs: 0, codeTtlMs: TTL, awayMs: 30000 });
const mkGuest = (name, extra = {}) => {
  const gev = [];
  const g = C.createCollabGuest({ emit: (e) => gev.push(e), scrypt: COST, waitMs: 0, retryForMs: 20000, deviceName: () => `PC-${name}`, ...extra });
  return { g, ev: gev, name };
};
async function joinAs(x, code, address = '127.0.0.1', { accept = true, beforeAccept } = {}) {
  const f = await x.g.find(code, { manualAddress: `${address}:${host.info().port}`, profile: { name: x.name } });
  await until(() => ev.some((e) => e.type === 'request' && e.name === x.name && !e.seen));
  const req = ev.find((e) => e.type === 'request' && e.name === x.name && !e.seen);
  req.seen = true;
  const p = x.g.join(f.ticket);
  if (beforeAccept) await beforeAccept();
  await wait(100);
  if (!accept) return { req, res: p.then((r) => r, (e) => e) }; // l'appelant décide (refus)
  host.accept(req.reqId);
  return { req, res: await p.then((r) => r, (e) => e) };
}
const nextCode = async (prev) => {
  await until(() => host.info().code && host.info().code !== prev, TTL * 4);
  return host.info().code;
};

const t0 = Date.now();
const st = await host.start({ meta: { title: 'Essai' }, profile: { name: 'Hôte' } });
const call = mkcall(st.port);
ok(st.codeExpiresAt >= t0 + TTL - 50 && st.codeExpiresAt <= Date.now() + TTL + 50, 'info : échéance du code donnée', st.codeExpiresAt - t0);

// ── 1. Un invité entre ; le code expire et il est remplacé ; l'invité reste ──
const marc = mkGuest('Marc');
const j1 = await joinAs(marc, st.code);
ok(j1.res && j1.res.you, 'Marc rejoint avec le code', j1.res && j1.res.message);
const c2 = await nextCode(st.code);
const evCode = ev.find((e) => e.type === 'code');
ok(c2 && c2 !== st.code && evCode && evCode.reason === 'expired' && evCode.code === c2 && evCode.codeExpiresAt > Date.now(), 'code expiré : nouveau code, événement « code » avec la nouvelle échéance', evCode);
ok(marc.g.state().connected && host.info().members.length === 2, 'Marc reste connecté après le remplacement du code');
const before = ev.length;
marc.g.send('h', Buffer.from([0, 0, 0, 2, 123, 125]));
ok(await until(() => ev.slice(before).some((e) => e.type === 'message')), 'les messages de Marc passent toujours');
const eOld = await errOf(mkGuest('Tard').g.find(st.code, { manualAddress: `127.0.0.1:${st.port}`, profile: { name: 'Tard' } }));
ok(eOld && ['bad-code', 'not-found'].includes(eOld.code), 'l’ancien code ne sert plus', eOld && eOld.code);
// Coupure après le remplacement : retour par le jeton, sans code ni nouvel accord.
const nReq = ev.filter((e) => e.type === 'request').length;
marc.g.cut(200);
ok(await until(() => marc.ev.some((e) => e.type === 'hello' && e.resumed), 15000), 'coupure après le remplacement : Marc revient sans code (jeton)');
ok(ev.filter((e) => e.type === 'request').length === nReq, 'aucune nouvelle demande à l’hôte');

// ── 2. Le débit des essais faux se garde d'un code remplacé automatiquement à l'autre ──
// Hôte à part (ports 6114, 6115) : 2 preuves fausses par provenance, presque sans recharge.
let c = host.info().code;
{
  const tev = [];
  const th = C.createCollabHost({ emit: (e) => tev.push(e), port: 6114, udpPort: 6115, scrypt: COST, codeTtlMs: TTL, awayMs: 30000, rate: { perSource: { cap: 2, perSec: 1 / 3600 } } });
  const tst = await th.start({ meta: { title: 'Débit' }, profile: { name: 'Hôte' } });
  const tcall = mkcall(tst.port);
  const w1 = await wrongProof(tcall);
  const w2 = await wrongProof(tcall);
  const w3 = await wrongProof(tcall);
  ok(w1.status === 403 && w2.status === 403 && w3.status === 429 && w3.json.error === 'wait' && w3.json.scope === 'source', 'deux preuves fausses vérifiées, la 3e attend (débit par provenance)', [w1.status, w2.status, w3.json]);
  const prev = th.info().code;
  ok(await until(() => th.info().code && th.info().code !== prev, TTL * 4), 'des preuves fausses n’empêchent pas le remplacement automatique (code toujours ouvert)', th.info().codeState);
  const w4 = await wrongProof(tcall);
  ok(w4.status === 429 && w4.json.error === 'wait', 'après remplacement automatique : le débit des essais faux continue', w4.json);
  await th.newCode();
  const w5 = await wrongProof(tcall);
  ok(w5.status === 403 && th.info().codeState === 'open', '« Nouveau code » (l’hôte) : débit remis à zéro', w5.json);
  ok(!tev.some((e) => e.type === 'code-closed') && tev.filter((e) => e.type === 'attempt').length === 3, 'jamais de fermeture du code ; 3 preuves vérifiées en tout', tev.filter((e) => e.type === 'attempt').length);
  th.stop();
}

// ── 3. Retirer quelqu'un remplace le code ; sa nouvelle demande est signalée (même adresse IP) ──
if (!LAN2) ok(true, 'pas d’autre adresse que la boucle locale : étape « même adresse IP » sautée');
else {
  const bob = mkGuest('Bob');
  c = await nextCode(host.info().code); // juste après un remplacement : le temps de rejoindre
  const jb = await joinAs(bob, c, LAN2);
  ok(jb.res && jb.res.you && jb.req.address === LAN2, `Bob rejoint depuis ${LAN2}`, jb.res && jb.res.message);
  const nc = ev.filter((e) => e.type === 'code').length;
  host.remove(jb.res.you);
  ok(await until(() => ev.filter((e) => e.type === 'code').length > nc), 'retirer Bob : nouveau code');
  const evRm = ev.filter((e) => e.type === 'code').pop();
  ok(evRm.reason === 'removed' && evRm.code !== c && host.info().code === evRm.code, 'événement « code » (removed), l’ancien code est remplacé', evRm);
  const eBob = await errOf(mkGuest('Bob2').g.find(c, { manualAddress: `${LAN2}:${st.port}`, profile: { name: 'Bob' } }));
  ok(eBob && ['bad-code', 'not-found'].includes(eBob.code), 'Bob ne peut plus se servir du code qu’il connaissait', eBob && eBob.code);
  // Il revient avec le nouveau code (qu'on lui aurait redonné), sous un autre nom et un autre nom d'appareil.
  const robert = mkGuest('Robert');
  const jr = await joinAs(robert, host.info().code, LAN2, { accept: false });
  ok(jr.req.device === 'PC-Robert' && jr.req.wasRemoved === true, 'nouvelle demande depuis la même adresse, autre nom d’appareil : signalée « retiré »', jr.req);
  host.reject(jr.req.reqId);
  const lea = mkGuest('Léa');
  const jl = await joinAs(lea, host.info().code, '127.0.0.1', { accept: false });
  ok(jl.req.wasRemoved === false, 'une autre provenance n’est pas signalée', jl.req);
  host.reject(jl.req.reqId);
}
// Un invité retiré parmi d'autres : Marc (présent) n'est pas concerné.
ok(marc.g.state().connected, 'Marc reste connecté pendant tout cela');

// ── 4. Demande prouvée juste avant le remplacement : elle aboutit ──
const ines = mkGuest('Inès');
c = await nextCode(host.info().code);
const ji = await joinAs(ines, c, '127.0.0.1', { beforeAccept: () => nextCode(c) });
ok(host.info().code !== c && ji.res && ji.res.you, 'demande prouvée avant le remplacement : acceptée après, Inès entre', ji.res && (ji.res.you || ji.res.message));
marc.g.leave();
ines.g.leave();
host.stop();

// ── 5. Internet : point d'accès de l'ancien code ──
let iroh;
try {
  iroh = require(path.join(ROOT, 'electron/collab-iroh.cjs'));
} catch {
  iroh = null;
}
const registry = new Map();
const ICOST = { N: 1024, r: 8, p: 1 };
const mkNet = () => iroh.createInternet({ local: true, registry, scrypt: ICOST, dialMs: 3000 });
const hostNet = iroh && mkNet();
if (!hostNet || !hostNet.supported()) ok(true, 'module iroh absent : étape Internet sautée');
else {
  const iev = [];
  const ihost = C.createCollabHost({ emit: (e) => iev.push(e), port: 6122, udpPort: 6123, scrypt: COST, waitMs: 0, codeTtlMs: 3000, awayMs: 30000, internet: hostNet });
  const mkIGuest = (name) => {
    const gev = [];
    const net = mkNet();
    const g = C.createCollabGuest({ emit: (e) => gev.push(e), deviceName: () => `PC-${name}`, targets: () => [], discoverMs: 200, scrypt: COST, waitMs: 0, retryForMs: 30000, internet: net });
    return { g, ev: gev, name, net };
  };
  const ist = await ihost.start({ meta: { title: 'Essai' }, profile: { name: 'Hôte' } });
  ok(ist.internet, 'Internet : session joignable par le code');
  const per = await until(() => registry.size >= 3, 8000).then(() => registry.size);
  const im = mkIGuest('Marc');
  const fm = await im.g.find(ist.code, { profile: { name: 'Marc' } });
  ok(fm.from.internet, 'Marc trouve l’hôte par Internet');
  await until(() => iev.some((e) => e.type === 'request'));
  const pj = im.g.join(fm.ticket);
  ihost.accept(iev.find((e) => e.type === 'request').reqId);
  ok((await pj).you, 'Marc rejoint par Internet');
  const ic2 = await (async () => {
    await until(() => ihost.info().code !== ist.code && ihost.info().internet, 15000);
    return ihost.info().code;
  })();
  ok(ic2 !== ist.code, 'Internet : code remplacé à l’échéance', ic2);
  ok(await until(() => registry.size >= 2 * per, 8000), 'ancien point d’accès gardé (Marc est venu par lui)', { size: registry.size, per });
  const late = mkIGuest('Tard');
  const eLate = await errOf(late.g.find(ist.code, { profile: { name: 'Tard' } }));
  ok(eLate && eLate.code === 'not-found' && !iev.some((e) => e.type === 'request' && e.name === 'Tard'), 'ancien code par Internet : plus de nouvelle demande (introuvable)', eLate && eLate.code);
  im.g.cut(300);
  ok(await until(() => im.ev.some((e) => e.type === 'hello' && e.resumed), 20000), 'Marc, coupé, revient par l’ancien point d’accès (jeton, sans code)');
  const nmsg = iev.filter((e) => e.type === 'message').length;
  im.g.send('h', Buffer.from([0, 0, 0, 2, 123, 125]));
  ok(await until(() => iev.filter((e) => e.type === 'message').length > nmsg), 'ses messages passent');
  // Le nouveau code fonctionne par Internet.
  const ii = mkIGuest('Inès');
  const fi = await ii.g.find(ihost.info().code, { profile: { name: 'Inès' } }).catch((e) => ({ e }));
  ok(fi.ticket && fi.from.internet, 'le nouveau code fonctionne par Internet', fi.e && fi.e.message);
  if (fi.ticket) {
    await until(() => iev.some((e) => e.type === 'request' && e.name === 'Inès'));
    const pi = ii.g.join(fi.ticket);
    ihost.accept(iev.find((e) => e.type === 'request' && e.name === 'Inès').reqId);
    await pi.catch(() => {});
  }
  // Marc part : le point d'accès de son code ne sert plus à personne, il est fermé.
  im.g.leave();
  ok(await until(() => registry.size <= per, 8000), 'Marc parti : le point d’accès de l’ancien code est fermé', { size: registry.size, per });
  ihost.stop('closed');
  await wait(200);
  ok(await until(() => registry.size === 0, 5000), 'hôte arrêté : plus rien de publié', registry.size);
  // Second hôte : quand personne n'est venu par l'ancien point d'accès, il est fermé dès le remplacement.
  const jhost = C.createCollabHost({ emit: () => {}, port: 6124, udpPort: 6125, scrypt: COST, waitMs: 0, codeTtlMs: 2000, internet: hostNet });
  const jst = await jhost.start({ meta: {}, profile: { name: 'Hôte' } });
  await until(() => registry.size >= per, 8000);
  await until(() => jhost.info().code !== jst.code && jhost.info().internet, 15000);
  await wait(1500);
  ok(registry.size <= per, 'personne venu par l’ancien code : son point d’accès est fermé au remplacement', { size: registry.size, per });
  jhost.stop('closed');
  await wait(300);
  for (const x of [im, late, ii]) await x.net.shutdown();
  await hostNet.shutdown();
}
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
process.exit(process.exitCode || 0);
