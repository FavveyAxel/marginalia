// Marginalia — espaces chiffrés (processus principal uniquement).
//
// Un espace de travail peut être chiffré à part du reste : son contenu (écrits, plans, cartes, groupes,
// livres, extraits et notes qui ne sont que dans cet espace) n'existe alors en clair que pendant qu'il
// est déverrouillé. Verrouillé, il n'est ni dans la mémoire de l'interface, ni lisible sur le disque,
// même quand Marginalia est ouverte.
//
// Clés :
//   • SK : clé maîtresse des espaces (256 bits, aléatoire), jamais écrite en clair. Un seul mot de passe,
//     commun à tous les espaces chiffrés, la protège (scrypt, comme le verrouillage de l'app), ainsi
//     qu'une clé de secours et, sur Mac, Touch ID (trousseau du système). Enveloppes dans spaces.json.
//   • clé d'un espace = HKDF-SHA-256(SK, « marginalia:space: » + id de l'espace) : le contenu d'un espace
//     ne s'ouvre pas avec la clé d'un autre, et un fichier ne peut pas être déplacé d'un espace à l'autre.
//
// Sur le disque :
//   • la « capsule » d'un espace : ses données (JSON compressé) chiffrées, rangées DANS la base
//     (db.json › sealedSpaces › id), écrite d'un seul tenant avec le reste : sauvegardes, restauration et
//     chiffrement global de l'app s'appliquent sans rien changer ;
//   • ses fichiers (library/<id>/…) : MGLSPC2\0 (8) | marque de l'espace (8) | IV (12) | AES-256-GCM |
//     étiquette (16). L'en-tête (avec la marque) ET l'emplacement du fichier (« id/nom ») sont
//     authentifiés : un fichier scellé ne peut pas être mis à la place d'un autre. Les fichiers écrits
//     par la 3.59 (MGLSPC1, sans l'emplacement) restent lisibles jusqu'à leur conversion (au
//     déverrouillage, voir main.cjs) ; ensuite, la capsule de l'espace le note (drapeau FILES_V2) et un
//     fichier MGLSPC1 est refusé.
//   • capsule : MGLSPC1 (même enveloppe que les versions précédentes, qui l'ouvrent donc toujours). Depuis
//     la 3.63, son contenu (JSON compressé, authentifié avec le reste) se termine par un champ
//     « "__mgl":{"g":<génération>,"f":<drapeaux>} », retiré avant de rendre le JSON à l'interface. La
//     génération croît à chaque scellement : comparée à un repère gardé hors de la base
//     (spaces-anchor.json), elle révèle une capsule plus ancienne remise à la place de la dernière. Une
//     capsule sans ce champ (écrite par une version précédente) se lit : génération 0, aucun drapeau.
'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const vault = require('./vault.cjs');

const MAGIC = Buffer.from('MGLSPC1\0', 'latin1');
const MAGIC2 = Buffer.from('MGLSPC2\0', 'latin1'); // fichiers : emplacement authentifié
const MARK_LEN = 8;
const IV_LEN = 12;
const TAG_LEN = 16;
const HEAD_LEN = MAGIC.length + MARK_LEN + IV_LEN;
const MAX_CAPSULE = 1024 * 1024 * 1024; // 1 Go décompressé

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const isSpaceId = (id) => typeof id === 'string' && SAFE_ID.test(id) && !['__proto__', 'constructor', 'prototype'].includes(id);

function spaceKey(sk, wsId) {
  return Buffer.from(crypto.hkdfSync('sha256', sk, Buffer.alloc(0), Buffer.from('marginalia:space:' + wsId, 'utf8'), 32));
}
/** Marque publique d'un espace dans l'en-tête de ses fichiers (ne révèle ni la clé ni l'id). */
function markOf(sk, wsId) {
  return crypto.createHmac('sha256', sk).update('marginalia:space-mark:' + wsId).digest().subarray(0, MARK_LEN);
}

