// Indice de /open et poignées de main (electron/collab-net.cjs, electron/share-net.cjs), en Node pur.
// Régressions de l'audit réseau :
//  - un client sans le code n'obtient pas plus que l'indice canonique sans que cela compte comme un essai
//    (un seul « n » non canonique à la fois, compté tant que sa preuve n'est pas juste) ;
//  - des « n » au hasard ne ferment ni le code de collaboration ni un envoi (seules les preuves fausses
//    comptent) ; un code fermé ne donne plus d'autre indice que le canonique ;
//  - une inondation de /open n'évince pas le défi d'un autre invité ;
//  - un défi « n » au hasard perdu sans preuve (évincé, 60 s passées) libère le créneau et compte comme un essai ;
//  - compatibilité : un invité 3.62 (« n » canonique) et un invité d'avant la 3.57 (« n » au hasard, versions
//    tirées de l'historique git) rejoignent l'hôte corrigé ; idem pour l'envoi d'une copie.
// Ports 5750 à 5759. Lancer : node scripts/test-collab-hints.mjs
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
const until = async (fn, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await wait(25);
  }
  return false;
};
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

// Créneau « n » non canonique perdu sans preuve (défi évincé par 4 /open canoniques de la même provenance,
// ou passé 60 s) : le créneau se libère et l'indice livré compte comme un essai ; 5 essais en tout, jamais plus.
// `opener(n, src)` → réponse de /open (n = 'canon' : le « n » canonique) ; `prover(hs, src)` → réponse de
// /prove (preuve fausse) ; `closed()` → code (ou envoi) fermé ?
async function stuckSlot(label, opener, prover, closed) {
  const realNow = Date.now;
  const a = await opener(randN(), '127.0.3.1');
  for (let i = 0; i < 4; i++) await opener('canon', '127.0.3.1');
  const pa = await prover(a.json.hs, '127.0.3.1');
  ok(a.status === 200 && pa.status === 400, `${label} : défi « n » au hasard évincé, plus de preuve possible`, { open: a.status, prove: pa.status });
  const b = await opener(randN(), '127.0.3.2');
  ok(b.status === 200, `${label} : défi « n » évincé → créneau libéré pour un autre ancien invité`, b.status);
  // Défi passé 60 s : même chose.
  Date.now = () => realNow() + 61000;
  let c;
  try {
    c = await opener(randN(), '127.0.3.3');
  } finally {
    Date.now = realNow;
  }
  ok(c.status === 200, `${label} : défi « n » expiré (60 s) → créneau libéré`, c.status);
  // Deux indices perdus = 2 essais ; une preuve fausse = 3 ; le créneau réservé (c) = 4 : il en reste 1.
  const o = (await opener('canon', '127.0.3.4')).json;
  const p1 = await prover(o.hs, '127.0.3.4');
  ok(p1.status === 403 && p1.json.remaining === 1, `${label} : indices perdus comptés comme essais, compte exact`, p1.json);
  const d = await opener(randN(), '127.0.3.5');
  ok(d.status === 429 && !closed(), `${label} : plus de « n » au hasard quand il ne reste qu’un essai`, d.status);
  const o2 = (await opener('canon', '127.0.3.6')).json;
  const p2 = await prover(o2.hs, '127.0.3.6');
  ok(p2.status === 429 && closed(), `${label} : 5 essais en tout (2 indices perdus + 2 preuves + 1 réservé) → fermé`, p2.json);
}

// ═════════════ Travailler à plusieurs ═════════════
const ev = [];
const host = C.createCollabHost({ emit: (e) => ev.push(e), port: 5750, udpPort: 5751, scrypt: COST, waitMs: 0 });
const st = await host.start({ meta: { title: 'Essai' }, profile: { name: 'Hôte' } });
const call = mkcall(st.port, '/mg-collab/v1/');
const hello = (await call('GET', 'hello')).json;
const id = Buffer.from(hello.id, 'base64url');
const canon = H.b64(H.canonicalN(id));

