// Durcissements du partage par code (electron/share-net.cjs), en Node pur, sur 127.0.0.1 :
//  - l'indice de /open ne sert pas d'oracle : avec le « n » canonique il est toujours le même (4 bits en
//    tout) ; protocole v2 : tout autre « n » est refusé dès le premier, sans indice et sans fermer l'envoi ;
//  - l'ancien protocole (v1, code à 6 chiffres) n'est plus servi : ses routes répondent 426 sans rien
//    livrer, et l'émetteur est prévenu (« old-peer ») ;
//  - un en-tête Host qui n'est pas une adresse IP (page web en « DNS rebinding ») est refusé.
// Lancer : node scripts/test-share-net-hardening.mjs
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

process.env.MARGINALIA_E2E = '1';
process.env.MARGINALIA_E2E_LAN = '127.0.0.1';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(import.meta.url);
const share = require(path.join(ROOT, 'electron/share-net.cjs'));
const { hostHeaderOk } = require(path.join(ROOT, 'electron/wifi.cjs'));
const { canonicalN } = share.handshake;

const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + JSON.stringify(extra) : ''));
  if (!c) process.exitCode = 1;
};
const req = (port, method, route, body, host, v = 2) =>
  new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    const r = http.request({ host: '127.0.0.1', port, method, path: `/mg-share/v${v}/${route}`, headers: { ...(host ? { host } : {}), ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}) } }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch {}
        resolve({ status: res.statusCode, json });
      });
    });
    r.on('error', reject);
    r.end(data);
  });

ok(hostHeaderOk('192.168.1.10:47801') && hostHeaderOk('127.0.0.1') && hostHeaderOk('[fe80::1%en0]:80'), 'Host : adresses IP admises');
ok(!hostHeaderOk('evil.example:47801') && !hostHeaderOk('localhost') && !hostHeaderOk(''), 'Host : noms de domaine refusés');

const events = [];
const sender = share.createShareSender({ emit: (e) => events.push(e), scrypt: { N: 1024, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } });
const st = await sender.start({ bytes: Buffer.from('contenu'), meta: { title: 't' } });
const hello = await req(st.port, 'GET', 'hello');
ok(hello.status === 200 && hello.json && hello.json.id, 'hello');
const rebind = await req(st.port, 'GET', 'hello', null, 'attacker.example:' + st.port);
ok(rebind.status === 403 || rebind.status === 421, 'Host nom de domaine : refusé', rebind.status);

const id = hello.json.id;
const nc = canonicalN(Buffer.from(id, 'base64url')).toString('base64url');
const hints = new Set();
// Défis sans état : une même provenance peut en ouvrir autant qu'elle veut, l'indice ne change jamais.
for (let i = 0; i < 40; i++) {
  const r = await req(st.port, 'POST', 'open', { id, n: nc });
  hints.add(r.json && r.json.hint);
}
ok(hints.size === 1 && !hints.has(undefined), '« n » canonique : 40 ouvertures d’une même adresse, toujours le même indice (4 bits en tout)', [...hints]);
const free = [];
for (let i = 1; i <= 6; i++) {
  const r = await req(st.port, 'POST', 'open', { id, n: crypto.randomBytes(16).toString('base64url') });
  free.push([r.status, r.json && r.json.hint !== undefined]);
}
ok(free.every(([status, hint]) => status === 400 && !hint), '« n » libres : refusés dès le 1er, sans aucun indice (aucun bit de plus sur le code)', free);
ok(!events.some((e) => e.type === 'stopped') && sender.isOpen(), 'envoi toujours ouvert (des « n » au hasard ne le ferment pas)', events.map((e) => e.type));
const again = await req(st.port, 'POST', 'open', { id, n: nc });
ok(again.status === 200 && again.json.hint === [...hints][0], 'le « n » canonique répond toujours, même indice', again.status);

// ── Ancien protocole (v1) : plus rien n'est servi ──
const before = events.length;
const oldHello = await req(st.port, 'GET', 'hello', null, null, 1);
const oldOpen = await req(st.port, 'POST', 'open', { id, n: nc }, null, 1);
const oldProve = await req(st.port, 'POST', 'prove', { hs: 'x', eph: 'x', proof: 'x', dev: 'x' }, null, 1);
ok([oldHello, oldOpen, oldProve].every((r) => r.status === 426 && r.json && r.json.error === 'upgrade' && r.json.hint === undefined && r.json.salt === undefined), 'routes v1 (hello, open, prove) : 426 « upgrade », ni sel, ni indice', [oldHello.status, oldOpen.status, oldProve.status]);
for (let i = 0; i < 20; i++) await req(st.port, 'GET', 'hello', null, null, 1);
ok(events.slice(before).filter((e) => e.type === 'old-peer').length === 1, '23 coups v1 en rafale : émetteur prévenu une seule fois (au plus une fois par minute)', events.slice(before).filter((e) => e.type === 'old-peer').length);
ok(events.filter((e) => e.type === 'old-peer').every((e) => Object.keys(e).every((k) => ['type', 'address', 'at'].includes(k)) && /^[\d.:a-f]+$/.test(e.address)) && !/https?:|www\./.test(share.MSG.oldPeer), 'signalement : adresse de la socket seulement, aucun texte de l’autre côté, message sans lien', events.filter((e) => e.type === 'old-peer'));
ok(events.slice(before).filter((e) => e.type === 'old-peer').length === 1, 'émetteur prévenu une fois : un ancien Marginalia a frappé (« mettez à jour des deux côtés »)', events.slice(before).map((e) => e.type));
ok(/mettez à jour Marginalia des deux côtés/.test(share.MSG.oldPeer) && /Mettez à jour Marginalia des deux côtés/.test(share.MSG.oldCode), 'messages en français : mise à jour des deux côtés', share.MSG.oldPeer);
sender.stop && sender.stop();
process.exit(process.exitCode || 0);
