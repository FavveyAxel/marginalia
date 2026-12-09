// Marginalia — processus des secrets (utilityProcess, éphémère).
//
// Pourquoi un processus à part : une chaîne JavaScript ne s'efface pas, et tout ce qui passe par le
// processus principal (messages IPC, tampons de Chromium) y reste jusqu'à ce que la mémoire soit
// réutilisée, c'est-à-dire, en pratique, jusqu'à la fermeture de l'app. Ce processus-ci, lui, MEURT :
// à chaque verrouillage d'un espace (et au verrouillage de l'app), le processus principal le termine,
// et tout ce qu'il a vu disparaît avec lui. Il tient :
//   • les secrets saisis dans l'interface (mot de passe, clé de secours), déposés par le rendu sur un
//     canal direct (MessagePort) que le processus principal a seulement mis en relation : celui-ci ne
//     reçoit que des « poignées » opaques, jamais le secret ;
//   • la clé maîtresse des espaces (SK), tant qu'un espace est déverrouillé ;
//   • le contenu en clair des espaces : capsules et fichiers ouverts ou scellés ici, puis rendus au
//     rendu par le même canal direct. Le processus principal ne voit que du chiffré.
// Le processus principal garde toutes les décisions (quel espace est ouvert, à qui appartient un
// fichier, délais après des essais manqués) : il ne demande ici que des opérations précises. Le rendu,
// lui, ne peut que déposer un secret ou un contenu (et recevoir une poignée), et retirer ce que le
// processus principal a préparé pour lui (poignée de « retrait », transmise par le processus principal).
'use strict';

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const vault = require('./vault.cjs');
const spacesKit = require('./spaces.cjs');

const parent = process.parentPort;
const QUARANTINE = '#quarantaine'; // pseudo-espace des dossiers orphelins (jamais un id d'espace : voir isSpaceId)
let sk = null; // clé maîtresse des espaces, tant qu'un espace est ouvert
const deposits = new Map(); // poignée → secret ou contenu déposé par le rendu (chaîne ou octets)
const reveals = new Map(); // poignée → ce que le rendu viendra retirer (chaîne ou octets)
const MAX_HANDLES = 512;

