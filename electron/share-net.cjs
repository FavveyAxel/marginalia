// ─────────────────────────────────────────────────────────────
// Partage entre deux Marginalia par le réseau local, avec un code de 12 caractères (« ABCD-EFGH-JKMN »).
//
// L'ordinateur qui envoie ouvre une session (serveur HTTP sur le port 47802, ou un port libre ;
// réponse à la découverte UDP sur le port 47803) et affiche un code. Celui qui reçoit saisit le code :
// il cherche l'envoi sur le réseau local (diffusion UDP, ou adresse « 192.168.1.20:47802 » saisie à la
// main si la diffusion est bloquée), prouve qu'il connaît le code, voit le titre et la taille, puis
// l'expéditeur accepte la demande et le paquet passe, chiffré. Le paquet est opaque pour ce module
// (son format est défini ailleurs, src/features/share) : ici, on transporte des octets.
//
// Réseau local d'abord : seules les adresses du réseau local (privées, lien local, boucle locale ;
// isLocalAddress de wifi.cjs) sont contactées ou acceptées en TCP. Par Internet (réglage, activé par
// défaut) : le même protocole passe par des flux iroh pair à pair (collab-iroh.cjs, usage « share ») ;
// l'envoi est retrouvé grâce au même code, sans serveur à nous. Le code ne vaut que deux minutes.
// Ces connexions partent du processus principal (Node), pas du rendu : le blocage des requêtes
// sortantes du rendu (session.webRequest, main.cjs) reste entier.
//
// Le code (version 2 du protocole) : 12 signes tirés au hasard (crypto.randomInt) dans un alphabet de
// 31 signes sans confusion possible (chiffres 2 à 9, lettres sauf I, L et O : ni 0/O, ni 1/I/l), soit
// 31^12 ≈ 2^59,4 possibilités. Affiché en trois groupes de 4 ; saisi sans tenir compte de la casse, avec
// ou sans tirets ni espaces (parseCode). Le même code sert sur le réseau local et par Internet.
// Pourquoi si long : tout ce qui entre dans la preuve passe en clair sur le réseau local ; une poignée de
// main captée (simple écoute du Wi-Fi) permet donc d'éprouver des codes hors ligne, à un scrypt par
// essai. Avec l'ancien code à 6 chiffres (10^6 possibilités, protocole v1), c'était une affaire
// d'heures ; avec 2^59,4 possibilités à ≈ 0,3 s de scrypt par essai, des milliards d'années-cœur, pour
// un code qui expire en deux minutes. Les primitives n'ont pas changé (scrypt, HKDF, X25519, AES-GCM).
// Le protocole v1 (routes /mg-share/v1/, découverte v: 1) n'existe plus : aucun code à 6 chiffres n'est
// accepté, aucun retour à l'ancien protocole n'est possible. Un ancien Marginalia qui cherche sur le
// réseau est seulement signalé (événement « old-peer » : « mettez à jour Marginalia des deux côtés »).
//
// Protocole (version 2) :
//  1. Découverte. Le destinataire diffuse { mg: 'share?', v: 2 } (UDP 47803) sur l'adresse de diffusion
//     de chaque interface du réseau local et sur 255.255.255.255. Chaque émetteur répond
//     { mg: 'share!', v: 2, id, port, salt } : identifiant de session aléatoire (opaque), port HTTP et
//     sel. Ni le code ni rien qui en dérive ne circule dans la découverte.
//     Saisie de secours : GET /mg-share/v2/hello sur « adresse:port » donne la même réponse.
//  2. Clé du code. Chaque côté calcule Kc = scrypt(code, sel, N = 2^17, r = 8, p = 1) : 128 Mo de
//     mémoire par essai. Mesuré dans le conteneur de test : 420 à 475 ms avec Node 22 (OpenSSL),
//     ≈ 1 s dans le processus principal d'Electron 33 (BoringSSL) ; calcul asynchrone (fil de travail),
//     l'interface ne gèle pas. De Kc dérivent (HKDF-SHA256) une clé d'indice, une clé de preuve et une
//     clé de mélange.
//  3. Ouverture. POST /open { id, n } → { hs, challenge, eph, hint } : défi aléatoire de 32 octets, clé
//     publique X25519 éphémère de l'émetteur, et un indice de 4 bits (HMAC(clé d'indice, n)). L'indice
//     sert à ne pas présenter de preuve à un AUTRE envoi du même réseau (sinon un destinataire
//     consommerait les essais d'un voisin). Seul le « n » canonique de l'envoi (canonicalN) est accepté :
//     l'indice est fixe et ne livre que 4 bits en tout sur le code (il en reste ≈ 55,4 à chercher, à un
//     scrypt par essai). Tout autre « n » est refusé (400), sans indice.
//     Ouverture sans état : « hs » est un jeton authentifié (HMAC sous une clé de session) d'où se
//     recalculent défi et clé éphémère ; aucune table à remplir : une inondation de /open ne prive
//     personne de défi (elle coûte un HMAC et une clé X25519 par requête).
//     Les requêtes dont l'en-tête Host n'est pas une adresse IP sont refusées (DNS rebinding).
//  4. Preuve. POST /prove { hs, eph, proof, dev } : clé X25519 éphémère du destinataire,
//     proof = HMAC(clé de preuve, transcription : id, sel, défi, deux clés publiques), nom d'appareil
//     chiffré. Comparaison à temps constant ; débit des preuves fausses borné par provenance et au
//     total (rateGate : 100 par seconde en tout au plus), la session reste ouverte. Preuve juste : la
//     session passe en « demande en attente » (une seule à la fois), l'émetteur voit l'appareil et
//     l'adresse ; la réponse contient les métadonnées (titre, compteurs, taille) CHIFFRÉES.
//  5. Accord. Le paquet ne part qu'après accept() de l'émetteur ; un refus ou 2 minutes sans réponse
//     ferment la demande (le destinataire reçoit « L’envoi a été refusé » / « … n’a pas répondu »).
//  6. Transfert. GET /data (en-tête x-mg-auth = HMAC de la clé de session) : trames AES-256-GCM de
//     1 Mo au plus (compteur dans le nonce, rang, dernière trame et taille totale dans les données
//     authentifiées : ni réordonnancement, ni troncature, ni ajout possibles), lues et vérifiées au fil
//     de l'eau. POST /done (HMAC) confirme la réception ; la session se ferme.
//  Clés de session : HKDF(X25519(éphémères) ‖ clé de mélange du code, transcription). Il faut donc à
//  la fois le code ET une clé éphémère privée : écouter le réseau ne suffit pas à déchiffrer le paquet,
//  même si l'on retrouvait le code plus tard.
//
// Ce qu'un observateur du réseau local peut encore voir : que deux adresses échangent (découverte
// UDP, puis connexion HTTP sur 47802), les horaires, la taille approximative du paquet (volume
// chiffré : la dernière trame est complétée à 64 Ko, les petits messages à 256 octets), l'identifiant
// de session aléatoire, le sel, les clés publiques éphémères, l'indice de 4 bits et le nombre
// d'essais (taille et rythme des requêtes). Pas de TLS : le chiffrement est celui décrit ci-dessus.
// Ce qu'il ne peut pas voir : le code, le titre, les compteurs, la taille exacte, le nom des appareils,
// le contenu du paquet. Il ne peut pas non plus le déchiffrer plus tard (clés éphémères).
//
// Limites, honnêtement :
//  - en ligne, 5 essais par seconde au plus (≤ 2^-36,7 de réussite par jour) ; hors ligne (poignée de main captée, ou faux émetteur actif qui
//    répond à la découverte et obtient une preuve), ≈ 2^59 scrypt : hors de portée. Un PAKE n'est plus
//    nécessaire pour cela ; il le redeviendrait si le code était raccourci (chaque signe retiré divise
//    la recherche par 31) ;
//  - l'émetteur faux est démasqué au déchiffrement des métadonnées (il n'a pas le code), mais la
//    preuve est déjà partie ;
//  - IPv4 seulement ; la diffusion peut être bloquée (Wi-Fi d'école, isolation des clients) : il
//    reste la saisie « adresse:port ».
// ─────────────────────────────────────────────────────────────
'use strict';

const http = require('node:http');
const dgram = require('node:dgram');
const os = require('node:os');
const crypto = require('node:crypto');
const { isLocalAddress, lanAddresses, hostHeaderOk, guardConnections } = require('./wifi.cjs');

const HTTP_PORT = 47802;
const UDP_PORT = 47803;
const CODE_TTL_MS = 2 * 60 * 1000; // deux minutes (marge pour un réseau lent) : une demande déjà faite va au bout (accord, transfert)
const REQUEST_TTL_MS = 2 * 60 * 1000; // l'émetteur a 2 minutes pour accepter une demande
const TOMB_MS = 2 * 60 * 1000; // après expiration : on répond encore « expiré » 2 minutes
const MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 Go
const CHUNK = 1024 * 1024;
const PAD = 64 * 1024; // la dernière trame est complétée à 64 Ko : la taille exacte ne se lit pas au volume
const MAX_META = 16 * 1024;
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const PREFIX = '/mg-share/v2/';
const PROTO = 2; // version de la découverte et des routes
const OLD_PREFIX = '/mg-share/v1/'; // ancien protocole (code à 6 chiffres) : seulement reconnu, pour le signaler
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');

