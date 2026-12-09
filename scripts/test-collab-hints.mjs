// Indice de /open, poignées de main et ancien protocole (electron/collab-net.cjs, electron/share-net.cjs),
// en Node pur. Régressions de l'audit réseau (protocole v2, code de 12 caractères) :
//  - le « n » canonique donne toujours le même indice (4 bits en tout sur un code de ≈ 59,4 bits) et ne
//    compte pas comme un essai ; tout autre « n » est refusé dès le premier, sans indice, sans fermer le
//    code ni l'envoi, sans toucher au compte des essais ;
//  - des preuves fausses ne ferment plus le code (débit borné : test-net-dos.mjs) ; l'indice reste le même ;
//  - défis sans état : une inondation de /open n'invalide pas le défi d'un autre invité ; un défi falsifié,
//    expiré ou déjà servi est refusé ;
//  - ancien protocole (v1, code à 6 chiffres) : un invité 3.62 ou d'avant la 3.57 (versions tirées de
//    l'historique git) ne se connecte JAMAIS à un hôte v2, et l'hôte est prévenu (« old-peer ») ; un
//    nouvel invité face à un ancien hôte reçoit le message « mettez à jour Marginalia des deux côtés » ;
//    idem pour l'envoi d'une copie.
// Ports 6104 à 6113. Lancer : node scripts/test-collab-hints.mjs
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

process.env.MARGINALIA_E2E = '1';
process.env.MARGINALIA_E2E_LAN = '127.0.0.1';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(import.meta.url);
const C = require(path.join(ROOT, 'electron/collab-net.cjs'));
const S = require(path.join(ROOT, 'electron/share-net.cjs'));
const H = S.handshake;
const COST = { N: 2 ** 8, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const mkcall = (port, pre) => (method, p, body, src = '127.0.0.1') =>
  new Promise((res, rej) => {
    const b = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port, localAddress: src, agent: false, path: pre + p, method, headers: b ? { 'content-type': 'application/json', 'content-length': b.length } : {} }, (x) => {
      let d = '';
      x.on('data', (c) => (d += c));
      x.on('end', () => res({ status: x.statusCode, json: (() => { try { return JSON.parse(d); } catch { return d; } })() }));
    });
    r.on('error', rej);
    r.end(b || undefined);
  });
const randN = () => H.b64(crypto.randomBytes(16));
const badProof = (hs) => ({ hs, eph: H.b64(H.x25519().pub), proof: H.b64(crypto.randomBytes(32)), dev: 'x' });
const errOf = (p) => p.then(() => null, (e) => e);

/** Anciennes versions des modules (historique git, avec leurs require('./…')) dans un dossier temporaire ; null sans git. */
function oldModules(rev, files) {
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-old-'));
    const todo = [...files];
    while (todo.length) {
      const f = todo.shift();
      if (fs.existsSync(path.join(dir, f))) continue;
      const src = execFileSync('git', ['-C', ROOT, 'show', `${rev}:electron/${f}`], { stdio: ['ignore', 'pipe', 'ignore'] });
      fs.writeFileSync(path.join(dir, f), src);
      for (const m of src.toString('utf8').matchAll(/require\('\.\/([^']+)'\)/g)) todo.push(m[1]);
    }
    return dir;
  } catch {
    return null;
  }
}

// ═════════════ Travailler à plusieurs ═════════════
const ev = [];
const host = C.createCollabHost({ emit: (e) => ev.push(e), port: 6104, udpPort: 6105, scrypt: COST, waitMs: 0 });
const st = await host.start({ meta: { title: 'Essai' }, profile: { name: 'Hôte' } });
const call = mkcall(st.port, '/mg-collab/v2/');
const hello = (await call('GET', 'hello')).json;
ok(hello.v === 2 && hello.mg === 'collab!', 'collab : bonjour en protocole v2', hello);
const id = Buffer.from(hello.id, 'base64url');
const canon = H.b64(H.canonicalN(id));