const hasMagic = (buf, m) => !!buf && buf.length >= HEAD_LEN + TAG_LEN && Buffer.compare(buf.subarray(0, m.length), m) === 0;
function isSealed(buf) {
  return hasMagic(buf, MAGIC) || hasMagic(buf, MAGIC2);
}
const markIn = (buf) => buf.subarray(MAGIC.length, MAGIC.length + MARK_LEN);

/** `ctx` (fichiers : « id/nom ») : authentifié avec l'en-tête, format MGLSPC2 ; absent : MGLSPC1 (capsules). */
function seal(sk, wsId, plain, ctx) {
  const key = spaceKey(sk, wsId);
  try {
    const head = Buffer.concat([ctx === undefined ? MAGIC : MAGIC2, markOf(sk, wsId)]);
    const iv = crypto.randomBytes(IV_LEN);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN });
    c.setAAD(ctx === undefined ? head : Buffer.concat([head, Buffer.from(String(ctx), 'utf8')]));
    const body = [c.update(plain), c.final()];
    return Buffer.concat([head, iv, ...body, c.getAuthTag()]);
  } finally {
    key.fill(0);
  }
}

/**
 * `ctx` : emplacement attendu du fichier ; exigé pour un MGLSPC2, ignoré pour un MGLSPC1 (3.59). Un
 * MGLSPC1 n'est lié à aucun emplacement : main.cjs le refuse dès que l'espace a été converti (FILES_V2).
 */
function open(sk, wsId, buf, ctx) {
  if (!isSealed(buf)) throw new Error('Fichier d’espace chiffré invalide');
  const v2 = hasMagic(buf, MAGIC2);
  const bad = () => {
    const e = new Error('Fichier d’espace chiffré illisible (autre espace, autre clé ou fichier endommagé)');
    e.code = 'MG_BADKEY';
    return e;
  };
  if (!crypto.timingSafeEqual(markIn(buf), markOf(sk, wsId))) throw bad();
  const key = spaceKey(sk, wsId);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(MAGIC.length + MARK_LEN, HEAD_LEN), { authTagLength: TAG_LEN });
    const head = buf.subarray(0, MAGIC.length + MARK_LEN);
    d.setAAD(v2 ? Buffer.concat([head, Buffer.from(String(ctx === undefined ? '' : ctx), 'utf8')]) : head);
    d.setAuthTag(buf.subarray(buf.length - TAG_LEN));
    return Buffer.concat([d.update(buf.subarray(HEAD_LEN, buf.length - TAG_LEN)), d.final()]);
  } catch {
    throw bad();
  } finally {
    key.fill(0);
  }
}

/** Espace auquel appartient un fichier scellé, parmi `wsIds` (null : aucun). */
function ownerOf(sk, buf, wsIds) {
  if (!isSealed(buf)) return null;
  const m = markIn(buf);
  for (const id of wsIds) if (crypto.timingSafeEqual(m, markOf(sk, id))) return id;
  return null;
}

// ── Capsule d'un espace (dans la base) ──
/** Drapeau de capsule : tous les fichiers de l'espace sont au format MGLSPC2 (MGLSPC1 refusé). */
const FILES_V2 = 1;
const MAX_GEN = Number.MAX_SAFE_INTEGER;
const isGen = (n) => Number.isSafeInteger(n) && n >= 0 && n <= MAX_GEN;
const META_KEY = Buffer.from('"__mgl":{"g":', 'latin1');
const SHA_HEX = /^[0-9a-f]{64}$/;
const MAX_RELEASED_FILES = 4096;
/**
 * Sorties de l'espace (« r ») : { id d'élément : [[chemin relatif, sha256 du fichier chiffré], …] }. La
 * personne a sorti l'élément de l'espace ; ces fichiers-là exactement (chiffré identique, octet pour
 * octet) peuvent être rendus lisibles. Dans la capsule authentifiée, liée à sa génération : rien de ce
 * qui est en clair sur le disque ne peut en ajouter. Les versions précédentes ignorent ce champ.
 */
