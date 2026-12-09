// Code de 12 caractères (envoi d'une copie et travail à plusieurs, réseau local et Internet), en Node pur :
//  - tirage (electron/share-net.cjs, newCode) : 12 signes de l'alphabet de 31, tirage uniforme ;
//  - lecture (parseCode) : casse, espaces et tirets indifférents ; 6 chiffres → « ancienne version » ;
//    0, 1, O, I, L → message dédié ; tout le reste refusé ;
//  - le champ de saisie du rendu (src/lib/shareCode.ts, transpilé ici) suit exactement les mêmes règles :
//    même alphabet, mêmes messages, et tout ce qu'il déclare complet est accepté tel quel par parseCode.
// Ports 6116 à 6119 (codes réellement affichés). Lancer : node scripts/test-share-code.mjs
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

process.env.MARGINALIA_E2E = '1';
process.env.MARGINALIA_E2E_LAN = '127.0.0.1';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const require = createRequire(import.meta.url);
const S = require(path.join(ROOT, 'electron/share-net.cjs'));
const C = require(path.join(ROOT, 'electron/collab-net.cjs'));
const K = S.code;
const ts = require('typescript');
const src = fs.readFileSync(path.join(ROOT, 'src/lib/shareCode.ts'), 'utf8');
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const T = await import('data:text/javascript;base64,' + Buffer.from(js).toString('base64'));