// ── 1. « n » canonique : toujours le même indice, rien ne compte (10 /open, de 5 provenances) ──
const canonHints = new Set();
for (let i = 0; i < 10; i++) canonHints.add((await call('POST', 'open', { id: hello.id, n: canon }, `127.0.0.${(i % 5) + 1}`)).json.hint);
ok(canonHints.size === 1 && host.info().codeState === 'open' && !ev.some((e) => e.type === 'attempt' || e.type === 'code-closed'), 'collab : 10 /open canoniques → un seul indice, aucun essai compté', [...canonHints]);

// ── 2. « n » au hasard : refusé dès le premier, sans indice, sans rien compter ni fermer ──
const rand = [];
for (let i = 0; i < 20; i++) rand.push(await call('POST', 'open', { id: hello.id, n: randN() }, `127.0.0.${(i % 5) + 2}`));
ok(rand.every((r) => r.status === 400 && r.json.hint === undefined && r.json.hs === undefined), 'collab : 20 « n » au hasard (5 provenances) → tous refusés, aucun indice', [...new Set(rand.map((r) => r.status))]);
ok(host.info().codeState === 'open' && !ev.some((e) => e.type === 'code-closed' || e.type === 'attempt'), 'collab : des « n » au hasard ne ferment pas le code et ne comptent pas', host.info().codeState);
const o1 = (await call('POST', 'open', { id: hello.id, n: canon }, '127.0.0.20')).json;
const p1 = await call('POST', 'prove', badProof(o1.hs), '127.0.0.20');
ok(p1.status === 403 && p1.json.error === 'bad-code' && ev.filter((e) => e.type === 'attempt').length === 1, 'collab : une preuve fausse → un seul essai compté (les « n » au hasard n’ont rien coûté)', p1.json);
// Rejeu du même défi : refusé sans vérification (un défi ne sert qu'à une preuve vérifiée).
const p1b = await call('POST', 'prove', badProof(o1.hs), '127.0.0.20');
ok(p1b.status === 400 && ev.filter((e) => e.type === 'attempt').length === 1, 'collab : défi rejoué → refusé (400), aucun essai de plus', p1b.json);
// Défi falsifié (étiquette modifiée) ou d'un autre code : refusé sans vérification.
const forged = o1.hs.slice(0, -4) + (o1.hs.endsWith('AAAA') ? 'BBBB' : 'AAAA');
const p1c = await call('POST', 'prove', badProof(forged), '127.0.0.20');
ok(p1c.status === 400 && ev.filter((e) => e.type === 'attempt').length === 1, 'collab : défi falsifié → refusé (400), aucun essai', p1c.json);
// Défi NEUF (jamais servi) falsifié : nonce, heure ou étiquette modifiés → refusés sans vérification ;
// le défi d'origine sert encore ensuite (une fois).
{
  const o2 = (await call('POST', 'open', { id: hello.id, n: canon }, '127.0.0.19')).json;
  const raw = Buffer.from(o2.hs, 'base64url');
  const flip = (i) => {
    const b = Buffer.from(raw);
    b[i] ^= 0x40;
    return b.toString('base64url');
  };
  const fr = [];
  for (const i of [0, 15, 16, 23, 24, 39]) fr.push((await call('POST', 'prove', badProof(flip(i)), '127.0.0.19')).status);
  ok(fr.every((x) => x === 400) && ev.filter((e) => e.type === 'attempt').length === 1, 'collab : défi neuf falsifié (nonce, heure, étiquette) → refusé (400), aucun essai', fr);
  const ok2 = await call('POST', 'prove', badProof(o2.hs), '127.0.0.19');
  const re2 = await call('POST', 'prove', badProof(o2.hs), '127.0.0.19');
  ok(ok2.status === 403 && re2.status === 400 && ev.filter((e) => e.type === 'attempt').length === 2, 'collab : le défi d’origine sert ensuite une fois (403), puis est refusé (400)', [ok2.status, re2.status]);
}
for (let i = 0; i < 9; i++) {
  const o = (await call('POST', 'open', { id: hello.id, n: canon }, `127.0.0.${21 + i}`)).json;
  await call('POST', 'prove', badProof(o.hs), `127.0.0.${21 + i}`);
}
ok(host.info().codeState === 'open' && !ev.some((e) => e.type === 'code-closed') && ev.filter((e) => e.type === 'attempt').length === 11, 'collab : 11 preuves fausses → toutes comptées, code toujours ouvert (plus de fermeture par n’importe qui)', host.info().codeState);
const c1 = await call('POST', 'open', { id: hello.id, n: canon }, '127.0.0.30');
const c2 = await call('POST', 'open', { id: hello.id, n: randN() }, '127.0.0.30');
ok(c1.status === 200 && c1.json.state === 'open' && c1.json.hint === canonHints.values().next().value && typeof c1.json.hs === 'string', 'collab : après des preuves fausses, toujours le même indice canonique', c1.json.hint);
ok(c2.status === 400 && c2.json.hint === undefined, 'collab : après des preuves fausses, aucun indice pour un autre « n »', c2.json);