function cleanReleased(r) {
  const out = {};
  let n = 0;
  if (!r || typeof r !== 'object' || Array.isArray(r)) return out;
  for (const id of Object.keys(r).sort()) {
    if (!isSpaceId(id) || !Array.isArray(r[id])) continue;
    const files = [];
    for (const e of r[id]) {
      if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || !e[0] || e[0].length > 512 || !SHA_HEX.test(e[1])) continue;
      if (++n > MAX_RELEASED_FILES) break;
      files.push([e[0], e[1]]);
    }
    if (files.length) out[id] = files;
  }
  return out;
}

/**
 * Ce que cite la capsule (« c »), pour la règle de sortie des fichiers : { h : éléments à fichiers qu'elle
 * contient, r : rangés dans l'espace, s : rangés mais partagés dans un espace ordinaire (liste « shared »
 * de l'interface ; absente des capsules d'avant cette liste) }. Calculé au scellement depuis le contenu ;
 * le processus des secrets le lit sans analyser le contenu d'une capsule verrouillée. Identifiants
 * seulement. Les versions précédentes ignorent ce champ.
 */
function cleanCites(c) {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null;
  const list = (x) => (Array.isArray(x) ? [...new Set(x.filter(isSpaceId))].sort() : null);
  const h = list(c.h);
  const r = list(c.r);
  if (!h || !r) return null;
  const s = list(c.s);
  const p = sharePairs(c.p);
  return { h, r, ...(s ? { s } : {}), ...(p.length ? { p } : {}) };
}
/**
 * Partages gardés (« p ») : [rangement ordinaire, « nature:id »] que la personne a faits pour un élément
 * que l'espace garde encore (un autre espace chiffré, verrouillé, le contient aussi). Un autre espace qui
 * contient l'élément les honore à son ouverture (voir l'interface, SpaceSticky.shareItems), seulement si
 * CE rangement existe encore sous cette nature. Identifiants seulement, bornés.
 */
const SHARE_KEY = /^(draft|book|plan|study|argument|map|highlight|concept|card):(.+)$/;
function sharePairs(x) {
  if (!Array.isArray(x)) return [];
  const out = [];
  const seen = new Set();
  for (const e of x) {
    if (!Array.isArray(e) || e.length !== 2 || !isSpaceId(e[0]) || typeof e[1] !== 'string') continue;
    const m = SHARE_KEY.exec(e[1]);
    if (!m || !isSpaceId(m[2]) || seen.has(e[0])) continue;
    seen.add(e[0]);
    out.push([e[0], e[1]]);
    if (out.length >= 5000) break;
  }
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}
/** « c » d'une capsule (objet JSON de l'interface) : voir cleanCites. */
function capsuleCitesOf(capsule) {
  const c = capsule && typeof capsule === 'object' ? capsule : {};
  return cleanCites({ h: [...capsuleFileOwners(c)], r: [...capsuleRanged(c)], s: Array.isArray(c.shared) ? c.shared : undefined, p: c.shareItems });
}
/**
 * `json` : texte ou octets UTF-8 de l'interface (un objet JSON). `opts.gen` : génération (entier ≥ 0),
 * `opts.flags` : drapeaux (FILES_V2), `opts.released` : sorties de l'espace (voir cleanReleased),
 * `opts.cites` : voir cleanCites ; ajoutés en fin d'objet avant le scellement.
 */