const newHandle = () => crypto.randomBytes(18).toString('base64url');
const isBytes = (v) => v instanceof Uint8Array;
const asBuffer = (v) => (Buffer.isBuffer(v) ? v : isBytes(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v instanceof ArrayBuffer ? Buffer.from(v) : Buffer.from(String(v == null ? '' : v), 'utf8'));
const wipe = (v) => {
  if (isBytes(v)) v.fill(0);
};
/**
 * Octets à envoyer (au processus principal ou au rendu) : copie EXACTE, dans un ArrayBuffer à elle.
 * Un message copie tout l'ArrayBuffer sous un Buffer, et les petits Buffer de Node partagent une réserve
 * de 8 Ko (où voisinent clé maîtresse, mot de passe, contenu…) : envoyer le Buffer lui-même enverrait
 * toute la réserve. L'original est effacé.
 */
function exact(b) {
  const u = new Uint8Array(b.byteLength);
  u.set(b);
  wipe(b);
  return u;
}
function expired() {
  const e = new Error('Saisie expirée : recommencez.');
  e.code = 'MG_EXPIRED';
  return e;
}
function take(map, h) {
  if (typeof h !== 'string' || !map.has(h)) throw expired();
  const v = map.get(h);
  map.delete(h);
  return v;
}
function peek(map, h) {
  if (typeof h !== 'string' || !map.has(h)) throw expired();
  return map.get(h);
}
const takeText = (h) => {
  const v = take(deposits, h);
  if (typeof v === 'string') return v;
  const s = asBuffer(v).toString('utf8');
  wipe(v);
  return s;
};
const takeBytes = (h) => {
  const v = take(deposits, h);
  return typeof v === 'string' ? Buffer.from(v, 'utf8') : asBuffer(v);
};
function putReveal(v) {
  if (reveals.size >= MAX_HANDLES) throw new Error('Trop de contenus en attente.');
  const h = newHandle();
  reveals.set(h, v);
  return h;
}
function needSk() {
  if (!sk) {
    const e = new Error('Cet espace est verrouillé : déverrouillez-le pour accéder à son contenu.');
    e.code = 'MG_SPACE_LOCKED';
    throw e;
  }
  return sk;
}
function keepSk(k) {
  if (sk && sk !== k) sk.fill(0);
  sk = k;
  for (const c of caps.values()) {
    c.info = null; // relues avec cette clé
    c.err = null;
  }
}
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
/**
 * Contenu d'un MGLSPC1 qui est en fait une capsule d'espace (même enveloppe, même clé, sans emplacement) :
 * JSON compressé d'un contenu d'espace. Jamais pris pour un fichier (il serait lu, puis converti).
 */
function capsuleLike(plain) {
  let j;
  try {
    j = zlib.inflateRawSync(plain, { maxOutputLength: 64 * 1024 });
  } catch (e) {
    // Trop long pour être lu ici : seul le début compte.
    if (!e || e.code !== 'ERR_BUFFER_TOO_LARGE') return false;
    try {
      j = zlib.inflateRawSync(plain.subarray(0, 4096), { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    } catch {
      return false;
    }
  }
  const head = j.subarray(0, 4096).toString('latin1');
  j.fill(0);
  return /^\s*\{/.test(head) && /"(__mgl|books|drafts|wsItems|workspaces|highlights)"\s*:/.test(head);
}
/**
 * Fichier d'un espace ouvert avec sa clé. MGLSPC2 : emplacement `ctx` vérifié. MGLSPC1 (sans
 * emplacement) : accepté, sauf une capsule mise à la place d'un fichier.
 */
function openFile(k, wsId, b, ctx) {
  const plain = spacesKit.open(k, wsId, b, ctx);
  if (spacesKit.isLegacyFile(b) && capsuleLike(plain)) {
    plain.fill(0);
    const e = new Error('Fichier d’espace chiffré illisible (capsule mise à la place d’un fichier)');
    e.code = 'MG_BADKEY';
    throw e;
  }
  return plain;
}
const listOf = (set) => [...set];
const ctxOf = (c) => (typeof c === 'string' ? c : undefined);
const relKey = (rel) => String(rel).split(/[\\/]+/).filter(Boolean).join('/');
const macEq = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

// ── Capsules de TOUS les espaces chiffrés (verrouillés compris) ──
// Le processus principal tient ici une copie des capsules chiffrées de la base (spCapsules, à chaque
// changement). Avec la clé maîtresse, elles s'ouvrent toutes : seuls leur génération, la liste des
// éléments qu'elles citent et leurs sorties notées en sont gardés (jamais le contenu), pour la règle de
// sortie ci-dessous. Un espace « verrouillé » dans l'interface n'est pas déverrouillé pour autant : rien
// de son contenu n'est rendu.
const caps = new Map(); // espace → { blob, info: { gen, legacy, holds: Set, ranges: Set, released } | null, err }
/**
 * La capsule cite l'élément : elle le contient, ou l'espace le range — sauf s'il est aussi rangé dans un
 * espace ordinaire (`plain`, d'après la base commune) : il est alors commun (partage de la base, voir
 * src/lib/spaces.ts), et seule la capsule qui le contient compte.
 */
const citesId = (info, id, plain) => info.holds.has(id) || (info.ranges.has(id) && !(plain && plain.has(id)));
function capInfo(ws) {
  const c = caps.get(ws);
  if (!c) return null;
  if (!c.info && !c.err) {
    try {
      const o = spacesKit.openCapsuleInfo(needSk(), ws, c.blob);
      let parsed;
      try {
        parsed = JSON.parse(o.bytes.toString('utf8'));
      } finally {
        o.bytes.fill(0);
      }
      c.info = { gen: o.gen, legacy: !!o.legacy, holds: spacesKit.capsuleFileOwners(parsed || {}), ranges: spacesKit.capsuleRanged(parsed || {}), released: spacesKit.cleanReleased(o.released || {}) };
    } catch (e) {
      if (e && e.code === 'MG_SPACE_LOCKED') throw e;
      c.err = String((e && e.message) || e);
    }
  }
  return c;
}
/**
 * Capsule dont rien ne garantit qu'elle est la dernière écrite (null : rien à redire). `anchors` : repère
 * des générations (spaces-anchor.json, hors de la base), dont chaque entrée porte un HMAC de la clé
 * maîtresse. Suspecte : repère invalide, repère plus récent que la capsule, ou repère absent alors qu'une
 * capsule de la base a une génération (une capsule sans génération et sans repère : base d'avant la 3.63).
 */
function suspectOf(ws, anchors) {
  const c = capInfo(ws);
  if (!c || c.err) return 'illisible';
  const a = anchors && typeof anchors === 'object' ? anchors[ws] : null;
  if (a) {
    if (!spacesKit.isGen(a.n) || !macEq(spacesKit.genMac(needSk(), ws, a.n), a.mac)) return 'repère invalide';
    return a.n > c.info.gen ? 'plus ancienne' : null;
  }
  for (const w of caps.keys()) {
    const o = capInfo(w);
    if (o && o.info && o.info.gen > 0) return 'repère absent';
  }
  return null;
}
/**
 * LA règle de sortie d'un fichier scellé, en un seul endroit : rien d'autre, dans ce processus, ne rend à
 * qui que ce soit le contenu en clair d'un fichier pour qu'il soit écrit en clair, ni ne le rescelle pour
 * un autre espace. Fichier `buf` scellé par `from` (vérifié ici d'après son en-tête), à l'emplacement `ctx`
 * de l'élément `id` :
 *   • vers un autre espace `to` : la capsule de `to` cite l'élément et n'est pas suspecte ; celle de `from`
 *     n'est pas suspecte et ne cite plus l'élément (sauf retrait du chiffrement de `from`, `drop`) ;
 *   • en clair (`to` null) : AUCUNE capsule ne cite l'élément (pas même celle d'un espace verrouillé ;
 *     retrait du chiffrement : la sienne exceptée), `from` est ouvert et sa capsule n'est pas suspecte, et
 *     elle note la sortie de CE fichier (chemin et empreinte du chiffré) — sauf retrait du chiffrement ;
 *   • fichier MGLSPC1 (rien ne le lie à sa place) : seulement si la capsule de `from` cite l'élément, ou
 *     si l'élément vient de quitter `from` dans cette session (`left`) ; jamais rendu en clair sans retrait.
 * « Cite » : voir citesId (contient, ou range sans que l'élément soit aussi dans un espace ordinaire).
 * Une capsule qui cite l'élément le garde scellé, même suspecte : ce refus est dit en premier.
 * Une capsule illisible : refus. La quarantaine (`from` = QUARANTINE) n'a pas de capsule : elle passe à un
 * espace qui cite l'élément, ou en clair si aucune capsule ne le cite.
 * Rend { ok: false, code, ws } (refus, sans rien ouvrir), { ok: true } (`check`), ou le résultat.
 */
function exitRule(a) {
  const k = needSk();
  const b = asBuffer(a.buf);
  const id = a.id;
  const refuse = (code, ws) => ({ ok: false, code, ws: ws || null });
  if (!spacesKit.isSpaceId(id) || typeof a.ctx !== 'string' || !a.ctx.startsWith(id + '/')) throw new Error('Sortie : élément ou emplacement invalide');
  const from = spacesKit.ownerOf(k, b, [...caps.keys(), QUARANTINE]);
  if (!from || from !== a.from) return refuse('MG_BADKEY');
  const to = a.to || null;
  if (to !== null && (!caps.has(to) || to === from)) return refuse('MG_BADKEY', to);
  for (const w of caps.keys()) if (capInfo(w).err) return refuse('MG_CAPSULE', w);
  const common = new Set(Array.isArray(a.plain) ? a.plain : []);
  const citing = [...caps.keys()].filter((w) => citesId(capInfo(w).info, id, common));
  const legacy = spacesKit.isLegacyFile(b);
  const drop = a.drop === true && from !== QUARANTINE;
  // Une capsule qui cite l'élément le garde scellé, même suspecte (« citer pour sceller ») : dit d'abord.
  if (from !== QUARANTINE && to && citing.includes(from) && !drop) return refuse('MG_CITED', from);
  if (!to) {
    const others = citing.filter((w) => !(drop && w === from));
    if (others.length) return refuse('MG_CITED', others[0]);
  }
  if (from !== QUARANTINE) {
    if (suspectOf(from, a.anchors)) return refuse('MG_SUSPECT', from);
    if (legacy && !citing.includes(from) && a.left !== from) return refuse('MG_V1_FOREIGN', from);
  }
  if (to) {
    if (!citesId(capInfo(to).info, id, common)) return refuse('MG_NOT_CITED', to);
    if (suspectOf(to, a.anchors)) return refuse('MG_SUSPECT', to);
  } else {
    if (from !== QUARANTINE) {
      const unlocked = new Set(Array.isArray(a.unlocked) ? a.unlocked : []);
      if (!unlocked.has(from)) return refuse('MG_SPACE_LOCKED', from);
      if (!drop) {
        if (legacy) return refuse('MG_NO_RELEASE', from);
        const rec = capInfo(from).info.released[id];
        const r = relKey(a.rel);
        const h = sha256(b);
        if (!Array.isArray(rec) || !rec.some(([x, y]) => x === r && y === h)) return refuse('MG_NO_RELEASE', from);
      }
    }
  }
  if (a.check) return { ok: true };
  const plain = openFile(k, from, b, a.ctx);
  try {
    if (!to) return { ok: true, buf: exact(plain) };
    const hash = sha256(plain);
    const out = spacesKit.seal(k, to, plain, a.ctx);
    const back = spacesKit.open(k, to, out, a.ctx);
    const same = sha256(back) === hash;
    back.fill(0);
    if (!same) throw new Error('Transfert : vérification échouée');
    return { ok: true, buf: exact(out), hash };
  } finally {
    plain.fill(0);
  }
}

function checkNew(pw) {
  try {
    vault.checkNewPassword(pw);
    return null;
  } catch (e) {
    return e.message;
  }
}

// ── Opérations demandées par le processus principal ──
const ops = {
  forget() {
    if (sk) sk.fill(0);
    sk = null;
    caps.clear();
    return true;
  },
  counts() {
    return { deposits: deposits.size, reveals: reveals.size, sk: !!sk };
  },
  // Vérification d'un nouveau mot de passe (longueur), sans le consommer.
  checkNew({ h }) {
    const v = peek(deposits, h);
    const err = checkNew(typeof v === 'string' ? v : asBuffer(v).toString('utf8'));
    return err ? { ok: false, error: err } : { ok: true };
  },
  // Fin d'une opération : ce qu'elle n'a pas consommé est jeté.
  drop({ hs }) {
    for (const h of Array.isArray(hs) ? hs : []) {
      const v = deposits.get(h);
      deposits.delete(h);
      wipe(v);
    }
    return true;
  },

  // ── Espaces chiffrés : clé maîtresse ──
  async spUnlock({ h, ks }) {
    const k = await spacesKit.unlock(ks, takeText(h));
    if (!k) return { ok: false };
    keepSk(k);
    return { ok: true };
  },
  async spVerify({ h, ks }) {
    const k = await spacesKit.unlock(ks, takeText(h));
    if (!k) return { ok: false };
    k.fill(0);
    return { ok: true };
  },
  async spSetup({ h }) {
    const pw = takeText(h);
    const err = checkNew(pw);
    if (err) return { ok: false, error: err };
    const made = await spacesKit.createKeystore(pw);
    keepSk(made.sk);
    return { ok: true, ks: made.ks, rh: putReveal(made.recoveryKey) };
  },
  async spChangePassword({ h, hNew, ks }) {
    const k = await spacesKit.unlock(ks, takeText(h));
    if (!k) return { ok: false };
    try {
      return { ok: true, ks: await spacesKit.rewrapPassword(ks, k, takeText(hNew)) };
    } finally {
      if (k !== sk) k.fill(0);
    }
  },
  async spNewRecovery({ h, ks }) {
    const k = await spacesKit.unlock(ks, takeText(h));
    if (!k) return { ok: false };
    try {
      const r = spacesKit.rewrapRecovery(ks, k);
      return { ok: true, ks: r.ks, rh: putReveal(r.recoveryKey) };
    } finally {
      if (k !== sk) k.fill(0);
    }
  },
  /** Touch ID (macOS) : la clé doit passer par le trousseau du système, que seul le processus principal atteint. */
  async spExport({ h, ks }) {
    if (h === undefined) return { ok: true, sk: exact(Buffer.from(needSk())) };
    const k = await spacesKit.unlock(ks, takeText(h));
    return k ? { ok: true, sk: exact(k) } : { ok: false };
  },
  spAdopt({ sk: k }) {
    const b = Buffer.from(asBuffer(k));
    wipe(k);
    if (b.length !== 32) throw new Error('Clé inattendue');
    keepSk(b);
    return true;
  },

  // ── Capsules ──
  /**
   * `gen`, `flags`, `released`, `legacy` : génération, drapeaux et sorties authentifiés de la capsule (voir
   * spaces.cjs).
   */
  spOpenCapsule({ wsId, blob }) {
    const { bytes, gen, flags, released, legacy } = spacesKit.openCapsuleInfo(needSk(), wsId, blob);
    const json = bytes.toString('utf8');
    const parsed = JSON.parse(json); // lève : capsule illisible
    const hash = sha256(bytes);
    bytes.fill(0);
    return { hash, gen, flags, released, legacy, ids: listOf(spacesKit.capsuleIds(parsed)), fileIds: listOf(spacesKit.capsuleFileOwners(parsed)), rh: putReveal(json) };
  },
  spSealCapsule({ wsId, h, gen, flags, released }) {
    const k = needSk();
    const bytes = takeBytes(h);
    try {
      const capsule = JSON.parse(bytes.toString('utf8'));
      if (!capsule || typeof capsule !== 'object' || Array.isArray(capsule)) throw new Error('Espace invalide');
      return { hash: sha256(bytes), blob: spacesKit.sealCapsule(k, wsId, bytes, { gen, flags, released }), ids: listOf(spacesKit.capsuleIds(capsule)), fileIds: listOf(spacesKit.capsuleFileOwners(capsule)) };
    } finally {
      bytes.fill(0);
    }
  },
  /**
   * Capsule rescellée telle quelle (même contenu) avec une génération et des drapeaux nouveaux : ancien
   * format converti, conversion des fichiers notée, repère de génération rétabli. La nouvelle capsule
   * est rouverte et comparée à l'ancienne avant d'être rendue : jamais une capsule qui ne s'ouvre pas.
   */
  spResealCapsule({ wsId, blob, gen, flags, released }) {
    const k = needSk();
    const old = spacesKit.openCapsuleInfo(k, wsId, blob);
    try {
      const hash = sha256(old.bytes);
      const want = spacesKit.cleanReleased(released);
      const out = spacesKit.sealCapsule(k, wsId, old.bytes, { gen, flags, released: want });
      const back = spacesKit.openCapsuleInfo(k, wsId, out);
      const same = sha256(back.bytes) === hash && back.gen === gen && back.flags === flags && !back.legacy && JSON.stringify(back.released) === JSON.stringify(want);
      back.bytes.fill(0);
      if (!same) throw new Error('Capsule rescellée : vérification échouée');
      return { blob: out, hash };
    } finally {
      old.bytes.fill(0);
    }
  },
  /** Repères de génération : [[wsId, gen], …] → HMAC de chacun (voir spacesKit.genMac). */
  spGenMac({ pairs }) {
    const k = needSk();
    return (Array.isArray(pairs) ? pairs : []).map((p) => (Array.isArray(p) && spacesKit.isSpaceId(p[0]) && spacesKit.isGen(p[1]) ? spacesKit.genMac(k, p[0], p[1]) : null));
  },

  // ── Fichiers d'un espace ──
  spOwnerOf({ head, wsIds }) {
    return spacesKit.ownerOf(needSk(), asBuffer(head), Array.isArray(wsIds) ? wsIds : []);
  },
  /**
   * Fichier ouvert pour le rendu (retrait par poignée), pour être LU. Un fichier qui quitte son espace
   * (en clair ou vers un autre espace) ne sort que par spExit.
   */
  spOpenFile({ wsId, buf, ctx }) {
    const plain = openFile(needSk(), wsId, asBuffer(buf), ctxOf(ctx));
    return { rh: putReveal(plain) };
  },
  /** Capsules chiffrées de la base : `set` (espace → capsule) remplacées, `gone` retirées. */
  spCapsules({ set, gone }) {
    for (const ws of Array.isArray(gone) ? gone : []) caps.delete(ws);
    for (const [ws, blob] of Object.entries(set && typeof set === 'object' ? set : {})) {
      if (spacesKit.isSpaceId(ws) && typeof blob === 'string') caps.set(ws, { blob, info: null, err: null });
    }
    return caps.size;
  },
  /** Espaces dont la capsule cite chacun des éléments `ids` (verrouillés compris) ; capsule illisible : `bad`. */
  spCiting({ ids, plain }) {
    const pl = new Set(Array.isArray(plain) ? plain : []);
    const out = {};
    const bad = [];
    for (const w of caps.keys()) if (capInfo(w).err) bad.push(w);
    for (const id of Array.isArray(ids) ? ids : []) out[id] = [...caps.keys()].filter((w) => !bad.includes(w) && citesId(capInfo(w).info, id, pl));
    return { citing: out, bad };
  },
  /** État de chaque capsule (génération, suspecte ou non : voir suspectOf), sans rien de son contenu. */
  spCapsuleStates({ anchors }) {
    const out = {};
    for (const w of caps.keys()) {
      const c = capInfo(w);
      out[w] = c.err ? { err: true, suspect: 'illisible' } : { gen: c.info.gen, legacy: c.info.legacy, suspect: suspectOf(w, anchors) };
    }
    return out;
  },
  /** Sortie d'un fichier scellé (en clair, ou vers un autre espace) : voir exitRule, seul chemin. */
  spExit(a) {
    return exitRule(a && typeof a === 'object' ? a : {});
  },
  /** Scelle un contenu déposé par le rendu (`h`) ou confié par le processus principal (`buf` : contenu qui ENTRE dans l'espace). */
  spSealFile({ wsId, h, buf, ctx }) {
    const plain = h !== undefined ? takeBytes(h) : asBuffer(buf);
    try {
      return exact(spacesKit.seal(needSk(), wsId, plain, ctxOf(ctx)));
    } finally {
      plain.fill(0);
    }
  },
  /**
   * Conversion d'un fichier MGLSPC1 (3.59) en MGLSPC2 (emplacement `ctx` authentifié) : le fichier
   * converti est rouvert et comparé à l'original avant d'être rendu. `hash` : empreinte du contenu en
   * clair, que le processus principal compare à celle du fichier relu sur le disque (spFileHash).
   * Rien ne lie un MGLSPC1 à sa place : converti (lié à cette place) seulement si la capsule de l'espace
   * cite l'élément, ou s'il vient d'en sortir dans cette session (`left`).
   */
  spUpgradeFile({ wsId, buf, ctx, left }) {
    const k = needSk();
    const b = asBuffer(buf);
    if (!spacesKit.isLegacyFile(b) || typeof ctx !== 'string') throw new Error('Conversion : fichier inattendu');
    const id = ctx.slice(0, ctx.indexOf('/'));
    const c = capInfo(wsId);
    if (!c || c.err || (!citesId(c.info, id, null) && left !== wsId)) {
      const e = new Error('Ancien fichier chiffré (format d’avant la 3.63) d’un autre document : pas converti.');
      e.code = 'MG_V1_FOREIGN';
      throw e;
    }
    const plain = openFile(k, wsId, b);
    try {
      const hash = sha256(plain);
      const out = spacesKit.seal(k, wsId, plain, ctx);
      const back = spacesKit.open(k, wsId, out, ctx);
      const same = sha256(back) === hash;
      back.fill(0);
      if (!same) throw new Error('Conversion : vérification échouée');
      return { buf: exact(out), hash };
    } finally {
      plain.fill(0);
    }
  },
  /** Empreinte du contenu d'un fichier MGLSPC2 de l'espace (vérification après écriture). */
  spFileHash({ wsId, buf, ctx }) {
    const b = asBuffer(buf);
    if (spacesKit.isLegacyFile(b) || typeof ctx !== 'string') throw new Error('Fichier inattendu');
    const plain = spacesKit.open(needSk(), wsId, b, ctx);
    try {
      return sha256(plain);
    } finally {
      plain.fill(0);
    }
  },
  /** Marque publique (en-tête des fichiers, ne révèle ni la clé ni l'id) d'un espace ou de la quarantaine. */
  spMarkOf({ wsId }) {
    if (wsId !== QUARANTINE && !spacesKit.isSpaceId(wsId)) throw new Error('Marque refusée');
    return exact(spacesKit.markOf(needSk(), wsId));
  },
  /** Contenu déposé pour un fichier qui n'appartient finalement à aucun espace (commun). */
  spTake({ h }) {
    return exact(takeBytes(h));
  },

  // ── Verrouillage de l'app (vault.cjs) ──
  async vUnwrap({ h, w, recovery, idOnly }) {
    const s = takeText(h);
    let k = null;
    if (recovery) {
      if (!vault.looksLikeRecoveryKey(s)) return { ok: false, notRecovery: true };
      k = vault.unwrapWithRecovery(s, w);
    } else k = await vault.unwrapWithPassword(s, w);
    if (!k) return { ok: false };
    const keyId = vault.keyId(k);
    if (idOnly) {
      k.fill(0);
      return { ok: true, keyId };
    }
    return { ok: true, keyId, key: exact(k) };
  },
  async vWrap({ h, key }) {
    const pw = takeText(h);
    const err = checkNew(pw);
    if (err) return { ok: false, error: err };
    const k = Buffer.from(asBuffer(key));
    wipe(key);
    try {
      return { ok: true, envelope: await vault.wrapWithPassword(pw, k) };
    } finally {
      k.fill(0);
    }
  },
};

// ── Canal direct avec le rendu : dépôt et retrait seulement ──
function serveRenderer(port) {
  port.on('message', (e) => {
    const m = e.data || {};
    const reply = (r) => {
      try {
        port.postMessage({ id: m.id, ...r });
      } catch {
        /* rendu parti */
      }
    };
    try {
      if (m.op === 'deposit') {
        if (deposits.size >= MAX_HANDLES) throw new Error('Trop de saisies en attente.');
        const v = m.v;
        if (typeof v !== 'string' && !isBytes(v) && !(v instanceof ArrayBuffer)) throw new Error('Saisie invalide');
        const h = newHandle();
        deposits.set(h, v instanceof ArrayBuffer ? new Uint8Array(v) : v);
        // Le processus principal ne termine pas ce processus tant qu'une saisie attend d'être utilisée
        // (prévenu AVANT que le rendu ait la poignée, donc avant qu'il puisse s'en servir).
        parent.postMessage({ evt: 'deposits', deposits: deposits.size });
        reply({ ok: true, v: h });
      } else if (m.op === 'reveal') {
        const v = take(reveals, m.h);
        reply({ ok: true, v: typeof v === 'string' ? v : exact(v) });
        parent.postMessage({ evt: 'reveals', reveals: reveals.size });
      } else throw new Error('Opération inconnue');
    } catch (err) {
      reply({ ok: false, error: String((err && err.message) || err) });
    }
  });
  port.start();
}

// ── Passage de la clé maîtresse au processus suivant (un espace se verrouille, d'autres restent ouverts) ──
// Les deux processus des secrets se parlent directement : la clé ne passe pas par le processus principal.
function handoffOut(port) {
  return new Promise((resolve) => {
    port.on('message', () => {
      if (sk) sk.fill(0);
      sk = null;
      resolve(true);
    });
    port.start();
    port.postMessage({ sk: sk ? new Uint8Array(sk) : null });
  });
}
function handoffIn(port) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('passage de la clé : délai dépassé')), 10000);
    port.on('message', (e) => {
      clearTimeout(t);
      const k = e.data && e.data.sk;
      if (k && k.length === 32) keepSk(Buffer.from(k));
      wipe(k);
      port.postMessage({ ok: true });
      resolve(!!sk);
    });
    port.start();
  });
}

parent.on('message', async (e) => {
  const m = e.data || {};
  if (m.op === 'port') {
    if (e.ports && e.ports[0]) serveRenderer(e.ports[0]);
    return;
  }
  const reply = (r) => parent.postMessage({ id: m.id, reveals: reveals.size, deposits: deposits.size, ...r });
  try {
    let r;
    if (m.op === 'handoffOut') r = await handoffOut(e.ports[0]);
    else if (m.op === 'handoffIn') r = await handoffIn(e.ports[0]);
    else {
      const fn = Object.prototype.hasOwnProperty.call(ops, m.op) ? ops[m.op] : null;
      if (!fn) throw new Error('Opération inconnue');
      r = await fn(m.args && typeof m.args === 'object' ? m.args : {});
    }
    reply({ ok: true, r });
  } catch (err) {
    reply({ ok: false, error: String((err && err.message) || err), code: err && err.code });
  }
});