// ── 3. Inondation de /open : le défi d'un invité reste bon (aucune table à remplir) ──
await host.newCode();
const h3 = (await call('GET', 'hello')).json;
const can3 = H.b64(H.canonicalN(Buffer.from(h3.id, 'base64url')));
const victim = (await call('POST', 'open', { id: h3.id, n: can3 }, '127.0.0.1')).json;
// 40 /open d'une même adresse : au-delà de son débit d'ouverture (wifi.cjs), les suivants sont refusés.
const flood3 = [];
for (let i = 0; i < 40; i++) flood3.push(await call('POST', 'open', { id: h3.id, n: can3 }, '127.0.0.2').then((r) => r, (e) => e));
const served3 = flood3.filter((r) => r.status === 200 && r.json && r.json.hint);
const cut3 = flood3.filter((r) => r instanceof Error);
// Les premiers (dans le seau de cette adresse, déjà entamé plus haut) sont servis ; les suivants ne sont que
// des connexions refusées (coupées à l'ouverture), jamais une autre erreur ni une réponse inattendue.
ok(served3.length >= 8 && served3.length + cut3.length === 40 && cut3.every((e) => e.code === 'ECONNRESET' || e.code === 'EPIPE'), `collab : 40 /open d’une même adresse → ${served3.length} servis, les autres refusés au débit (connexion coupée)`, { served: served3.length, cut: cut3.map((e) => e.code) });
const opens = [];
for (let i = 0; i < 200; i++) opens.push(call('POST', 'open', { id: h3.id, n: can3 }, `127.0.1.${(i % 50) + 1}`));
await Promise.all(opens);
const pv = await call('POST', 'prove', badProof(victim.hs), '127.0.0.1');
ok(pv.status === 403 && pv.json.error === 'bad-code', `collab : défi d’un invité gardé après 240 /open d’autres provenances (${cut3.length} refusés au débit d’une adresse)`, pv);
ok(host.info().codeState === 'open', 'collab : code toujours ouvert après l’inondation');