function sealCapsule(sk, wsId, json, opts = {}) {
  const gen = opts.gen === undefined ? 0 : opts.gen;
  const flags = opts.flags === undefined ? 0 : opts.flags;
  if (!isGen(gen)) throw new Error('Génération de capsule invalide');
  if (!Number.isInteger(flags) || flags < 0 || flags > 255) throw new Error('Drapeaux de capsule invalides');
  const bytes = Buffer.isBuffer(json) ? json : Buffer.from(String(json), 'utf8');
  let end = bytes.length;
  while (end > 0 && /\s/.test(String.fromCharCode(bytes[end - 1]))) end--;
  if (end < 2 || bytes[end - 1] !== 0x7d) throw new Error('Espace invalide');
  let start = end - 2;
  while (start > 0 && /\s/.test(String.fromCharCode(bytes[start]))) start--;
  const empty = bytes[start] === 0x7b; // « {} »
  const rel = cleanReleased(opts.released);
  const relText = Object.keys(rel).length ? `,"r":${JSON.stringify(rel)}` : '';
  const cites = cleanCites(opts.cites);
  const citesText = cites ? `,"c":${JSON.stringify(cites)}` : '';
  const meta = Buffer.from(`${empty ? '' : ','}"__mgl":{"g":${gen},"f":${flags}${relText}${citesText}}}`, 'utf8');
  const full = Buffer.concat([bytes.subarray(0, end - 1), meta]);
  const packed = zlib.deflateRawSync(full, { level: 6 });
  try {
    return seal(sk, wsId, packed).toString('base64');
  } finally {
    full.fill(0);
    packed.fill(0);
  }
}
/**
 * Capsule ouverte : { bytes (JSON de l'interface, octets UTF-8 effaçables), gen, flags, released, legacy }.
 * Sans le champ de version (capsule d'une version précédente) : génération 0, aucun drapeau, aucune
 * sortie, legacy = true.
 */
function openCapsuleInfo(sk, wsId, b64) {
  const buf = Buffer.from(String(b64 || ''), 'base64');
  // Un fichier MGLSPC2 n'est jamais une capsule ; le reste est refusé par open() (« invalide », MG_BADKEY).
  if (hasMagic(buf, MAGIC2)) {
    const e = new Error('Capsule illisible (autre espace, autre clé ou base endommagée)');
    e.code = 'MG_BADKEY';
    throw e;
  }
  const plain = open(sk, wsId, buf);
  let full;
  try {
    full = zlib.inflateRawSync(plain, { maxOutputLength: MAX_CAPSULE });
  } finally {
    plain.fill(0);
  }
  const at = full.lastIndexOf(META_KEY);
  let m = null;
  if (at > 0) {
    try {
      const o = JSON.parse('{' + full.subarray(at).toString('utf8'));
      const x = o && o.__mgl;
      const keys = x && typeof x === 'object' ? Object.keys(x) : [];
      if (x && keys.length <= 4 && keys.every((k) => k === 'g' || k === 'f' || k === 'r' || k === 'c') && isGen(x.g) && Number.isInteger(x.f) && x.f >= 0 && x.f <= 255) m = x;
    } catch {
      m = null;
    }
  }
  if (!m) return { bytes: full, gen: 0, flags: 0, released: {}, cites: null, legacy: true };
  const comma = full[at - 1] === 0x2c;
  const bytes = Buffer.concat([full.subarray(0, comma ? at - 1 : at), Buffer.from('}')]);
  full.fill(0);
  return { bytes, gen: m.g, flags: m.f, released: cleanReleased(m.r), cites: cleanCites(m.c), legacy: false };
}
/** Capsule ouverte, en octets UTF-8 (effaçables, contrairement à une chaîne). */
function openCapsuleBytes(sk, wsId, b64) {
  return openCapsuleInfo(sk, wsId, b64).bytes;
}
function openCapsule(sk, wsId, b64) {
  return openCapsuleBytes(sk, wsId, b64).toString('utf8');
}
/**
 * Repère de génération d'un espace (spaces-anchor.json) : HMAC de la clé maîtresse sur l'espace et la
 * génération. Le repère n'est pas secret ; il ne peut pas être fabriqué sans la clé, ni passer d'un
 * espace à l'autre.
 */
function genMac(sk, wsId, gen) {
  if (!isGen(gen)) throw new Error('Génération invalide');
  return crypto.createHmac('sha256', sk).update(`marginalia:space-gen:${wsId}:${gen}`).digest('hex');
}

// ── Fichier de clés (spaces.json) ──
async function createKeystore(password) {
  const sk = crypto.randomBytes(32);
  const recoveryKey = vault.newRecoveryKey();
  const ks = {
    v: 1,
    keyId: vault.keyId(sk),
    createdAt: new Date().toISOString(),
    password: await vault.wrapWithPassword(password, sk),
    recovery: vault.wrapWithRecovery(recoveryKey, sk),
    system: null, // Touch ID : SK protégée par le trousseau du système (posée par main.cjs)
  };
  return { ks, sk, recoveryKey };
}
const validKeystore = (ks) => !!ks && ks.v === 1 && typeof ks.keyId === 'string' && !!ks.password && ks.password.kdf === 'scrypt' && !!ks.recovery;