// ── Code de 12 caractères (envoi d'une copie et travail à plusieurs, réseau local et Internet) ──
// Même alphabet et même découpage dans le rendu (src/lib/shareCode.ts ; scripts/test-share-code.mjs
// vérifie qu'ils ne divergent pas).
/** 31 signes : chiffres 2 à 9 et lettres sauf I, L, O (ni 0/O, ni 1/I/l à confondre). */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LEN = 12;
/** Bits du code : 12 × log2(31) ≈ 59,4. */
const CODE_BITS = CODE_LEN * Math.log2(CODE_ALPHABET.length);
const CODE_MSG = {
  format: 'Le code compte 12 caractères, par exemple « ABCD-EFGH-JKMN ».',
  oldCode: 'Ce code à 6 chiffres vient d’une ancienne version de Marginalia : les codes comptent maintenant 12 caractères (par exemple « ABCD-EFGH-JKMN »). Mettez à jour Marginalia des deux côtés, puis demandez un nouveau code.',
  badChars: 'Code invalide : un code ne contient jamais 0, 1, O, I ni L. Vérifiez la saisie.',
  oldPeer: 'L’autre ordinateur a une ancienne version de Marginalia, qui ne connaît pas les codes de 12 caractères : mettez à jour Marginalia des deux côtés.',
};
/** Nouveau code : 12 signes uniformes (générateur cryptographique, sans biais). */
function newCode() {
  let c = '';
  for (let i = 0; i < CODE_LEN; i++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return c;
}
/** « ABCDEFGHJKMN » → « ABCD-EFGH-JKMN ». */
const groupCode = (c) => (String(c).match(/.{1,4}/g) || []).join('-');
/**
 * Saisie → code canonique (12 signes, majuscules, sans séparateur) : { code } ; sinon { error } :
 * 'old' (6 chiffres : ancien format, jamais accepté), 'chars' (0, 1, O, I ou L), 'format' (autre).
 */
function parseCode(input) {
  // Invisibles d'un copier-coller retirés, séparateurs ignorés ; tout autre caractère hors ASCII refusé
  // AVANT la mise en majuscules (« ſ » → « S », « ﬀ » → « FF ») : comme le champ (src/lib/shareCode.ts).
  const text = String(input ?? '').replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '');
  const bare = text.replace(/[\s\-_.·–—]/g, '');
  const raw = bare.toUpperCase();
  if (/^\d{6}$/.test(raw)) return { error: 'old' };
  // Pleine chasse (espace idéographique compris) : refusé comme le champ de saisie.
  if (/[\uFF01-\uFF5E\u3000]/.test(text) || /[^0-9A-Za-z]/.test(bare)) return { error: 'format' };
  if (raw.length === CODE_LEN && /^[0-9A-Z]+$/.test(raw) && /[01OIL]/.test(raw)) return { error: 'chars' };
  if (raw.length !== CODE_LEN || ![...raw].every((ch) => CODE_ALPHABET.includes(ch))) return { error: 'format' };
  return { code: raw };
}

// Messages montrés à l'utilisateur (le rendu retire le préfixe « Error invoking remote method »).
const MSG = {
  format: CODE_MSG.format,
  oldCode: CODE_MSG.oldCode,
  badChars: CODE_MSG.badChars,
  oldPeer: CODE_MSG.oldPeer,
  busyProofs: 'L’ordinateur qui envoie reçoit trop de codes faux en ce moment : réessayez dans un instant.',
  netFull: 'L’envoi est trouvé par Internet, mais il reçoit trop de connexions en ce moment : réessayez dans un instant.',
  wait: (n) => `Trop de codes faux depuis cet ordinateur : patientez ${n} s avant de réessayer.`,
  notFound: 'Aucun envoi trouvé avec ce code sur ce réseau. Vérifiez le code et que les deux ordinateurs sont sur le même Wi-Fi ; sinon, saisissez l’adresse affichée par l’expéditeur.',
  notFoundAnywhere: 'Aucun envoi trouvé avec ce code, ni sur ce réseau ni par Internet. Vérifiez le code (il n’est valable que deux minutes).',
  badCode: (n) => `Code incorrect${n > 0 ? ` (encore ${n} essai${n > 1 ? 's' : ''})` : ''}.`,
  expired: 'Code expiré : demandez un nouveau code à l’expéditeur.',
  // Réponse d'un envoi déjà fermé (pierre tombale) : plus aucune fermeture pour « trop d'essais ».
  tries: 'Cet envoi est fermé : demandez un nouveau code à l’expéditeur.',
  busy: 'L’expéditeur examine déjà une autre demande ; réessayez dans un instant.',
  locked: 'Marginalia est verrouillée sur l’ordinateur qui envoie.',
  address: 'Adresse invalide : saisissez par exemple « 192.168.1.20:47802 ».',
  notLocal: 'Cette adresse n’est pas sur le réseau local : Marginalia ne passe jamais par Internet.',
  unreachable: 'L’ordinateur indiqué ne répond pas. Vérifiez l’adresse et que la fenêtre d’envoi est toujours ouverte.',
  // L'envoi a été trouvé (son indice correspond au code), mais la connexion de la preuve a été refusée ou
  // coupée (trop de connexions, réseau) : ce n'est pas « aucun envoi avec ce code ».
  refused: 'L’envoi a été trouvé, mais l’ordinateur qui envoie n’a pas pu répondre (trop de connexions en ce moment, ou réseau coupé) : réessayez dans un instant.',
  // Aucun envoi confirmé, et un ordinateur n'a pas répondu à l'ouverture (on ne sait pas si c'était le bon) :
  // rien n'a été trouvé, mais on ne peut pas non plus affirmer que le code est faux.
  notConfirmed: 'Aucun envoi trouvé avec ce code pour l’instant : un ordinateur du réseau n’a pas répondu. Vérifiez le code, ou réessayez dans un instant.',
  rejected: 'L’envoi a été refusé.',
  noAnswer: 'L’expéditeur n’a pas répondu à temps : relancez la recherche avec le code.',
  ticket: 'Cette demande n’est plus valable : relancez la recherche avec le code.',
  interrupted: 'Le transfert a été interrompu. Relancez la réception.',
  corrupt: 'Données altérées pendant le transfert : réception annulée.',
  impostor: 'Réponse invalide : l’ordinateur trouvé ne connaît pas ce code.',
  tooBig: 'Envoi trop volumineux (2 Go au plus).',
  closed: 'L’envoi a été fermé sur l’ordinateur qui envoie.',
  cancelled: 'Réception annulée.',
};
function shareError(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra || {});
}

// ── Briques cryptographiques ──
const b64 = (b) => Buffer.from(b).toString('base64url');
/** base64url → Buffer, longueur exacte exigée ; null si invalide. */
function unb64(s, len) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s) || s.length > 4 * MAX_META) return null;
  const b = Buffer.from(s, 'base64url');
  return len == null || b.length === len ? b : null;
}
const hkdf = (ikm, salt, info, len = 32) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from(info), len));
const hmac = (key, ...parts) => {
  const h = crypto.createHmac('sha256', key);
  for (const p of parts) h.update(p);
  return h.digest();
};
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
/** Transcription de la poignée de main : chaque élément préfixé de sa longueur. */
function transcript(...parts) {
  const h = crypto.createHash('sha256').update('mg-share v2');
  for (const p of parts) h.update(u32(p.length)).update(p);
  return h.digest();
}

