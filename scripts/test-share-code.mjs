// Code de 12 caractères (envoi d'une copie et travail à plusieurs, réseau local et Internet), en Node pur :
//  - tirage (electron/share-net.cjs, newCode) : 12 signes de l'alphabet de 31, tirage uniforme ;
//  - lecture (parseCode) : casse, espaces et tirets indifférents ; 6 chiffres → « ancienne version » ;
//    0, 1, O, I, L → message dédié ; tout le reste refusé ;
//  - le champ de saisie du rendu (src/lib/shareCode.ts, transpilé ici) suit exactement les mêmes règles :
//    même alphabet, mêmes messages, et tout ce qu'il déclare complet est accepté tel quel par parseCode.
// Sans réseau. Lancer : node scripts/test-share-code.mjs
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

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
ok(T.readCodeInput(c0 + 'ABCD').chars === c0, 'champ : au-delà de 12 signes, rien de plus n’est pris');

// ── 4. Concordance au hasard : tout ce que le champ déclare complet, parseCode l'accepte à l'identique ──
const pool = K.CODE_ALPHABET + K.CODE_ALPHABET.toLowerCase() + '01OIL -.' + '  --';
// Le champ envoie ses signes retenus (r.chars) : parseCode doit les accepter tels quels ; et toute saisie
// que parseCode accepte, le champ la lit complète, au même code, sans message.
let agree = 0;
let accepted = 0;
const disagree = [];
for (let i = 0; i < 50000; i++) {
  const len = 6 + crypto.randomInt(14);
  let s = '';
  for (let j = 0; j < len; j++) s += pool[crypto.randomInt(pool.length)];
  const r = T.readCodeInput(s);
  const p = K.parseCode(s);
  if (r.complete && r.problem === null) {
    if (K.parseCode(r.chars).code === r.chars) agree++;
    else disagree.push(['champ', s]);
  }
  if (p.code) {
    accepted++;
    if (!(r.complete && r.problem === null && r.chars === p.code)) disagree.push(['parseCode', s]);
  }
  if (/[01OIL]/i.test(s.replace(/[^0-9A-Za-z]/g, '')) && r.problem === null && r.complete) disagree.push(['signe impossible accepté', s]);
}
ok(disagree.length === 0 && agree > 100 && accepted > 10, `50 000 saisies au hasard : le champ et parseCode s’accordent (${agree} complètes au champ, ${accepted} acceptées par parseCode)`, disagree.slice(0, 5));
console.log(process.exitCode ? '\nDES TESTS ONT ÉCHOUÉ' : '\nTous les tests passent.');