// ── 4. Ancien protocole : jamais de connexion, l'hôte est prévenu ──
const d362 = oldModules('41f6817', ['collab-net.cjs', 'share-net.cjs', 'wifi.cjs']);
const dOld = oldModules('088362a^', ['collab-net.cjs', 'share-net.cjs', 'wifi.cjs']);
if (!d362 || !dOld) ok(true, 'ancien protocole : historique git indisponible, étape sautée');
else {
  const C362 = require(path.join(d362, 'collab-net.cjs'));
  const COld = require(path.join(dOld, 'collab-net.cjs'));
  const code = host.info().code;
  for (const [label, mod] of [['3.62', C362], ['d’avant la 3.57', COld]]) {
    const g = mod.createCollabGuest({ emit: () => {}, scrypt: COST, waitMs: 0, udpPort: 6105, targets: () => ['127.0.0.1'], discoverMs: 600 });
    // Le nouveau code ne passe pas sa vérification de format ; un code à 6 chiffres ne trouve rien (diffusion ou adresse).
    const e1 = await errOf(g.find(code, { profile: { name: 'Ancien' } }));
    ok(e1 && e1.code === 'format', `ancien invité ${label} : le code de 12 caractères est refusé chez lui (format)`, e1 && e1.message);
    const e2 = await errOf(g.find('735700', { profile: { name: 'Ancien' } }));
    const e3 = await errOf(g.find('735700', { manualAddress: `127.0.0.1:${st.port}`, profile: { name: 'Ancien' } }));
    ok(e2 && e2.code === 'not-found' && e3 && e3.code === 'unreachable', `ancien invité ${label} : un code à 6 chiffres ne mène à rien (diffusion, adresse)`, [e2 && e2.code, e3 && e3.code]);
    ok(!ev.some((e) => e.type === 'request' && e.name === 'Ancien'), `ancien invité ${label} : aucune demande chez l’hôte`);
    g.leave();
  }
  ok(ev.some((e) => e.type === 'old-peer'), 'hôte prévenu : un ancien Marginalia a cherché (« mettez à jour Marginalia des deux côtés »)', ev.filter((e) => e.type === 'old-peer'));
  // Nouvel invité face à un ancien hôte (3.62) : message clair, par diffusion et par adresse.
  const oldHost = C362.createCollabHost({ emit: () => {}, port: 6106, udpPort: 6107, scrypt: COST, waitMs: 0 });
  const os2 = await oldHost.start({ meta: { title: 'Ancien' }, profile: { name: 'Vieux' } });
  ok(/^\d{6}$/.test(os2.code), 'ancien hôte 3.62 : code à 6 chiffres', os2.code);
  const ng = C.createCollabGuest({ emit: () => {}, scrypt: COST, waitMs: 0, udpPort: 6107, targets: () => ['127.0.0.1'], discoverMs: 600 });
  const n1 = await errOf(ng.find(os2.code, { profile: { name: 'Neuf' } }));
  ok(n1 && n1.code === 'old-code' && /Mettez à jour Marginalia des deux côtés/.test(n1.message), 'nouvel invité, code à 6 chiffres saisi : « ancienne version … mettez à jour des deux côtés »', n1 && n1.message);
  const n2 = await errOf(ng.find(S.code.newCode(), { profile: { name: 'Neuf' } }));
  ok(n2 && n2.code === 'old-peer' && /mettez à jour Marginalia des deux côtés/.test(n2.message), 'nouvel invité, ancien hôte trouvé par diffusion : message clair (jamais utilisé)', n2 && n2.message);
  const n3 = await errOf(ng.find(S.code.newCode(), { manualAddress: `127.0.0.1:${os2.port}`, profile: { name: 'Neuf' } }));
  ok(n3 && n3.code === 'old-peer', 'nouvel invité, ancien hôte par adresse saisie : message clair', n3 && n3.message);
  ng.leave();
  oldHost.stop();
}
host.stop();

