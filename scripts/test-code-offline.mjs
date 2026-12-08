// Recherche hors ligne à l'échelle des codes à 6 chiffres (audit réseau, F1 et F2), en Node pur.
// Ce que voit quelqu'un sur le même Wi-Fi (ou qui écoute la route) d'une réception réussie — bonjour, défi,
// preuve — suffisait, avec un code à 6 chiffres, à retrouver le code en essayant le million de candidats
// hors ligne. Le protocole v2 garde la même construction (scrypt, HKDF, HMAC, X25519) mais le code compte
// 12 caractères (≈ 59,4 bits) : on enregistre ici un vrai échange v2 au travers d'un relais, puis on essaie
// les 10^6 codes à 6 chiffres contre l'enregistrement (aucun ne doit convenir) ; le vrai code, essayé de
// la même façon, convient (le banc d'essai sait donc trouver). Idem par Internet : aucun des 10^6 codes à
// 6 chiffres ne mène au point d'accès iroh de l'hôte. Enfin, les chemins v1 ne servent plus rien (426).
// Le coût de scrypt est abaissé ici des deux côtés (même paramètre que l'hôte) pour que le million d'essais
// tienne en quelques dizaines de secondes ; la construction est celle de l'application.
// Ports 6130 à 6135. Lancer : node scripts/test-code-offline.mjs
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
const I = require(path.join(ROOT, 'electron/collab-iroh.cjs'));
const H = S.handshake;
const COST = { N: 16, r: 1, p: 1 };

const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await f()) return true;
    await wait(50);
  }
  return false;
};
const six = (i) => String(i).padStart(6, '0');
const status = (port, p) =>
  new Promise((res) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, agent: false }, (x) => {
      x.resume();
      x.on('end', () => res(x.statusCode));
    });
    r.on('error', () => res(0));
    r.end();
  });

// ═════════════ 1. Un échange v2 enregistré au passage, sur le réseau local ═════════════
const sender = S.createShareSender({ emit: () => {}, port: 6130, udpPort: 6131, scrypt: COST });
const st = await sender.start({ bytes: Buffer.from('contenu confidentiel'), meta: { title: 'Carnet' } });
ok(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/.test(st.code), 'code de 12 caractères', st.code);
// Relais qui recopie tout ce qui passe, connexion par connexion (écoute passive).
const conns = [];
const relay = net.createServer((c) => {
  const rec = { up: [], down: [] };
  conns.push(rec);
  const up = net.connect(st.port, '127.0.0.1');
  c.on('data', (b) => (rec.up.push(b), up.write(b)));
  up.on('data', (b) => (rec.down.push(b), c.write(b)));
  c.on('close', () => up.destroy());
  up.on('close', () => c.destroy());
  c.on('error', () => {});
  up.on('error', () => {});
});
await new Promise((r) => relay.listen(6132, '127.0.0.1', r));
const receiver = S.createShareReceiver({ scrypt: COST, udpPort: 6131, targets: () => ['127.0.0.1'] });
const found = await receiver.findShare(st.code, { manualAddress: `127.0.0.1:6132` });
sender.accept();
const got = await receiver.receiveShare(found.id);
ok(got.toString() === 'contenu confidentiel', 'réception v2 complète au travers du relais');
relay.close();
sender.stop();

// Messages JSON vus en clair sur le fil.
const body = (bufs) => {
  const t = Buffer.concat(bufs).toString('latin1');
  const i = t.indexOf('\r\n\r\n');
  try {
    return i < 0 ? null : JSON.parse(Buffer.from(t.slice(i + 4), 'latin1').toString('utf8'));
  } catch {
    return null;
  }
};
const path1 = (bufs) => (Buffer.concat(bufs).toString('latin1').match(/^[A-Z]+ (\S+)/) || [])[1] || '';
const seen = conns.map((c) => ({ path: path1(c.up), req: body(c.up), res: body(c.down) }));
const hello = seen.find((x) => x.path.endsWith('/hello'))?.res;
const open = seen.find((x) => x.path.endsWith('/open'));
const prove = seen.find((x) => x.path.endsWith('/prove'))?.req;
ok(seen.every((x) => x.path.startsWith('/mg-share/v2/')), 'tout l’échange passe par /mg-share/v2/', seen.map((x) => x.path));
ok(hello && open && open.res && prove, 'enregistré : bonjour (id, sel), /open (n, indice, défi, clé éphémère), /prove (clé éphémère, preuve)');
const id = Buffer.from(hello.id, 'base64url');
const salt = Buffer.from(hello.salt, 'base64url');
const n = Buffer.from(open.req.n, 'base64url');
const T = H.transcript(id, salt, Buffer.from(open.res.challenge, 'base64url'), Buffer.from(open.res.eph, 'base64url'), Buffer.from(prove.eph, 'base64url'));
const proof = Buffer.from(prove.proof, 'base64url');
ok(n.equals(H.canonicalN(id)), 'le « n » enregistré est le « n » canonique (seul accepté en v2)');