const ok = (c, m, extra = '') => {
  console.log((c ? 'OK   ' : 'ÉCHEC ') + m + (extra !== '' ? ' — ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''));
  if (!c) process.exitCode = 1;
};

// ── 1. Alphabet, longueur, entropie ──
ok(K.CODE_ALPHABET === '23456789ABCDEFGHJKMNPQRSTUVWXYZ' && K.CODE_ALPHABET.length === 31 && new Set(K.CODE_ALPHABET).size === 31, 'alphabet de 31 signes distincts, sans 0, 1, O, I, L', K.CODE_ALPHABET);
ok(K.CODE_LEN === 12 && Math.abs(K.CODE_BITS - 12 * Math.log2(31)) < 1e-9 && K.CODE_BITS > 59.4, '12 signes : ≈ 59,45 bits', K.CODE_BITS);
ok(T.CODE_ALPHABET === K.CODE_ALPHABET && T.CODE_LEN === K.CODE_LEN, 'rendu (shareCode.ts) : même alphabet et même longueur');
ok(T.OLD_CODE_MESSAGE === K.CODE_MSG.oldCode && T.BAD_CHARS_MESSAGE === K.CODE_MSG.badChars, 'rendu : mêmes messages (ancien code, signes impossibles)');
ok(/Mettez à jour Marginalia des deux côtés/.test(K.CODE_MSG.oldCode) && /mettez à jour Marginalia des deux côtés/.test(K.CODE_MSG.oldPeer) && /Mettez à jour Marginalia des deux côtés/.test(T.OLD_PEER_HOST_MESSAGE), 'messages « mettez à jour Marginalia des deux côtés » (code à 6 chiffres, ancien pair, côté hôte)');
ok(C.MSG.oldCode === K.CODE_MSG.oldCode && C.MSG.oldPeer === K.CODE_MSG.oldPeer && S.MSG.oldCode === K.CODE_MSG.oldCode, 'travail à plusieurs et envoi : mêmes messages');

// ── 2. Tirage : forme, unicité, uniformité (khi-deux sur 240 000 signes) ──
const N = 20000;
const codes = Array.from({ length: N }, () => K.newCode());
ok(codes.every((c) => c.length === 12 && [...c].every((ch) => K.CODE_ALPHABET.includes(ch))), `${N} codes tirés : 12 signes de l’alphabet`);
ok(new Set(codes).size === N, `${N} codes tirés : tous différents`);
const freq = new Map();
for (const c of codes) for (const ch of c) freq.set(ch, (freq.get(ch) || 0) + 1);
const exp = (N * 12) / 31;
const chi2 = [...K.CODE_ALPHABET].reduce((s, ch) => s + ((freq.get(ch) || 0) - exp) ** 2 / exp, 0);
ok(freq.size === 31 && chi2 < 70, 'tirage uniforme (khi-deux, 30 degrés de liberté, seuil 70 ≈ p 0,0001)', chi2.toFixed(1));
const perPos = Array.from({ length: 12 }, (_, i) => new Set(codes.map((c) => c[i])).size);
ok(perPos.every((x) => x === 31), 'chaque position prend les 31 signes', perPos);

// ── 2b. Source du tirage : crypto.randomInt pour CHAQUE signe ──
// Les statistiques ne voient pas un générateur à graine courte (32 bits : 4 milliards de codes possibles
// seulement, uniformes en apparence). On remplace donc crypto.randomInt par un espion : chaque signe du
// code doit venir d'un appel randomInt(31), dans l'ordre, et rien d'autre — pour newCode(), pour l'envoi
// d'une copie et pour le travail à plusieurs (codes réellement affichés). Ports 6116 à 6119.
{
  const nodeCrypto = require('node:crypto');
  const orig = nodeCrypto.randomInt;
  const spyOn = async (f) => {
    const calls = [];
    nodeCrypto.randomInt = (...a) => {
      const v = a.length === 1 && a[0] === 31 ? (calls.length * 7 + 3) % 31 : orig(...a);
      calls.push({ a, v });
      return v;
    };
    try {
      return { out: await f(), calls };
    } finally {
      nodeCrypto.randomInt = orig;
    }
  };
  const expect = (calls) => calls.filter((c) => c.a.length === 1 && c.a[0] === 31).map((c) => K.CODE_ALPHABET[c.v]).join('');
  const a = await spyOn(() => K.newCode());
  ok(a.calls.length === 12 && a.calls.every((c) => c.a.length === 1 && c.a[0] === 31) && a.out === expect(a.calls), 'newCode : 12 appels crypto.randomInt(31), un par signe, et rien d’autre', a.out);
  const snd = S.createShareSender({ emit: () => {}, port: 6116, udpPort: 6117, scrypt: { N: 16, r: 1, p: 1 } });
  const b = await spyOn(() => snd.start({ bytes: Buffer.from('x'), meta: { title: 't' } }));
  snd.stop();
  ok(b.out.code.length === 12 && b.out.code === expect(b.calls), 'envoi d’une copie : le code affiché vient de crypto.randomInt, signe par signe', b.out.code);
  const host = C.createCollabHost({ emit: () => {}, port: 6118, udpPort: 6119, scrypt: { N: 16, r: 1, p: 1 }, waitMs: 0 });
  const c = await spyOn(() => host.start({ meta: { title: 't' }, profile: { name: 'H' } }));
  host.stop();
  ok(c.out.code.length === 12 && c.out.code === expect(c.calls), 'travail à plusieurs : le code affiché vient de crypto.randomInt, signe par signe', c.out.code);
}

// ── 3. Lecture : formes acceptées, refus ──
const c0 = codes[0];
const g0 = K.groupCode(c0);
ok(g0 === T.groupCode(c0) && /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(g0), 'affichage groupé XXXX-XXXX-XXXX (même rendu des deux côtés)', g0);
const forms = [c0, g0, c0.toLowerCase(), g0.toLowerCase(), ` ${c0.slice(0, 4)} ${c0.slice(4, 8)} ${c0.slice(8)} `, `${c0.slice(0, 4)}.${c0.slice(4, 8)}.${c0.slice(8)}`, `${c0.slice(0, 4)} – ${c0.slice(4, 8)} — ${c0.slice(8)}`];
ok(forms.every((f) => K.parseCode(f).code === c0), 'parseCode : majuscules ou minuscules, avec ou sans tirets, espaces, points', forms);
ok(forms.every((f) => { const r = T.readCodeInput(f); return r.complete && r.chars === c0 && r.shown === g0 && r.problem === null; }), 'champ de saisie : mêmes formes → code complet, groupé tout seul');
for (const old of ['735700', '735-700', '735 700', '012345']) {
  const r = K.parseCode(old);
  ok(r.error === 'old', `parseCode « ${old} » → ancien format (jamais accepté)`, r);
}
ok(['735-700', '735 729', '735700', '012345'].every((x) => T.readCodeInput(x).problem === T.OLD_CODE_MESSAGE), 'champ : ancien code signalé tout de suite (collé « 735-700 », chiffres avec un 0 ou un 1)');
ok(T.readCodeInput('735729').problem === null && T.oldFormat(T.readCodeInput('735729').chars) && !T.readCodeInput('735729').complete, 'champ : « 735729 » tapé d’affilée (peut-être le début d’un code) → signalé à la validation (oldFormat), jamais envoyé');
const withO = c0.slice(0, 11) + 'O';
ok(K.parseCode(withO).error === 'chars' && T.readCodeInput(withO).problem === T.BAD_CHARS_MESSAGE, 'un O (ou 0, 1, I, L) → message « jamais 0, 1, O, I ni L »');
for (const bad of ['', 'ABC', c0.slice(0, 11), c0 + 'A', c0.slice(0, 11) + '!', '1234567']) ok(K.parseCode(bad).error === 'format', `parseCode « ${bad} » → refusé (format)`);
// Rien n'est retiré en silence ni tronqué : texte autour, signe en trop, pleine chasse, lettres hors ASCII
// que la mise en majuscules changerait (« ſ » → S, « ﬀ » → FF, « ı » → I).
const flagged = [
  [c0 + 'A', T.tooLongMessage(13)],
  ['A' + g0, T.tooLongMessage(13)],
  [`Code : ${g0}`, T.OTHER_CHARS_MESSAGE],
  [`Le code est ${g0}`, T.tooLongMessage(9 + 12)],
  [`${c0.slice(0, 4)}/${c0.slice(4, 8)}/${c0.slice(8)}`, T.OTHER_CHARS_MESSAGE],
  ['\u017f' + c0.slice(1), T.OTHER_CHARS_MESSAGE],
  ['\ufb00' + c0.slice(2), T.OTHER_CHARS_MESSAGE],
  ['\u0131' + c0.slice(1), T.OTHER_CHARS_MESSAGE],
  [[...g0].map((ch) => (ch === '-' ? '-' : String.fromCharCode(ch.charCodeAt(0) + 0xfee0))).join(''), T.WIDE_CHARS_MESSAGE],
];
for (const [x, msg] of flagged) {
  const r = T.readCodeInput(x);
  ok(!r.ok && r.problem === msg && r.shown === x && !K.parseCode(x).code, `« ${x} » : signalé tel quel (${msg.slice(0, 40)}…), jamais cherché ; refusé aussi par parseCode`, { chars: r.chars, problem: r.problem });
}

// Invisibles d'un copier-coller (espace sans chasse, trait d'union conditionnel, liants) : retirés sans
// message (l'utilisateur ne peut pas les voir), le code est lu tel quel.
for (const x of [`${c0.slice(0, 4)}\u200b${c0.slice(4, 8)}\u200b${c0.slice(8)}`, `${g0.slice(0, 5)}\u00ad${g0.slice(5)}`, `\u200d${g0}\u2060`, `\ufeff${c0}`]) {
  const r = T.readCodeInput(x);
  ok(r.ok && r.chars === c0 && r.shown === g0 && K.parseCode(x).code === c0, `invisibles retirés sans message : ${JSON.stringify(x)} → ${g0}`, { problem: r.problem, chars: r.chars });
}

// ── 4. Concordance au hasard : tout ce que le champ déclare complet, parseCode l'accepte à l'identique ──
// Le champ ne cherche (ok) QUE si parseCode accepte la même saisie brute, et alors au même code ; il ne
// cherche jamais un code différent de ce qui a été saisi (ses signes retenus sont la saisie, séparateurs ôtés).
const pool = K.CODE_ALPHABET + K.CODE_ALPHABET.toLowerCase() + '01OIL -.' + '  --' + ':/,Ａ２\u200b\u00a0\u3000ßé\u00ad\u200d\u2060\u017f\ufb00\u0131';
let agree = 0;
const disagree = [];
for (let i = 0; i < 100000; i++) {
  const len = 6 + crypto.randomInt(14);
  let s = '';
  for (let j = 0; j < len; j++) s += pool[crypto.randomInt(pool.length)];
  const r = T.readCodeInput(s);
  const p = K.parseCode(s);
  if (r.ok !== !!p.code) disagree.push(['verdict', s, r.ok, p]);
  else if (r.ok) {
    agree++;
    if (r.chars !== p.code || K.parseCode(r.chars).code !== r.chars) disagree.push(['code', s]);
    if (s.replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '').replace(/[\s\-_.·–—]/g, '').toUpperCase() !== r.chars) disagree.push(['autre code que la saisie', s]);
    if (/[^\x00-\x7f\u00a0\u3000\u00AD\u200B-\u200D\u2060\uFEFF]/.test(s)) disagree.push(['lettre hors ASCII acceptée', s]);
  }
}
ok(disagree.length === 0 && agree > 100, `100 000 saisies au hasard : le champ cherche exactement quand parseCode accepte, au même code (${agree} codes)`, disagree.slice(0, 5));
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
process.exit(process.exitCode || 0);