// ── 1. « n » canonique : toujours le même indice, rien ne compte ──
const canonHints = new Set();
for (let i = 0; i < 10; i++) canonHints.add((await call('POST', 'open', { id: hello.id, n: canon })).json.hint);
ok(canonHints.size === 1 && host.info().codeState === 'open' && !ev.some((e) => e.type === 'attempt' || e.type === 'code-closed'), 'collab : 10 /open canoniques → un seul indice, aucun essai compté', [...canonHints]);

// ── 2. « n » au hasard : un seul indice de plus, puis refus, sans fermer le code ──
const r1 = await call('POST', 'open', { id: hello.id, n: randN() });
const rest = [];
for (let i = 0; i < 20; i++) rest.push((await call('POST', 'open', { id: hello.id, n: randN() }, `127.0.0.${(i % 5) + 2}`)).status);
ok(r1.status === 200 && typeof r1.json.hint === 'number' && rest.every((x) => x === 429), 'collab : 1er « n » au hasard servi, les 20 suivants (5 provenances) refusés', { first: r1.status, rest: [...new Set(rest)] });
ok(host.info().codeState === 'open' && !ev.some((e) => e.type === 'code-closed'), 'collab : des « n » au hasard ne ferment pas le code', host.info().codeState);
// L'indice supplémentaire compte comme un essai : une preuve fausse laisse 5 - 1 - 1 = 3 essais.
const o1 = (await call('POST', 'open', { id: hello.id, n: canon })).json;
const p1 = await call('POST', 'prove', badProof(o1.hs));
ok(p1.status === 403 && p1.json.remaining === 3, 'collab : l’indice supplémentaire en jeu compte comme un essai', p1.json);
// La preuve (fausse) du défi qui portait l'indice : l'essai réservé devient un essai perdu (pas deux).
const p2 = await call('POST', 'prove', badProof(r1.json.hs), '127.0.0.9');
ok(p2.status === 403 && p2.json.remaining === 3, 'collab : preuve fausse du défi « n » au hasard : compté une seule fois', p2.json);
// Le créneau est libre à nouveau (un autre ancien invité peut venir) ; il ne reste plus qu'à garder 1 essai.
const r2 = await call('POST', 'open', { id: hello.id, n: randN() });
ok(r2.status === 200, 'collab : créneau « n » libéré après la preuve', r2.status);
// Il reste 3 - 1 (réservé) = 2 essais : deux preuves fausses ferment le code (ce sont de vraies preuves).
const o2 = (await call('POST', 'open', { id: hello.id, n: canon })).json;
const p3 = await call('POST', 'prove', badProof(o2.hs), '127.0.0.10');
const r3 = await call('POST', 'open', { id: hello.id, n: randN() });
ok(p3.json.remaining === 1 && r3.status === 429, 'collab : plus de « n » au hasard quand il ne reste qu’un essai', { p3: p3.json, r3: r3.status });
const o3 = (await call('POST', 'open', { id: hello.id, n: canon })).json;
const p4 = await call('POST', 'prove', badProof(o3.hs), '127.0.0.11');
ok(p4.status === 429 && host.info().codeState === 'tries', 'collab : 5 essais (preuves fausses + indice) → code fermé', p4.json);
// Code fermé : l'indice canonique (déjà public) reste donné pour le message « Trop d'essais » ; jamais un autre.
const c1 = await call('POST', 'open', { id: hello.id, n: canon });
const c2 = await call('POST', 'open', { id: hello.id, n: randN() });
ok(c1.status === 200 && c1.json.state === 'tries' && c1.json.hint === canonHints.values().next().value && !c1.json.hs, 'collab : code fermé → état « tries » et indice canonique seulement', c1.json);
ok(c2.status === 429 && c2.json.hint === undefined, 'collab : code fermé → aucun indice pour un autre « n »', c2.json);