/** SK rendue par le mot de passe ou la clé de secours ; null sinon. */
async function unlock(ks, secret) {
  if (!validKeystore(ks) || typeof secret !== 'string' || !secret) return null;
  let sk = null;
  if (vault.looksLikeRecoveryKey(secret)) sk = vault.unwrapWithRecovery(secret, ks.recovery);
  if (!sk) sk = await vault.unwrapWithPassword(secret, ks.password);
  if (!sk) return null;
  if (sk.length !== 32 || vault.keyId(sk) !== ks.keyId) {
    sk.fill(0);
    return null;
  }
  return sk;
}
async function rewrapPassword(ks, sk, password) {
  return { ...ks, password: await vault.wrapWithPassword(password, sk) };
}
function rewrapRecovery(ks, sk) {
  const recoveryKey = vault.newRecoveryKey();
  return { ks: { ...ks, recovery: vault.wrapWithRecovery(recoveryKey, sk) }, recoveryKey };
}

// ── Ce que cite une capsule (identifiants seulement, jamais de contenu) ──
const CAPSULE_LISTS = ['books', 'highlights', 'concepts', 'arguments', 'studies', 'plans', 'drafts', 'cards', 'groups', 'wsItems', 'bookmarks', 'trash', 'activity', 'mapVersions'];
/** Fichiers (livres, écrits, corbeille) cités par une capsule. */
function capsuleFileOwners(capsule) {
  const ids = new Set();
  const add = (id) => isSpaceId(id) && ids.add(id);
  for (const b of Array.isArray(capsule.books) ? capsule.books : []) add(b && b.id);
  for (const d of Array.isArray(capsule.drafts) ? capsule.drafts : []) add(d && d.id);
  for (const t of Array.isArray(capsule.trash) ? capsule.trash : []) for (const f of Array.isArray(t && t.files) ? t.files : []) add(f && f.ownerId);
  return ids;
}
/**
 * Éléments à fichiers RANGÉS dans l'espace (wsItems, écrit d'un plan de la capsule) : un élément rangé dans
 * deux espaces chiffrés n'est contenu que par une des deux capsules (voir splitDb), l'autre le range
 * seulement. Pour la règle de sortie des fichiers (processus des secrets) : voir citesId.
 */
function capsuleRanged(capsule) {
  const ids = new Set();
  for (const i of Array.isArray(capsule.wsItems) ? capsule.wsItems : []) if (i && (i.kind === 'draft' || i.kind === 'book') && isSpaceId(i.refId)) ids.add(i.refId);
  for (const p of Array.isArray(capsule.plans) ? capsule.plans : []) if (p && isSpaceId(p.draftId)) ids.add(p.draftId);
  return ids;
}
/** Éléments d'une capsule : « collection:id » (cartes : « maps:clé »). */
function capsuleIds(capsule) {
  const out = new Set();
  for (const k of CAPSULE_LISTS) for (const x of Array.isArray(capsule[k]) ? capsule[k] : []) if (x && typeof x.id === 'string') out.add(`${k}:${x.id}`);
  if (capsule.maps && typeof capsule.maps === 'object') for (const k of Object.keys(capsule.maps)) out.add(`maps:${k}`);
  return out;
}

const isLegacyFile = (buf) => hasMagic(buf, MAGIC);
module.exports = { cleanReleased, MAGIC, MAGIC2, FILES_V2, isLegacyFile, isGen, genMac, isSpaceId, isSealed, seal, open, ownerOf, sealCapsule, openCapsule, openCapsuleBytes, openCapsuleInfo, createKeystore, validKeystore, unlock, rewrapPassword, rewrapRecovery, spaceKey, markOf, CAPSULE_LISTS, capsuleFileOwners, capsuleRanged, capsuleCitesOf, cleanCites, sharePairs, capsuleIds };