/** Kc = scrypt(code, sel) puis clés d'indice, de preuve et de mélange (asynchrone : fil de travail). */
function codeKeys(code, salt, cost = SCRYPT) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(Buffer.from(code, 'utf8'), salt, 32, cost, (err, kc) => {
      if (err) return reject(err);
      resolve({ hint: hkdf(kc, salt, 'mg-share v2 hint'), auth: hkdf(kc, salt, 'mg-share v2 auth'), mix: hkdf(kc, salt, 'mg-share v2 mix') });
      kc.fill(0);
    });
  });
}
const hintOf = (keys, id, n) => hmac(keys.hint, 'hint', id, n)[0] & 0x0f;
// Valeur « n » canonique de l'envoi : l'indice est toujours le même pour un envoi et ne livre que 4 bits
// en tout sur le code. Protocole v2 : aucun autre « n » n'est accepté (chacun livrerait 4 bits de plus).
const canonicalN = (id) => crypto.createHash('sha256').update('mg-share v2 n').update(id).digest().subarray(0, 16);
// Défis de /open SANS ÉTAT (protocole v2). Rien n'est gardé à l'ouverture : « hs » est un jeton
// authentifié — nonce aléatoire (16 octets), heure d'émission (8), étiquette HMAC (16) sous une clé tirée
// au hasard pour la session (jamais transmise) et liée à l'identifiant de session. Le défi et la clé X25519
// éphémère de l'émetteur se recalculent du nonce (HMAC sous la même clé) au moment de la preuve. Il n'y a
// donc aucune table à remplir : une inondation de /open ne coûte qu'un HMAC et une clé X25519 par requête
// et ne prive aucun autre destinataire de défi. Expiration : HS_TTL_MS, à l'horloge monotone du processus
// (un changement d'heure du système ne prolonge ni n'abrège un jeton ; la clé ne vit qu'en mémoire, un
// jeton ne survit donc jamais au processus). Rejeu : un jeton ne sert qu'à UNE preuve
// vérifiée (nonces consommés gardés jusqu'à leur expiration ; une preuve n'est vérifiée qu'après le
// contrôle de débit (rateGate), donc au plus PROOF_RATE.global.cap + PROOF_RATE.global.perSec × 60 nonces
// faux, plus les preuves justes, qui demandent le code). reset() change la clé : tous les jetons
// tombent (nouveau code, fin de session).
// Compromis accepté : la clé éphémère de l'émetteur se déduit de la clé de session et du nonce, sans
// table. Qui lirait la mémoire du processus pendant la session pourrait donc recalculer les clés
// éphémères des échanges de cette session (pas de confidentialité persistante À L'INTÉRIEUR d'une
// session) ; la clé change à chaque nouveau code et disparaît avec la session.
const HS_TTL_MS = 60000;
/** Horloge monotone (ms) des jetons de défi. */
const hsNow = () => Math.floor(performance.now());
const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
function handshakeTokens() {
  let key = crypto.randomBytes(32);
  const used = new Map(); // nonce (base64url) → heure d'émission
  const derive = (id, nonce) => {
    const challenge = hmac(key, 'mg-share v2 hs challenge', id, nonce);
    const privateKey = crypto.createPrivateKey({ key: Buffer.concat([X25519_PKCS8, hmac(key, 'mg-share v2 hs eph', id, nonce)]), format: 'der', type: 'pkcs8' });
    return { challenge, eph: { privateKey, pub: crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).subarray(-32) } };
  };
  const tagOf = (id, nonce, at) => hmac(key, 'mg-share v2 hs', id, nonce, at).subarray(0, 16);
  return {
    /** Nouveau défi : { hs, challenge, eph }. */
    issue(id, now = hsNow()) {
      const nonce = crypto.randomBytes(16);
      const at = u64(now);
      return { hs: b64(Buffer.concat([nonce, at, tagOf(id, nonce, at)])), ...derive(id, nonce) };
    },
    /** Jeton authentique, en cours de validité et pas encore consommé : { nonce, challenge, eph } ; sinon null. */
    check(id, hs, now = hsNow()) {
      const raw = unb64(hs, 40);
      if (!raw) return null;
      const nonce = raw.subarray(0, 16);
      const at = raw.subarray(16, 24);
      if (!crypto.timingSafeEqual(raw.subarray(24), tagOf(id, nonce, at))) return null;
      const t = Number(at.readBigUInt64BE());
      if (t > now || now - t > HS_TTL_MS) return null;
      if (used.has(b64(nonce))) return null;
      return { nonce, at: t, ...derive(id, nonce) };
    },
    /** Le jeton a servi à une preuve vérifiée : plus jamais accepté. */
    consume(h, now = hsNow()) {
      for (const [k, t] of used) if (now - t > HS_TTL_MS) used.delete(k);
      used.set(b64(h.nonce), h.at);
    },
    reset() {
      key = crypto.randomBytes(32);
      used.clear();
    },
    /** Tests : nonces consommés gardés. */
    size: () => used.size,
  };
}
// Preuves fausses : plus de fermeture après N essais (elle ne servait plus qu'à fermer l'envoi ou le code
// à n'importe qui sur le réseau, sans le code). À la place, un débit borné AVANT toute vérification :
// par provenance (adresse IP, ou identifiant iroh) et au total, en seaux à jetons ; seule une preuve
// fausse consomme un jeton. Borne (valeurs par défaut) : 100 preuves vérifiées par seconde en tout au
// plus (rafale de 200) ⇒ ≤ 8 640 200 essais par jour et par envoi ou session ; chacun teste UN code parmi
// les 31^12 / 16 ≈ 2^55,45 compatibles avec l'indice ⇒ probabilité de réussite ≤ 2^-32,4 ≈ 2·10^-10 par
// jour (≤ 7·10^-8 par an), et chaque code est remplacé bien avant (2 min pour un envoi : ≤ 12 200 essais,
// 2^-41,9 ; 10 min en séance : ≤ 60 200 essais, 2^-39,6).
// Risque résiduel : le seau global est vérifié AVANT la preuve, pour tout le monde. Qui le vide bloque
// aussi les codes justes (« busy », le destinataire réessaie) tant qu'il continue : il faut pour cela
// 100 preuves fausses par seconde, soit environ 1 000 adresses du réseau local (0,1 par seconde chacune
// après la rafale de 3), ou des pairs Internet qui connaissent déjà le code. Le code ne se ferme jamais.
// Mesuré (scripts de revue) : 60 adresses, aucun effet ; 300 adresses en connexions gardées ouvertes,
// les destinataires passent mais en 6 à 9 s ; 1 200 adresses saturent déjà les connexions et le
// processeur (destinataires « injoignable ») avant même de vider le seau : à cette échelle, le réseau
// local est perdu de toute façon.
const PROOF_RATE = { perSource: { cap: 3, perSec: 0.1 }, global: { cap: 200, perSec: 100 } };
/**
 * Seaux à jetons des preuves fausses. wait(src) : 0 si une preuve peut être vérifiée maintenant, sinon
 * { retryIn (s), scope: 'source' | 'all' } ; charge(src) après une preuve fausse.
 * `perSource: null` : pas de limite par provenance (tests).
 */
function rateGate({ perSource = PROOF_RATE.perSource, global = PROOF_RATE.global } = {}) {
  const buckets = new Map(); // provenance → { t, at }
  const all = { t: global.cap, at: Date.now() };
  const fill = (b, spec, now) => {
    b.t = Math.min(spec.cap, b.t + ((now - b.at) / 1000) * spec.perSec);
    b.at = now;
  };
  const left = (b, spec) => Math.max(1, Math.ceil((1 - b.t) / spec.perSec));
  return {
    wait(src, now = Date.now()) {
      fill(all, global, now);
      const b = perSource && buckets.get(src);
      if (b) fill(b, perSource, now);
      if (b && b.t < 1) return { retryIn: left(b, perSource), scope: 'source' };
      if (all.t < 1) return { retryIn: left(all, global), scope: 'all' };
      return 0;
    },
    charge(src, now = Date.now()) {
      fill(all, global, now);
      all.t -= 1;
      if (!perSource) return;
      let b = buckets.get(src);
      if (!b) buckets.set(src, (b = { t: perSource.cap, at: now }));
      fill(b, perSource, now);
      b.t -= 1;
      // Seaux redevenus pleins : oubliés (au plus quelques centaines vivants, débit global oblige).
      if (buckets.size > 512) for (const [k, x] of buckets) if ((fill(x, perSource, now), x.t >= perSource.cap)) buckets.delete(k);
    },
    reset() {
      buckets.clear();
      all.t = global.cap;
      all.at = Date.now();
    },
  };
}
/** Débit des preuves d'après les options : o.rate ({ perSource, global }) ; o.waitMs (attente après un code faux, 0 = aucune). */
function proofRate(o, base = PROOF_RATE) {
  const r = { perSource: base.perSource, global: base.global, ...(o.rate || {}) };
  if (o.waitMs != null && !(o.rate && 'perSource' in o.rate)) r.perSource = o.waitMs > 0 ? { cap: 1, perSec: 1000 / o.waitMs } : null;
  return r;
}
// Offres de découverte retenues (chacune coûte un scrypt de 128 Mo au destinataire).
const MAX_OFFERS = 8;
// Preuve refusée faute de jetons pour tout le monde (« wait », scope « all », sous inondation) : nouvelles
// tentatives du destinataire, au rythme indiqué par l'émetteur (10 s au plus chacune).
const PROVE_RETRIES = 3;

function x25519() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return { privateKey, pub: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32) };
}
function x25519Shared(privateKey, rawPub) {
  const publicKey = crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI, rawPub]), type: 'spki', format: 'der' });
  const shared = crypto.diffieHellman({ privateKey, publicKey });
  // Point de petit ordre (clé publique piégée) : secret nul, refusé.
  if (shared.every((x) => x === 0)) throw new Error('clé publique invalide');
  return shared;
}
/** Clés de session : émetteur → destinataire (métadonnées, paquet), destinataire → émetteur (nom), MAC. */
function sessionKeys(keys, shared, T) {
  const k = hkdf(Buffer.concat([shared, keys.mix]), T, 'mg-share v2 session', 96);
  return { s2r: k.subarray(0, 32), r2s: k.subarray(32, 64), mac: k.subarray(64, 96) };
}
const nonceOf = (label, i) => Buffer.concat([Buffer.from(label, 'ascii'), u64(i)]); // 4 + 8 octets
/** Petit message chiffré : base64url(chiffré ‖ étiquette GCM) ; JSON complété d'espaces à 256 octets
 *  près, pour que la longueur du titre ou du nom ne se devine pas à celle du message. */