// ── 3. Inondation de /open : le défi d'un invité n'est pas évincé ──
await host.newCode();
const h3 = (await call('GET', 'hello')).json;
const can3 = H.b64(H.canonicalN(Buffer.from(h3.id, 'base64url')));
const victim = (await call('POST', 'open', { id: h3.id, n: can3 }, '127.0.0.1')).json;
for (let i = 0; i < 40; i++) await call('POST', 'open', { id: h3.id, n: can3 }, '127.0.0.2');
const opens = [];
for (let i = 0; i < 200; i++) opens.push(call('POST', 'open', { id: h3.id, n: can3 }, `127.0.1.${(i % 50) + 1}`));
await Promise.all(opens);
const pv = await call('POST', 'prove', badProof(victim.hs), '127.0.0.1');
ok(pv.status === 403 && pv.json.error === 'bad-code', 'collab : défi d’un invité gardé après 240 /open d’autres provenances', pv);
ok(host.info().codeState === 'open', 'collab : code toujours ouvert après l’inondation');

// ── 4. Compatibilité : invité 3.62 et invité d'avant la 3.57 rejoignent l'hôte corrigé ──
async function joinWith(mod, name, code) {
  const g = mod.createCollabGuest({ emit: () => {}, scrypt: COST, waitMs: 0, deviceName: () => `PC-${name}` });
  const f = await g.find(code, { manualAddress: `127.0.0.1:${st.port}`, profile: { name } });
  await until(() => ev.some((e) => e.type === 'request' && e.name === name));
  const req = ev.find((e) => e.type === 'request' && e.name === name);
  const p = g.join(f.ticket);
  await wait(100);
  host.accept(req.reqId);
  const r = await p;
  return { g, r };
}
const code4 = host.info().code;
const d362 = oldModules('41f6817', ['collab-net.cjs', 'share-net.cjs', 'wifi.cjs']);
const dOld = oldModules('088362a^', ['collab-net.cjs', 'share-net.cjs', 'wifi.cjs']);
if (!d362 || !dOld) ok(true, 'compatibilité : historique git indisponible, étape sautée');
else {
  const C362 = require(path.join(d362, 'collab-net.cjs'));
  const COld = require(path.join(dOld, 'collab-net.cjs'));
  const a = await joinWith(C362, 'Version362', code4).catch((e) => ({ e }));
  ok(a.r && a.r.you, 'compatibilité : un invité 3.62 rejoint l’hôte corrigé', a.e ? a.e.message : a.r.you);
  const b = await joinWith(COld, 'Version356', code4).catch((e) => ({ e }));
  ok(b.r && b.r.you, 'compatibilité : un invité d’avant la 3.57 (« n » au hasard) rejoint l’hôte corrigé', b.e ? b.e.message : b.r.you);
  const c = await joinWith(COld, 'Version356bis', code4).catch((e) => ({ e }));
  ok(c.r && c.r.you, 'compatibilité : un second invité d’avant la 3.57 aussi (essai rendu après la preuve juste)', c.e ? c.e.message : c.r.you);
  ok(host.info().codeState === 'open' && host.info().members.length === 4, 'compatibilité : 3 invités présents, code ouvert', host.info().members.length);
  // Ancien invité avec un code faux : un seul essai compté (pas deux).
  const before = ev.filter((e) => e.type === 'attempt').length;
  const wrong = String((Number(code4) + 1) % 1000000).padStart(6, '0');
  const gOld = COld.createCollabGuest({ emit: () => {}, scrypt: COST, waitMs: 0 });
  const ew = await gOld.find(wrong, { manualAddress: `127.0.0.1:${st.port}`, profile: { name: 'Faux' } }).then(() => null, (e) => e);
  const att = ev.filter((e) => e.type === 'attempt').slice(before);
  // 15 fois sur 16 l'indice ne correspond pas (« Code incorrect », sans essai) ; sinon une preuve fausse :
  // 3 restants (1 preuve fausse à l'étape 3), et l'indice réservé n'est pas compté en plus.
  ok(ew && ew.code === 'bad-code' && (att.length === 0 || (att.length === 1 && att[0].remaining === 3)), 'compatibilité : ancien invité, code faux → refus, au plus un essai compté', { code: ew && ew.code, att: att.map((x) => x.remaining) });
  for (const x of [a, b, c]) x.g && x.g.leave();
}
// ── 5. Créneau « n » perdu sans preuve : ni bloqué pour toujours, ni gratuit ──
{
  await host.newCode();
  const h5 = (await call('GET', 'hello')).json;
  const can5 = H.b64(H.canonicalN(Buffer.from(h5.id, 'base64url')));
  await stuckSlot(
    'collab',
    (n, src) => call('POST', 'open', { id: h5.id, n: n === 'canon' ? can5 : n }, src),
    (hs, src) => call('POST', 'prove', badProof(hs), src),
    () => host.info().codeState === 'tries',
  );
}
host.stop();