/** Clés du code, comme codeKeys (synchrone pour le million d'essais). */
function keysOf(code) {
  const kc = crypto.scryptSync(Buffer.from(code, 'utf8'), salt, 32, COST);
  return { hint: H.hkdf(kc, salt, 'mg-share v2 hint'), auth: H.hkdf(kc, salt, 'mg-share v2 auth') };
}
const matches = (code) => {
  const k = keysOf(code);
  return { hint: H.hintOf(k, id, n) === open.res.hint, proof: crypto.timingSafeEqual(H.hmac(k.auth, 'proof', T), proof) };
};
const real = matches(st.code);
ok(real.hint && real.proof, 'contrôle : le vrai code, essayé hors ligne, retrouve indice et preuve enregistrés');
const t0 = Date.now();
let hintHits = 0;
const proofHits = [];
for (let i = 0; i < 1e6; i++) {
  const m = matches(six(i));
  if (m.hint) hintHits++;
  if (m.proof) proofHits.push(six(i));
}
ok(proofHits.length === 0, `10^6 codes à 6 chiffres essayés contre l’échange enregistré : aucun ne convient (${Math.round((Date.now() - t0) / 1000)} s)`, proofHits);
ok(hintHits > 50000 && hintHits < 75000, 'l’indice seul (4 bits) laisse passer ≈ 1/16 des candidats : il ne départage rien', hintHits);
ok(Array.from({ length: 1000 }, (_, i) => S.code.parseCode(six(i * 997))).every((r) => r.error === 'old'), 'un code à 6 chiffres n’est jamais accepté comme code (refus « ancienne version »)');

// ═════════════ 2. Par Internet : aucun code à 6 chiffres ne mène au point d'accès ═════════════
const registry = new Map();
const internet = I.createInternet({ local: true, registry, scrypt: COST, dialMs: 3000 });
if (!internet.supported()) ok(true, 'module iroh absent : étape Internet sautée');
else {
  const host = C.createCollabHost({ emit: () => {}, port: 6133, udpPort: 6134, scrypt: COST, waitMs: 0, internet });
  const hs = await host.start({ meta: { title: 'Essai' }, profile: { name: 'Hôte' } });
  ok(await until(() => registry.size > 0 && host.info().internet), 'hôte publié par Internet (annuaire local)', registry.size);
  const published = new Set(registry.keys());
  const PK = Buffer.from('302e020100300506032b657004220420', 'hex');
  const idOf = (secret) => crypto.createPublicKey(crypto.createPrivateKey({ key: Buffer.concat([PK, secret]), format: 'der', type: 'pkcs8' })).export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const now = I.epochOf(Date.now());
  const epochs = [];
  for (const e of [now - 1, now, now + 1]) if (published.has(idOf(await I.secretFor(hs.code, COST, 'collab', e)))) epochs.push(e);
  ok(epochs.length > 0, 'contrôle : le vrai code redonne l’identifiant iroh publié', { epochs, published: published.size });
  const t1 = Date.now();
  const hits = [];
  for (const e of epochs) {
    const salt2 = I.saltOf('collab', e);
    for (let i = 0; i < 1e6; i++) if (published.has(idOf(crypto.scryptSync(Buffer.from(six(i), 'utf8'), salt2, 32, COST)))) hits.push(six(i));
  }
  ok(hits.length === 0, `10^6 codes à 6 chiffres × ${epochs.length} fenêtre(s) : aucun ne donne l’identifiant iroh de l’hôte (${Math.round((Date.now() - t1) / 1000)} s)`, hits);
  ok(Buffer.from(I.alpnOf('collab')).toString() === 'mg-collab/3' && Buffer.from(I.alpnOf('share')).toString() === 'mg-share/3' && I.saltOf('collab', 1).toString().includes('internet v3'), 'protocole Internet renuméroté (mg-collab/3, mg-share/3) : un ancien client ne s’y connecte pas');

  // ═════════════ 3. Chemins v1 : plus rien n'y est servi ═════════════
  ok((await status(hs.port, '/mg-collab/v1/hello')) === 426 && (await status(hs.port, '/mg-collab/v1/open')) === 426, 'travail à plusieurs : /mg-collab/v1/* → 426 (ancienne version)');
  ok((await status(hs.port, '/mg-collab/v2/hello')) === 200, 'travail à plusieurs : /mg-collab/v2/hello → 200');
  host.stop();
}
const snd2 = S.createShareSender({ emit: () => {}, port: 6135, udpPort: 6131, scrypt: COST });
const st2 = await snd2.start({ bytes: Buffer.from('x'), meta: { title: 't' } });
ok((await status(st2.port, '/mg-share/v1/hello')) === 426 && (await status(st2.port, '/mg-share/v1/data')) === 426, 'envoi : /mg-share/v1/* → 426 (ancienne version)');
ok((await status(st2.port, '/mg-share/v2/hello')) === 200, 'envoi : /mg-share/v2/hello → 200');
snd2.stop();
internet.close?.();
await wait(50);
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
process.exit(process.exitCode || 0);