function seal(key, label, obj) {
  const c = crypto.createCipheriv('aes-256-gcm', key, nonceOf(label, 0));
  c.setAAD(Buffer.from(label));
  const raw = Buffer.from(JSON.stringify(obj), 'utf8');
  const padded = Buffer.alloc(Math.ceil((raw.length + 1) / 256) * 256, 0x20);
  raw.copy(padded);
  const ct = Buffer.concat([c.update(padded), c.final()]);
  return b64(Buffer.concat([ct, c.getAuthTag()]));
}
function unseal(key, label, s) {
  const b = unb64(s);
  if (!b || b.length < 17) throw new Error('boîte invalide');
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonceOf(label, 0));
  d.setAAD(Buffer.from(label));
  d.setAuthTag(b.subarray(-16));
  return JSON.parse(Buffer.concat([d.update(b.subarray(0, -16)), d.final()]).toString('utf8'));
}
/** Trame du paquet : [longueur u32][chiffré][étiquette 16]. */
function sealFrame(key, i, final, total, pt) {
  const c = crypto.createCipheriv('aes-256-gcm', key, nonceOf('DATA', i));
  c.setAAD(Buffer.concat([u64(i), Buffer.from([final ? 1 : 0]), u64(total)]));
  const ct = Buffer.concat([c.update(pt), c.final()]);
  return Buffer.concat([u32(ct.length), ct, c.getAuthTag()]);
}

/** Nom d'appareil lisible et sûr (sans caractère de contrôle, 60 caractères au plus). */
const cleanDevice = (s) =>
  String(s || '')
    .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'Ordinateur';
const hostName = () => cleanDevice(os.hostname().replace(/\.local$/i, ''));

/** Adresses de diffusion des interfaces du réseau local (adresse | ~masque), plus 255.255.255.255. */
function broadcastTargets(nets = os.networkInterfaces()) {
  const out = new Set();
  for (const { address } of lanAddresses()) {
    let mask = null;
    for (const list of Object.values(nets || {})) for (const n of list || []) if (n.address === address && n.netmask) mask = n.netmask;
    const a = address.split('.').map(Number);
    const m = (mask || '255.255.255.0').split('.').map(Number);
    if (a.length === 4 && m.length === 4) out.add(a.map((x, i) => (x | (~m[i] & 255)) & 255).join('.'));
  }
  out.add('255.255.255.255');
  return [...out];
}