// ═════════════ Envoi d'une copie ═════════════
{
  const sev = [];
  const snd = S.createShareSender({ emit: (e) => sev.push(e), port: 5752, udpPort: 5753, scrypt: COST });
  let info = await snd.start({ bytes: Buffer.from('bonjour'), meta: { title: 't' } });
  const scall = mkcall(info.port, '/mg-share/v1/');
  const sh = (await scall('GET', 'hello')).json;
  const rs = [];
  for (let i = 0; i < 6; i++) rs.push((await scall('POST', 'open', { id: sh.id, n: randN() })).status);
  ok(rs[0] === 200 && rs.slice(1).every((x) => x === 429) && snd.isOpen() && !sev.some((e) => e.type === 'stopped'), 'partage : « n » au hasard → 1 servi puis refus, l’envoi reste ouvert', { rs, ev: sev.map((e) => e.type) });
  const scan = H.b64(H.canonicalN(Buffer.from(sh.id, 'base64url')));
  const sv = (await scall('POST', 'open', { id: sh.id, n: scan }, '127.0.0.1')).json;
  for (let i = 0; i < 200; i++) await scall('POST', 'open', { id: sh.id, n: scan }, `127.0.2.${(i % 50) + 1}`);
  const spv = await scall('POST', 'prove', badProof(sv.hs), '127.0.0.1');
  ok(spv.status === 403 && spv.json.remaining === 3, 'partage : défi gardé après 200 /open d’autres provenances ; indice en jeu compté', spv.json);
  snd.stop();
  // Destinataires d'avant la 3.57 (« n » au hasard) et 3.62 : la réception marche.
  const dS362 = oldModules('41f6817', ['share-net.cjs', 'wifi.cjs']);
  const dSOld = oldModules('a3ce14d^', ['share-net.cjs', 'wifi.cjs']);
  if (!dS362 || !dSOld) ok(true, 'partage, compatibilité : historique git indisponible, étape sautée');
  else
    for (const [label, dir] of [['3.62', dS362], ['d’avant la 3.57', dSOld]]) {
      const S2 = require(path.join(dir, 'share-net.cjs'));
      info = await snd.start({ bytes: Buffer.from('contenu-' + label), meta: { title: 't' } });
      const rcv = S2.createShareReceiver({ scrypt: COST });
      const f = await rcv.findShare(info.code, { manualAddress: `127.0.0.1:${info.port}` }).catch((e) => ({ e }));
      if (f.e) {
        ok(false, `partage, compatibilité : destinataire ${label}`, f.e.message);
        continue;
      }
      setTimeout(() => snd.accept(), 100);
      const bytes = await rcv.receiveShare(f.id).catch((e) => ({ e }));
      ok(Buffer.isBuffer(bytes) || bytes instanceof Uint8Array ? Buffer.from(bytes).toString() === 'contenu-' + label : false, `partage, compatibilité : un destinataire ${label} reçoit la copie`, bytes && bytes.e ? bytes.e.message : '');
      snd.stop();
    }
  // Créneau « n » perdu sans preuve (comme pour la collaboration).
  info = await snd.start({ bytes: Buffer.from('créneau'), meta: { title: 't' } });
  const s5 = mkcall(info.port, '/mg-share/v1/');
  const sh5 = (await s5('GET', 'hello')).json;
  const scan5 = H.b64(H.canonicalN(Buffer.from(sh5.id, 'base64url')));
  await stuckSlot(
    'partage',
    (n, src) => s5('POST', 'open', { id: sh5.id, n: n === 'canon' ? scan5 : n }, src),
    (hs, src) => s5('POST', 'prove', badProof(hs), src),
    () => !snd.isOpen(),
  );
  snd.stop();
}
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
process.exit(process.exitCode || 0);