// ═════════════ Envoi d'une copie ═════════════
{
  const sev = [];
  const snd = S.createShareSender({ emit: (e) => sev.push(e), port: 6108, udpPort: 6109, scrypt: COST });
  let info = await snd.start({ bytes: Buffer.from('bonjour'), meta: { title: 't' } });
  const scall = mkcall(info.port, '/mg-share/v2/');
  const sh = (await scall('GET', 'hello')).json;
  const rs = [];
  for (let i = 0; i < 6; i++) rs.push(await scall('POST', 'open', { id: sh.id, n: randN() }));
  ok(rs.every((r) => r.status === 400 && r.json.hint === undefined) && snd.isOpen() && !sev.some((e) => e.type === 'stopped'), 'partage : « n » au hasard → refusés dès le premier, sans indice ; l’envoi reste ouvert', { rs: rs.map((r) => r.status), ev: sev.map((e) => e.type) });
  const scan = H.b64(H.canonicalN(Buffer.from(sh.id, 'base64url')));
  const sv = (await scall('POST', 'open', { id: sh.id, n: scan }, '127.0.0.1')).json;
  for (let i = 0; i < 200; i++) await scall('POST', 'open', { id: sh.id, n: scan }, `127.0.2.${(i % 50) + 1}`);
  const spv = await scall('POST', 'prove', badProof(sv.hs), '127.0.0.1');
  ok(spv.status === 403 && spv.json.error === 'bad-code' && sev.filter((e) => e.type === 'attempt').length === 1, 'partage : défi toujours bon après 200 /open d’autres provenances ; seule la preuve fausse compte', spv.json);
  // Rejeu de bout en bout côté partage : le même défi, depuis une autre provenance, est refusé sans vérification.
  const rp = await scall('POST', 'prove', badProof(sv.hs), '127.0.0.2');
  ok(rp.status === 400 && rp.json.error === 'handshake' && sev.filter((e) => e.type === 'attempt').length === 1, 'partage : défi déjà servi, rejoué d’une autre provenance → refusé (400), aucun essai', rp.json);
  // Défi neuf falsifié côté partage : refusé ; le défi d'origine sert encore.
  const sv2 = (await scall('POST', 'open', { id: sh.id, n: scan }, '127.0.0.3')).json;
  const b2 = Buffer.from(sv2.hs, 'base64url');
  b2[39] ^= 1;
  const fp = await scall('POST', 'prove', badProof(b2.toString('base64url')), '127.0.0.3');
  const gp = await scall('POST', 'prove', badProof(sv2.hs), '127.0.0.3');
  ok(fp.status === 400 && gp.status === 403 && sev.filter((e) => e.type === 'attempt').length === 2, 'partage : défi neuf falsifié → refusé (400) ; l’original est ensuite vérifié (403)', [fp.status, gp.status]);
  snd.stop();
  // Anciens destinataires (3.62, d'avant la 3.57) : jamais de réception, l'émetteur est prévenu ;
  // nouveau destinataire face à un ancien émetteur : message clair.
  const dS362 = oldModules('41f6817', ['share-net.cjs', 'wifi.cjs']);
  const dSOld = oldModules('a3ce14d^', ['share-net.cjs', 'wifi.cjs']);
  if (!dS362 || !dSOld) ok(true, 'partage, ancien protocole : historique git indisponible, étape sautée');
  else {
    info = await snd.start({ bytes: Buffer.from('contenu'), meta: { title: 't' } });
    for (const [label, dir] of [['3.62', dS362], ['d’avant la 3.57', dSOld]]) {
      const S2 = require(path.join(dir, 'share-net.cjs'));
      const rcv = S2.createShareReceiver({ scrypt: COST, udpPort: 6109, targets: () => ['127.0.0.1'], discoverMs: 600 });
      const f1 = await errOf(rcv.findShare(info.code));
      const f2 = await errOf(rcv.findShare('735700'));
      const f3 = await errOf(rcv.findShare('735700', { manualAddress: `127.0.0.1:${info.port}` }));
      ok(f1 && f1.code === 'format' && f2 && f2.code === 'not-found' && f3 && f3.code === 'unreachable', `partage : un destinataire ${label} ne trouve jamais l’envoi v2`, [f1 && f1.code, f2 && f2.code, f3 && f3.code]);
    }
    ok(sev.some((e) => e.type === 'old-peer') && !sev.some((e) => e.type === 'request'), 'partage : émetteur prévenu (ancien Marginalia), aucune demande', sev.map((e) => e.type));
    snd.stop();
    const S362 = require(path.join(dS362, 'share-net.cjs'));
    const oldSnd = S362.createShareSender({ emit: () => {}, port: 6110, udpPort: 6111, scrypt: COST });
    const oi = await oldSnd.start({ bytes: Buffer.from('vieux'), meta: { title: 't' } });
    const nr = S.createShareReceiver({ scrypt: COST, udpPort: 6111, targets: () => ['127.0.0.1'], discoverMs: 600 });
    const g1 = await errOf(nr.findShare(oi.code));
    const g2 = await errOf(nr.findShare(S.code.newCode()));
    const g3 = await errOf(nr.findShare(S.code.newCode(), { manualAddress: `127.0.0.1:${oi.port}` }));
    ok(g1 && g1.code === 'old-code' && /Mettez à jour Marginalia des deux côtés/.test(g1.message), 'partage : code à 6 chiffres saisi → message clair', g1 && g1.message);
    ok(g2 && g2.code === 'old-peer' && g3 && g3.code === 'old-peer', 'partage : ancien émetteur trouvé (diffusion, adresse) → « mettez à jour Marginalia des deux côtés »', [g2 && g2.message, g3 && g3.code]);
    oldSnd.stop();
  }
}
await wait(50);
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
process.exit(process.exitCode || 0);