/** « 192.168.1.20:47802 » ou « 192.168.1.20 » → { address, port } ; erreur claire sinon. */
function parseManualAddress(s) {
  const m = /^\s*(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?\s*$/.exec(String(s || ''));
  if (!m || m[1].split('.').some((x) => Number(x) > 255)) throw shareError('address', MSG.address);
  const port = m[2] ? Number(m[2]) : HTTP_PORT;
  if (!(port > 0 && port < 65536)) throw shareError('address', MSG.address);
  return { address: m[1], port };
}

const HEAD = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
function json(res, code, obj) {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(code, { ...HEAD, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
/** Corps JSON d'une requête (8 Ko au plus). */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => {
      n += c.length;
      if (n > 8192) {
        reject(new Error('trop gros'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

// ─────────────────────────────────────────────────────────────
// Côté qui envoie
// ─────────────────────────────────────────────────────────────
/**
 * @param {object} o
 * @param {(evt: object) => void} o.emit  request (demande en attente), attempt (code faux), progress,
 *   done, stopped { reason: closed | replaced | locked | quit | expired | tries | sent }
 * @param {() => boolean} [o.isLocked] app verrouillée : tout est refusé
 * @param {(...a: any[]) => void} [o.diag]
 * @param {number} [o.port]  port HTTP préféré (47802 ; 0 = libre)
 * @param {number} [o.udpPort]  port de découverte (47803)
 * @param {number} [o.ttlMs]  validité du code (tests : raccourcie)
 * @param {number} [o.requestTtlMs]  délai d'accord de l'émetteur (tests)
 * @param {(addr: string) => boolean} [o.isLocal]  tests : filtre d'adresse imposé
 * @param {ReturnType<import('./collab-iroh.cjs').createInternet>} [o.internet]  envoi par Internet (pair à pair)
 */
function createShareSender(o) {
  const diag = o.diag || (() => {});
  const isLocked = o.isLocked || (() => false);
  const isLocal = o.isLocal || isLocalAddress;
  const ttlMs = o.ttlMs || CODE_TTL_MS;
  const requestTtlMs = o.requestTtlMs || REQUEST_TTL_MS;
  let s = null;

  function touchProgress(cur, done, force) {
    const now = Date.now();
    if (!force && now - cur.lastProgress < 150) return;
    cur.lastProgress = now;
    o.emit({ type: 'progress', done, total: cur.size });
  }

  /** Ferme la demande en cours (refus, délai, fin de session) : la requête /data en attente est servie. */
  function closeRequest(cur, why) {
    const r = cur.request;
    if (!r) return;
    cur.request = null;
    clearTimeout(r.timer);
    cur.closed.set(r.hs, why);
    for (const w of r.waiters.splice(0)) w(why);
  }

  /** Fin de session avec « pierre tombale » : on répond encore expiré / trop d'essais, sans le paquet. */
  function end(cur, reason) {
    if (s !== cur || cur.state !== 'open') return;
    cur.state = reason;
    cur.bytes = null;
    clearTimeout(cur.expireTimer);
    closeRequest(cur, reason);
    cur.hs.reset();
    diag('partage', 'envoi fermé', reason);
    o.emit({ type: 'stopped', reason });
    cur.tombTimer = setTimeout(() => close(cur), TOMB_MS);
    cur.tombTimer.unref?.();
  }

  function close(cur) {
    if (s === cur) s = null;
    clearTimeout(cur.expireTimer);
    clearTimeout(cur.tombTimer);
    closeRequest(cur, 'closed');
    cur.bytes = null;
    cur.hs.reset();
    try {
      cur.server.close();
    } catch {
      /* déjà fermé */
    }
    for (const sock of cur.sockets) sock.destroy();
    try {
      cur.udp?.close();
    } catch {
      /* déjà fermée */
    }
    if (cur.rv) void cur.rv.close();
    cur.rv = null;
  }

  /** Provenance d'une requête : adresse locale, ou identifiant iroh du pair (Internet). */
  const sourceOf = (sock) => (sock.mgInternet ? `iroh:${sock.mgInternet}` : String(sock.remoteAddress || ''));

  function offer(cur) {
    return { mg: 'share!', v: PROTO, id: b64(cur.id), port: cur.port, salt: b64(cur.salt) };
  }

  /**
   * Un ancien Marginalia (protocole v1, code à 6 chiffres) cherche sur le réseau ou frappe aux anciennes
   * routes : il ne peut pas se connecter. Signalé à l'émetteur (une fois par minute au plus), pour qu'il
   * sache quoi faire : mettre à jour Marginalia des deux côtés.
   */
  function oldPeer(cur, address) {
    const now = Date.now();
    if (now - (cur.oldPeerAt || 0) < 60000) return;
    cur.oldPeerAt = now;
    diag('partage', 'ancienne version sur le réseau');
    o.emit({ type: 'old-peer', address: String(address || '').replace(/^::ffff:/, ''), at: now });
  }

  function onUdp(cur, msg, rinfo) {
    if (s !== cur || !isLocal(rinfo.address) || msg.length > 256 || isLocked() || cur.expiredPending) return;
    const now = Date.now();
    if (now - cur.udpWindow > 1000) {
      cur.udpWindow = now;
      cur.udpCount = 0;
    }
    if (++cur.udpCount > 30) return; // pas d'amplification : 30 réponses par seconde au plus
    let q;
    try {
      q = JSON.parse(msg.toString('utf8'));
    } catch {
      return;
    }
    if (!q || q.mg !== 'share?') return;
    if (q.v === 1) return q.probe ? undefined : oldPeer(cur, rinfo.address); // ancien destinataire : pas de réponse, signalé
    if (q.v !== PROTO) return;
    cur.udp.send(JSON.stringify(offer(cur)), rinfo.port, rinfo.address, () => {});
  }

  async function onOpen(cur, req, res) {
    const q = await readJson(req);
    const n = unb64(q && q.n, 16);
    if (!q || q.id !== b64(cur.id) || !n) return json(res, 400, { error: 'request' });
    // Seul le « n » canonique : l'indice ne livre que 4 bits en tout sur le code, jamais d'autres.
    if (!n.equals(canonicalN(cur.id))) return json(res, 400, { error: 'request' });
    const open = cur.state === 'open' && !cur.expiredPending;
    const hint = hintOf(cur.keys, cur.id, n);
    if (!open) return json(res, 200, { state: cur.state !== 'open' ? cur.state : 'expired', hint });
    const { hs, challenge, eph } = cur.hs.issue(cur.id); // sans état : rien n'est gardé
    return json(res, 200, { state: 'open', hs, challenge: b64(challenge), eph: b64(eph.pub), hint });
  }

  async function onProve(cur, req, res) {
    const q = await readJson(req);
    if (cur.state === 'expired' || cur.expiredPending) return json(res, 410, { error: 'expired' });
    if (cur.state !== 'open') return json(res, 429, { error: 'tries' });
    const h = q && typeof q.hs === 'string' ? cur.hs.check(cur.id, q.hs) : null;
    const ephR = unb64(q && q.eph, 32);
    const proof = unb64(q && q.proof, 32);
    if (!h || !ephR || !proof) return json(res, 400, { error: 'handshake' });
    // Débit des preuves fausses, AVANT la vérification (rien n'est appris d'une preuve refusée ici).
    const from = sourceOf(req.socket);
    const w = cur.gate.wait(from);
    if (w) return json(res, 429, { error: 'wait', retryIn: w.retryIn, scope: w.scope });
    cur.hs.consume(h); // un défi ne sert qu'à une preuve vérifiée
    const T = transcript(cur.id, cur.salt, h.challenge, h.eph.pub, ephR);
    const good = hmac(cur.keys.auth, 'proof', T);
    if (!crypto.timingSafeEqual(good, proof)) {
      cur.gate.charge(from);
      cur.tries++;
      diag('partage', 'code faux', cur.tries);
      o.emit({ type: 'attempt', ok: false, tries: cur.tries, at: Date.now() });
      return json(res, 403, { error: 'bad-code' });
    }
    cur.sockets.grant(req.socket); // a le code : sort des places d'avant l'accès (réseau local, Internet)
    if (cur.request) return json(res, 409, { error: 'busy' }); // une seule demande à la fois
    let k, device;
    try {
      k = sessionKeys(cur.keys, x25519Shared(h.eph.privateKey, ephR), T);
      device = cleanDevice(unseal(k.r2s, 'DEVN', q.dev));
    } catch {
      return json(res, 400, { error: 'handshake' });
    }
    const address = req.socket.mgInternet ? 'Internet' : String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const r = { hs: q.hs, k, device, address, state: 'pending', waiters: [], timer: null };
    r.timer = setTimeout(() => {
      if (cur.request === r && r.state === 'pending') {
        closeRequest(cur, 'no-answer');
        o.emit({ type: 'request-closed', reason: 'no-answer', at: Date.now() });
        if (cur.expiredPending) end(cur, 'expired'); // code déjà expiré : plus personne ne peut venir
      }
    }, requestTtlMs);
    r.timer.unref?.();
    cur.request = r;
    diag('partage', 'demande', address);
    o.emit({ type: 'request', device, address, at: Date.now() });
    return json(res, 200, { box: seal(k.s2r, 'META', { meta: cur.meta, size: cur.size, name: hostName() }) });
  }

  /** Attente de l'accord de l'émetteur (la requête /data reste ouverte jusqu'à la décision). */
  function decision(cur, r) {
    if (r.state !== 'pending') return Promise.resolve(r.state);
    return new Promise((resolve) => r.waiters.push(resolve));
  }

  async function onData(cur, req, res, url) {
    const hs = url.searchParams.get('hs') || '';
    const r = cur.request && cur.request.hs === hs ? cur.request : null;
    const auth = unb64(String(req.headers['x-mg-auth'] || ''), 32);
    if (!r) {
      const why = cur.closed.get(hs) || (cur.state !== 'open' ? cur.state : cur.expiredPending ? 'expired' : 'ticket');
      const codeOf = { rejected: 403, 'no-answer': 408, expired: 410, tries: 429 };
      return json(res, codeOf[why] || 404, { error: why });
    }
    if (!auth || !crypto.timingSafeEqual(auth, hmac(r.k.mac, 'data', Buffer.from(hs)))) return json(res, 403, { error: 'auth' });
    cur.sockets.grant(req.socket); // preuve vérifiée : la connexion quitte les places d'avant l'accès (attente d'accord, transfert)
    req.socket.setTimeout(requestTtlMs + 30000);
    const verdict = await decision(cur, r);
    if (verdict !== 'accepted' || cur.request !== r) {
      const codeOf = { rejected: 403, 'no-answer': 408, expired: 410, tries: 429 };
      return json(res, codeOf[verdict] || 410, { error: verdict === 'accepted' ? 'closed' : verdict });
    }
    if (r.state === 'sending') return json(res, 409, { error: 'busy' });
    r.state = 'sending';
    req.socket.setTimeout(60000);
    const bytes = cur.bytes;
    const total = bytes.length;
    res.writeHead(200, { ...HEAD, 'Content-Type': 'application/octet-stream' });
    let gone = false;
    res.on('close', () => (gone = true));
    const drain = () =>
      new Promise((resolve) => {
        const done = () => {
          res.off('drain', done);
          res.off('close', done);
          resolve();
        };
        res.on('drain', done);
        res.on('close', done);
      });
    let off = 0;
    let i = 0;
    touchProgress(cur, 0, true);
    while (off < total && !gone && s === cur && cur.bytes) {
      const endAt = Math.min(off + CHUNK, total);
      let pt = bytes.subarray(off, endAt);
      // Dernière trame : complétée de zéros jusqu'au multiple de 64 Ko (la taille vraie est dans les données authentifiées).
      if (endAt === total && pt.length % PAD) pt = Buffer.concat([pt, Buffer.alloc(PAD - (pt.length % PAD))]);
      const frame = sealFrame(r.k.s2r, i, endAt === total, total, pt);
      off = endAt;
      i++;
      if (!res.write(frame)) await drain();
      touchProgress(cur, off, off === total);
    }
    const ok = off === total && !gone;
    if (ok) res.end();
    else res.destroy();
    if (cur.request === r) r.state = 'accepted'; // échec : le destinataire peut réessayer
    // Code expiré pendant le transfert : on attend l'accusé de réception (30 s au plus), puis on ferme.
    if (cur.expiredPending) {
      if (ok) setTimeout(() => end(cur, 'expired'), 30000).unref?.();
      else end(cur, 'expired');
    }
  }

  async function onDone(cur, req, res) {
    const q = await readJson(req);
    const r = cur.request;
    const mac = unb64(q && q.mac, 32);
    if (!r || q.hs !== r.hs || !mac || !crypto.timingSafeEqual(mac, hmac(r.k.mac, 'done', Buffer.from(r.hs)))) return json(res, 403, { error: 'auth' });
    json(res, 200, { ok: true });
    diag('partage', 'envoi reçu', cur.size);
    o.emit({ type: 'done', size: cur.size, device: r.device, at: Date.now() });
    stop('sent');
  }

  function handler(req, res) {
    const cur = s;
    if (!cur) return json(res, 503, { error: 'closed' });
    // Réseau local, ou flux iroh (Internet, pair à pair).
    if (!req.socket.mgInternet && (!isLocal(req.socket.remoteAddress) || !hostHeaderOk(req.headers.host))) {
      req.resume();
      return json(res, 403, { error: 'not-local' });
    }
    if (isLocked()) {
      req.resume();
      return json(res, 423, { error: 'locked' });
    }
    let url;
    try {
      url = new URL(req.url || '/', 'http://local');
    } catch {
      return json(res, 400, { error: 'request' });
    }
    // Ancien protocole (code à 6 chiffres) : jamais servi ; l'émetteur est prévenu (mise à jour).
    if (url.pathname.startsWith(OLD_PREFIX)) {
      req.resume();
      oldPeer(cur, req.socket.mgInternet ? 'Internet' : req.socket.remoteAddress);
      return json(res, 426, { error: 'upgrade', v: PROTO });
    }
    const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : '';
    const run = (fn) =>
      fn(cur, req, res, url).catch((e) => {
        diag('partage', 'requête', route, e && e.message);
        json(res, 400, { error: 'request' });
      });
    if (req.method === 'GET' && route === 'hello') {
      req.resume();
      return json(res, 200, offer(cur));
    }
    if (req.method === 'POST' && route === 'open') return void run(onOpen);
    if (req.method === 'POST' && route === 'prove') return void run(onProve);
    if (req.method === 'GET' && route === 'data') {
      req.resume();
      return void run(onData);
    }
    if (req.method === 'POST' && route === 'done') return void run(onDone);
    req.resume();
    return json(res, 404, { error: 'route' });
  }

  /**
   * Ouvre une session d'envoi (remplace la précédente).
   * @param {{ bytes: Buffer | Uint8Array, meta: object }} p
   * @returns {Promise<{ code: string, expiresAt: number, port: number, discovery: boolean, addresses: string[] }>}
   */
  let starting = 0;
  async function start({ bytes, meta }) {
    stop('replaced');
    const ticket = ++starting;
    const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (!data.length) throw shareError('empty', 'Rien à envoyer.');
    if (data.length > MAX_BYTES) throw shareError('too-big', MSG.tooBig);
    const cleanMeta = JSON.parse(JSON.stringify(meta == null ? {} : meta));
    if (Buffer.byteLength(JSON.stringify(cleanMeta)) > MAX_META) throw shareError('meta', 'Description de l’envoi trop longue.');
    const code = newCode();
    const salt = crypto.randomBytes(16);
    const t0 = Date.now();
    const keys = await codeKeys(code, salt, o.scrypt || SCRYPT);
    diag('partage', 'clé du code', `${Date.now() - t0} ms`);
    if (ticket !== starting) throw shareError('replaced', 'Envoi remplacé par un autre.');
    const server = http.createServer(handler);
    server.headersTimeout = 20000;
    server.requestTimeout = 30000;
    server.keepAliveTimeout = 5000;
    const sockets = guardConnections(server, o.connLimits);
    const listen = (port) =>
      new Promise((resolve, reject) => {
        const onErr = (e) => {
          server.off('listening', onOk);
          reject(e);
        };
        const onOk = () => {
          server.off('error', onErr);
          resolve();
        };
        server.once('error', onErr);
        server.once('listening', onOk);
        server.listen(port, '0.0.0.0');
      });
    try {
      await listen(o.port ?? HTTP_PORT);
    } catch {
      await listen(0);
    }
    const cur = {
      id: crypto.randomBytes(12),
      code,
      salt,
      keys,
      bytes: data,
      size: data.length,
      meta: cleanMeta,
      expiresAt: Date.now() + ttlMs,
      tries: 0,
      oldPeerAt: 0, // dernier signalement d'un ancien Marginalia (voir oldPeer)
      state: 'open',
      server,
      sockets,
      port: server.address().port,
      udp: null,
      udpWindow: 0,
      udpCount: 0,
      hs: handshakeTokens(),
      gate: rateGate(proofRate(o)),
      request: null,
      closed: new Map(),
      lastProgress: 0,
      expireTimer: null,
      tombTimer: null,
      expiredPending: false,
      rv: null, // point d'accès Internet (iroh)
    };
    // Découverte : port UDP partagé (plusieurs Marginalia sur une machine) ; sans lui, saisie manuelle.
    try {
      const udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      await new Promise((resolve, reject) => {
        udp.once('error', reject);
        udp.bind(o.udpPort ?? UDP_PORT, '0.0.0.0', () => {
          udp.off('error', reject);
          resolve();
        });
      });
      udp.on('error', (e) => diag('partage', 'découverte', e && e.message));
      udp.on('message', (msg, rinfo) => onUdp(cur, msg, rinfo));
      cur.udp = udp;
    } catch (e) {
      diag('partage', 'découverte indisponible', e && e.code);
    }
    // Code expiré : plus personne de nouveau ; une demande déjà faite (en attente d'accord, acceptée, en
    // cours d'envoi) va au bout.
    cur.expireTimer = setTimeout(() => {
      if (cur.request) {
        cur.expiredPending = true;
        cur.hs.reset();
        cur.rv?.refuseNew();
        o.emit({ type: 'code-expired', at: Date.now() });
      } else end(cur, 'expired');
    }, ttlMs);
    cur.expireTimer.unref?.();
    if (ticket !== starting) {
      close(cur);
      throw shareError('replaced', 'Envoi remplacé par un autre.');
    }
    s = cur;
    diag('partage', 'envoi ouvert', cur.port, data.length);
    if (o.internet && o.internet.available()) {
      try {
        const rv = await o.internet.host(
          code,
          (sock) => {
            if (s === cur && cur.state === 'open') cur.server.emit('connection', sock);
            else sock.destroy();
          },
          'share',
        );
        if (s !== cur) void rv.close();
        else cur.rv = rv;
      } catch (e) {
        diag('partage', 'internet indisponible', e && e.message);
      }
    }
    return info();
  }

  function info() {
    if (!s || s.state !== 'open') return { open: false };
    return {
      open: true,
      code: s.code,
      expiresAt: s.expiresAt,
      port: s.port,
      discovery: !!s.udp,
      internet: !!s.rv,
      codeOpen: !s.expiredPending,
      addresses: lanAddresses().map((a) => `${a.address}:${s.port}`),
      request: s.request ? { device: s.request.device, address: s.request.address, state: s.request.state } : null,
    };
  }

  /** L'émetteur accepte la demande en attente : le paquet part dès que le destinataire le demande. */
  function accept() {
    const r = s && s.state === 'open' ? s.request : null;
    if (!r || r.state !== 'pending') return false;
    r.state = 'accepted';
    clearTimeout(r.timer);
    for (const w of r.waiters.splice(0)) w('accepted');
    diag('partage', 'demande acceptée');
    return true;
  }
  /** Refus : la demande est fermée (la session reste ouverte pour un autre essai). */
  function reject() {
    const r = s ? s.request : null;
    if (!r || r.state === 'sending') return false;
    const cur = s;
    closeRequest(cur, 'rejected');
    diag('partage', 'demande refusée');
    if (cur.expiredPending) end(cur, 'expired');
    return true;
  }

  function stop(reason = 'closed') {
    starting++; // une ouverture en cours (calcul de la clé du code) est abandonnée
    if (!s) return;
    const cur = s;
    const wasOpen = cur.state === 'open';
    close(cur);
    diag('partage', 'envoi arrêté', reason);
    if (wasOpen && reason !== 'replaced') o.emit({ type: 'stopped', reason });
  }

  return { start, stop, info, accept, reject, isOpen: () => !!s && s.state === 'open' };
}

// ─────────────────────────────────────────────────────────────
// Côté qui reçoit
// ─────────────────────────────────────────────────────────────
/**
 * @param {object} [o]
 * @param {() => string} [o.deviceName]  nom montré à l'émetteur (chiffré) ; nom de l'ordinateur par défaut
 * @param {(...a: any[]) => void} [o.diag]
 * @param {number} [o.udpPort]  port de découverte (47803)
 * @param {() => string[]} [o.targets]  tests : adresses de diffusion imposées
 * @param {number} [o.discoverMs]  durée d'écoute des réponses (2 s)
 * @param {ReturnType<import('./collab-iroh.cjs').createInternet>} [o.internet]  réception par Internet (pair à pair)
 */
function createShareReceiver(o = {}) {
  const diag = o.diag || (() => {});
  const tickets = new Map(); // id → { address, port, via, hs, k, size, meta, name, at }
  const active = new Set(); // requêtes et sockets en cours (annulation)
  let generation = 0;

  /**
   * Options de http.request vers l'émetteur : TCP sur le réseau local, ou flux iroh (`via`, Internet).
   * @param {{ address: string, port: number, via?: { stream: () => Promise<import('node:stream').Duplex> } }} t
   */
  async function target(t, extra) {
    if (t.via) {
      const sock = await t.via.stream();
      return { ...extra, createConnection: () => sock };
    }
    if (!isLocalAddress(t.address)) throw shareError('not-local', MSG.notLocal);
    return { ...extra, host: t.address, port: t.port, agent: false };
  }

  /** Requête HTTP vers l'émetteur ; { status, json } ou erreur réseau. */
  async function call(method, t, path, { body, headers = {}, timeout = 10000, prefix = PREFIX } = {}) {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const opts = await target(t, { path: prefix + path, method, headers: { ...headers, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) } });
    return new Promise((resolve, reject) => {
      const req = http.request(
        opts,
        (res) => {
          const chunks = [];
          let n = 0;
          res.on('data', (c) => {
            n += c.length;
            if (n > 65536) req.destroy(new Error('réponse trop longue'));
            else chunks.push(c);
          });
          res.on('end', () => {
            active.delete(req);
            let j = null;
            try {
              j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              /* pas du JSON */
            }
            resolve({ status: res.statusCode, json: j });
          });
          res.on('error', reject);
        },
      );
      active.add(req);
      req.setTimeout(timeout, () => req.destroy(Object.assign(new Error('délai'), { code: 'ETIMEDOUT' })));
      req.on('error', (e) => {
        active.delete(req);
        reject(e);
      });
      req.end(payload || undefined);
    });
  }

  /**
   * Diffusion UDP : offres { address, port, id, salt } des émetteurs du réseau local (protocole v2).
   * La question v1 part aussi, seulement pour repérer un ancien émetteur (code à 6 chiffres) et le dire :
   * ses réponses ne servent jamais (`old` : nombre d'anciens émetteurs vus).
   */
  function discover() {
    return new Promise((resolve) => {
      const found = new Map();
      const old = new Set();
      const sock = dgram.createSocket({ type: 'udp4' });
      const timers = [];
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        timers.forEach(clearTimeout);
        active.delete(sock);
        try {
          sock.close();
        } catch {
          /* déjà fermée */
        }
        resolve(Object.assign([...found.values()], { old: old.size }));
      };
      sock.destroy = finish; // annulation (cancel)
      active.add(sock);
      sock.on('error', (e) => {
        diag('partage', 'diffusion', e && e.code);
        finish();
      });
      sock.on('message', (msg, rinfo) => {
        if (!isLocalAddress(rinfo.address) || msg.length > 512) return;
        let r;
        try {
          r = JSON.parse(msg.toString('utf8'));
        } catch {
          return;
        }
        const id = unb64(r && r.id, 12);
        const salt = unb64(r && r.salt, 16);
        if (r && r.mg === 'share!' && r.v === 1) {
          if (old.size < 64) old.add(rinfo.address);
          return;
        }
        if (!r || r.mg !== 'share!' || r.v !== PROTO || !id || !salt || !Number.isInteger(r.port) || r.port <= 0 || r.port > 65535) return;
        const key = `${rinfo.address}|${r.id}`;
        if (found.has(key)) return;
        // Quelques offres au plus, une seule par adresse : chaque offre coûte un scrypt de 128 Mo.
        if (found.size >= MAX_OFFERS || [...found.values()].some((f) => f.address === rinfo.address)) return;
        found.set(key, { address: rinfo.address, port: r.port, id, salt });
      });
      sock.bind(0, () => {
        try {
          sock.setBroadcast(true);
        } catch {
          /* tant pis : la saisie d'adresse reste possible */
        }
        const targets = o.targets ? o.targets() : broadcastTargets();
        const ask = Buffer.from(JSON.stringify({ mg: 'share?', v: PROTO }));
        const askOld = Buffer.from(JSON.stringify({ mg: 'share?', v: 1, probe: PROTO })); // « probe » : un nouvel émetteur ne s'en alarme pas
        const send = () => {
          if (done) return;
          for (const t of targets) {
            sock.send(ask, o.udpPort ?? UDP_PORT, t, () => {});
            sock.send(askOld, o.udpPort ?? UDP_PORT, t, () => {});
          }
        };
        send();
        timers.push(setTimeout(send, 400), setTimeout(send, 1000), setTimeout(finish, o.discoverMs ?? 2000));
      });
    });
  }

  /**
   * Cherche l'envoi correspondant au code, prouve le code et lit les métadonnées (chiffrées).
   * L'émetteur voit alors une demande en attente (nom de cet appareil, adresse).
   * @returns {Promise<{ id: string, meta: object, size: number, from: { address: string, port: number, name: string } }>}
   */
  async function findShare(input, { manualAddress } = {}) {
    const parsed = parseCode(input);
    if (parsed.error === 'old') throw shareError('old-code', MSG.oldCode);
    if (parsed.error === 'chars') throw shareError('format', MSG.badChars);
    if (parsed.error) throw shareError('format', MSG.format);
    const code = parsed.code;
    const gen = generation;
    let offers;
    let viaInternet = false;
    let oldSeen = false; // un ancien émetteur (v1) a répondu sur le réseau
    if (manualAddress) {
      const { address, port } = parseManualAddress(manualAddress);
      if (!isLocalAddress(address)) throw shareError('not-local', MSG.notLocal);
      let r;
      try {
        r = await call('GET', { address, port }, 'hello', { timeout: 5000 });
      } catch (e) {
        if (e.code === 'not-local') throw e;
        throw shareError('unreachable', MSG.unreachable);
      }
      const id = unb64(r.json && r.json.id, 12);
      const salt = unb64(r.json && r.json.salt, 16);
      if (r.status === 423) throw shareError('locked', MSG.locked);
      if (r.status === 404 && (await isOldSender({ address, port }))) throw shareError('old-peer', MSG.oldPeer);
      if (r.status !== 200 || !id || !salt) throw shareError('unreachable', MSG.unreachable);
      offers = [{ address, port, id, salt }];
    } else {
      // Réseau local et Internet en même temps ; le réseau local a la priorité.
      const far = o.internet && o.internet.available() ? internetOffer(code) : null;
      offers = await discover();
      oldSeen = offers.old > 0;
      if (!offers.length && far) {
        const of = await far;
        viaInternet = true;
        if (of && of.error) throw of.error;
        if (of) offers = [of];
      } else if (far) void far.then((of) => of && of.via && of.via.close());
    }
    if (gen !== generation) throw shareError('cancelled', MSG.cancelled);
    if (!offers.length && oldSeen) throw shareError('old-peer', MSG.oldPeer);
    if (!offers.length) throw shareError('not-found', viaInternet ? MSG.notFoundAnywhere : MSG.notFound);

    offers = offers.slice(0, MAX_OFFERS);
    // Une dérivation scrypt à la fois (128 Mo chacune) : pas de rafale qui sature la mémoire.
    const keyCache = new Map();
    let keyChain = Promise.resolve();
    const keysFor = (salt) => {
      const k = b64(salt);
      if (!keyCache.has(k)) {
        const p = keyChain.then(() => codeKeys(code, salt, o.scrypt || SCRYPT));
        keyChain = p.catch(() => {});
        keyCache.set(k, p);
      }
      return keyCache.get(k);
    };
    // Ouverture auprès de chaque offre ; l'indice écarte les envois d'autres personnes sans y user d'essai.
    let unsure = false; // ouverture sans réponse (connexion refusée ou coupée) : indice inconnu
    let dropped = false; // preuve sans réponse, auprès d'un envoi dont l'indice correspond au code
    const opened = await Promise.all(
      offers.map(async (of) => {
        try {
          const keys = await keysFor(of.salt);
          const n = canonicalN(of.id);
          const r = await call('POST', of, 'open', { body: { id: b64(of.id), n: b64(n) } });
          if (r.status === 423) return { of, error: shareError('locked', MSG.locked) };
          if (r.status !== 200 || !r.json) return null;
          // Indice différent : un autre envoi, ou un code faux (adresse saisie : on le dit tout de suite).
          if (r.json.hint !== hintOf(keys, of.id, n)) return manualAddress ? { of, error: shareError('bad-code', MSG.badCode(0)) } : null;
          if (r.json.state === 'expired') return { of, error: shareError('expired', MSG.expired) };
          if (r.json.state === 'tries') return { of, error: shareError('tries', MSG.tries) };
          return { of, keys, open: r.json };
        } catch (e) {
          diag('partage', 'ouverture', of.address, e && e.message);
          unsure = true;
          return null;
        }
      }),
    );
    let lastErr = null;
    const rank = { impostor: 1, busy: 2, locked: 3, 'bad-code': 4, wait: 4, tries: 5, expired: 6 };
    const keep = (e) => {
      if (!lastErr || (rank[e.code] || 0) >= (rank[lastErr.code] || 0)) lastErr = e;
    };
    for (const x of opened) {
      if (!x) continue;
      if (x.error) {
        keep(x.error);
        continue;
      }
      if (gen !== generation) throw shareError('cancelled', MSG.cancelled);
      const { of, keys, open } = x;
      const hs = typeof open.hs === 'string' ? open.hs : '';
      const challenge = unb64(open.challenge, 32);
      const ephS = unb64(open.eph, 32);
      if (!hs || !challenge || !ephS) continue;
      const eph = x25519();
      let k, proof;
      try {
        const T = transcript(of.id, of.salt, challenge, ephS, eph.pub);
        k = sessionKeys(keys, x25519Shared(eph.privateKey, ephS), T);
        proof = hmac(keys.auth, 'proof', T);
      } catch {
        continue;
      }
      const deviceName = cleanDevice(o.deviceName ? o.deviceName() : hostName());
      let r;
      try {
        const body = { hs, eph: b64(eph.pub), proof: b64(proof), dev: seal(k.r2s, 'DEVN', deviceName) };
        r = await call('POST', of, 'prove', { body });
        // Jetons épuisés pour tout le monde (inondation de codes faux) : on réessaie au rythme indiqué.
        for (let i = 0; i < PROVE_RETRIES && r.status === 429 && r.json && r.json.error === 'wait' && r.json.scope === 'all' && gen === generation; i++) {
          await new Promise((ok) => setTimeout(ok, Math.min(10, Math.max(1, Number(r.json.retryIn) || 1)) * 1000));
          r = await call('POST', of, 'prove', { body });
        }
      } catch (e) {
        diag('partage', 'preuve', e && e.message);
        dropped = true;
        continue;
      }
      const err = r.json && r.json.error;
      if (r.status === 403 && err === 'bad-code') keep(shareError('bad-code', MSG.badCode(0)));
      else if (r.status === 429 && err === 'wait' && r.json.scope === 'all') keep(shareError('busy', MSG.busyProofs));
      else if (r.status === 429 && err === 'wait') keep(Object.assign(shareError('wait', MSG.wait(Number(r.json.retryIn) || 10)), { retryIn: Number(r.json.retryIn) || 10 }));
      else if (r.status === 429) keep(shareError('tries', MSG.tries));
      else if (r.status === 410) keep(shareError('expired', MSG.expired));
      else if (r.status === 409) keep(shareError('busy', MSG.busy));
      else if (r.status === 423) keep(shareError('locked', MSG.locked));
      else if (r.status === 200 && r.json && r.json.box) {
        let box;
        try {
          box = unseal(k.s2r, 'META', r.json.box);
        } catch {
          keep(shareError('impostor', MSG.impostor)); // il n'a pas le code : rien n'est accepté de lui
          continue;
        }
        if (!(Number.isInteger(box.size) && box.size > 0)) {
          keep(shareError('impostor', MSG.impostor));
          continue;
        }
        if (box.size > MAX_BYTES) throw shareError('too-big', MSG.tooBig);
        const id = b64(crypto.randomBytes(12));
        for (const [tid, t] of tickets) if (Date.now() - t.at > CODE_TTL_MS + REQUEST_TTL_MS) tickets.delete(tid);
        const from = { address: of.address, port: of.port, internet: !!of.via, name: cleanDevice(box.name) };
        tickets.set(id, { address: of.address, port: of.port, via: of.via || null, hs, k, size: box.size, meta: box.meta, from, at: Date.now() });
        diag('partage', 'envoi trouvé', of.address, box.size);
        return { id, meta: box.meta ?? {}, size: box.size, from };
      }
    }
    if (lastErr) throw lastErr;
    if (dropped) throw shareError('refused', MSG.refused);
    throw shareError('not-found', unsure ? MSG.notConfirmed : MSG.notFound);
  }

  /**
   * Reçoit le paquet (après l'accord de l'émetteur) : octets déchiffrés et vérifiés trame par trame.
   * @param {string} id  identifiant rendu par findShare
   * @param {{ onProgress?: (done: number, total: number) => void }} [p]
   * @returns {Promise<Buffer>}
   */
  async function receiveShare(id, { onProgress } = {}) {
    const t = tickets.get(String(id));
    if (!t) throw shareError('ticket', MSG.ticket);
    const auth = b64(hmac(t.k.mac, 'data', Buffer.from(t.hs)));
    let opts;
    try {
      opts = await target(t, { path: `${PREFIX}data?hs=${encodeURIComponent(t.hs)}`, method: 'GET', headers: { 'x-mg-auth': auth } });
    } catch (e) {
      throw e && e.code === 'not-local' ? e : shareError('interrupted', MSG.interrupted);
    }
    return new Promise((resolve, reject) => {
      const out = Buffer.allocUnsafe(t.size);
      let got = 0;
      let index = 0;
      let finalSeen = false;
      let queue = [];
      let queued = 0;
      let settled = false;
      let lastProgress = 0;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        active.delete(req);
        req.destroy();
        reject(e);
      };
      const take = (n) => {
        const all = queue.length === 1 ? queue[0] : Buffer.concat(queue, queued);
        const head = all.subarray(0, n);
        const rest = all.subarray(n);
        queue = rest.length ? [rest] : [];
        queued = rest.length;
        return head;
      };
      const pump = () => {
        while (queued >= 4) {
          const peek = queue[0].length >= 4 ? queue[0] : Buffer.concat(queue, queued);
          const len = peek.readUInt32BE(0);
          if (len > CHUNK || len === 0 || finalSeen) throw shareError('corrupt', MSG.corrupt);
          if (queued < 4 + len + 16) return;
          const frame = take(4 + len + 16);
          // Trames pleines (1 Mo) puis une dernière, complétée à 64 Ko au plus.
          const final = got + len >= t.size;
          if ((!final && len !== CHUNK) || (final && len - (t.size - got) >= PAD)) throw shareError('corrupt', MSG.corrupt);
          const d = crypto.createDecipheriv('aes-256-gcm', t.k.s2r, nonceOf('DATA', index));
          d.setAAD(Buffer.concat([u64(index), Buffer.from([final ? 1 : 0]), u64(t.size)]));
          d.setAuthTag(frame.subarray(4 + len));
          const pt = Buffer.concat([d.update(frame.subarray(4, 4 + len)), d.final()]); // lève si altéré
          const useful = Math.min(pt.length, t.size - got);
          pt.copy(out, got, 0, useful);
          got += useful;
          index++;
          finalSeen = final;
          const now = Date.now();
          if (onProgress && (final || now - lastProgress > 150)) {
            lastProgress = now;
            onProgress(got, t.size);
          }
        }
      };
      const req = http.request(opts, (res) => {
        if (res.statusCode !== 200) {
          const chunks = [];
          res.on('data', (c) => chunks.length < 64 && chunks.push(c));
          res.on('end', () => {
            let err = '';
            try {
              err = JSON.parse(Buffer.concat(chunks).toString('utf8')).error;
            } catch {
              /* sans détail */
            }
            if (err !== 'busy') tickets.delete(String(id));
            const map = { rejected: ['rejected', MSG.rejected], 'no-answer': ['no-answer', MSG.noAnswer], expired: ['expired', MSG.expired], tries: ['tries', MSG.tries], busy: ['busy', MSG.busy], locked: ['locked', MSG.locked] };
            const [c, m] = map[err] || (res.statusCode === 423 ? map.locked : ['closed', MSG.closed]);
            fail(shareError(c, m));
          });
          return;
        }
        // Accord donné : l'émetteur envoie ; au-delà de 60 s sans octet, transfert interrompu.
        accepted = true;
        req.setTimeout(60000);
        res.on('data', (c) => {
          if (settled) return;
          queue.push(c);
          queued += c.length;
          try {
            pump();
          } catch (e) {
            fail(e.code === 'corrupt' ? e : shareError('corrupt', MSG.corrupt));
          }
        });
        res.on('error', () => fail(shareError('interrupted', MSG.interrupted)));
        res.on('end', async () => {
          if (settled) return;
          if (!finalSeen || got !== t.size || queued) return fail(shareError(finalSeen ? 'corrupt' : 'interrupted', finalSeen ? MSG.corrupt : MSG.interrupted));
          settled = true;
          active.delete(req);
          tickets.delete(String(id));
          // Accusé de réception (l'émetteur ferme la session) ; son échec ne change rien aux octets reçus.
          try {
            await call('POST', t, 'done', { body: { hs: t.hs, mac: b64(hmac(t.k.mac, 'done', Buffer.from(t.hs))) }, timeout: 5000 });
          } catch (e) {
            diag('partage', 'accusé', e && e.message);
          }
          // Copie reçue : plus rien d'iroh ne reste ouvert.
          if (t.via)
            setTimeout(() => {
              t.via.close();
              void o.internet?.releaseGuest?.();
            }, 1500).unref?.();
          resolve(out);
        });
      });
      active.add(req);
      // En attente de l'accord : jusqu'à 2 minutes et demie sans réponse ; ensuite, 60 s sans octet.
      let accepted = false;
      req.setTimeout(REQUEST_TTL_MS + 30000, () => fail(accepted ? shareError('interrupted', MSG.interrupted) : shareError('no-answer', MSG.noAnswer)));
      req.on('error', (e) => {
        if (e && e.code === 'ECONNREFUSED') return fail(shareError('closed', MSG.closed)); // fenêtre d'envoi fermée
        fail(e && e.code && MSG[e.code] ? e : shareError('interrupted', MSG.interrupted));
      });
      req.end();
    });
  }

  /** Adresse saisie : répond-elle avec l'ancien protocole (v1, code à 6 chiffres) ? Rien n'en est utilisé. */
  async function isOldSender(t) {
    try {
      const r = await call('GET', t, 'hello', { timeout: 3000, prefix: OLD_PREFIX });
      return r.status === 200 && !!r.json && r.json.mg === 'share!' && r.json.v === 1;
    } catch {
      return false;
    }
  }

  /** Par Internet : point d'accès du code d'envoi ; offre comme celle de la découverte locale, ou null. */
  async function internetOffer(code) {
    let via;
    try {
      via = await o.internet.dial(code, 'share');
    } catch (e) {
      diag('partage', 'internet', e && e.message);
      return e && e.code === 'MG_FULL' ? { error: shareError('busy', MSG.netFull) } : null;
    }
    if (!via) return null;
    try {
      const r = await call('GET', { via }, 'hello', { timeout: 8000 });
      const id = unb64(r.json && r.json.id, 12);
      const salt = unb64(r.json && r.json.salt, 16);
      if (r.status === 423) return { error: shareError('locked', MSG.locked) };
      if (r.status !== 200 || !id || !salt) return null;
      return { address: 'Internet', port: 0, via, id, salt };
    } catch (e) {
      diag('partage', 'internet : bonjour', e && (e.code || e.message));
      via.close();
      return null;
    }
  }

  /** Annule recherches et réceptions en cours, oublie les demandes (verrouillage, fermeture). */
  function cancel(reason = 'cancelled') {
    generation++;
    for (const r of [...active]) {
      try {
        r.destroy(shareError('cancelled', MSG.cancelled));
      } catch {
        /* déjà fermé */
      }
    }
    active.clear();
    tickets.clear();
    diag('partage', 'réception annulée', reason);
  }

  return { findShare, receiveShare, cancel };
}

module.exports = {
  createShareSender,
  createShareReceiver,
  parseManualAddress,
  broadcastTargets,
  HTTP_PORT,
  UDP_PORT,
  MAX_BYTES,
  SCRYPT,
  MSG,
  // Briques de la poignée de main, reprises telles quelles par le travail à plusieurs (collab-net.cjs).
  PROTO,
  // Code de 12 caractères, commun aux deux usages.
  code: { CODE_ALPHABET, CODE_LEN, CODE_BITS, CODE_MSG, newCode, groupCode, parseCode },
  handshake: { b64, unb64, hkdf, hmac, u32, u64, transcript, codeKeys, hintOf, canonicalN, handshakeTokens, HS_TTL_MS, hsNow, rateGate, proofRate, PROOF_RATE, PROVE_RETRIES, x25519, x25519Shared, sessionKeys, seal, unseal, cleanDevice, hostName, json, readJson },
};
